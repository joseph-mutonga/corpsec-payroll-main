import datetime
from typing import Optional
from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, Field
from sqlalchemy import or_
from sqlalchemy.orm import Session, joinedload

from application.backend.app.api.deps import (
    get_db, require_operations_access, require_admin_or_supervisor, is_supervisor_role
)
from application.backend.app.api.v1.guard_documents import MANDATORY_DOC_TYPES, DOC_TYPE_LABELS
from application.backend.app.core.timezone import today_eat, now_eat
from application.backend.app.models.guard import Guard
from application.backend.app.models.site import Site
from application.backend.app.models.attendance import Attendance
from application.backend.app.models.leave import LeaveRequest
from application.backend.app.models.off_day import GuardOffDaySchedule, OffDayRequest
from application.backend.app.models.incident import Incident
from application.backend.app.models.guard_document import GuardDocument
from application.backend.app.models.guard_welfare import GuardWelfareCase
from application.backend.app.models.training import TrainingRecord
from application.backend.app.models.user import User
from application.backend.app.models.audit import AuditLog
from application.backend.app.services.attendance_service import (
    analyze_habitual_lateness,
    get_active_open_attendance,
    get_habitual_lateness_settings,
    process_expired_shifts_with_grace,
    report_habitual_lateness_to_admin,
    save_habitual_lateness_settings,
)

router = APIRouter(prefix="/operations", tags=["Operational Manager Command & Welfare"])

VALID_CASE_CATEGORIES = {"WELFARE", "COMPLAINT", "DISCIPLINARY", "COMMENDATION", "TRAINING"}
VALID_CASE_SEVERITIES = {"LOW", "MEDIUM", "HIGH", "CRITICAL"}
VALID_CASE_STATUSES = {"OPEN", "UNDER_REVIEW", "RESOLVED", "CLOSED"}


class WelfareCaseCreate(BaseModel):
    guard_id: int
    category: str = Field(..., description="WELFARE, COMPLAINT, DISCIPLINARY, COMMENDATION, TRAINING")
    title: str = Field(..., min_length=3, max_length=255)
    description: str = Field(..., min_length=3)
    severity: str = "MEDIUM"
    action_taken: Optional[str] = None
    incident_date: Optional[str] = None


class WelfareCaseUpdate(BaseModel):
    category: Optional[str] = None
    title: Optional[str] = None
    description: Optional[str] = None
    severity: Optional[str] = None
    status: Optional[str] = None
    action_taken: Optional[str] = None


class TrainingRecordCreate(BaseModel):
    guard_id: int
    course_name: str = Field(..., min_length=2, max_length=255)
    completion_date: str
    expiry_date: Optional[str] = None
    status: str = "VALID"


class TrainingRecordUpdate(BaseModel):
    course_name: Optional[str] = None
    completion_date: Optional[str] = None
    expiry_date: Optional[str] = None
    status: Optional[str] = None


class HabitualLatenessSettingsUpdate(BaseModel):
    min_late_minutes: int = Field(30, ge=5, le=480)
    min_late_days: int = Field(3, ge=2, le=30)
    lookback_days: int = Field(30, ge=7, le=365)


class HabitualLatenessEscalateRequest(BaseModel):
    escalation_note: Optional[str] = None
    create_disciplinary_case: bool = True
    lookback_days: Optional[int] = Field(None, ge=7, le=365)
    min_late_minutes: Optional[int] = Field(None, ge=5, le=480)
    min_late_days: Optional[int] = Field(None, ge=2, le=30)


def _parse_date_opt(val: Optional[str]) -> Optional[datetime.date]:
    if not val or not str(val).strip():
        return None
    try:
        return datetime.date.fromisoformat(str(val).strip()[:10])
    except ValueError:
        raise HTTPException(status_code=400, detail=f"Invalid date '{val}'. Expected YYYY-MM-DD.")


def _sup_guard_ids(db: Session, sup_user_id: int) -> set[int]:
    site_ids = [s[0] for s in db.query(Site.id).filter(Site.supervisor_id == sup_user_id).all()]
    filters = [Guard.supervisor_id == sup_user_id]
    if site_ids:
        filters.append(Guard.primary_site_id.in_(site_ids))
    return {g[0] for g in db.query(Guard.id).filter(or_(*filters)).all()}


def _serialize_welfare(c: GuardWelfareCase) -> dict:
    return {
        "id": c.id,
        "guard_id": c.guard_id,
        "guard_name": c.guard.full_name if c.guard else None,
        "employee_number": c.guard.employee_number if c.guard else None,
        "site_name": c.guard.site.site_name if (c.guard and c.guard.site) else None,
        "category": c.category,
        "title": c.title,
        "description": c.description,
        "severity": c.severity,
        "status": c.status,
        "action_taken": c.action_taken,
        "incident_date": c.incident_date.isoformat() if c.incident_date else None,
        "reported_by_id": c.reported_by_id,
        "reported_by_name": (c.reported_by.full_name or c.reported_by.email) if c.reported_by else None,
        "resolved_at": c.resolved_at.isoformat() if c.resolved_at else None,
        "created_at": c.created_at.isoformat() if c.created_at else None,
        "updated_at": c.updated_at.isoformat() if c.updated_at else None,
    }


@router.get("/dashboard")
def get_operational_manager_dashboard(
    db: Session = Depends(get_db),
    current_user: User = Depends(require_operations_access)
):
    """
    Company-wide Operational Dashboard for Operational Manager, Admin & HR.
    Strictly operational metrics ONLY — zero payroll, salary, advance, invoice, or expense data.
    """
    today = today_eat()
    now_dt = now_eat()
    soon_cutoff = today + datetime.timedelta(days=30)
    process_expired_shifts_with_grace(db, grace_minutes=10)

    guards = (
        db.query(Guard)
        .options(joinedload(Guard.site), joinedload(Guard.shift), joinedload(Guard.supervisor))
        .order_by(Guard.id.desc())
        .all()
    )
    active_guards = [g for g in guards if g.status == "ACTIVE"]
    inactive_guards = [g for g in guards if g.status == "INACTIVE"]
    suspended_guards = [g for g in guards if g.status == "SUSPENDED"]
    awaiting_deployment = [g for g in active_guards if not g.primary_site_id or not g.shift_id]

    approved_leaves_today = (
        db.query(LeaveRequest)
        .filter(
            LeaveRequest.status == "APPROVED",
            LeaveRequest.start_date <= today,
            LeaveRequest.end_date >= today,
        )
        .all()
    )
    on_leave_guard_ids = {l.guard_id for l in approved_leaves_today}

    pending_leaves = (
        db.query(LeaveRequest)
        .options(joinedload(LeaveRequest.guard))
        .filter(LeaveRequest.status == "PENDING")
        .order_by(LeaveRequest.id.desc())
        .all()
    )

    pending_off_requests = (
        db.query(OffDayRequest)
        .filter(OffDayRequest.status == "PENDING")
        .count()
    )

    off_sched_guard_ids = {
        s[0]
        for s in db.query(GuardOffDaySchedule.guard_id)
        .filter(GuardOffDaySchedule.off_date == today)
        .all()
    }

    today_attendance_rows = (
        db.query(Attendance)
        .options(joinedload(Attendance.guard), joinedload(Attendance.site), joinedload(Attendance.shift))
        .filter(Attendance.shift_date == today)
        .order_by(Attendance.id.desc())
        .all()
    )

    att_by_guard = {}
    for row in today_attendance_rows:
        att_by_guard.setdefault(row.guard_id, row)

    on_duty_now = 0
    present_today = 0
    late_today = 0
    absent_today = 0
    off_marked_today = 0
    for g in active_guards:
        active_open = get_active_open_attendance(db, g.id, as_of=now_dt)
        if active_open and active_open.actual_clock_in and not active_open.actual_clock_out:
            on_duty_now += 1
        rec = att_by_guard.get(g.id)
        if rec:
            st = (rec.status or "").upper()
            if st in ("PRESENT", "OVERTIME"):
                present_today += 1
            elif st == "LATE":
                late_today += 1
                present_today += 1
            elif st == "ABSENT":
                absent_today += 1
            elif st == "OFF":
                off_marked_today += 1

    off_duty_guard_ids = (off_sched_guard_ids | {gid for gid, r in att_by_guard.items() if (r.status or "").upper() == "OFF"}) - on_leave_guard_ids
    guards_off_duty = len(off_duty_guard_ids)

    # Document compliance overview
    active_ids = [g.id for g in active_guards]
    all_docs = (
        db.query(GuardDocument)
        .options(joinedload(GuardDocument.guard).joinedload(Guard.site))
        .filter(GuardDocument.guard_id.in_(active_ids))
        .all()
    ) if active_ids else []
    docs_by_guard = {}
    for d in all_docs:
        docs_by_guard.setdefault(d.guard_id, []).append(d)

    missing_doc_alerts = []
    for g in active_guards:
        present_types = {d.document_type.upper() for d in docs_by_guard.get(g.id, [])}
        missing = [t for t in MANDATORY_DOC_TYPES if t not in present_types]
        if missing:
            missing_doc_alerts.append({
                "guard_id": g.id,
                "employee_number": g.employee_number,
                "full_name": g.full_name,
                "site_name": g.site.site_name if g.site else "Unassigned",
                "missing_count": len(missing),
                "missing_labels": [DOC_TYPE_LABELS.get(t, t) for t in missing],
            })

    expired_docs = [
        {
            "id": d.id,
            "guard_id": d.guard_id,
            "guard_name": d.guard.full_name if d.guard else None,
            "employee_number": d.guard.employee_number if d.guard else None,
            "document_type": d.document_type,
            "title": d.title,
            "expiry_date": d.expiry_date.isoformat(),
        }
        for d in all_docs if d.expiry_date and d.expiry_date < today
    ]
    upcoming_expirations = [
        {
            "id": d.id,
            "guard_id": d.guard_id,
            "guard_name": d.guard.full_name if d.guard else None,
            "employee_number": d.guard.employee_number if d.guard else None,
            "document_type": d.document_type,
            "title": d.title,
            "expiry_date": d.expiry_date.isoformat(),
            "days_remaining": (d.expiry_date - today).days,
        }
        for d in all_docs if d.expiry_date and today <= d.expiry_date <= soon_cutoff
    ]

    # Site shift coverage (non-financial)
    sites = db.query(Site).options(joinedload(Site.supervisor)).order_by(Site.site_name.asc()).all()
    site_coverage = []
    understaffed_sites = 0
    total_required_posts = 0
    total_deployed_active = 0
    for s in sites:
        assigned = [g for g in active_guards if g.primary_site_id == s.id]
        on_duty_site = sum(1 for g in assigned if get_active_open_attendance(db, g.id, as_of=now_dt) is not None)
        required = max(1, len(assigned))
        total_required_posts += required
        total_deployed_active += len(assigned)
        is_gap = len(assigned) == 0 or (len(assigned) > 0 and on_duty_site == 0 and len(today_attendance_rows) > 0)
        if len(assigned) == 0:
            understaffed_sites += 1
        site_coverage.append({
            "site_id": s.id,
            "site_name": s.site_name,
            "location": s.location,
            "supervisor_name": (s.supervisor.full_name or s.supervisor.email) if s.supervisor else "Unassigned",
            "assigned_guards": len(assigned),
            "on_duty_now": on_duty_site,
            "coverage_status": "UNSTAFFED" if len(assigned) == 0 else ("ACTIVE" if on_duty_site > 0 else "SCHEDULED"),
        })

    open_incidents = db.query(Incident).filter(Incident.status == "OPEN").count()
    open_welfare = db.query(GuardWelfareCase).filter(GuardWelfareCase.status.in_(["OPEN", "UNDER_REVIEW"])).count()
    lateness_summary = analyze_habitual_lateness(db, include_watchlist=False)
    late_offenders = lateness_summary.get("offenders") or []
    if late_offenders:
        win = lateness_summary["window"]
        report_habitual_lateness_to_admin(
            db,
            late_offenders,
            lookback_days=win["lookback_days"],
            min_late_minutes=win["min_late_minutes"],
            min_late_days=win["min_late_days"],
            force_report=False,
        )

    return {
        "as_of_date": today.isoformat(),
        "kpis": {
            "total_guards": len(guards),
            "active_guards": len(active_guards),
            "inactive_guards": len(inactive_guards),
            "suspended_guards": len(suspended_guards),
            "reliever_guards": sum(1 for g in active_guards if g.is_reliever),
            "super_guards": sum(1 for g in active_guards if g.is_super_guard),
            "guards_on_duty": on_duty_now,
            "guards_off_duty": guards_off_duty,
            "guards_on_leave": len(on_leave_guard_ids),
            "pending_leave_requests": len(pending_leaves),
            "pending_off_day_requests": pending_off_requests,
            "today_present": present_today,
            "today_late": late_today,
            "today_absent": absent_today,
            "guards_missing_documents": len(missing_doc_alerts),
            "expired_documents": len(expired_docs),
            "upcoming_document_expirations": len(upcoming_expirations),
            "total_sites": len(sites),
            "understaffed_sites": understaffed_sites,
            "total_deployed_guards": total_deployed_active,
            "guards_awaiting_deployment": len(awaiting_deployment),
            "open_incidents": open_incidents,
            "open_welfare_cases": open_welfare,
            "habitual_late_offenders": len(late_offenders),
        },
        "habitual_lateness_preview": late_offenders[:10],
        "awaiting_deployment_guards": [
            {
                "guard_id": g.id,
                "employee_number": g.employee_number,
                "full_name": g.full_name,
                "phone": g.phone,
                "has_site": bool(g.primary_site_id),
                "has_shift": bool(g.shift_id),
                "site_name": g.site.site_name if g.site else None,
            }
            for g in awaiting_deployment[:25]
        ],
        "site_coverage": site_coverage,
        "document_alerts": {
            "missing": missing_doc_alerts[:25],
            "expired": expired_docs[:25],
            "upcoming": upcoming_expirations[:25],
        },
        "pending_leave_preview": [
            {
                "id": l.id,
                "guard_id": l.guard_id,
                "guard_name": l.guard.full_name if l.guard else f"Guard #{l.guard_id}",
                "leave_type": l.leave_type,
                "start_date": l.start_date.isoformat(),
                "end_date": l.end_date.isoformat(),
                "reason": l.reason,
            }
            for l in pending_leaves[:15]
        ],
        "irregularities_today": [
            {
                "attendance_id": r.id,
                "guard_id": r.guard_id,
                "guard_name": r.guard.full_name if r.guard else f"Guard #{r.guard_id}",
                "site_name": r.site.site_name if r.site else "—",
                "status": r.status,
                "notes": r.notes,
            }
            for r in today_attendance_rows
            if (r.status or "").upper() in ("LATE", "ABSENT")
        ][:20],
    }


@router.get("/welfare")
def list_welfare_cases(
    guard_id: Optional[int] = Query(None),
    category: Optional[str] = Query(None),
    status_filter: Optional[str] = Query(None, alias="status"),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_supervisor)
):
    """List guard welfare, complaint, disciplinary, commendation, and training notes."""
    q = db.query(GuardWelfareCase).options(
        joinedload(GuardWelfareCase.guard).joinedload(Guard.site),
        joinedload(GuardWelfareCase.reported_by),
    )
    if is_supervisor_role(current_user.role):
        sup_ids = _sup_guard_ids(db, current_user.id)
        if not sup_ids:
            return []
        q = q.filter(GuardWelfareCase.guard_id.in_(sup_ids))
    if guard_id is not None:
        q = q.filter(GuardWelfareCase.guard_id == guard_id)
    if category:
        q = q.filter(GuardWelfareCase.category == category.strip().upper())
    if status_filter:
        q = q.filter(GuardWelfareCase.status == status_filter.strip().upper())

    return [_serialize_welfare(c) for c in q.order_by(GuardWelfareCase.id.desc()).all()]


@router.post("/welfare", status_code=status.HTTP_201_CREATED)
def create_welfare_case(
    payload: WelfareCaseCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_supervisor)
):
    """Create a non-financial guard welfare, complaint, disciplinary, or commendation record."""
    guard = db.query(Guard).options(joinedload(Guard.site)).filter(Guard.id == payload.guard_id).first()
    if not guard:
        raise HTTPException(status_code=404, detail="Guard not found")
    if is_supervisor_role(current_user.role) and payload.guard_id not in _sup_guard_ids(db, current_user.id):
        raise HTTPException(status_code=403, detail="Unauthorized to log cases for unassigned guards.")

    cat = payload.category.strip().upper()
    if cat not in VALID_CASE_CATEGORIES:
        raise HTTPException(status_code=400, detail=f"Invalid category '{cat}'. Must be one of {', '.join(sorted(VALID_CASE_CATEGORIES))}.")
    sev = payload.severity.strip().upper()
    if sev not in VALID_CASE_SEVERITIES:
        sev = "MEDIUM"

    case = GuardWelfareCase(
        guard_id=payload.guard_id,
        category=cat,
        title=payload.title.strip(),
        description=payload.description.strip(),
        severity=sev,
        status="OPEN",
        action_taken=payload.action_taken.strip() if payload.action_taken else None,
        incident_date=_parse_date_opt(payload.incident_date),
        reported_by_id=current_user.id,
    )
    db.add(case)
    db.flush()

    db.add(AuditLog(
        user_id=current_user.id,
        user_name=current_user.email,
        role=current_user.role,
        action="CREATE_WELFARE_CASE",
        target_entity="GuardWelfareCase",
        target_id=str(case.id),
        new_values=f"[{cat}] {case.title} for Guard #{guard.id} ({guard.full_name})",
        reason=case.description[:250],
    ))
    db.commit()
    case = (
        db.query(GuardWelfareCase)
        .options(joinedload(GuardWelfareCase.guard).joinedload(Guard.site), joinedload(GuardWelfareCase.reported_by))
        .filter(GuardWelfareCase.id == case.id)
        .first()
    )
    return _serialize_welfare(case)


@router.put("/welfare/{case_id}")
@router.patch("/welfare/{case_id}")
def update_welfare_case(
    case_id: int,
    payload: WelfareCaseUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_supervisor)
):
    """Update guard welfare/disciplinary case status or action taken."""
    case = db.query(GuardWelfareCase).filter(GuardWelfareCase.id == case_id).first()
    if not case:
        raise HTTPException(status_code=404, detail="Welfare/disciplinary case not found.")
    if is_supervisor_role(current_user.role) and case.guard_id not in _sup_guard_ids(db, current_user.id):
        raise HTTPException(status_code=403, detail="Unauthorized to update cases for unassigned guards.")

    if payload.category and payload.category.strip().upper() in VALID_CASE_CATEGORIES:
        case.category = payload.category.strip().upper()
    if payload.title and payload.title.strip():
        case.title = payload.title.strip()
    if payload.description and payload.description.strip():
        case.description = payload.description.strip()
    if payload.severity and payload.severity.strip().upper() in VALID_CASE_SEVERITIES:
        case.severity = payload.severity.strip().upper()
    if payload.action_taken is not None:
        case.action_taken = payload.action_taken.strip() or None
    if payload.status:
        st = payload.status.strip().upper()
        if st not in VALID_CASE_STATUSES:
            raise HTTPException(status_code=400, detail=f"Invalid status '{st}'.")
        case.status = st
        if st in ("RESOLVED", "CLOSED"):
            case.resolved_at = datetime.datetime.now()

    case.updated_at = datetime.datetime.now()
    db.add(AuditLog(
        user_id=current_user.id,
        user_name=current_user.email,
        role=current_user.role,
        action="UPDATE_WELFARE_CASE",
        target_entity="GuardWelfareCase",
        target_id=str(case.id),
        new_values=f"Status={case.status}, Title={case.title}",
        reason=case.action_taken or "Operational case update",
    ))
    db.commit()
    case = (
        db.query(GuardWelfareCase)
        .options(joinedload(GuardWelfareCase.guard).joinedload(Guard.site), joinedload(GuardWelfareCase.reported_by))
        .filter(GuardWelfareCase.id == case.id)
        .first()
    )
    return _serialize_welfare(case)


@router.get("/training")
def list_training_records(
    guard_id: Optional[int] = Query(None),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_supervisor)
):
    """List guard training and certification records."""
    q = db.query(TrainingRecord).options(joinedload(TrainingRecord.guard))
    if is_supervisor_role(current_user.role):
        sup_ids = _sup_guard_ids(db, current_user.id)
        if not sup_ids:
            return []
        q = q.filter(TrainingRecord.guard_id.in_(sup_ids))
    if guard_id is not None:
        q = q.filter(TrainingRecord.guard_id == guard_id)
    rows = q.order_by(TrainingRecord.id.desc()).all()
    return [
        {
            "id": r.id,
            "guard_id": r.guard_id,
            "guard_name": r.guard.full_name if r.guard else None,
            "employee_number": r.guard.employee_number if r.guard else None,
            "course_name": r.course_name,
            "completion_date": r.completion_date.isoformat() if r.completion_date else None,
            "expiry_date": r.expiry_date.isoformat() if r.expiry_date else None,
            "status": r.status,
            "created_at": r.created_at.isoformat() if r.created_at else None,
        }
        for r in rows
    ]


@router.post("/training", status_code=status.HTTP_201_CREATED)
def create_training_record(
    payload: TrainingRecordCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_operations_access)
):
    """Add a guard training/certification record (Admin, HR, or Operational Manager)."""
    guard = db.query(Guard).filter(Guard.id == payload.guard_id).first()
    if not guard:
        raise HTTPException(status_code=404, detail="Guard not found")

    comp_date = _parse_date_opt(payload.completion_date)
    exp_date = _parse_date_opt(payload.expiry_date)
    if not comp_date:
        raise HTTPException(status_code=400, detail="Valid completion_date is required.")

    rec = TrainingRecord(
        guard_id=payload.guard_id,
        course_name=payload.course_name.strip(),
        completion_date=comp_date,
        expiry_date=exp_date,
        status=payload.status.strip().upper(),
    )
    db.add(rec)
    db.flush()
    db.add(AuditLog(
        user_id=current_user.id,
        user_name=current_user.email,
        role=current_user.role,
        action="CREATE_TRAINING_RECORD",
        target_entity="TrainingRecord",
        target_id=str(rec.id),
        new_values=f"Training '{rec.course_name}' for Guard #{guard.id} ({guard.full_name})",
        reason="Guard certification & training tracking",
    ))
    db.commit()
    return {
        "id": rec.id,
        "guard_id": rec.guard_id,
        "guard_name": guard.full_name,
        "employee_number": guard.employee_number,
        "course_name": rec.course_name,
        "completion_date": rec.completion_date.isoformat(),
        "expiry_date": rec.expiry_date.isoformat() if rec.expiry_date else None,
        "status": rec.status,
    }


@router.get("/habitual-lateness")
def get_habitual_lateness_report(
    lookback_days: Optional[int] = Query(None, ge=7, le=365),
    min_late_minutes: Optional[int] = Query(None, ge=5, le=480),
    min_late_days: Optional[int] = Query(None, ge=2, le=30),
    site_id: Optional[int] = Query(None),
    search: Optional[str] = Query(None),
    include_watchlist: bool = Query(True),
    auto_report: bool = Query(True),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_operations_access)
):
    """
    Identify guards repeatedly clocking in late (Admin, HR, and Operational Manager only)
    and automatically alert System Admin when a guard crosses the habitual lateness threshold.
    """
    result = analyze_habitual_lateness(
        db,
        lookback_days=lookback_days,
        min_late_minutes=min_late_minutes,
        min_late_days=min_late_days,
        site_id=site_id,
        search=search,
        include_watchlist=include_watchlist,
    )
    if auto_report and result["offenders"]:
        win = result["window"]
        newly_reported = report_habitual_lateness_to_admin(
            db,
            result["offenders"],
            lookback_days=win["lookback_days"],
            min_late_minutes=win["min_late_minutes"],
            min_late_days=win["min_late_days"],
            force_report=False,
        )
        if newly_reported:
            result = analyze_habitual_lateness(
                db,
                lookback_days=lookback_days,
                min_late_minutes=min_late_minutes,
                min_late_days=min_late_days,
                site_id=site_id,
                search=search,
                include_watchlist=include_watchlist,
            )
    result["saved_settings"] = get_habitual_lateness_settings(db)
    return result


@router.post("/habitual-lateness/settings")
def update_habitual_lateness_rules(
    payload: HabitualLatenessSettingsUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_operations_access)
):
    """Save default habitual lateness thresholds and trigger a fresh System Admin evaluation."""
    updated_by = current_user.full_name or current_user.email
    saved = save_habitual_lateness_settings(
        db,
        min_late_minutes=payload.min_late_minutes,
        min_late_days=payload.min_late_days,
        lookback_days=payload.lookback_days,
        updated_by=updated_by,
    )
    db.add(AuditLog(
        user_id=current_user.id,
        user_name=current_user.email,
        role=current_user.role,
        action="UPDATE_HABITUAL_LATENESS_RULES",
        target_entity="Setting",
        target_id="habitual_lateness",
        new_values=f">={saved['min_late_minutes']}m on >={saved['min_late_days']}d in {saved['lookback_days']}d",
        reason="Updated habitual lateness monitoring thresholds",
    ))
    db.commit()

    scan = analyze_habitual_lateness(db, include_watchlist=False)
    if scan["offenders"]:
        report_habitual_lateness_to_admin(
            db,
            scan["offenders"],
            lookback_days=saved["lookback_days"],
            min_late_minutes=saved["min_late_minutes"],
            min_late_days=saved["min_late_days"],
            force_report=False,
        )
    return {
        "status": "updated",
        "saved_settings": saved,
        "chronic_offenders_count": len(scan["offenders"]),
    }


@router.post("/habitual-lateness/{guard_id}/report-admin")
def escalate_habitual_lateness_to_admin(
    guard_id: int,
    payload: Optional[HabitualLatenessEscalateRequest] = None,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_operations_access)
):
    """
    Explicitly report/escalate a latecoming guard to System Admin with an operational note
    and optionally open a Disciplinary Warning case.
    """
    guard = db.query(Guard).filter(Guard.id == guard_id).first()
    if not guard:
        raise HTTPException(status_code=404, detail="Guard not found")

    req = payload or HabitualLatenessEscalateRequest()
    analysis = analyze_habitual_lateness(
        db,
        lookback_days=req.lookback_days,
        min_late_minutes=req.min_late_minutes,
        min_late_days=req.min_late_days,
        guard_id=guard_id,
        include_watchlist=True,
    )
    candidates = analysis["offenders"] or analysis["watchlist"]
    if not candidates:
        raise HTTPException(
            status_code=400,
            detail="No late clock-in records matching the configured threshold were found for this guard in the selected window.",
        )

    win = analysis["window"]
    reports = report_habitual_lateness_to_admin(
        db,
        candidates,
        lookback_days=win["lookback_days"],
        min_late_minutes=win["min_late_minutes"],
        min_late_days=win["min_late_days"],
        force_report=True,
        custom_note=req.escalation_note,
        reported_by_user=current_user,
        create_disciplinary_case=req.create_disciplinary_case,
    )
    return {
        "status": "reported",
        "guard_id": guard_id,
        "guard_name": guard.full_name,
        "report": reports[0] if reports else None,
        "disciplinary_case_requested": req.create_disciplinary_case,
    }
