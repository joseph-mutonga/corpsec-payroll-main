from datetime import datetime, date
from typing import List, Optional
from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy.orm import Session

from application.backend.app.api.deps import get_db, require_admin, require_admin_or_supervisor, require_operations_access, get_current_user
from pydantic import BaseModel
from application.backend.app.models.off_day import OffDayAllowance, OffDayRequest, RelieverAssignment, GuardOffDaySchedule
from application.backend.app.models.attendance import Attendance
from application.backend.app.models.guard import Guard
from application.backend.app.models.site import Site
from application.backend.app.models.shift import Shift
from application.backend.app.models.payroll import PayrollPeriod
from application.backend.app.models.user import User
from application.backend.app.models.audit import AuditLog
from application.backend.app.schemas.off_day import (
    OffDayAllowanceCreate, OffDayAllowanceResponse,
    OffDayRequestCreate, OffDayRequestResponse,
    OffDayRequestApprovePayload, OffDayRequestRejectPayload,
    RelieverAssignmentResponse,
    GuardOffDayScheduleCreate, GuardOffDayScheduleResponse
)

router = APIRouter(prefix="/off-days", tags=["Off Days & Relievers"])


@router.post("/allowances", response_model=OffDayAllowanceResponse, status_code=status.HTTP_201_CREATED)
def set_off_day_allowance(
    payload: OffDayAllowanceCreate,
    db: Session = Depends(get_db),
    admin: User = Depends(require_operations_access)
):
    """Admin, HR, or Operational Manager sets a guard's off-day allowance for a specific month/year."""
    guard = db.query(Guard).filter(Guard.id == payload.guard_id).first()
    if not guard:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Guard not found")

    # Check if period is confirmed/closed
    period = db.query(PayrollPeriod).filter(
        PayrollPeriod.year == payload.year,
        PayrollPeriod.month == payload.month
    ).first()
    if period and period.status in ["CONFIRMED", "CLOSED"]:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Cannot change off-day allowance for locked period ({period.status})"
        )

    allowance = db.query(OffDayAllowance).filter(
        OffDayAllowance.guard_id == payload.guard_id,
        OffDayAllowance.year == payload.year,
        OffDayAllowance.month == payload.month
    ).first()

    if allowance:
        allowance.days_allowed = payload.days_allowed
        allowance.set_by_user_id = admin.id
        allowance.updated_at = datetime.now()
    else:
        allowance = OffDayAllowance(
            guard_id=payload.guard_id,
            year=payload.year,
            month=payload.month,
            days_allowed=payload.days_allowed,
            set_by_user_id=admin.id
        )
        db.add(allowance)

    audit = AuditLog(
        user_id=admin.id,
        user_name=admin.email,
        role=admin.role,
        action="SET_OFF_DAY_ALLOWANCE",
        target_entity="OffDayAllowance",
        target_id=str(guard.id),
        new_values=f"Set {payload.days_allowed} off days allowed for {guard.full_name} ({payload.year}-{payload.month:02d})"
    )
    db.add(audit)
    db.commit()
    db.refresh(allowance)
    return allowance


@router.get("/allowances", response_model=List[OffDayAllowanceResponse])
def list_off_day_allowances(
    guard_id: Optional[int] = Query(None),
    year: Optional[int] = Query(None),
    month: Optional[int] = Query(None),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user)
):
    """Fetch off-day allowances."""
    query = db.query(OffDayAllowance)
    if current_user.role == "GUARD":
        if not current_user.guard_id:
            return []
        query = query.filter(OffDayAllowance.guard_id == current_user.guard_id)
    elif guard_id:
        query = query.filter(OffDayAllowance.guard_id == guard_id)
    if year:
        query = query.filter(OffDayAllowance.year == year)
    if month:
        query = query.filter(OffDayAllowance.month == month)
    return query.all()


@router.post("/requests", response_model=OffDayRequestResponse, status_code=status.HTTP_201_CREATED)
def submit_off_day_request(
    payload: OffDayRequestCreate,
    guard_id: Optional[int] = Query(None),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user)
):
    """Guard (or Admin on guard's behalf) submits an off-day request."""
    target_guard_id = guard_id
    if current_user.role == "GUARD":
        if not current_user.guard_id:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Guard profile not linked to user account")
        target_guard_id = current_user.guard_id
    elif not target_guard_id:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="guard_id is required for Admin request submission")

    guard = db.query(Guard).filter(Guard.id == target_guard_id).first()
    if not guard:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Guard not found")

    if payload.end_date < payload.start_date:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="end_date cannot be earlier than start_date")

    days_requested = (payload.end_date - payload.start_date).days + 1
    req_year = payload.start_date.year
    req_month = payload.start_date.month

    # Check locked payroll period
    period = db.query(PayrollPeriod).filter(
        PayrollPeriod.year == req_year,
        PayrollPeriod.month == req_month
    ).first()
    if period and period.status in ["CONFIRMED", "CLOSED"]:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Cannot submit off-day request for locked period ({period.status})"
        )

    # Check monthly allowance for this guard
    allowance = db.query(OffDayAllowance).filter(
        OffDayAllowance.guard_id == target_guard_id,
        OffDayAllowance.year == req_year,
        OffDayAllowance.month == req_month
    ).first()

    # Default statutory off-day allowance is 4 days per calendar month
    allowed_count = allowance.days_allowed if allowance else 4

    # Calculate already used/pending off days for this month
    existing_requests = db.query(OffDayRequest).filter(
        OffDayRequest.guard_id == target_guard_id,
        OffDayRequest.status.in_(["PENDING_REVIEW", "APPROVED"])
    ).all()

    used_days = 0
    for r in existing_requests:
        if r.start_date.year == req_year and r.start_date.month == req_month:
            used_days += r.days_count

    remaining = max(0, allowed_count - used_days)

    if days_requested > remaining:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Off-day request ({days_requested} days) exceeds remaining allowance ({remaining} of {allowed_count} days allowed for {payload.start_date.strftime('%B %Y')})"
        )

    req = OffDayRequest(
        guard_id=target_guard_id,
        start_date=payload.start_date,
        end_date=payload.end_date,
        days_count=days_requested,
        status="PENDING_REVIEW"
    )
    db.add(req)
    db.commit()
    db.refresh(req)

    return _build_off_day_request_response(db, req)


@router.get("/requests", response_model=List[OffDayRequestResponse])
def list_off_day_requests(
    guard_id: Optional[int] = Query(None),
    status: Optional[str] = Query(None),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user)
):
    """List off-day requests."""
    query = db.query(OffDayRequest)
    if current_user.role == "GUARD":
        query = query.filter(OffDayRequest.guard_id == current_user.guard_id)
    elif current_user.role == "SUPERVISOR":
        assigned_guard_ids = db.query(Guard.id).filter(Guard.supervisor_id == current_user.id).subquery()
        query = query.filter(OffDayRequest.guard_id.in_(assigned_guard_ids))
    elif guard_id:
        query = query.filter(OffDayRequest.guard_id == guard_id)

    if status:
        query = query.filter(OffDayRequest.status == status)

    requests = query.order_by(OffDayRequest.id.desc()).all()
    return [_build_off_day_request_response(db, r) for r in requests]


@router.post("/requests/{request_id}/approve", response_model=OffDayRequestResponse)
def approve_off_day_request(
    request_id: int,
    payload: OffDayRequestApprovePayload,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin_or_supervisor)
):
    """
    Approve an off-day request.
    REQUIRES a non-empty list of reliever assignments covering all dates of the request!
    """
    req = db.query(OffDayRequest).filter(OffDayRequest.id == request_id).first()
    if not req:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Off-day request not found")

    guard = db.query(Guard).filter(Guard.id == req.guard_id).first()
    if admin.role == "SUPERVISOR" and guard and guard.supervisor_id != admin.id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Access denied: This guard is not assigned to you."
        )

    if req.status != "PENDING_REVIEW":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"Request is already {req.status}")

    # Check locked period
    period = db.query(PayrollPeriod).filter(
        PayrollPeriod.year == req.start_date.year,
        PayrollPeriod.month == req.start_date.month
    ).first()
    if period and period.status in ["CONFIRMED", "CLOSED"]:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Cannot approve off-day request for locked period ({period.status})"
        )

    # Validate reliever coverage
    if not payload.reliever_assignments:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Off-day approval blocked: A reliever assignment is strictly required to cover the off period"
        )

    # Verify all dates in off request have a reliever assignment
    req_dates = set()
    curr = req.start_date
    while curr <= req.end_date:
        req_dates.add(curr)
        curr = date.fromordinal(curr.toordinal() + 1)

    assigned_dates = {item.shift_date for item in payload.reliever_assignments}
    missing_dates = req_dates - assigned_dates
    if missing_dates:
        missing_str = ", ".join(d.strftime("%Y-%m-%d") for d in sorted(missing_dates))
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Off-day approval blocked: Missing reliever assignment for dates: {missing_str}"
        )

    # Create reliever assignment records
    reliever_records = []
    for item in payload.reliever_assignments:
        reliever_guard = db.query(Guard).filter(Guard.id == item.reliever_guard_id).first()
        if not reliever_guard:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"Reliever Guard #{item.reliever_guard_id} not found")

        r_asgn = RelieverAssignment(
            off_day_request_id=req.id,
            reliever_guard_id=item.reliever_guard_id,
            covering_for_guard_id=req.guard_id,
            site_id=item.site_id,
            shift_id=item.shift_id,
            shift_date=item.shift_date
        )
        reliever_records.append(r_asgn)

    db.add_all(reliever_records)
    req.status = "APPROVED"
    req.reviewed_by_user_id = admin.id
    req.reviewed_at = datetime.now()

    audit = AuditLog(
        user_id=admin.id,
        user_name=admin.email,
        role=admin.role,
        action="APPROVE_OFF_DAY_REQUEST",
        target_entity="OffDayRequest",
        target_id=str(req.id),
        new_values=f"Approved off-day request #{req.id} for Guard #{req.guard_id} with {len(reliever_records)} reliever assignments"
    )
    db.add(audit)
    db.commit()
    db.refresh(req)

    return _build_off_day_request_response(db, req)


@router.post("/requests/{request_id}/reject", response_model=OffDayRequestResponse)
def reject_off_day_request(
    request_id: int,
    payload: OffDayRequestRejectPayload,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin_or_supervisor)
):
    """Reject an off-day request."""
    req = db.query(OffDayRequest).filter(OffDayRequest.id == request_id).first()
    if not req:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Off-day request not found")

    guard = db.query(Guard).filter(Guard.id == req.guard_id).first()
    if admin.role == "SUPERVISOR" and guard and guard.supervisor_id != admin.id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Access denied: This guard is not assigned to you."
        )

    if req.status != "PENDING_REVIEW":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"Request is already {req.status}")

    # Check locked period
    period = db.query(PayrollPeriod).filter(
        PayrollPeriod.year == req.start_date.year,
        PayrollPeriod.month == req.start_date.month
    ).first()
    if period and period.status in ["CONFIRMED", "CLOSED"]:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Cannot reject off-day request for locked period ({period.status})"
        )

    req.status = "REJECTED"
    req.rejection_reason = payload.reason
    req.reviewed_by_user_id = admin.id
    req.reviewed_at = datetime.now()

    audit = AuditLog(
        user_id=admin.id,
        user_name=admin.email,
        role=admin.role,
        action="REJECT_OFF_DAY_REQUEST",
        target_entity="OffDayRequest",
        target_id=str(req.id),
        reason=payload.reason
    )
    db.add(audit)
    db.commit()
    db.refresh(req)

    return _build_off_day_request_response(db, req)


@router.get("/relievers/available")
def get_available_relievers(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user)
):
    """Fetch eligible relievers (guards marked as relievers or active guards with no primary site)."""
    relievers = db.query(Guard).filter(
        Guard.status == "ACTIVE",
        (Guard.is_reliever == True) | (Guard.primary_site_id.is_(None))
    ).order_by(Guard.full_name.asc()).all()
    
    if not relievers:
        # Fallback: all active guards can act as relievers if needed
        relievers = db.query(Guard).filter(Guard.status == "ACTIVE").order_by(Guard.full_name.asc()).all()

    return [
        {
            "id": g.id,
            "employee_number": g.employee_number,
            "full_name": g.full_name,
            "is_reliever": g.is_reliever,
            "primary_site_id": g.primary_site_id
        }
        for g in relievers
    ]


def _build_off_day_request_response(db: Session, req: OffDayRequest) -> OffDayRequestResponse:
    guard = db.query(Guard).filter(Guard.id == req.guard_id).first()
    asgns = db.query(RelieverAssignment).filter(RelieverAssignment.off_day_request_id == req.id).all()

    reliever_list = []
    for a in asgns:
        r_guard = db.query(Guard).filter(Guard.id == a.reliever_guard_id).first()
        c_guard = db.query(Guard).filter(Guard.id == a.covering_for_guard_id).first()
        site = db.query(Site).filter(Site.id == a.site_id).first()
        shift = db.query(Shift).filter(Shift.id == a.shift_id).first()

        reliever_list.append(RelieverAssignmentResponse(
            id=a.id,
            off_day_request_id=a.off_day_request_id,
            reliever_guard_id=a.reliever_guard_id,
            reliever_guard_name=r_guard.full_name if r_guard else f"Guard #{a.reliever_guard_id}",
            covering_for_guard_id=a.covering_for_guard_id,
            covering_for_guard_name=c_guard.full_name if c_guard else f"Guard #{a.covering_for_guard_id}",
            site_id=a.site_id,
            site_name=site.site_name if site else f"Site #{a.site_id}",
            shift_id=a.shift_id,
            shift_name=shift.name if shift else f"Shift #{a.shift_id}",
            shift_date=a.shift_date
        ))

    return OffDayRequestResponse(
        id=req.id,
        guard_id=req.guard_id,
        guard_name=guard.full_name if guard else f"Guard #{req.guard_id}",
        start_date=req.start_date,
        end_date=req.end_date,
        days_count=req.days_count,
        status=req.status,
        rejection_reason=req.rejection_reason,
        requested_at=req.requested_at,
        reviewed_at=req.reviewed_at,
        reliever_assignments=reliever_list
    )


# ── Guard Off-Days Schedule Aliases ───────────────────────────────────────────

@router.get("/guards/{guard_id}/schedule", response_model=GuardOffDayScheduleResponse)
def get_guard_off_days_schedule_alias(
    guard_id: int,
    year: Optional[int] = Query(None),
    month: Optional[int] = Query(None),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user)
):
    from application.backend.app.api.v1.supervisor import get_guard_off_days_schedule
    return get_guard_off_days_schedule(guard_id=guard_id, year=year, month=month, db=db, current_user=current_user)


@router.post("/guards/{guard_id}/schedule", response_model=GuardOffDayScheduleResponse)
def set_guard_off_days_schedule_alias(
    guard_id: int,
    payload: GuardOffDayScheduleCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_supervisor)
):
    from application.backend.app.api.v1.supervisor import set_guard_off_days_schedule
    return set_guard_off_days_schedule(guard_id=guard_id, payload=payload, db=db, current_user=current_user)


class OffDayCancelPayload(BaseModel):
    reason: Optional[str] = None


@router.post("/requests/{request_id}/cancel", response_model=OffDayRequestResponse)
def cancel_off_day_request(
    request_id: int,
    payload: Optional[OffDayCancelPayload] = None,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin_or_supervisor),
):
    """Cancel an approved or pending off-day request and remove reliever/synthetic blocks so the guard can clock in."""
    req = db.query(OffDayRequest).filter(OffDayRequest.id == request_id).first()
    if not req:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Off-day request not found")

    guard = db.query(Guard).filter(Guard.id == req.guard_id).first()
    if (admin.role or "").strip().upper() == "SUPERVISOR" and guard and guard.supervisor_id != admin.id:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Access denied: This guard is not assigned to you.")

    if req.status == "CANCELLED":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Off-day request is already cancelled")
    if req.status not in ("APPROVED", "PENDING_REVIEW"):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"Cannot cancel off-day request with status {req.status}")

    cancel_reason = (payload.reason if payload and payload.reason else "").strip() or "Off-day cancelled by management — guard recalled to duty."
    prev_status = req.status
    req.status = "CANCELLED"
    req.rejection_reason = cancel_reason
    req.reviewed_by_user_id = admin.id
    req.reviewed_at = datetime.now()

    db.query(RelieverAssignment).filter(RelieverAssignment.off_day_request_id == req.id).delete(synchronize_session=False)
    db.query(Attendance).filter(
        Attendance.guard_id == req.guard_id,
        Attendance.shift_date >= req.start_date,
        Attendance.shift_date <= req.end_date,
        Attendance.status == "OFF",
        Attendance.actual_clock_in.is_(None),
    ).delete(synchronize_session=False)

    db.add(AuditLog(
        user_id=admin.id,
        user_name=admin.email,
        role=admin.role,
        action="CANCEL_OFF_DAY_REQUEST",
        target_entity="OffDayRequest",
        target_id=str(req.id),
        old_values=f"Status: {prev_status} ({req.start_date} to {req.end_date})",
        new_values="Status: CANCELLED (Guard clock-in restored)",
        reason=cancel_reason,
    ))
    db.commit()
    db.refresh(req)
    return _build_off_day_request_response(db, req)


@router.get("/schedules")
def list_scheduled_off_days(
    guard_id: Optional[int] = Query(None),
    year: Optional[int] = Query(None),
    month: Optional[int] = Query(None),
    from_date: Optional[date] = Query(None),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_supervisor),
):
    """List supervisor-scheduled rest days so Admin/HR/OpMgr/Supervisor can inspect or cancel any off date."""
    query = db.query(GuardOffDaySchedule)
    if (current_user.role or "").strip().upper() == "SUPERVISOR":
        sup_guard_ids = [g[0] for g in db.query(Guard.id).filter(Guard.supervisor_id == current_user.id).all()]
        if not sup_guard_ids:
            return []
        query = query.filter(GuardOffDaySchedule.guard_id.in_(sup_guard_ids))
    if guard_id is not None:
        query = query.filter(GuardOffDaySchedule.guard_id == guard_id)
    if year is not None:
        query = query.filter(GuardOffDaySchedule.year == year)
    if month is not None:
        query = query.filter(GuardOffDaySchedule.month == month)
    if from_date is not None:
        query = query.filter(GuardOffDaySchedule.off_date >= from_date)

    rows = query.order_by(GuardOffDaySchedule.off_date.desc(), GuardOffDaySchedule.id.desc()).all()
    results = []
    for s in rows:
        g = db.query(Guard).filter(Guard.id == s.guard_id).first()
        site = db.query(Site).filter(Site.id == g.primary_site_id).first() if (g and g.primary_site_id) else None
        sup = db.query(User).filter(User.id == s.supervisor_id).first() if s.supervisor_id else None
        results.append({
            "id": s.id,
            "guard_id": s.guard_id,
            "guard_name": g.full_name if g else f"Guard #{s.guard_id}",
            "guard_employee_number": g.employee_number if g else "CS-00000",
            "site_name": site.site_name if site else "Unassigned Site",
            "off_date": s.off_date.isoformat(),
            "year": s.year,
            "month": s.month,
            "supervisor_name": (sup.full_name or sup.email) if sup else "Supervisor",
            "notes": s.notes or "Scheduled monthly rest day",
        })
    return results


@router.delete("/schedules/{schedule_id}")
@router.post("/schedules/{schedule_id}/cancel")
def cancel_scheduled_off_day(
    schedule_id: int,
    payload: Optional[OffDayCancelPayload] = None,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_supervisor),
):
    """Cancel a specific scheduled off-day date so the guard can clock in for duty."""
    sched = db.query(GuardOffDaySchedule).filter(GuardOffDaySchedule.id == schedule_id).first()
    if not sched:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Scheduled off-day not found")

    guard = db.query(Guard).filter(Guard.id == sched.guard_id).first()
    if (current_user.role or "").strip().upper() == "SUPERVISOR" and guard and guard.supervisor_id != current_user.id:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Access denied: This guard is not assigned to you.")

    off_d = sched.off_date
    g_id = sched.guard_id
    cancel_reason = (payload.reason if payload and payload.reason else "").strip() or "Scheduled off-day cancelled by management — guard recalled to duty."

    db.delete(sched)
    db.query(Attendance).filter(
        Attendance.guard_id == g_id,
        Attendance.shift_date == off_d,
        Attendance.status == "OFF",
        Attendance.actual_clock_in.is_(None),
    ).delete(synchronize_session=False)

    db.add(AuditLog(
        user_id=current_user.id,
        user_name=current_user.email,
        role=current_user.role,
        action="CANCEL_SCHEDULED_OFF_DAY",
        target_entity="GuardOffDaySchedule",
        target_id=str(schedule_id),
        old_values=f"Guard #{g_id} off-date {off_d}",
        new_values="Cancelled (Guard clock-in restored)",
        reason=cancel_reason,
    ))
    db.commit()
    return {
        "success": True,
        "id": schedule_id,
        "guard_id": g_id,
        "cancelled_date": off_d.isoformat(),
        "message": f"Cancelled scheduled off-day ({off_d.isoformat()}) for {guard.full_name if guard else f'Guard #{g_id}'}. Guard can now clock in.",
    }

