import calendar
from datetime import datetime, date, timedelta
from typing import List, Optional, Dict, Any, Tuple
from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.orm import Session, joinedload

from application.backend.app.api.deps import (
    get_db, require_admin, require_guard, get_current_user,
    require_admin_or_supervisor
)
from application.backend.app.core.timezone import now_eat, today_eat, to_eat_naive
from application.backend.app.models.attendance import Attendance
from application.backend.app.models.guard import Guard
from application.backend.app.models.guard_location import GuardLocationLog
from application.backend.app.models.notification import SystemNotification
from application.backend.app.models.setting import Setting
from application.backend.app.models.shift import Shift
from application.backend.app.models.site import Site
from application.backend.app.models.audit import AuditLog
from application.backend.app.models.user import User, UserRole
from application.backend.app.schemas.attendance import (
    AttendanceLogRequest, AttendanceCorrectionRequest, AttendanceResponse, AnomalyResponse
)
from application.backend.app.services.attendance_service import (
    GEOFENCE_AUDIT_SETTING_KEY,
    calculate_haversine_meters,
    calculate_shift_hours,
    compute_shift_end_datetime,
    evaluate_habitual_lateness_on_clock_in,
    evaluate_site_geofence,
    get_active_open_attendance,
    get_geofence_audit_threshold_meters,
    get_night_shift_morning_block_reason,
    resolve_effective_shift_date,
    scan_pre_payroll_anomalies,
    sync_overtime_claim,
    tag_attendance_lateness_on_clock_in,
    process_expired_shifts_with_grace,
)

from application.backend.app.models.roster import RosterAssignment
from application.backend.app.models.leave import LeaveRequest
from application.backend.app.models.off_day import OffDayRequest, GuardOffDaySchedule


def get_guard_active_leave_or_off_block(db: Session, guard_id: int, shift_date: date) -> Optional[str]:
    """
    Returns an explicit clock-in block reason if the guard currently has an active APPROVED LeaveRequest,
    APPROVED OffDayRequest, or scheduled GuardOffDaySchedule covering shift_date.
    Once cancelled by Admin/HR/OpMgr/Supervisor, returns None so the guard can clock in immediately.
    """
    active_leave = db.query(LeaveRequest).filter(
        LeaveRequest.guard_id == guard_id,
        LeaveRequest.status == "APPROVED",
        LeaveRequest.start_date <= shift_date,
        LeaveRequest.end_date >= shift_date,
    ).first()
    if active_leave:
        return (
            f"Clock-in blocked: You are currently on approved {active_leave.leave_type} "
            f"from {active_leave.start_date} to {active_leave.end_date}. "
            "Admin/HR or your Supervisor must cancel the approved leave before you can clock in."
        )

    active_off_req = db.query(OffDayRequest).filter(
        OffDayRequest.guard_id == guard_id,
        OffDayRequest.status == "APPROVED",
        OffDayRequest.start_date <= shift_date,
        OffDayRequest.end_date >= shift_date,
    ).first()
    if active_off_req:
        return (
            f"Clock-in blocked: You have an approved off-day covering {shift_date} "
            f"({active_off_req.start_date} to {active_off_req.end_date}). "
            "Management must cancel the approved off-day before you can clock in."
        )

    sched_off = db.query(GuardOffDaySchedule).filter(
        GuardOffDaySchedule.guard_id == guard_id,
        GuardOffDaySchedule.off_date == shift_date,
    ).first()
    if sched_off:
        return (
            f"Clock-in blocked: {shift_date} is scheduled as your mandatory rest/off-day. "
            "Management or your Supervisor must cancel this scheduled off-day before you can clock in."
        )

    return None

def is_guard_under_supervisor(db: Session, guard_id: int, supervisor_user_id: int, site_id: Optional[int] = None) -> bool:
    """
    Checks if a guard is under the mandate of a supervisor:
    1. Guard directly assigned to the supervisor (Guard.supervisor_id == supervisor_user_id)
    2. Guard stationed at a site supervised by this supervisor (Site.supervisor_id == supervisor_user_id)
    3. Attendance record is associated with a site supervised by this supervisor
    4. Guard has roster assignments at a site supervised by this supervisor
    """
    guard = db.query(Guard).filter(Guard.id == guard_id).first()
    if not guard:
        return False
    if guard.supervisor_id == supervisor_user_id:
        return True

    sup_site_ids = [s[0] for s in db.query(Site.id).filter(Site.supervisor_id == supervisor_user_id).all()]
    if sup_site_ids:
        if guard.primary_site_id and guard.primary_site_id in sup_site_ids:
            return True
        if site_id and site_id in sup_site_ids:
            return True
        rostered = db.query(RosterAssignment).filter(
            RosterAssignment.guard_id == guard_id,
            RosterAssignment.site_id.in_(sup_site_ids)
        ).first()
        if rostered:
            return True

    return False


router = APIRouter(prefix="/attendance", tags=["Attendance Management"])


def _record_gps_log(
    db: Session,
    guard: Guard,
    attendance_id: Optional[int],
    site_id: Optional[int],
    latitude: float,
    longitude: float,
    accuracy: Optional[float],
    rec_at: datetime,
    server_now: datetime,
    offline_queued: bool,
    source: str,
    threshold_meters: Optional[float] = None,
) -> Optional[GuardLocationLog]:
    """Persist a GPS coordinate with Haversine 500m site geofence evaluation (idempotent per guard+timestamp)."""
    existing = db.query(GuardLocationLog).filter(
        GuardLocationLog.guard_id == guard.id,
        GuardLocationLog.recorded_at == rec_at,
    ).first()
    if existing:
        return None

    matched_att = None
    resolved_att_id = attendance_id
    if not resolved_att_id:
        open_or_active_cands = (
            db.query(Attendance)
            .filter(
                Attendance.guard_id == guard.id,
                Attendance.actual_clock_in.isnot(None),
                Attendance.actual_clock_in <= rec_at + timedelta(minutes=15),
            )
            .order_by(Attendance.shift_date.desc(), Attendance.id.desc())
            .limit(10)
            .all()
        )
        for cand in open_or_active_cands:
            c_in = to_eat_naive(cand.actual_clock_in)
            if rec_at < c_in - timedelta(minutes=15):
                continue
            if cand.actual_clock_out is None:
                matched_att = cand
                break
            c_out = to_eat_naive(cand.actual_clock_out)
            if rec_at <= c_out + timedelta(minutes=30):
                matched_att = cand
                break
        if not matched_att:
            cand_dates = [rec_at.date()]
            if rec_at.hour < 8:
                cand_dates.append((rec_at - timedelta(days=1)).date())
            matched_att = (
                db.query(Attendance)
                .filter(
                    Attendance.guard_id == guard.id,
                    Attendance.shift_date.in_(cand_dates),
                    Attendance.actual_clock_in.isnot(None),
                )
                .order_by(Attendance.shift_date.desc(), Attendance.id.desc())
                .first()
            )
        if not matched_att:
            matched_att = db.query(Attendance).filter(
                Attendance.guard_id == guard.id,
                Attendance.actual_clock_in.isnot(None),
                Attendance.actual_clock_out.is_(None),
            ).order_by(Attendance.id.desc()).first()
        if matched_att:
            resolved_att_id = matched_att.id
    else:
        matched_att = db.query(Attendance).filter(Attendance.id == resolved_att_id).first()

    resolved_site_id = site_id or (matched_att.site_id if matched_att else None) or guard.primary_site_id
    site_obj = db.query(Site).filter(Site.id == resolved_site_id).first() if resolved_site_id else None
    eff_threshold = threshold_meters if threshold_meters is not None else get_geofence_audit_threshold_meters(db)
    dist_m, geo_status = evaluate_site_geofence(latitude, longitude, site_obj, threshold_meters=eff_threshold)
    audit_status = "PENDING_REVIEW" if geo_status == "OUT_OF_SITE" else "AUTO_OK"

    log_entry = GuardLocationLog(
        guard_id=guard.id,
        attendance_id=resolved_att_id,
        site_id=resolved_site_id,
        latitude=latitude,
        longitude=longitude,
        accuracy=accuracy,
        distance_meters=dist_m,
        geofence_status=geo_status,
        audit_status=audit_status,
        recorded_at=rec_at,
        synced_at=server_now,
        offline_queued=bool(offline_queued),
        source=(source or "AUTO_30MIN")[:32],
    )
    db.add(log_entry)
    return log_entry


def auto_close_past_unclosed_shifts(db: Session, guard_id: int, current_date: date):
    """
    Automatically closes any stale unclosed attendance records from previous dates (< current_date).
    Guards occasionally forget to clock out at shift completion; past forgotten shifts must never
    prevent them from clocking in on a new day.
    """
    past_unclosed = db.query(Attendance).filter(
        Attendance.guard_id == guard_id,
        Attendance.shift_date < current_date,
        Attendance.actual_clock_in.isnot(None),
        Attendance.actual_clock_out.is_(None)
    ).all()

    now = now_eat()
    closed_any = False
    for past_att in past_unclosed:
        s_obj = db.query(Shift).filter(Shift.id == past_att.shift_id).first() if past_att.shift_id else None
        shift_end_dt, shift_duration = compute_shift_end_datetime(
            shift_date=past_att.shift_date,
            shift_obj=s_obj,
            actual_clock_in=past_att.actual_clock_in,
        )
        # Never prematurely close an overnight night shift that has not reached its end + grace yet
        if now < shift_end_dt + timedelta(minutes=10):
            continue

        past_att.actual_clock_out = past_att.actual_clock_in + timedelta(hours=shift_duration)
        past_att.regular_hours = shift_duration
        past_att.overtime_hours = 0.0
        prev_note = past_att.notes or ""
        past_att.notes = f"{prev_note} | Auto-closed: previous unclosed shift upon next shift clock-in".strip(" |")
        closed_any = True

        existing_notif = db.query(SystemNotification).filter(
            SystemNotification.attendance_id == past_att.id,
            SystemNotification.notification_type == "AUTO_CLOCK_OUT",
        ).first()
        if not existing_notif:
            g_obj = db.query(Guard).filter(Guard.id == past_att.guard_id).first()
            site_obj = db.query(Site).filter(Site.id == past_att.site_id).first() if past_att.site_id else None
            sup_id = (g_obj.supervisor_id if g_obj and g_obj.supervisor_id else (site_obj.supervisor_id if site_obj else None))
            db.add(SystemNotification(
                notification_type="AUTO_CLOCK_OUT",
                title=f"Missed Clock-Out: {g_obj.full_name if g_obj else f'Guard #{past_att.guard_id}'}",
                message=(
                    f"{g_obj.full_name if g_obj else f'Guard #{past_att.guard_id}'} did not clock out for shift "
                    f"on {past_att.shift_date} and was automatically closed upon next clock-in."
                ),
                guard_id=past_att.guard_id,
                attendance_id=past_att.id,
                site_id=past_att.site_id,
                supervisor_id=sup_id,
                target_roles="ADMIN,HR,SUPERVISOR",
                created_at=now_eat(),
            ))

    if closed_any:
        db.commit()


def _resolve_event_timestamp(recorded_at: Optional[datetime], label: str = "clock-in") -> tuple[datetime, date, bool]:
    """
    Resolve authoritative Kenya EAT timestamp for clock-in/out.
    When an offline device queued a punch with its satellite GPS fix, accept its captured
    recorded_at timestamp (normalized to EAT) within a reasonable drift window.
    """
    server_now = now_eat()
    if recorded_at is None:
        return server_now, server_now.date(), False

    event_now = to_eat_naive(recorded_at)
    if event_now > server_now + timedelta(minutes=10):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Invalid {label} time: device clock is ahead of server time."
        )
    if event_now < server_now - timedelta(days=7):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Offline {label} record is older than 7 days and must be logged by a supervisor."
        )
    return event_now, event_now.date(), True


@router.post("/clock-in", response_model=AttendanceResponse)
def clock_in(
    shift_id: Optional[int] = Query(None),
    latitude: Optional[float] = Query(None),
    longitude: Optional[float] = Query(None),
    accuracy: Optional[float] = Query(None),
    recorded_at: Optional[datetime] = Query(None),
    offline_queued: bool = Query(False),
    db: Session = Depends(get_db),
    guard_user: User = Depends(require_guard)
):
    """Guard Mobile Clock-In Endpoint matching Screen 19 (supports offline-captured GPS & timestamp sync)."""
    guard = db.query(Guard).filter(Guard.id == guard_user.guard_id).first()
    if not guard:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Guard profile not found")

    now, today, was_timestamp_supplied = _resolve_event_timestamp(recorded_at, "clock-in")
    is_offline_sync = offline_queued or was_timestamp_supplied

    check_period_not_locked(db, today)

    # 1. Close genuinely expired prior shifts, then evaluate 10m grace period
    auto_close_past_unclosed_shifts(db, guard.id, today)
    if not is_offline_sync:
        process_expired_shifts_with_grace(db, grace_minutes=10, guard_id=guard.id)

    # 2. Check if guard already has an active open clock-in (including an overnight shift from yesterday)
    active_open = get_active_open_attendance(db, guard.id, as_of=now)
    if active_open:
        if is_offline_sync and active_open.actual_clock_in and abs((active_open.actual_clock_in - now).total_seconds()) < 120:
            return active_open
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Guard is already clocked in for today's active shift (Clocked in at {active_open.actual_clock_in.strftime('%H:%M')}). Please clock out first before starting a new shift."
        )

    # 3. Resolve shift & site first so overnight shifts map 00:00..end_time back to yesterday's shift_date
    today_asgn = db.query(RosterAssignment).filter(
        RosterAssignment.guard_id == guard.id,
        RosterAssignment.shift_date == today
    ).first()
    candidate_shift_id = shift_id or (today_asgn.shift_id if today_asgn and today_asgn.shift_id else None) or guard.shift_id
    candidate_shift = db.query(Shift).filter(Shift.id == candidate_shift_id).first() if candidate_shift_id else None
    if not candidate_shift and not shift_id:
        candidate_shift = db.query(Shift).first()

    effective_shift_date = resolve_effective_shift_date(now, candidate_shift)

    # Reject accidental morning clock-in right after a Night Shift (e.g. 06:18 AM after 06:00 AM end)
    morning_block = get_night_shift_morning_block_reason(db, guard.id, now, candidate_shift)
    if morning_block:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=morning_block)

    # Reject clock-in if guard has active APPROVED leave or approved/scheduled off-day unless cancelled
    if not is_offline_sync:
        leave_off_block = get_guard_active_leave_or_off_block(db, guard.id, effective_shift_date)
        if leave_off_block:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=leave_off_block)

    eff_asgn = today_asgn if effective_shift_date == today else db.query(RosterAssignment).filter(
        RosterAssignment.guard_id == guard.id,
        RosterAssignment.shift_date == effective_shift_date
    ).first()

    resolved_site_id = None
    resolved_shift_id = None
    is_rostered = False

    if eff_asgn and eff_asgn.site_id and eff_asgn.shift_id:
        resolved_site_id = eff_asgn.site_id
        resolved_shift_id = eff_asgn.shift_id
        is_rostered = True
    elif shift_id:
        shift = db.query(Shift).filter(Shift.id == shift_id).first()
        if not shift:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Shift not found")
        resolved_shift_id = shift.id
        resolved_site_id = guard.primary_site_id if guard.primary_site_id else 1
    elif guard.shift_id and guard.primary_site_id:
        resolved_shift_id = guard.shift_id
        resolved_site_id = guard.primary_site_id
    else:
        first_shift = db.query(Shift).first()
        if not first_shift:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="No shifts configured in the database. Please create a shift first."
            )
        resolved_shift_id = first_shift.id
        resolved_site_id = guard.primary_site_id

    existing = db.query(Attendance).filter(
        Attendance.guard_id == guard.id,
        Attendance.shift_date == effective_shift_date
    ).first()
    if existing and existing.actual_clock_in and existing.actual_clock_out and (existing.regular_hours or 0.0) > 0.0 and effective_shift_date < today:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="This overnight shift has already been completed. Your next shift starts in the evening."
        )

    notes_val = "Roster-driven clock in" if is_rostered else "Unrostered clock in"

    # 200m Geofence verification against captured tap-time satellite GPS coordinates
    target_site = db.query(Site).filter(Site.id == resolved_site_id).first() if resolved_site_id else None
    if target_site and target_site.latitude is not None and target_site.longitude is not None:
        radius = float(target_site.geofence_radius) if target_site.geofence_radius else 200.0
        if latitude is not None and longitude is not None:
            dist = calculate_haversine_meters(latitude, longitude, target_site.latitude, target_site.longitude)
            if dist > radius:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=f"Clock-in rejected: You are {int(dist)} metres away from '{target_site.site_name}'. You must be within {int(radius)} metres radius to sign in."
                )
            acc_str = f" (±{int(round(accuracy))}m)" if accuracy is not None else ""
            notes_val += f" | GPS verified: {int(dist)}m from site perimeter{acc_str}"

    if offline_queued:
        notes_val += f" | Queued offline at {now.strftime('%H:%M')} EAT, synced at {now_eat().strftime('%H:%M')} EAT"

    if existing and is_offline_sync and existing.actual_clock_in:
        existing_in = to_eat_naive(existing.actual_clock_in)
        is_auto_closed = bool(
            existing.notes and ("Auto clocked out" in existing.notes or "Auto-closed" in existing.notes)
        )
        # Idempotent offline clock-in merge: never erase an already recorded valid clock-out
        if abs((existing_in - now).total_seconds()) < 300 or (existing.actual_clock_out and not is_auto_closed):
            if now < existing_in:
                existing.actual_clock_in = now
                if existing.actual_clock_out:
                    s_dur = candidate_shift.duration_hours if candidate_shift else 12.0
                    reg_h, ot_h = calculate_shift_hours(existing.actual_clock_in, to_eat_naive(existing.actual_clock_out), s_dur)
                    existing.regular_hours = reg_h
                    existing.overtime_hours = ot_h
                tag_attendance_lateness_on_clock_in(db, existing)
                db.commit()
                db.refresh(existing)
            if latitude is not None and longitude is not None:
                if _record_gps_log(
                    db, guard, existing.id, existing.site_id,
                    latitude, longitude, accuracy, now, now_eat(),
                    True, "CLOCK_IN",
                ):
                    db.commit()
            return existing

    if not existing:
        existing = Attendance(
            guard_id=guard.id,
            shift_id=resolved_shift_id,
            site_id=resolved_site_id,
            shift_date=effective_shift_date,
            actual_clock_in=now,
            status="PRESENT",
            notes=notes_val
        )
        db.add(existing)
    else:
        existing.shift_id = resolved_shift_id
        existing.site_id = resolved_site_id
        existing.actual_clock_in = now
        existing.actual_clock_out = None
        existing.regular_hours = 0.0
        existing.overtime_hours = 0.0
        existing.status = "PRESENT"
        existing.notes = notes_val

    tag_attendance_lateness_on_clock_in(db, existing)
    db.commit()
    db.refresh(existing)
    if latitude is not None and longitude is not None:
        if _record_gps_log(
            db, guard, existing.id, existing.site_id,
            latitude, longitude, accuracy, now, now_eat(),
            bool(offline_queued or was_timestamp_supplied), "CLOCK_IN",
        ):
            db.commit()
    evaluate_habitual_lateness_on_clock_in(db, guard.id)
    return existing


@router.post("/clock-out", response_model=AttendanceResponse)
def clock_out(
    latitude: Optional[float] = Query(None),
    longitude: Optional[float] = Query(None),
    accuracy: Optional[float] = Query(None),
    recorded_at: Optional[datetime] = Query(None),
    offline_queued: bool = Query(False),
    db: Session = Depends(get_db),
    guard_user: User = Depends(require_guard)
):
    """Guard Mobile Clock-Out Endpoint matching Screen 19 (supports offline-captured timestamp sync & auto-close merge)."""
    now, today, was_timestamp_supplied = _resolve_event_timestamp(recorded_at, "clock-out")
    is_offline_sync = offline_queued or was_timestamp_supplied

    check_period_not_locked(db, today)

    att = db.query(Attendance).filter(
        Attendance.guard_id == guard_user.guard_id,
        Attendance.actual_clock_in.isnot(None),
        Attendance.actual_clock_out.is_(None)
    ).order_by(Attendance.shift_date.desc()).first()

    merged_from_auto_close = False
    if not att:
        recent_cands = db.query(Attendance).filter(
            Attendance.guard_id == guard_user.guard_id,
            Attendance.actual_clock_in.isnot(None),
            Attendance.shift_date >= today - timedelta(days=2),
        ).order_by(Attendance.shift_date.desc(), Attendance.id.desc()).all()

        for cand in recent_cands:
            c_in = to_eat_naive(cand.actual_clock_in)
            if not (c_in - timedelta(minutes=5) <= now <= c_in + timedelta(hours=24)):
                continue
            if cand.actual_clock_out:
                c_out = to_eat_naive(cand.actual_clock_out)
                if is_offline_sync and abs((c_out - now).total_seconds()) < 120:
                    if latitude is not None and longitude is not None:
                        guard_obj = db.query(Guard).filter(Guard.id == cand.guard_id).first()
                        if guard_obj and _record_gps_log(
                            db, guard_obj, cand.id, cand.site_id,
                            latitude, longitude, accuracy, now, now_eat(),
                            True, "CLOCK_OUT",
                        ):
                            db.commit()
                    return cand
                note_txt = cand.notes or ""
                if is_offline_sync and ("Auto clocked out" in note_txt or "Auto-closed" in note_txt):
                    att = cand
                    merged_from_auto_close = True
                    break

        if not att:
            today_att = db.query(Attendance).filter(
                Attendance.guard_id == guard_user.guard_id,
                Attendance.shift_date == today
            ).first()
            if today_att and today_att.actual_clock_out:
                if offline_queued and abs((today_att.actual_clock_out - now).total_seconds()) < 120:
                    return today_att
                raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Already clocked out for today")
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="No active clock-in record found for today")

    if now < to_eat_naive(att.actual_clock_in):
        now = to_eat_naive(att.actual_clock_in)

    att.actual_clock_out = now

    shift_duration = 12.0
    if att.shift_id:
        shift = db.query(Shift).filter(Shift.id == att.shift_id).first()
        if shift:
            shift_duration = shift.duration_hours

    reg_hrs, ot_hrs = calculate_shift_hours(att.actual_clock_in, att.actual_clock_out, shift_duration)
    att.regular_hours = reg_hrs
    att.overtime_hours = ot_hrs
    if merged_from_auto_close:
        att.notes = f"{att.notes or ''} | Merged offline clock-out at {now.strftime('%H:%M')} EAT (synced {now_eat().strftime('%H:%M')} EAT)".strip(" |")
    elif offline_queued:
        att.notes = f"{att.notes or ''} | Clock-out queued offline at {now.strftime('%H:%M')} EAT, synced at {now_eat().strftime('%H:%M')} EAT".strip(" |")

    sync_overtime_claim(db, att)

    db.commit()
    db.refresh(att)
    if latitude is not None and longitude is not None:
        guard_obj = db.query(Guard).filter(Guard.id == att.guard_id).first()
        if guard_obj and _record_gps_log(
            db, guard_obj, att.id, att.site_id,
            latitude, longitude, accuracy, now, now_eat(),
            bool(offline_queued or was_timestamp_supplied), "CLOCK_OUT",
        ):
            db.commit()
    return att


def check_period_not_locked(db: Session, target_date: date):
    from application.backend.app.models.payroll import PayrollPeriod
    period = db.query(PayrollPeriod).filter(
        PayrollPeriod.start_date <= target_date,
        PayrollPeriod.end_date >= target_date,
        PayrollPeriod.status.in_(["CONFIRMED", "CLOSED"])
    ).first()
    if period:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Cannot create or modify attendance for {target_date}: payroll period '{period.period_name}' is already {period.status} and locked."
        )


@router.post("/log", response_model=AttendanceResponse, status_code=status.HTTP_201_CREATED)
def manual_log_attendance(
    payload: AttendanceLogRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_supervisor)
):
    """
    Log manual shift attendance record.
    Accessible to ADMIN, HR, and FIELD SUPERVISORS for their assigned guards.
    """
    check_period_not_locked(db, payload.shift_date)

    role_upper = (current_user.role or "").upper()
    if role_upper == UserRole.SUPERVISOR.value:
        if not is_guard_under_supervisor(db, payload.guard_id, current_user.id, payload.site_id):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Supervisor Mandate Restriction: You are only authorized to log attendance for guards under your supervision or assigned sites."
            )

    shift_duration = 12.0
    if payload.shift_id:
        shift = db.query(Shift).filter(Shift.id == payload.shift_id).first()
        if shift:
            shift_duration = shift.duration_hours

    reg_hrs, ot_hrs = calculate_shift_hours(payload.actual_clock_in, payload.actual_clock_out, shift_duration)

    site_id = payload.site_id
    if not site_id:
        guard = db.query(Guard).filter(Guard.id == payload.guard_id).first()
        site_id = guard.primary_site_id if guard and guard.primary_site_id else 1

    actor_label = "Supervisor" if role_upper == UserRole.SUPERVISOR.value else "Admin"
    user_name_display = current_user.full_name or current_user.email
    notes_val = f"Logged by {actor_label} ({user_name_display}): {payload.notes}" if payload.notes else f"Logged by {actor_label} ({user_name_display})"

    att = Attendance(
        guard_id=payload.guard_id,
        shift_id=payload.shift_id,
        site_id=site_id,
        shift_date=payload.shift_date,
        actual_clock_in=payload.actual_clock_in,
        actual_clock_out=payload.actual_clock_out,
        regular_hours=reg_hrs,
        overtime_hours=ot_hrs,
        status="PRESENT",
        notes=notes_val
    )
    db.add(att)
    db.flush()
    
    sync_overtime_claim(db, att)

    audit_entry = AuditLog(
        user_id=current_user.id,
        user_name=current_user.email,
        role=current_user.role,
        action="MANUAL_LOG_ATTENDANCE",
        target_entity="Attendance",
        target_id=str(att.id),
        reason=f"Manual attendance #{att.id} created for Guard #{payload.guard_id} by {actor_label} ({current_user.email})"
    )
    db.add(audit_entry)

    db.commit()
    db.refresh(att)
    return att


@router.get("/my-attendance", response_model=List[AttendanceResponse])
def get_my_attendance(
    db: Session = Depends(get_db),
    guard_user: User = Depends(require_guard)
):
    """Fetch logged-in guard's attendance history."""
    return db.query(Attendance).filter(Attendance.guard_id == guard_user.guard_id).order_by(Attendance.shift_date.desc()).all()


@router.get("/anomalies", response_model=List[AnomalyResponse])
def get_attendance_anomalies(
    start_date: date = Query(...),
    end_date: date = Query(...),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_supervisor)
):
    """Pre-payroll anomaly scanner matching Screen 9."""
    role_upper = (current_user.role or "").upper()
    guard_ids = None
    if role_upper == UserRole.SUPERVISOR.value:
        sup_site_ids = [s[0] for s in db.query(Site.id).filter(Site.supervisor_id == current_user.id).all()]
        guard_ids = [g[0] for g in db.query(Guard.id).filter(
            (Guard.supervisor_id == current_user.id) | (Guard.primary_site_id.in_(sup_site_ids))
        ).all()]
    anomalies = scan_pre_payroll_anomalies(db, start_date, end_date, guard_ids=guard_ids)
    return anomalies


class SystemNotificationResponse(BaseModel):
    id: int
    notification_type: str
    title: str
    message: str
    guard_id: Optional[int] = None
    attendance_id: Optional[int] = None
    site_id: Optional[int] = None
    supervisor_id: Optional[int] = None
    target_roles: str
    is_read: bool
    created_at: datetime

    model_config = ConfigDict(from_attributes=True)


class LocationPingItem(BaseModel):
    latitude: float
    longitude: float
    accuracy: Optional[float] = None
    recorded_at: Optional[datetime] = None
    offline_queued: bool = False
    attendance_id: Optional[int] = None
    source: str = "AUTO_30MIN"


class LocationPingRequest(BaseModel):
    pings: Optional[List[LocationPingItem]] = None
    latitude: Optional[float] = None
    longitude: Optional[float] = None
    accuracy: Optional[float] = None
    recorded_at: Optional[datetime] = None
    offline_queued: bool = False
    attendance_id: Optional[int] = None
    source: str = "AUTO_30MIN"


class GuardLocationLogResponse(BaseModel):
    id: int
    guard_id: int
    guard_name: Optional[str] = None
    employee_number: Optional[str] = None
    site_id: Optional[int] = None
    site_name: Optional[str] = None
    attendance_id: Optional[int] = None
    latitude: float
    longitude: float
    accuracy: Optional[float] = None
    distance_meters: Optional[float] = None
    geofence_status: str = "WITHIN_SITE"
    audit_status: str = "AUTO_OK"
    audit_notes: Optional[str] = None
    recorded_at: datetime
    synced_at: datetime
    offline_queued: bool
    source: str

    model_config = ConfigDict(from_attributes=True)


class ShiftGpsSlotResponse(BaseModel):
    slot_number: int
    slot_time: str
    slot_timestamp: datetime
    status: str  # RECORDED | MISSED | PENDING
    recorded_at: Optional[datetime] = None
    latitude: Optional[float] = None
    longitude: Optional[float] = None
    accuracy: Optional[float] = None
    distance_meters: Optional[float] = None
    geofence_status: Optional[str] = None
    offline_queued: bool = False
    source: Optional[str] = None
    log_id: Optional[int] = None


class GeofenceAuditEntryResponse(BaseModel):
    alert_id: str
    representative_log_id: int
    guard_id: int
    guard_name: str
    employee_number: Optional[str] = None
    site_id: Optional[int] = None
    site_name: str
    site_latitude: Optional[float] = None
    site_longitude: Optional[float] = None
    attendance_id: Optional[int] = None
    shift_date: str
    shift_time: str
    geofence_status: str  # OUT_OF_SITE | WITHIN_SITE | NO_SITE_COORDS
    max_distance_meters: Optional[float] = None
    latest_distance_meters: Optional[float] = None
    out_of_site_pings: int
    out_of_site_duration_minutes: int
    total_pings: int
    offline_queued_pings: int
    audit_status: str  # PENDING_REVIEW | APPROVED | FLAGGED | AUTO_OK
    audit_notes: Optional[str] = None
    threshold_meters: float = 500.0
    expected_interval_minutes: int = 30
    expected_pings_per_shift: int = 24
    captured_slots_count: int = 0
    shift_timeline: List[ShiftGpsSlotResponse] = []
    logs: List[GuardLocationLogResponse] = []


class GeofenceSettingsUpdateRequest(BaseModel):
    threshold_meters: float = Field(..., ge=10.0, le=50000.0)


class GeofenceAuditDecisionRequest(BaseModel):
    guard_id: int
    shift_date: date
    attendance_id: Optional[int] = None
    decision: str  # APPROVED | FLAGGED
    notes: Optional[str] = None


def _get_supervisor_guard_ids(db: Session, supervisor_user_id: int) -> List[int]:
    sup_site_ids = [s[0] for s in db.query(Site.id).filter(Site.supervisor_id == supervisor_user_id).all()]
    if sup_site_ids:
        return [g[0] for g in db.query(Guard.id).filter(
            (Guard.supervisor_id == supervisor_user_id) | (Guard.primary_site_id.in_(sup_site_ids))
        ).all()]
    return [g[0] for g in db.query(Guard.id).filter(Guard.supervisor_id == supervisor_user_id).all()]


@router.get("/notifications", response_model=List[SystemNotificationResponse])
def list_attendance_notifications(
    unread_only: bool = Query(False),
    limit: int = Query(50, ge=1, le=200),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_supervisor)
):
    """
    Evaluate any shifts past their 10-minute grace period and return operational notifications
    scoped to Admin, HR, or the responsible Supervisor.
    """
    process_expired_shifts_with_grace(db, grace_minutes=10)

    query = db.query(SystemNotification)
    if unread_only:
        query = query.filter(SystemNotification.is_read.is_(False))

    role_upper = (current_user.role or "").upper()
    if role_upper == UserRole.SUPERVISOR.value:
        query = query.filter(SystemNotification.notification_type != "HABITUAL_LATENESS")
        assigned_gids = _get_supervisor_guard_ids(db, current_user.id)
        if assigned_gids:
            query = query.filter(
                (SystemNotification.supervisor_id == current_user.id) |
                (SystemNotification.guard_id.in_(assigned_gids))
            )
        else:
            query = query.filter(SystemNotification.supervisor_id == current_user.id)

    return query.order_by(SystemNotification.created_at.desc(), SystemNotification.id.desc()).limit(limit).all()


@router.post("/notifications/read-all")
def mark_all_attendance_notifications_read(
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_supervisor)
):
    """Mark visible notifications as read for Admin, HR, or Supervisor."""
    query = db.query(SystemNotification).filter(SystemNotification.is_read.is_(False))
    role_upper = (current_user.role or "").upper()
    if role_upper == UserRole.SUPERVISOR.value:
        query = query.filter(SystemNotification.notification_type != "HABITUAL_LATENESS")
        assigned_gids = _get_supervisor_guard_ids(db, current_user.id)
        if assigned_gids:
            query = query.filter(
                (SystemNotification.supervisor_id == current_user.id) |
                (SystemNotification.guard_id.in_(assigned_gids))
            )
        else:
            query = query.filter(SystemNotification.supervisor_id == current_user.id)

    now = now_eat()
    updated = 0
    for notif in query.all():
        notif.is_read = True
        notif.read_by_user_id = current_user.id
        notif.read_at = now
        updated += 1
    if updated:
        db.commit()
    return {"marked_read": updated}


@router.post("/notifications/{notification_id}/read")
def mark_attendance_notification_read(
    notification_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_supervisor)
):
    """Mark a specific notification as read."""
    notif = db.query(SystemNotification).filter(SystemNotification.id == notification_id).first()
    if not notif:
        raise HTTPException(status_code=404, detail="Notification not found")
    notif.is_read = True
    notif.read_by_user_id = current_user.id
    notif.read_at = now_eat()
    db.commit()
    return {"id": notif.id, "is_read": True}


@router.post("/location-ping")
def record_guard_location_pings(
    payload: LocationPingRequest,
    db: Session = Depends(get_db),
    guard_user: User = Depends(require_guard)
):
    """
    Record periodic (30-minute) guard GPS location pings — supports single online pings
    and chronological batch uploads queued while the guard's phone was offline.
    """
    guard = db.query(Guard).filter(Guard.id == guard_user.guard_id).first()
    if not guard:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Guard profile not found")

    items: List[LocationPingItem] = []
    if payload.pings:
        items = payload.pings
    elif payload.latitude is not None and payload.longitude is not None:
        items = [LocationPingItem(
            latitude=payload.latitude,
            longitude=payload.longitude,
            accuracy=payload.accuracy,
            recorded_at=payload.recorded_at,
            offline_queued=payload.offline_queued,
            attendance_id=payload.attendance_id,
            source=payload.source,
        )]
    else:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="No GPS coordinates supplied.")

    server_now = now_eat()
    threshold_m = get_geofence_audit_threshold_meters(db)
    saved_count = 0
    skipped_count = 0
    out_of_site_count = 0
    max_distance_meters: Optional[float] = None
    latest_ts: Optional[datetime] = None

    seen_rec_at = set()
    for item in items:
        if not (-90.0 <= item.latitude <= 90.0) or not (-180.0 <= item.longitude <= 180.0):
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid GPS coordinates.")

        rec_at = to_eat_naive(item.recorded_at) if item.recorded_at else server_now
        if rec_at > server_now + timedelta(minutes=10):
            rec_at = server_now
        if rec_at in seen_rec_at:
            skipped_count += 1
            continue
        seen_rec_at.add(rec_at)

        log_entry = _record_gps_log(
            db=db,
            guard=guard,
            attendance_id=item.attendance_id,
            site_id=None,
            latitude=item.latitude,
            longitude=item.longitude,
            accuracy=item.accuracy,
            rec_at=rec_at,
            server_now=server_now,
            offline_queued=bool(item.offline_queued),
            source=(item.source or "AUTO_30MIN"),
            threshold_meters=threshold_m,
        )
        if not log_entry:
            skipped_count += 1
            continue

        saved_count += 1
        if log_entry.geofence_status == "OUT_OF_SITE":
            out_of_site_count += 1
        if log_entry.distance_meters is not None:
            max_distance_meters = (
                log_entry.distance_meters
                if max_distance_meters is None
                else max(max_distance_meters, log_entry.distance_meters)
            )
        if latest_ts is None or rec_at > latest_ts:
            latest_ts = rec_at

    if saved_count:
        db.commit()

    return {
        "saved": saved_count,
        "duplicates_skipped": skipped_count,
        "out_of_site_count": out_of_site_count,
        "max_distance_meters": max_distance_meters,
        "threshold_meters": threshold_m,
        "latest_recorded_at": latest_ts.isoformat() if latest_ts else None,
    }


def _to_location_log_response(l: GuardLocationLog) -> GuardLocationLogResponse:
    return GuardLocationLogResponse(
        id=l.id,
        guard_id=l.guard_id,
        guard_name=l.guard.full_name if l.guard else None,
        employee_number=l.guard.employee_number if l.guard else None,
        site_id=l.site_id,
        site_name=l.site.site_name if l.site else None,
        attendance_id=l.attendance_id,
        latitude=l.latitude,
        longitude=l.longitude,
        accuracy=l.accuracy,
        distance_meters=l.distance_meters,
        geofence_status=l.geofence_status or "WITHIN_SITE",
        audit_status=l.audit_status or "AUTO_OK",
        audit_notes=l.audit_notes,
        recorded_at=l.recorded_at,
        synced_at=l.synced_at,
        offline_queued=l.offline_queued,
        source=l.source,
    )


def _apply_location_filters(
    query,
    guard_id: Optional[int] = None,
    site_id: Optional[int] = None,
    shift_date: Optional[date] = None,
    start_date: Optional[date] = None,
    end_date: Optional[date] = None,
    year: Optional[int] = None,
    month: Optional[int] = None,
    search: Optional[str] = None,
):
    """Apply consistent guard, site, search, and calendar date/month filters for historical retrieval."""
    if guard_id:
        query = query.filter(GuardLocationLog.guard_id == guard_id)
    if site_id:
        query = query.filter(GuardLocationLog.site_id == site_id)

    if year and month and 1 <= month <= 12:
        _, last_day = calendar.monthrange(year, month)
        m_start = date(year, month, 1)
        m_end = date(year, month, last_day)
        start_date = max(start_date, m_start) if start_date else m_start
        end_date = min(end_date, m_end) if end_date else m_end
    elif year and not month:
        y_start = date(year, 1, 1)
        y_end = date(year, 12, 31)
        start_date = max(start_date, y_start) if start_date else y_start
        end_date = min(end_date, y_end) if end_date else y_end

    if shift_date:
        day_start = datetime.combine(shift_date, datetime.min.time())
        day_end = day_start + timedelta(days=1)
        query = query.filter(
            GuardLocationLog.recorded_at >= day_start,
            GuardLocationLog.recorded_at < day_end,
        )
    else:
        if start_date:
            query = query.filter(GuardLocationLog.recorded_at >= datetime.combine(start_date, datetime.min.time()))
        if end_date:
            query = query.filter(GuardLocationLog.recorded_at < datetime.combine(end_date + timedelta(days=1), datetime.min.time()))

    if search and search.strip():
        term = f"%{search.strip()}%"
        query = query.join(GuardLocationLog.guard).outerjoin(GuardLocationLog.site).filter(
            (Guard.full_name.ilike(term)) |
            (Guard.employee_number.ilike(term)) |
            (Site.site_name.ilike(term))
        )
    return query


@router.get("/location-logs", response_model=List[GuardLocationLogResponse])
def list_guard_location_logs(
    guard_id: Optional[int] = Query(None),
    attendance_id: Optional[int] = Query(None),
    site_id: Optional[int] = Query(None),
    shift_date: Optional[date] = Query(None),
    start_date: Optional[date] = Query(None),
    end_date: Optional[date] = Query(None),
    year: Optional[int] = Query(None),
    month: Optional[int] = Query(None),
    search: Optional[str] = Query(None),
    limit: int = Query(500, ge=1, le=5000),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_supervisor)
):
    """List recorded GPS tracking pings for Admin, HR, or Supervisor across any historical month or date."""
    query = db.query(GuardLocationLog).options(
        joinedload(GuardLocationLog.guard),
        joinedload(GuardLocationLog.site),
    )
    role_upper = (current_user.role or "").upper()
    if role_upper == UserRole.SUPERVISOR.value:
        assigned_gids = _get_supervisor_guard_ids(db, current_user.id)
        if not assigned_gids:
            return []
        query = query.filter(GuardLocationLog.guard_id.in_(assigned_gids))

    if attendance_id:
        query = query.filter(GuardLocationLog.attendance_id == attendance_id)
    query = _apply_location_filters(
        query,
        guard_id=guard_id,
        site_id=site_id,
        shift_date=shift_date,
        start_date=start_date,
        end_date=end_date,
        year=year,
        month=month,
        search=search,
    )

    logs = query.order_by(GuardLocationLog.recorded_at.desc(), GuardLocationLog.id.desc()).limit(limit).all()
    return [_to_location_log_response(l) for l in logs]


@router.get("/geofence-settings")
def get_geofence_settings(
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_supervisor),
):
    """Return the configurable geofence perimeter threshold in meters (Admin, HR, or Supervisor)."""
    setting_row = db.query(Setting).filter(Setting.key == GEOFENCE_AUDIT_SETTING_KEY).first()
    threshold_m = get_geofence_audit_threshold_meters(db)
    return {
        "threshold_meters": threshold_m,
        "updated_by": setting_row.updated_by if setting_row else None,
        "updated_at": setting_row.updated_at.isoformat() if (setting_row and setting_row.updated_at) else None,
    }


def _apply_geofence_threshold_update(
    payload: GeofenceSettingsUpdateRequest,
    db: Session,
    current_user: User,
) -> Dict[str, Any]:
    val = round(float(payload.threshold_meters), 1)
    actor = current_user.full_name or current_user.email or f"User #{current_user.id}"
    setting_row = db.query(Setting).filter(Setting.key == GEOFENCE_AUDIT_SETTING_KEY).first()
    if setting_row:
        setting_row.value = str(val)
        setting_row.updated_by = actor
        setting_row.updated_at = now_eat()
    else:
        setting_row = Setting(
            key=GEOFENCE_AUDIT_SETTING_KEY,
            value=str(val),
            description="Configurable 2-minute GPS geofence audit perimeter radius in meters",
            updated_by=actor,
            updated_at=now_eat(),
        )
        db.add(setting_row)

    # Re-evaluate logs with known distances that have not been manually decided
    reclassified = 0
    logs_with_dist = db.query(GuardLocationLog).filter(GuardLocationLog.distance_meters.isnot(None)).all()
    for log_row in logs_with_dist:
        new_geo = "OUT_OF_SITE" if float(log_row.distance_meters) > val else "WITHIN_SITE"
        changed = False
        if log_row.geofence_status != new_geo:
            log_row.geofence_status = new_geo
            changed = True
        if log_row.audit_status not in ("APPROVED", "FLAGGED"):
            new_audit = "PENDING_REVIEW" if new_geo == "OUT_OF_SITE" else "AUTO_OK"
            if log_row.audit_status != new_audit:
                log_row.audit_status = new_audit
                changed = True
        if changed:
            reclassified += 1

    db.add(AuditLog(
        user_id=current_user.id,
        user_name=actor,
        role=current_user.role,
        action="GEOFENCE_THRESHOLD_UPDATED",
        target_entity="Setting",
        target_id=GEOFENCE_AUDIT_SETTING_KEY,
        reason=f"Updated geofence audit perimeter to {val}m ({reclassified} log(s) reclassified)",
    ))
    db.commit()
    return {
        "status": "updated",
        "threshold_meters": val,
        "reclassified_logs": reclassified,
        "updated_by": actor,
    }


@router.post("/geofence-settings")
def update_geofence_settings_post(
    payload: GeofenceSettingsUpdateRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_supervisor),
):
    """Update the geofence perimeter threshold in meters (Admin, HR, or Supervisor)."""
    return _apply_geofence_threshold_update(payload, db, current_user)


@router.put("/geofence-settings")
def update_geofence_settings_put(
    payload: GeofenceSettingsUpdateRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_supervisor),
):
    """Update the geofence perimeter threshold in meters via PUT (Admin, HR, or Supervisor)."""
    return _apply_geofence_threshold_update(payload, db, current_user)


def _resolve_shift_slot_anchor(
    shift_obj: Optional[Shift],
    sdate: date,
    bucket: List[GuardLocationLog],
) -> datetime:
    """Resolve the 24-slot 30-min shift start timestamp (e.g. 06:00 Day Shift or 18:00 Night Shift)."""
    start_hh, start_mm = 6, 0
    if shift_obj and getattr(shift_obj, "start_time", None):
        parts = str(shift_obj.start_time).split(":")
        try:
            start_hh = int(parts[0])
            start_mm = int(parts[1]) if len(parts) > 1 else 0
        except (ValueError, IndexError):
            start_hh, start_mm = 6, 0
    elif bucket:
        first_rec = bucket[0].recorded_at
        if first_rec.hour >= 17 or first_rec.hour < 5:
            start_hh, start_mm = 18, 0
        else:
            start_hh, start_mm = 6, 0
    return datetime(sdate.year, sdate.month, sdate.day, start_hh, start_mm, 0)


def _build_shift_gps_timeline(
    *,
    shift_obj: Optional[Shift],
    sdate: date,
    bucket: List[GuardLocationLog],
    current_eat: datetime,
    expected_slots: int = 24,
) -> Tuple[List[ShiftGpsSlotResponse], int]:
    """
    Build a 24-checkpoint (30-min interval) shift timeline starting at shift start
    (e.g. 06:00, 06:30, ..., 17:30 for Day Shift; 18:00, 18:30, ..., 05:30 for Night Shift),
    mapping each real recorded DB GuardLocationLog to its 30-min checkpoint without
    ever inventing fake coordinates.
    """
    anchor = _resolve_shift_slot_anchor(shift_obj, sdate, bucket)
    slot_dts = [anchor + timedelta(minutes=30 * idx) for idx in range(expected_slots)]
    slot_buckets: List[List[GuardLocationLog]] = [[] for _ in range(expected_slots)]

    for ping in bucket:
        rec_naive = to_eat_naive(ping.recorded_at)
        best_idx = None
        best_diff = None
        for idx, s_dt in enumerate(slot_dts):
            diff_sec = (rec_naive - s_dt).total_seconds()
            left_bound = -2700 if idx == 0 else -900
            right_bound = 1800 if idx == expected_slots - 1 else 900
            if left_bound <= diff_sec < right_bound:
                abs_sec = abs(diff_sec)
                if best_diff is None or abs_sec < best_diff:
                    best_diff = abs_sec
                    best_idx = idx
        if best_idx is not None:
            slot_buckets[best_idx].append(ping)

    timeline: List[ShiftGpsSlotResponse] = []
    captured_count = 0
    for idx, s_dt in enumerate(slot_dts):
        candidates = slot_buckets[idx]
        if candidates:
            # Prefer OUT_OF_SITE ping if any deviation occurred during this 30-min checkpoint, else closest to slot boundary
            out_cands = [c for c in candidates if c.geofence_status == "OUT_OF_SITE"]
            chosen_pool = out_cands if out_cands else candidates
            chosen = min(chosen_pool, key=lambda c: abs((to_eat_naive(c.recorded_at) - s_dt).total_seconds()))
            captured_count += 1
            timeline.append(ShiftGpsSlotResponse(
                slot_number=idx + 1,
                slot_time=s_dt.strftime("%H:%M"),
                slot_timestamp=s_dt,
                status="RECORDED",
                recorded_at=chosen.recorded_at,
                latitude=chosen.latitude,
                longitude=chosen.longitude,
                accuracy=chosen.accuracy,
                distance_meters=chosen.distance_meters,
                geofence_status=chosen.geofence_status or "WITHIN_SITE",
                offline_queued=bool(chosen.offline_queued),
                source=chosen.source or "AUTO_30MIN",
                log_id=chosen.id,
            ))
        else:
            is_future = s_dt > current_eat
            timeline.append(ShiftGpsSlotResponse(
                slot_number=idx + 1,
                slot_time=s_dt.strftime("%H:%M"),
                slot_timestamp=s_dt,
                status="PENDING" if is_future else "MISSED",
                geofence_status="PENDING" if is_future else "NOT_RECORDED",
            ))
    return timeline, captured_count


@router.get("/geofence-audit", response_model=List[GeofenceAuditEntryResponse])
def get_geofence_audit_queue(
    guard_id: Optional[int] = Query(None),
    shift_date: Optional[date] = Query(None),
    start_date: Optional[date] = Query(None),
    end_date: Optional[date] = Query(None),
    year: Optional[int] = Query(None),
    month: Optional[int] = Query(None),
    site_id: Optional[int] = Query(None),
    search: Optional[str] = Query(None),
    status_filter: Optional[str] = Query(None),  # ALL, OUT_OF_SITE, WITHIN_SITE
    limit: int = Query(200, ge=1, le=1000),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_supervisor)
):
    """
    Shift Location & Geofence Audit queue evaluating 30-minute GPS pings against
    assigned site coordinates using the configurable Haversine perimeter rule for any historical month or date.
    """
    threshold_m = get_geofence_audit_threshold_meters(db)
    query = db.query(GuardLocationLog).options(
        joinedload(GuardLocationLog.guard).joinedload(Guard.site),
        joinedload(GuardLocationLog.guard).joinedload(Guard.shift),
        joinedload(GuardLocationLog.site),
        joinedload(GuardLocationLog.attendance).joinedload(Attendance.shift),
    )
    role_upper = (current_user.role or "").upper()
    if role_upper == UserRole.SUPERVISOR.value:
        assigned_gids = _get_supervisor_guard_ids(db, current_user.id)
        if not assigned_gids:
            return []
        query = query.filter(GuardLocationLog.guard_id.in_(assigned_gids))

    query = _apply_location_filters(
        query,
        guard_id=guard_id,
        site_id=site_id,
        shift_date=shift_date,
        start_date=start_date,
        end_date=end_date,
        year=year,
        month=month,
        search=search,
    )

    # Fetch newest matching pings first (higher ceiling when filtered by month/date) so recent or queried history is never truncated
    fetch_cap = 10000 if (shift_date or start_date or end_date or (year and month)) else 3000
    raw_logs_desc = query.order_by(GuardLocationLog.recorded_at.desc(), GuardLocationLog.id.desc()).limit(fetch_cap).all()
    raw_logs = list(reversed(raw_logs_desc))
    grouped: Dict[tuple, List[GuardLocationLog]] = {}
    for entry in raw_logs:
        sdate = entry.attendance.shift_date if entry.attendance else entry.recorded_at.date()
        key = (entry.guard_id, sdate, entry.attendance_id)
        grouped.setdefault(key, []).append(entry)

    server_now_eat = now_eat()
    results: List[GeofenceAuditEntryResponse] = []
    for (gid, sdate, att_id), bucket in grouped.items():
        first_log = bucket[0]
        last_log = bucket[-1]
        guard = first_log.guard
        att = first_log.attendance
        site = first_log.site or (guard.site if guard else None)

        # Evaluate distances & geofence status against active configured threshold
        dists: List[float] = []
        out_pings: List[GuardLocationLog] = []
        for p in bucket:
            if p.distance_meters is None and site and site.latitude is not None and site.longitude is not None:
                d_val, g_stat = evaluate_site_geofence(p.latitude, p.longitude, site, threshold_meters=threshold_m)
                p.distance_meters = d_val
                p.geofence_status = g_stat
            if p.distance_meters is not None:
                dist_f = float(p.distance_meters)
                dists.append(dist_f)
                p.geofence_status = "OUT_OF_SITE" if dist_f > threshold_m else "WITHIN_SITE"
            if p.geofence_status == "OUT_OF_SITE":
                out_pings.append(p)

        max_dist = round(max(dists), 1) if dists else None
        latest_dist = round(float(last_log.distance_meters), 1) if last_log.distance_meters is not None else max_dist

        out_count = len(out_pings)
        out_mins = sum(2 if (p.source or "").upper() == "AUTO_2MIN" else 30 for p in out_pings)
        if out_count > 0:
            geo_status = "OUT_OF_SITE"
        elif dists:
            geo_status = "WITHIN_SITE"
        else:
            geo_status = last_log.geofence_status or ("NO_SITE_COORDS" if (not site or site.latitude is None) else "WITHIN_SITE")

        statuses = {p.audit_status for p in bucket if p.audit_status}
        if "FLAGGED" in statuses:
            audit_status = "FLAGGED"
        elif out_count > 0 and "PENDING_REVIEW" in statuses:
            audit_status = "PENDING_REVIEW"
        elif "APPROVED" in statuses:
            audit_status = "APPROVED"
        elif out_count > 0:
            audit_status = "PENDING_REVIEW"
        else:
            audit_status = "AUTO_OK"

        notes_vals = [p.audit_notes for p in bucket if p.audit_notes]
        rep_id = out_pings[-1].id if out_pings else last_log.id
        prefix = "GEO" if out_count > 0 else "LOC"

        if att and att.actual_clock_in:
            in_lbl = att.actual_clock_in.strftime("%H:%M")
            out_lbl = att.actual_clock_out.strftime("%H:%M") if att.actual_clock_out else "Active"
            shift_time = f"{in_lbl} - {out_lbl} EAT"
        else:
            t1 = first_log.recorded_at.strftime("%H:%M")
            t2 = last_log.recorded_at.strftime("%H:%M")
            shift_time = f"{t1} - {t2} EAT" if t1 != t2 else f"{t1} EAT"

        if status_filter:
            sf = status_filter.strip().upper()
            if sf == "OUT_OF_SITE" and geo_status != "OUT_OF_SITE":
                continue
            if sf == "WITHIN_SITE" and geo_status != "WITHIN_SITE":
                continue

        shift_obj = att.shift if (att and att.shift) else None
        timeline_slots, captured_slots = _build_shift_gps_timeline(
            shift_obj=shift_obj,
            sdate=sdate,
            bucket=bucket,
            current_eat=server_now_eat,
            expected_slots=24,
        )

        results.append(GeofenceAuditEntryResponse(
            alert_id=f"{prefix}-{rep_id}",
            representative_log_id=rep_id,
            guard_id=gid,
            guard_name=f"{guard.full_name} ({guard.employee_number})" if guard else f"Guard #{gid}",
            employee_number=guard.employee_number if guard else None,
            site_id=site.id if site else None,
            site_name=site.site_name if site else "Assigned Site",
            site_latitude=site.latitude if site else None,
            site_longitude=site.longitude if site else None,
            attendance_id=att_id,
            shift_date=sdate.strftime("%Y-%m-%d"),
            shift_time=shift_time,
            geofence_status=geo_status,
            max_distance_meters=max_dist,
            latest_distance_meters=latest_dist,
            out_of_site_pings=out_count,
            out_of_site_duration_minutes=out_mins,
            total_pings=len(bucket),
            offline_queued_pings=sum(1 for p in bucket if p.offline_queued),
            audit_status=audit_status,
            audit_notes=notes_vals[-1] if notes_vals else None,
            threshold_meters=threshold_m,
            expected_interval_minutes=30,
            expected_pings_per_shift=24,
            captured_slots_count=captured_slots,
            shift_timeline=timeline_slots,
            logs=[_to_location_log_response(p) for p in bucket],
        ))

    # Prioritize OUT_OF_SITE / PENDING_REVIEW entries first, then newest shift_date
    results.sort(
        key=lambda r: (
            1 if r.geofence_status == "OUT_OF_SITE" else 0,
            1 if r.audit_status in ("PENDING_REVIEW", "FLAGGED") else 0,
            r.shift_date,
            r.representative_log_id,
        ),
        reverse=True,
    )
    return results[:limit]


@router.post("/geofence-audit/decision")
def decide_geofence_audit(
    payload: GeofenceAuditDecisionRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_supervisor)
):
    """Approve/Acknowledge or Flag a guard's shift location logs during geofence auditing."""
    decision = (payload.decision or "").strip().upper()
    if decision not in ("APPROVED", "FLAGGED"):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Decision must be APPROVED or FLAGGED.")

    role_upper = (current_user.role or "").upper()
    if role_upper == UserRole.SUPERVISOR.value:
        if not is_guard_under_supervisor(db, payload.guard_id, current_user.id):
            raise HTTPException(status_code=403, detail="Not authorized to audit this guard.")

    day_start = datetime.combine(payload.shift_date, datetime.min.time())
    day_end = day_start + timedelta(days=1)

    query = db.query(GuardLocationLog).filter(GuardLocationLog.guard_id == payload.guard_id)
    if payload.attendance_id:
        query = query.filter(GuardLocationLog.attendance_id == payload.attendance_id)
    else:
        query = query.filter(
            GuardLocationLog.recorded_at >= day_start,
            GuardLocationLog.recorded_at < day_end,
        )

    rows = query.all()
    if not rows:
        raise HTTPException(status_code=404, detail="No location tracking records found for this shift.")

    now = now_eat()
    for row in rows:
        row.audit_status = decision
        if payload.notes:
            row.audit_notes = payload.notes[:500]
        row.reviewed_by_user_id = current_user.id
        row.reviewed_at = now

    db.add(AuditLog(
        user_id=current_user.id,
        user_name=current_user.email,
        role=current_user.role,
        action=f"GEOFENCE_AUDIT_{decision}",
        target_entity="GuardLocationLog",
        target_id=f"guard:{payload.guard_id}:{payload.shift_date}",
        reason=f"Geofence location audit set to {decision} for Guard #{payload.guard_id} on {payload.shift_date}: {payload.notes or ''}".strip(),
    ))
    db.commit()
    return {"updated_pings": len(rows), "audit_status": decision}


@router.put("/{attendance_id}/correct", response_model=AttendanceResponse)
def correct_attendance_record(
    attendance_id: int,
    payload: AttendanceCorrectionRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_supervisor)
):
    """
    Mandate endpoint to correct attendance record.
    Accessible to ADMIN, HR, and FIELD SUPERVISORS for their assigned guards.
    """
    att = db.query(Attendance).filter(Attendance.id == attendance_id).first()
    if not att:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Attendance record not found")

    check_period_not_locked(db, att.shift_date)

    role_upper = (current_user.role or "").upper()
    if role_upper == UserRole.SUPERVISOR.value:
        if not is_guard_under_supervisor(db, att.guard_id, current_user.id, att.site_id):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Supervisor Mandate Restriction: You are only authorized to correct attendance records for guards under your supervision or assigned sites."
            )

    att.actual_clock_in = payload.actual_clock_in
    att.actual_clock_out = payload.actual_clock_out
    att.status = payload.status

    actor_label = "Supervisor" if role_upper == UserRole.SUPERVISOR.value else "Admin"
    user_name_display = current_user.full_name or current_user.email
    att.notes = f"Corrected by {actor_label} ({user_name_display}): {payload.reason}"

    if att.status in ["ABSENT", "OFF"]:
        att.regular_hours = 0.0
        att.overtime_hours = 0.0
    elif att.actual_clock_in and att.actual_clock_out:
        shift_duration = 12.0
        if att.shift_id:
            shift = db.query(Shift).filter(Shift.id == att.shift_id).first()
            if shift:
                shift_duration = shift.duration_hours
        reg_hrs, ot_hrs = calculate_shift_hours(att.actual_clock_in, att.actual_clock_out, shift_duration)
        att.regular_hours = reg_hrs
        att.overtime_hours = ot_hrs
    else:
        att.regular_hours = 0.0
        att.overtime_hours = 0.0

    sync_overtime_claim(db, att)

    audit_entry = AuditLog(
        user_id=current_user.id,
        user_name=current_user.email,
        role=current_user.role,
        action="CORRECT_ATTENDANCE",
        target_entity="Attendance",
        target_id=str(att.id),
        reason=f"Attendance #{att.id} (Guard #{att.guard_id}) corrected by {actor_label} ({current_user.email}): {payload.reason}"
    )
    db.add(audit_entry)

    db.commit()
    db.refresh(att)
    return att


@router.get("", response_model=List[AttendanceResponse])
def list_attendance_records(
    guard_id: Optional[int] = Query(None),
    site_id: Optional[int] = Query(None),
    shift_id: Optional[int] = Query(None),
    shift_type: Optional[str] = Query(None),
    is_night_shift: Optional[bool] = Query(None),
    shift_date: Optional[date] = Query(None),
    start_date: Optional[date] = Query(None),
    end_date: Optional[date] = Query(None),
    search: Optional[str] = Query(None),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user)
):
    """Fetch attendance records matching Screen 9 with site and shift type filtering."""
    process_expired_shifts_with_grace(db, grace_minutes=10)
    query = db.query(Attendance).options(
        joinedload(Attendance.guard),
        joinedload(Attendance.site),
        joinedload(Attendance.shift)
    )

    if current_user.role == UserRole.GUARD.value:
        query = query.filter(Attendance.guard_id == current_user.guard_id)
    elif current_user.role == UserRole.SUPERVISOR.value:
        sup_site_ids = [s[0] for s in db.query(Site.id).filter(Site.supervisor_id == current_user.id).all()]
        assigned_guard_ids = [g[0] for g in db.query(Guard.id).filter(
            (Guard.supervisor_id == current_user.id) | (Guard.primary_site_id.in_(sup_site_ids))
        ).all()]
        if sup_site_ids:
            query = query.filter(
                (Attendance.guard_id.in_(assigned_guard_ids)) | (Attendance.site_id.in_(sup_site_ids))
            )
        else:
            query = query.filter(Attendance.guard_id.in_(assigned_guard_ids))
    elif guard_id:
        query = query.filter(Attendance.guard_id == guard_id)

    if site_id:
        query = query.filter(Attendance.site_id == site_id)
    if shift_id:
        query = query.filter(Attendance.shift_id == shift_id)

    if is_night_shift is not None:
        query = query.join(Attendance.shift).filter(Shift.is_night_shift == is_night_shift)
    elif shift_type:
        st = shift_type.strip().upper()
        if st in ["NIGHT", "TRUE", "1"]:
            query = query.join(Attendance.shift).filter(Shift.is_night_shift.is_(True))
        elif st in ["DAY", "FALSE", "0"]:
            query = query.join(Attendance.shift).filter(Shift.is_night_shift.is_(False))
        else:
            query = query.join(Attendance.shift).filter(Shift.shift_type == st)

    if shift_date:
        query = query.filter(Attendance.shift_date == shift_date)
    if start_date:
        query = query.filter(Attendance.shift_date >= start_date)
    if end_date:
        query = query.filter(Attendance.shift_date <= end_date)

    if search:
        search_term = f"%{search.strip()}%"
        query = query.join(Attendance.guard).outerjoin(Attendance.site).filter(
            (Guard.full_name.ilike(search_term)) |
            (Guard.employee_number.ilike(search_term)) |
            (Site.site_name.ilike(search_term))
        )

    return query.order_by(Attendance.shift_date.desc(), Attendance.id.desc()).all()




# ==================== SUPER GUARD SITE MANDATE ====================

def _resolve_super_guard(db: Session, current_user: User):
    """Helper to verify caller is a Super Guard and get their assigned site."""
    if current_user.role in [UserRole.ADMIN.value, UserRole.SUPERVISOR.value, UserRole.OPERATIONAL_MANAGER.value]:
        first_site = db.query(Site).first()
        acting_guard = db.query(Guard).first()
        return (acting_guard, first_site)

    if not current_user.guard_id:
        raise HTTPException(status_code=403, detail="User account is not linked to a guard profile.")

    guard = db.query(Guard).filter(Guard.id == current_user.guard_id).first()
    if not guard:
        raise HTTPException(status_code=404, detail="Guard profile not found.")

    site = None
    if guard.primary_site_id:
        site = db.query(Site).filter(Site.id == guard.primary_site_id).first()
    if not site:
        site = db.query(Site).filter(Site.super_guard_id == guard.id).first()

    has_mandate = bool(getattr(guard, "is_super_guard", False) and site and site.super_guard_id == guard.id)
    if not has_mandate:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Super Guard Mandate Required: You do not have authorization to clock in/out fellow guards at this site."
        )

    return (guard, site)


@router.get("/super-guard/guards")
def list_super_guard_site_guards(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user)
):
    """
    Returns all guards stationed at the Super Guard's assigned site along with their today clock-in status.
    Designed so the Super Guard can sign in/out guards who do not own smartphones.
    """
    super_guard, site = _resolve_super_guard(db, current_user)
    if not site:
        raise HTTPException(status_code=400, detail="Super Guard has no site assigned.")

    today = today_eat()
    now = now_eat()
    stationed_guards = db.query(Guard).filter(
        Guard.primary_site_id == site.id,
        Guard.status == "ACTIVE"
    ).order_by(Guard.full_name.asc()).all()

    results = []
    for g in stationed_guards:
        eff_date = resolve_effective_shift_date(now, g.shift)
        today_att = get_active_open_attendance(db, g.id, as_of=now) or db.query(Attendance).filter(
            Attendance.guard_id == g.id,
            Attendance.shift_date == eff_date
        ).first()

        is_in = bool(today_att and today_att.actual_clock_in and not today_att.actual_clock_out)
        is_completed = bool(today_att and today_att.actual_clock_in and today_att.actual_clock_out)
        shift_name = g.shift.name if g.shift else "Unassigned"
        
        results.append({
            "guard_id": g.id,
            "employee_number": g.employee_number,
            "full_name": g.full_name,
            "phone": g.phone,
            "shift_name": shift_name,
            "is_super_guard": bool(getattr(g, "is_super_guard", False)),
            "is_clocked_in": is_in,
            "is_completed": is_completed,
            "clock_in_time": today_att.actual_clock_in.strftime("%H:%M") if (today_att and today_att.actual_clock_in) else None,
            "clock_out_time": today_att.actual_clock_out.strftime("%H:%M") if (today_att and today_att.actual_clock_out) else None,
            "hours_worked": today_att.regular_hours if today_att else 0.0,
            "status": today_att.status if today_att else "NOT_CLOCKED_IN"
        })

    return {
        "site_id": site.id,
        "site_name": site.site_name,
        "super_guard_name": super_guard.full_name if super_guard else current_user.email,
        "total_stationed": len(results),
        "guards": results,
        "stationed_guards": results
    }


@router.post("/super-guard/guards/{target_guard_id}/clock-in")
def super_guard_mandate_clock_in(
    target_guard_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user)
):
    """
    Super Guard clocks in a stationed guard at their site who does not possess a smartphone.
    """
    super_guard, site = _resolve_super_guard(db, current_user)
    target_guard = db.query(Guard).filter(Guard.id == target_guard_id).first()
    if not target_guard:
        raise HTTPException(status_code=404, detail="Guard not found")

    if site and target_guard.primary_site_id != site.id and current_user.role not in [UserRole.ADMIN.value, UserRole.SUPERVISOR.value, UserRole.OPERATIONAL_MANAGER.value]:
        raise HTTPException(
            status_code=403,
            detail=f"Guard '{target_guard.full_name}' is stationed at another site. You only have mandate for {site.site_name}."
        )

    today = today_eat()
    now = now_eat()

    check_period_not_locked(db, today)

    # 1. Automatically close genuinely expired unclosed shifts from previous days
    auto_close_past_unclosed_shifts(db, target_guard.id, today)

    # 2. Check if target guard already has an active open clock-in (including overnight shift)
    active_open = get_active_open_attendance(db, target_guard.id, as_of=now)
    if active_open:
        raise HTTPException(
            status_code=400,
            detail=f"Guard '{target_guard.full_name}' is already clocked in at {active_open.actual_clock_in.strftime('%H:%M')}."
        )

    resolved_shift_id = target_guard.shift_id or 1
    shift_obj = db.query(Shift).filter(Shift.id == resolved_shift_id).first()
    eff_shift_date = resolve_effective_shift_date(now, shift_obj)
    morning_block = get_night_shift_morning_block_reason(db, target_guard.id, now, shift_obj)
    if morning_block:
        raise HTTPException(status_code=400, detail=morning_block)

    leave_off_block = get_guard_active_leave_or_off_block(db, target_guard.id, eff_shift_date)
    if leave_off_block:
        raise HTTPException(status_code=400, detail=leave_off_block)

    resolved_site_id = target_guard.primary_site_id or (site.id if site else 1)

    mandate_note = f"Mandate Clock-In by Super Guard {super_guard.full_name if super_guard else current_user.email} (No smartphone)"

    att = db.query(Attendance).filter(
        Attendance.guard_id == target_guard.id,
        Attendance.shift_date == eff_shift_date
    ).first()

    if not att:
        att = Attendance(
            guard_id=target_guard.id,
            shift_id=resolved_shift_id,
            site_id=resolved_site_id,
            shift_date=eff_shift_date,
            actual_clock_in=now,
            actual_clock_out=None,
            status="PRESENT",
            regular_hours=12.0,
            overtime_hours=0.0,
            notes=mandate_note
        )
        db.add(att)
    else:
        att.actual_clock_in = now
        att.actual_clock_out = None
        att.status = "PRESENT"
        att.regular_hours = 12.0
        att.overtime_hours = 0.0
        att.notes = mandate_note

    audit = AuditLog(
        user_id=current_user.id,
        user_name=current_user.email,
        role=current_user.role,
        action="SUPER_GUARD_MANDATE_CLOCK_IN",
        target_entity="Attendance",
        target_id=str(target_guard.id),
        reason=f"Super Guard clocked in {target_guard.full_name} at site {site.site_name if site else ''}"
    )
    tag_attendance_lateness_on_clock_in(db, att)
    db.add(audit)
    db.commit()
    db.refresh(att)
    evaluate_habitual_lateness_on_clock_in(db, target_guard.id)

    return {
        "message": f"Successfully clocked in {target_guard.full_name} under Super Guard mandate.",
        "guard_id": target_guard.id,
        "guard_name": target_guard.full_name,
        "clock_in_time": now.strftime("%H:%M:%S"),
        "shift_date": str(today),
        "status": att.status
    }


@router.post("/super-guard/guards/{target_guard_id}/clock-out")
def super_guard_mandate_clock_out(
    target_guard_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user)
):
    """
    Super Guard clocks out a stationed guard at their site who does not possess a smartphone.
    """
    super_guard, site = _resolve_super_guard(db, current_user)
    target_guard = db.query(Guard).filter(Guard.id == target_guard_id).first()
    if not target_guard:
        raise HTTPException(status_code=404, detail="Guard not found")

    if site and target_guard.primary_site_id != site.id and current_user.role not in [UserRole.ADMIN.value, UserRole.SUPERVISOR.value, UserRole.OPERATIONAL_MANAGER.value]:
        raise HTTPException(
            status_code=403,
            detail=f"Guard '{target_guard.full_name}' is stationed at another site. You only have mandate for {site.site_name}."
        )

    today = today_eat()
    now = now_eat()

    att = db.query(Attendance).filter(
        Attendance.guard_id == target_guard.id,
        Attendance.actual_clock_in.isnot(None),
        Attendance.actual_clock_out.is_(None)
    ).order_by(Attendance.shift_date.desc()).first()

    if not att:
        today_att = db.query(Attendance).filter(
            Attendance.guard_id == target_guard.id,
            Attendance.shift_date == today
        ).first()
        if today_att and today_att.actual_clock_out:
            raise HTTPException(status_code=400, detail=f"Guard '{target_guard.full_name}' is already clocked out.")
        raise HTTPException(status_code=400, detail=f"No active clock-in session found for guard '{target_guard.full_name}'.")

    att.actual_clock_out = now
    shift_duration = 12.0
    if att.shift_id:
        s_obj = db.query(Shift).filter(Shift.id == att.shift_id).first()
        if s_obj and s_obj.duration_hours:
            shift_duration = s_obj.duration_hours

    reg_hrs, ot_hrs = calculate_shift_hours(att.actual_clock_in, att.actual_clock_out, shift_duration)
    att.regular_hours = reg_hrs
    att.overtime_hours = ot_hrs
    att.notes = (att.notes or "") + f" | Mandate Clock-Out by Super Guard {super_guard.full_name if super_guard else current_user.email}"
    sync_overtime_claim(db, att)

    audit = AuditLog(
        user_id=current_user.id,
        user_name=current_user.email,
        role=current_user.role,
        action="SUPER_GUARD_MANDATE_CLOCK_OUT",
        target_entity="Attendance",
        target_id=str(target_guard.id),
        reason=f"Super Guard clocked out {target_guard.full_name} (Hours: {reg_hrs}h, OT: {ot_hrs}h)"
    )
    db.add(audit)
    db.commit()
    db.refresh(att)

    return {
        "message": f"Successfully clocked out {target_guard.full_name} under Super Guard mandate.",
        "guard_id": target_guard.id,
        "guard_name": target_guard.full_name,
        "clock_out_time": now.strftime("%H:%M:%S"),
        "regular_hours": att.regular_hours,
        "overtime_hours": att.overtime_hours,
        "status": att.status
    }
