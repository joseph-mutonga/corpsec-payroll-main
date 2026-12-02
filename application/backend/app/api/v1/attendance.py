import calendar
import gzip
import json
import struct
import uuid as uuid_lib
from datetime import datetime, date, timedelta, timezone
from typing import List, Optional, Dict, Any, Tuple
from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import or_
from sqlalchemy.orm import Session, joinedload

from application.backend.app.api.deps import (
    get_db, require_admin, require_guard, get_current_user,
    require_admin_or_supervisor
)
from application.backend.app.core.security import decode_access_token
from application.backend.app.core.timezone import EAT_TZ, now_eat, today_eat, to_eat_naive
from application.backend.app.models.attendance import Attendance
from application.backend.app.models.guard import Guard
from application.backend.app.models.guard_location import GuardLocationLog, FailedLocationSync
from application.backend.app.models.guard_telemetry import ClientErrorReport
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
    monitor_silent_active_shifts,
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
locations_router = APIRouter(prefix="/locations", tags=["Location Sync Engine"])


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
    client_uuid: Optional[str] = None,
    speed: Optional[float] = None,
    heading: Optional[float] = None,
    battery_level: Optional[float] = None,
    audit_notes: Optional[str] = None,
    event_type: Optional[str] = None,
) -> Optional[GuardLocationLog]:
    """Persist a GPS coordinate with Haversine site geofence evaluation (idempotent per client_uuid or guard+timestamp)."""
    norm_uuid = str(client_uuid).strip()[:64] if client_uuid else None
    existing = None
    if norm_uuid:
        existing = db.query(GuardLocationLog).filter(
            GuardLocationLog.guard_id == guard.id,
            GuardLocationLog.client_uuid == norm_uuid,
        ).first()
    if not existing:
        existing = db.query(GuardLocationLog).filter(
            GuardLocationLog.guard_id == guard.id,
            GuardLocationLog.recorded_at == rec_at,
        ).first()
    if existing:
        updated = False
        if norm_uuid and not existing.client_uuid:
            existing.client_uuid = norm_uuid
            updated = True
        if existing.attendance_id is None and attendance_id is not None:
            existing.attendance_id = attendance_id
            if not existing.site_id and site_id:
                existing.site_id = site_id
            updated = True
        if updated:
            db.flush()
            return existing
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

    # Evaluate GPS fix quality: >100m accuracy OR implied jump speed >100 km/h
    quality_flag = "VALID"
    implied_speed_kmh: Optional[float] = None
    note_parts: List[str] = [audit_notes] if audit_notes else []

    prev_valid = (
        db.query(GuardLocationLog)
        .filter(
            GuardLocationLog.guard_id == guard.id,
            GuardLocationLog.recorded_at < rec_at,
            GuardLocationLog.recorded_at >= rec_at - timedelta(hours=12),
            GuardLocationLog.quality_flag == "VALID",
        )
        .order_by(GuardLocationLog.recorded_at.desc(), GuardLocationLog.id.desc())
        .first()
    )
    if prev_valid and prev_valid.recorded_at:
        dt_hours = (rec_at - to_eat_naive(prev_valid.recorded_at)).total_seconds() / 3600.0
        if dt_hours > 0.0002:
            jump_m = calculate_haversine_meters(prev_valid.latitude, prev_valid.longitude, latitude, longitude)
            implied_speed_kmh = round((jump_m / 1000.0) / dt_hours, 1)

    if accuracy is not None and float(accuracy) > 100.0:
        quality_flag = "LOW_ACCURACY"
        audit_status = "FLAGGED"
        note_parts.append(f"Low GPS accuracy (±{int(round(float(accuracy)))}m > 100m)")
    elif implied_speed_kmh is not None and implied_speed_kmh > 100.0:
        quality_flag = "GPS_DRIFT"
        audit_status = "FLAGGED"
        note_parts.append(f"GPS drift jump detected ({implied_speed_kmh:.1f} km/h > 100 km/h)")

    merged_notes = " | ".join(p for p in note_parts if p)[:500] or None

    log_entry = GuardLocationLog(
        guard_id=guard.id,
        attendance_id=resolved_att_id,
        client_uuid=norm_uuid,
        site_id=resolved_site_id,
        latitude=latitude,
        longitude=longitude,
        accuracy=accuracy,
        speed=speed,
        heading=heading,
        battery_level=battery_level,
        distance_meters=dist_m,
        geofence_status=geo_status,
        audit_status=audit_status,
        audit_notes=merged_notes,
        recorded_at=rec_at,
        synced_at=server_now,
        offline_queued=bool(offline_queued),
        source=(source or "AUTO_30MIN")[:32],
        event_type=str(event_type)[:48] if event_type else None,
        quality_flag=quality_flag,
        implied_speed_kmh=implied_speed_kmh,
    )
    db.add(log_entry)
    db.flush()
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


def _attach_orphan_gps_logs(db: Session, att: Attendance) -> int:
    """Attach any orphan GPS pings (attendance_id IS NULL) recorded during an attendance window."""
    if not att or not att.id or not att.actual_clock_in:
        return 0
    c_in = to_eat_naive(att.actual_clock_in)
    win_start = c_in - timedelta(minutes=15)
    win_end = (
        to_eat_naive(att.actual_clock_out) + timedelta(minutes=30)
        if att.actual_clock_out
        else c_in + timedelta(hours=15)
    )
    orphans = (
        db.query(GuardLocationLog)
        .filter(
            GuardLocationLog.guard_id == att.guard_id,
            GuardLocationLog.attendance_id.is_(None),
            GuardLocationLog.recorded_at >= win_start,
            GuardLocationLog.recorded_at <= win_end,
        )
        .all()
    )
    if not orphans:
        return 0
    for row in orphans:
        row.attendance_id = att.id
        if not row.site_id and att.site_id:
            row.site_id = att.site_id
    db.commit()
    return len(orphans)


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

    if existing and offline_queued and existing.actual_clock_in:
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
            _attach_orphan_gps_logs(db, existing)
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
    _attach_orphan_gps_logs(db, existing)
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
    client_uuid: Optional[str] = None
    speed: Optional[float] = None
    heading: Optional[float] = None
    battery_level: Optional[float] = None
    audit_notes: Optional[str] = None
    event_type: Optional[str] = None


class LocationPingRequest(BaseModel):
    pings: Optional[List[LocationPingItem]] = None
    latitude: Optional[float] = None
    longitude: Optional[float] = None
    accuracy: Optional[float] = None
    recorded_at: Optional[datetime] = None
    offline_queued: bool = False
    attendance_id: Optional[int] = None
    source: str = "AUTO_30MIN"
    client_uuid: Optional[str] = None
    speed: Optional[float] = None
    heading: Optional[float] = None
    battery_level: Optional[float] = None
    audit_notes: Optional[str] = None
    event_type: Optional[str] = None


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
    event_type: Optional[str] = None
    quality_flag: str = "VALID"
    implied_speed_kmh: Optional[float] = None

    model_config = ConfigDict(from_attributes=True)


class InterpolatedPointResponse(BaseModel):
    recorded_at: datetime
    latitude: float
    longitude: float
    distance_meters: Optional[float] = None
    geofence_status: str = "WITHIN_SITE"
    interpolated: bool = True
    source: str = "INTERPOLATED_5MIN"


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
    received_pings_count: int = 0
    backfilled_gaps_count: int = 0
    low_accuracy_count: int = 0
    drift_count: int = 0
    completeness_pct: float = 0.0
    interpolated_trail: List[InterpolatedPointResponse] = []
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
    Evaluate any shifts past their 10-minute grace period plus active silent shifts (>90m with zero pings)
    and return operational notifications scoped to Admin, HR, or the responsible Supervisor.
    """
    process_expired_shifts_with_grace(db, grace_minutes=10)
    monitor_silent_active_shifts(db, silence_minutes=90)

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


def _ingest_location_ping_items(
    db: Session,
    guard: Guard,
    items: List[LocationPingItem],
) -> Dict[str, Any]:
    """Ingest location items idempotently (deduplicated by client_uuid or guard+recorded_at)."""
    server_now = now_eat()
    threshold_m = get_geofence_audit_threshold_meters(db)
    saved_count = 0
    skipped_count = 0
    out_of_site_count = 0
    max_distance_meters: Optional[float] = None
    latest_ts: Optional[datetime] = None
    synced_uuids: List[str] = []

    seen_rec_at = set()
    seen_uuids = set()
    for item in items:
        if not (-90.0 <= item.latitude <= 90.0) or not (-180.0 <= item.longitude <= 180.0):
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid GPS coordinates.")

        rec_at = to_eat_naive(item.recorded_at) if item.recorded_at else server_now
        if rec_at > server_now + timedelta(minutes=10):
            rec_at = server_now
        norm_uuid = str(item.client_uuid).strip()[:64] if item.client_uuid else None
        if (norm_uuid and norm_uuid in seen_uuids) or (not norm_uuid and rec_at in seen_rec_at):
            skipped_count += 1
            if norm_uuid:
                synced_uuids.append(norm_uuid)
            continue
        if norm_uuid:
            seen_uuids.add(norm_uuid)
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
            client_uuid=norm_uuid,
            speed=item.speed,
            heading=item.heading,
            battery_level=item.battery_level,
            audit_notes=item.audit_notes,
            event_type=item.event_type,
        )
        if not log_entry:
            skipped_count += 1
            if norm_uuid:
                synced_uuids.append(norm_uuid)
            continue

        if norm_uuid:
            synced_uuids.append(norm_uuid)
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
        "synced_uuids": synced_uuids,
        "out_of_site_count": out_of_site_count,
        "max_distance_meters": max_distance_meters,
        "threshold_meters": threshold_m,
        "latest_recorded_at": latest_ts.isoformat() if latest_ts else None,
    }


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
            client_uuid=payload.client_uuid,
            speed=payload.speed,
            heading=payload.heading,
            battery_level=payload.battery_level,
            audit_notes=payload.audit_notes,
            event_type=payload.event_type,
        )]
    else:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="No GPS coordinates supplied.")

    return _ingest_location_ping_items(db, guard, items)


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
        event_type=getattr(l, "event_type", None),
        quality_flag=getattr(l, "quality_flag", None) or "VALID",
        implied_speed_kmh=getattr(l, "implied_speed_kmh", None),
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
            or_(
                (GuardLocationLog.recorded_at >= day_start) & (GuardLocationLog.recorded_at < day_end),
                GuardLocationLog.attendance.has(Attendance.shift_date == shift_date),
            )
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


@router.get("/data-completeness")
def get_tracking_data_completeness(
    shift_date: Optional[date] = Query(None),
    start_date: Optional[date] = Query(None),
    end_date: Optional[date] = Query(None),
    limit: int = Query(100, ge=1, le=500),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_supervisor),
):
    """
    Admin / Supervisor Data Completeness report per guard per shift:
    expected pings vs received pings vs backfilled gaps vs quality flags (low accuracy / drift).
    """
    att_query = db.query(Attendance).options(
        joinedload(Attendance.guard),
        joinedload(Attendance.site),
        joinedload(Attendance.shift),
    ).filter(Attendance.actual_clock_in.isnot(None))

    if (current_user.role or "").upper() == UserRole.SUPERVISOR.value:
        assigned_gids = _get_supervisor_guard_ids(db, current_user.id)
        if not assigned_gids:
            return []
        att_query = att_query.filter(Attendance.guard_id.in_(assigned_gids))

    if shift_date:
        att_query = att_query.filter(Attendance.shift_date == shift_date)
    else:
        if start_date:
            att_query = att_query.filter(Attendance.shift_date >= start_date)
        if end_date:
            att_query = att_query.filter(Attendance.shift_date <= end_date)

    atts = att_query.order_by(Attendance.shift_date.desc(), Attendance.id.desc()).limit(limit).all()
    if not atts:
        return []

    att_ids = [a.id for a in atts]
    logs = db.query(GuardLocationLog).filter(GuardLocationLog.attendance_id.in_(att_ids)).all()
    logs_by_att: Dict[int, List[GuardLocationLog]] = {}
    for l in logs:
        logs_by_att.setdefault(l.attendance_id, []).append(l)

    now_dt = now_eat()
    summary_rows: List[Dict[str, Any]] = []
    for att in atts:
        bucket = sorted(logs_by_att.get(att.id, []), key=lambda x: to_eat_naive(x.recorded_at))
        shift_hours = float(att.shift.duration_hours) if (att.shift and att.shift.duration_hours) else 12.0
        expected_slots = max(1, int(round(shift_hours * 2)))
        _, captured_slots = _build_shift_gps_timeline(
            shift_obj=att.shift,
            sdate=att.shift_date,
            bucket=bucket,
            current_eat=now_dt,
            expected_slots=expected_slots,
        )
        valid_cnt = sum(1 for p in bucket if (getattr(p, "quality_flag", None) or "VALID") == "VALID")
        gap_cnt = sum(1 for p in bucket if (p.source or "").upper() in ("GAP_BACKFILL", "STATIONARY"))
        low_acc_cnt = sum(1 for p in bucket if (getattr(p, "quality_flag", None) or "VALID") == "LOW_ACCURACY")
        drift_cnt = sum(1 for p in bucket if (getattr(p, "quality_flag", None) or "VALID") == "GPS_DRIFT")
        native_cnt = sum(1 for p in bucket if (p.source or "").lower() == "native")
        pwa_cnt = sum(1 for p in bucket if (p.source or "").lower() in ("pwa", "auto_30min", "auto_2min"))
        if native_cnt > 0 and pwa_cnt > 0:
            tracking_source = "MIXED"
        elif native_cnt > 0:
            tracking_source = "NATIVE"
        elif pwa_cnt > 0 or valid_cnt > 0:
            tracking_source = "PWA"
        else:
            tracking_source = "NONE"
        last_ping_src = bucket[-1].source if bucket else None
        completeness_pct = round(min(100.0, (captured_slots / float(expected_slots)) * 100.0), 1)
        summary_rows.append({
            "attendance_id": att.id,
            "guard_id": att.guard_id,
            "guard_name": att.guard.full_name if att.guard else f"Guard #{att.guard_id}",
            "employee_number": att.guard.employee_number if att.guard else None,
            "site_name": att.site.site_name if att.site else "Assigned Site",
            "shift_date": att.shift_date.isoformat(),
            "expected_pings": expected_slots,
            "received_pings": valid_cnt,
            "captured_slots": captured_slots,
            "backfilled_gaps": gap_cnt,
            "low_accuracy_flags": low_acc_cnt,
            "drift_flags": drift_cnt,
            "native_pings": native_cnt,
            "pwa_pings": pwa_cnt,
            "other_pings": max(0, valid_cnt - native_cnt - pwa_cnt),
            "tracking_source": tracking_source,
            "last_ping_source": last_ping_src,
            "completeness_pct": completeness_pct,
            "below_target": completeness_pct < 95.0,
        })

    return summary_rows


@router.get("/pilot-summary")
def get_tracking_pilot_summary(
    start_date: Optional[date] = Query(None),
    end_date: Optional[date] = Query(None),
    guard_ids: Optional[str] = Query(None),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_supervisor),
):
    """
    7-Day Native vs. PWA Pilot Summary aggregating per-guard coverage %, average gap length,
    GAP_BACKFILL count, permission revocation events, and battery-optimization state.
    """
    now_dt = now_eat()
    eff_end = end_date or today_eat()
    eff_start = start_date or (eff_end - timedelta(days=6))

    att_query = (
        db.query(Attendance)
        .options(joinedload(Attendance.guard), joinedload(Attendance.site), joinedload(Attendance.shift))
        .filter(
            Attendance.actual_clock_in.isnot(None),
            Attendance.shift_date >= eff_start,
            Attendance.shift_date <= eff_end,
        )
    )
    if (current_user.role or "").upper() == UserRole.SUPERVISOR.value:
        assigned_gids = _get_supervisor_guard_ids(db, current_user.id)
        if not assigned_gids:
            return {
                "start_date": eff_start.isoformat(),
                "end_date": eff_end.isoformat(),
                "target_pct": 95.0,
                "guards": [],
                "comparison": {
                    "native": {"guard_count": 0, "mean_coverage_pct": 0.0, "guards_meeting_95_target": 0},
                    "pwa": {"guard_count": 0, "mean_coverage_pct": 0.0, "guards_meeting_95_target": 0},
                    "total_guards_below_95": 0,
                    "recommendation": "NO_DATA",
                },
            }
        att_query = att_query.filter(Attendance.guard_id.in_(assigned_gids))

    if guard_ids:
        parsed_ids = [int(x.strip()) for x in guard_ids.split(",") if x.strip().isdigit()]
        if parsed_ids:
            att_query = att_query.filter(Attendance.guard_id.in_(parsed_ids))

    atts = att_query.order_by(Attendance.guard_id.asc(), Attendance.shift_date.asc()).all()
    if not atts:
        return {
            "start_date": eff_start.isoformat(),
            "end_date": eff_end.isoformat(),
            "target_pct": 95.0,
            "guards": [],
            "comparison": {
                "native": {"guard_count": 0, "mean_coverage_pct": 0.0, "guards_meeting_95_target": 0},
                "pwa": {"guard_count": 0, "mean_coverage_pct": 0.0, "guards_meeting_95_target": 0},
                "total_guards_below_95": 0,
                "recommendation": "NO_DATA",
            },
        }

    att_ids = [a.id for a in atts]
    matched_gids = sorted({a.guard_id for a in atts})
    logs = db.query(GuardLocationLog).filter(GuardLocationLog.attendance_id.in_(att_ids)).all()
    logs_by_att: Dict[int, List[GuardLocationLog]] = {}
    for l in logs:
        logs_by_att.setdefault(l.attendance_id, []).append(l)

    window_start_dt = datetime(eff_start.year, eff_start.month, eff_start.day, 0, 0, 0)
    window_end_dt = datetime(eff_end.year, eff_end.month, eff_end.day, 23, 59, 59)
    tel_rows = (
        db.query(ClientErrorReport)
        .filter(
            ClientErrorReport.guard_id.in_(matched_gids),
            ClientErrorReport.occurred_at >= window_start_dt,
            ClientErrorReport.occurred_at <= window_end_dt,
        )
        .order_by(ClientErrorReport.occurred_at.desc(), ClientErrorReport.id.desc())
        .all()
    )

    tel_by_guard: Dict[int, List[ClientErrorReport]] = {}
    for tr in tel_rows:
        if tr.guard_id is not None:
            tel_by_guard.setdefault(tr.guard_id, []).append(tr)

    import re as _re
    per_guard: Dict[int, Dict[str, Any]] = {}
    for att in atts:
        gid = att.guard_id
        if gid not in per_guard:
            per_guard[gid] = {
                "guard_id": gid,
                "guard_name": att.guard.full_name if att.guard else f"Guard #{gid}",
                "employee_number": att.guard.employee_number if att.guard else None,
                "shift_count": 0,
                "expected_pings": 0,
                "received_pings": 0,
                "captured_slots": 0,
                "native_pings": 0,
                "pwa_pings": 0,
                "gap_backfill_count": 0,
                "_gap_minutes": [],
            }
        g_agg = per_guard[gid]
        g_agg["shift_count"] += 1

        bucket = sorted(logs_by_att.get(att.id, []), key=lambda x: to_eat_naive(x.recorded_at))
        shift_hours = float(att.shift.duration_hours) if (att.shift and att.shift.duration_hours) else 12.0
        expected_slots = max(1, int(round(shift_hours * 2)))
        _, captured_slots = _build_shift_gps_timeline(
            shift_obj=att.shift,
            sdate=att.shift_date,
            bucket=bucket,
            current_eat=now_dt,
            expected_slots=expected_slots,
        )
        g_agg["expected_pings"] += expected_slots
        g_agg["captured_slots"] += captured_slots
        g_agg["received_pings"] += sum(1 for p in bucket if (getattr(p, "quality_flag", None) or "VALID") == "VALID")
        g_agg["native_pings"] += sum(1 for p in bucket if (p.source or "").lower() == "native")
        g_agg["pwa_pings"] += sum(1 for p in bucket if (p.source or "").lower() in ("pwa", "auto_30min", "auto_2min"))

        for p in bucket:
            if (p.source or "").upper() == "GAP_BACKFILL":
                g_agg["gap_backfill_count"] += 1
                m_gap = _re.search(r"\((\d+)\s*min\)", p.audit_notes or "")
                if m_gap:
                    g_agg["_gap_minutes"].append(float(m_gap.group(1)))

        for i in range(1, len(bucket)):
            dt_min = (to_eat_naive(bucket[i].recorded_at) - to_eat_naive(bucket[i - 1].recorded_at)).total_seconds() / 60.0
            if dt_min > 35.0:
                g_agg["_gap_minutes"].append(round(dt_min, 1))

    guard_summaries: List[Dict[str, Any]] = []
    for gid in sorted(per_guard.keys()):
        g = per_guard[gid]
        exp_p = max(1, g["expected_pings"])
        cov_pct = round(min(100.0, (g["captured_slots"] / float(exp_p)) * 100.0), 1)
        if g["native_pings"] > 0 and g["pwa_pings"] > 0:
            mode = "MIXED"
        elif g["native_pings"] > 0:
            mode = "NATIVE"
        elif g["pwa_pings"] > 0 or g["received_pings"] > 0:
            mode = "PWA"
        else:
            mode = "NONE"

        gaps = g.pop("_gap_minutes")
        avg_gap = round(sum(gaps) / len(gaps), 1) if gaps else 0.0

        g_tel = tel_by_guard.get(gid, [])
        revoked_cnt = sum(1 for t in g_tel if t.error_type == "PERMISSION_REVOKED")
        limited_cnt = sum(1 for t in g_tel if t.error_type == "PERMISSION_LIMITED")
        plugin_err_cnt = sum(1 for t in g_tel if t.error_type == "native_plugin_error")
        bat_exempt = None
        dev_model = None
        android_rel = None

        for t in g_tel:
            ctx = {}
            dev = {}
            try:
                if t.context_json:
                    ctx = json.loads(t.context_json) or {}
            except Exception:
                ctx = {}
            try:
                if t.device_info_json:
                    dev = json.loads(t.device_info_json) or {}
            except Exception:
                dev = {}
            if not dev_model and dev.get("deviceModel"):
                mfr = dev.get("manufacturer")
                dev_model = f"{mfr} {dev['deviceModel']}".strip() if mfr else str(dev["deviceModel"])
            if not android_rel and (dev.get("androidRelease") or dev.get("androidSdk")):
                android_rel = str(dev.get("androidRelease") or f"API {dev.get('androidSdk')}")
            if bat_exempt is None and t.error_type == "BATTERY_OPTIMIZATION_STATE":
                if "ignoring" in ctx:
                    bat_exempt = bool(ctx["ignoring"])

        g.update({
            "tracking_mode": mode,
            "coverage_pct": cov_pct,
            "below_95_flag": cov_pct < 95.0,
            "meets_95_target": cov_pct >= 95.0,
            "avg_gap_length_minutes": avg_gap,
            "permission_revoked_count": revoked_cnt,
            "permission_limited_count": limited_cnt,
            "native_plugin_error_count": plugin_err_cnt,
            "battery_optimization_exempt": bat_exempt,
            "device_model": dev_model,
            "android_release": android_rel,
        })
        guard_summaries.append(g)

    native_rows = [x for x in guard_summaries if x["tracking_mode"] in ("NATIVE", "MIXED")]
    pwa_rows = [x for x in guard_summaries if x["tracking_mode"] == "PWA"]
    native_mean = round(sum(x["coverage_pct"] for x in native_rows) / len(native_rows), 1) if native_rows else 0.0
    pwa_mean = round(sum(x["coverage_pct"] for x in pwa_rows) / len(pwa_rows), 1) if pwa_rows else 0.0
    below_95_cnt = sum(1 for x in guard_summaries if x["below_95_flag"])

    if native_rows and native_mean >= 95.0 and (not pwa_rows or pwa_mean < 95.0):
        rec = "PROCEED_FULL_ROLLOUT"
    elif native_rows and native_mean < 95.0:
        rec = "INVESTIGATE_DEVICE_KILLS"
    else:
        rec = "MONITORING_IN_PROGRESS"

    return {
        "start_date": eff_start.isoformat(),
        "end_date": eff_end.isoformat(),
        "target_pct": 95.0,
        "guards": guard_summaries,
        "comparison": {
            "native": {
                "guard_count": len(native_rows),
                "mean_coverage_pct": native_mean,
                "guards_meeting_95_target": sum(1 for x in native_rows if x["meets_95_target"]),
            },
            "pwa": {
                "guard_count": len(pwa_rows),
                "mean_coverage_pct": pwa_mean,
                "guards_meeting_95_target": sum(1 for x in pwa_rows if x["meets_95_target"]),
            },
            "total_guards_below_95": below_95_cnt,
            "recommendation": rec,
        },
    }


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
        stationary_range = None
        if (ping.source or "").upper() == "STATIONARY" and ping.audit_notes and "Stationary from " in ping.audit_notes and " to " in ping.audit_notes:
            try:
                body_str = ping.audit_notes.split("Stationary from ", 1)[1]
                s_part, e_part = body_str.split(" to ", 1)
                s_dt = _parse_optional_iso_eat(s_part.strip())
                e_dt = _parse_optional_iso_eat(e_part.split("|", 1)[0].strip())
                if s_dt and e_dt and e_dt >= s_dt:
                    stationary_range = (s_dt, e_dt)
            except Exception:
                stationary_range = None

        if stationary_range:
            st_start, st_end = stationary_range
            for idx, s_dt in enumerate(slot_dts):
                if (st_start - timedelta(minutes=15)) <= s_dt <= (st_end + timedelta(minutes=15)):
                    slot_buckets[idx].append(ping)
            continue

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
    matched_att_ids = {entry.attendance_id for entry in raw_logs_desc if entry.attendance_id}
    if matched_att_ids:
        # Expand overnight shifts so Day-1 and Day-2 pings for any matched attendance_id always stay together
        full_att_logs = (
            db.query(GuardLocationLog)
            .options(
                joinedload(GuardLocationLog.guard).joinedload(Guard.site),
                joinedload(GuardLocationLog.guard).joinedload(Guard.shift),
                joinedload(GuardLocationLog.site),
                joinedload(GuardLocationLog.attendance).joinedload(Attendance.shift),
            )
            .filter(GuardLocationLog.attendance_id.in_(matched_att_ids))
            .order_by(GuardLocationLog.recorded_at.asc(), GuardLocationLog.id.asc())
            .all()
        )
        orphan_logs = [entry for entry in reversed(raw_logs_desc) if not entry.attendance_id]
        raw_logs = sorted(full_att_logs + orphan_logs, key=lambda x: (x.recorded_at, x.id))
    else:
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
        shift_hours = float(shift_obj.duration_hours) if (shift_obj and getattr(shift_obj, "duration_hours", None)) else 12.0
        expected_slots = max(1, int(round(shift_hours * 2)))
        timeline_slots, captured_slots = _build_shift_gps_timeline(
            shift_obj=shift_obj,
            sdate=sdate,
            bucket=bucket,
            current_eat=server_now_eat,
            expected_slots=expected_slots,
        )

        # Constant-velocity linear interpolation every 5 minutes across valid points
        valid_points = [
            p for p in sorted(bucket, key=lambda x: to_eat_naive(x.recorded_at))
            if (getattr(p, "quality_flag", None) or "VALID") == "VALID"
        ]
        interpolated_pts: List[InterpolatedPointResponse] = []
        for idx_p in range(len(valid_points) - 1):
            p_start = valid_points[idx_p]
            p_end = valid_points[idx_p + 1]
            t_start = to_eat_naive(p_start.recorded_at)
            t_end = to_eat_naive(p_end.recorded_at)
            gap_sec = (t_end - t_start).total_seconds()
            if 300 < gap_sec <= 14400:
                step_sec = 300
                steps = int(gap_sec // step_sec)
                for step_k in range(1, steps):
                    alpha = (step_k * step_sec) / gap_sec
                    if alpha >= 0.999:
                        break
                    interp_dt = t_start + timedelta(seconds=step_k * step_sec)
                    i_lat = round(p_start.latitude + alpha * (p_end.latitude - p_start.latitude), 6)
                    i_lng = round(p_start.longitude + alpha * (p_end.longitude - p_start.longitude), 6)
                    i_dist, i_geo = evaluate_site_geofence(i_lat, i_lng, site, threshold_meters=threshold_m)
                    interpolated_pts.append(
                        InterpolatedPointResponse(
                            recorded_at=interp_dt,
                            latitude=i_lat,
                            longitude=i_lng,
                            distance_meters=i_dist,
                            geofence_status=i_geo,
                            interpolated=True,
                            source="INTERPOLATED_5MIN",
                        )
                    )

        low_acc_cnt = sum(1 for p in bucket if (getattr(p, "quality_flag", None) or "VALID") == "LOW_ACCURACY")
        drift_cnt = sum(1 for p in bucket if (getattr(p, "quality_flag", None) or "VALID") == "GPS_DRIFT")
        gap_cnt = sum(1 for p in bucket if (p.source or "").upper() in ("GAP_BACKFILL", "STATIONARY"))
        received_valid = sum(1 for p in bucket if (getattr(p, "quality_flag", None) or "VALID") == "VALID")
        comp_pct = round(min(100.0, (captured_slots / float(expected_slots)) * 100.0), 1) if expected_slots > 0 else 0.0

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
            expected_pings_per_shift=expected_slots,
            captured_slots_count=captured_slots,
            received_pings_count=received_valid,
            backfilled_gaps_count=gap_cnt,
            low_accuracy_count=low_acc_cnt,
            drift_count=drift_cnt,
            completeness_pct=comp_pct,
            interpolated_trail=interpolated_pts,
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


def _parse_optional_iso_eat(val: Any) -> Optional[datetime]:
    if not val:
        return None
    if isinstance(val, datetime):
        return to_eat_naive(val)
    try:
        parsed = datetime.fromisoformat(str(val).replace("Z", "+00:00"))
        return to_eat_naive(parsed)
    except Exception:
        return None


_MSG_PACK_SOURCES = ["AUTO_30MIN", "CLOCK_IN", "CLOCK_OUT", "GAP_BACKFILL", "STATIONARY", "AUTO_2MIN", "EVENT_GEOFENCE", "EVENT_MOTION", "native", "pwa"]


def _decode_msgpack(buf: bytes) -> Any:
    """Minimal RFC-compliant MessagePack decoder supporting fixint, bin, str, float64, array, and map."""
    mv = memoryview(buf)
    length = len(mv)

    def read_at(pos: int) -> Tuple[Any, int]:
        if pos >= length:
            raise ValueError("Unexpected end of MessagePack stream")
        b = mv[pos]
        pos += 1
        if b <= 0x7F:
            return b, pos
        if b >= 0xE0:
            return b - 0x100, pos
        if 0x80 <= b <= 0x8F:
            n = b & 0x0F
            res = {}
            for _ in range(n):
                k, pos = read_at(pos)
                v, pos = read_at(pos)
                res[k] = v
            return res, pos
        if 0x90 <= b <= 0x9F:
            n = b & 0x0F
            res = []
            for _ in range(n):
                v, pos = read_at(pos)
                res.append(v)
            return res, pos
        if 0xA0 <= b <= 0xBF:
            n = b & 0x1F
            s = bytes(mv[pos : pos + n]).decode("utf-8")
            return s, pos + n
        if b == 0xC0:
            return None, pos
        if b == 0xC2:
            return False, pos
        if b == 0xC3:
            return True, pos
        if b in (0xC4, 0xC5, 0xC6):
            fmt = {0xC4: ">B", 0xC5: ">H", 0xC6: ">I"}[b]
            sz = struct.calcsize(fmt)
            n = struct.unpack_from(fmt, mv, pos)[0]
            pos += sz
            return bytes(mv[pos : pos + n]), pos + n
        if b == 0xCA:
            val = struct.unpack_from(">f", mv, pos)[0]
            return val, pos + 4
        if b == 0xCB:
            val = struct.unpack_from(">d", mv, pos)[0]
            return val, pos + 8
        if b in (0xCC, 0xCD, 0xCE):
            fmt = {0xCC: ">B", 0xCD: ">H", 0xCE: ">I"}[b]
            sz = struct.calcsize(fmt)
            return struct.unpack_from(fmt, mv, pos)[0], pos + sz
        if b in (0xD0, 0xD1, 0xD2):
            fmt = {0xD0: ">b", 0xD1: ">h", 0xD2: ">i"}[b]
            sz = struct.calcsize(fmt)
            return struct.unpack_from(fmt, mv, pos)[0], pos + sz
        if b in (0xD9, 0xDA, 0xDB):
            fmt = {0xD9: ">B", 0xDA: ">H", 0xDB: ">I"}[b]
            sz = struct.calcsize(fmt)
            n = struct.unpack_from(fmt, mv, pos)[0]
            pos += sz
            return bytes(mv[pos : pos + n]).decode("utf-8"), pos + n
        if b in (0xDC, 0xDD):
            fmt = {0xDC: ">H", 0xDD: ">I"}[b]
            sz = struct.calcsize(fmt)
            n = struct.unpack_from(fmt, mv, pos)[0]
            pos += sz
            res = []
            for _ in range(n):
                v, pos = read_at(pos)
                res.append(v)
            return res, pos
        if b in (0xDE, 0xDF):
            fmt = {0xDE: ">H", 0xDF: ">I"}[b]
            sz = struct.calcsize(fmt)
            n = struct.unpack_from(fmt, mv, pos)[0]
            pos += sz
            res = {}
            for _ in range(n):
                k, pos = read_at(pos)
                v, pos = read_at(pos)
                res[k] = v
            return res, pos
        raise ValueError(f"Unsupported MessagePack byte tag: 0x{b:02x}")

    val, _ = read_at(0)
    return val


def _reconstruct_delta_msgpack_batch(decoded: Dict[str, Any]) -> Tuple[List[LocationPingItem], List[Dict[str, Any]]]:
    """Decode cumulative base+delta microdegree/second offsets back into full LocationPingItem records."""
    base = decoded.get("base") or [0, 0, 0]
    raw_items = decoded.get("items") or []
    cur_lat_e6 = int(base[0])
    cur_lng_e6 = int(base[1])
    cur_ts_sec = int(base[2])

    normalized: List[LocationPingItem] = []
    reconstructed_meta: List[Dict[str, Any]] = []

    for row in raw_items:
        if not isinstance(row, (list, tuple)) or len(row) < 9:
            continue
        uuid_raw, d_lat, d_lng, dt_sec, acc, spd_x10, hdg, bat, src_code = row[:9]
        st_end_dt = row[9] if len(row) > 9 else None
        ev_type = str(row[10])[:48] if (len(row) > 10 and row[10] is not None) else None

        cur_lat_e6 += int(d_lat)
        cur_lng_e6 += int(d_lng)
        cur_ts_sec += int(dt_sec)

        lat = round(cur_lat_e6 / 1_000_000.0, 6)
        lng = round(cur_lng_e6 / 1_000_000.0, 6)
        rec_dt = datetime.fromtimestamp(cur_ts_sec, tz=timezone.utc).astimezone(EAT_TZ).replace(tzinfo=None)

        if isinstance(uuid_raw, (bytes, bytearray)) and len(uuid_raw) == 16:
            client_uuid = str(uuid_lib.UUID(bytes=bytes(uuid_raw)))
        elif uuid_raw is not None:
            client_uuid = str(uuid_raw)
        else:
            client_uuid = None

        src_idx = int(src_code) if src_code is not None else 0
        source = _MSG_PACK_SOURCES[src_idx] if 0 <= src_idx < len(_MSG_PACK_SOURCES) else "AUTO_30MIN"

        audit_notes = None
        end_dt = None
        if st_end_dt is not None:
            end_dt = rec_dt + timedelta(seconds=max(0, int(st_end_dt)))
            audit_notes = f"Stationary from {rec_dt.isoformat()}+03:00 to {end_dt.isoformat()}+03:00"

        normalized.append(
            LocationPingItem(
                latitude=lat,
                longitude=lng,
                accuracy=float(acc) if acc is not None else None,
                recorded_at=rec_dt,
                offline_queued=True,
                source=source,
                client_uuid=client_uuid,
                speed=round(float(spd_x10) / 10.0, 2) if spd_x10 is not None else None,
                heading=float(hdg) if hdg is not None else None,
                battery_level=float(bat) if bat is not None else None,
                audit_notes=audit_notes,
                event_type=ev_type,
            )
        )
        reconstructed_meta.append(
            {
                "client_uuid": client_uuid,
                "latitude": lat,
                "longitude": lng,
                "recorded_at": f"{rec_dt.isoformat()}+03:00",
                "source": source,
                "event_type": ev_type,
                "stationary_to": f"{end_dt.isoformat()}+03:00" if end_dt else None,
                "audit_notes": audit_notes,
            }
        )

    return normalized, reconstructed_meta


@locations_router.post("/batch")
async def ingest_locations_batch(
    request: Request,
    db: Session = Depends(get_db),
    guard_user: User = Depends(require_guard),
):
    """
    Accept MessagePack (delta-encoded, 6-decimal rounded, Douglas-Peucker compressed) or JSON
    batches (with optional gzip compression) up to 100 items, reconstructing full records on server.
    """
    guard = db.query(Guard).filter(Guard.id == guard_user.guard_id).first()
    if not guard:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Guard profile not found")

    raw_body = await request.body()
    content_enc = (request.headers.get("content-encoding") or "").lower()
    content_type = (request.headers.get("content-type") or "").lower()
    was_compressed = "gzip" in content_enc or raw_body[:2] == b"\x1f\x8b"
    if was_compressed:
        try:
            raw_body = gzip.decompress(raw_body)
        except Exception:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid gzip payload")

    reconstructed_meta: List[Dict[str, Any]] = []
    if "msgpack" in content_type or "x-msgpack" in content_type:
        try:
            decoded = _decode_msgpack(raw_body)
        except Exception:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid MessagePack batch payload")
        if not isinstance(decoded, dict) or "items" not in decoded:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid MessagePack delta envelope")
        if len(decoded.get("items") or []) == 0:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Empty location batch")
        if len(decoded.get("items") or []) > 100:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Batch size exceeds max 100 locations")
        normalized_items, reconstructed_meta = _reconstruct_delta_msgpack_batch(decoded)
        payload_format = "msgpack"
    else:
        try:
            parsed = json.loads(raw_body.decode("utf-8"))
        except Exception:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid JSON batch payload")

        if isinstance(parsed, dict):
            raw_items = parsed.get("locations") or parsed.get("pings") or []
        elif isinstance(parsed, list):
            raw_items = parsed
        else:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Expected array or locations object")

        if not isinstance(raw_items, list) or len(raw_items) == 0:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Empty location batch")
        if len(raw_items) > 100:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Batch size exceeds max 100 locations")

        normalized_items = []
        for entry in raw_items:
            if not isinstance(entry, dict):
                continue
            lat = entry.get("latitude") if entry.get("latitude") is not None else entry.get("lat")
            lng = entry.get("longitude") if entry.get("longitude") is not None else entry.get("lng")
            if lat is None or lng is None:
                raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Missing latitude/longitude in batch item")
            rec_dt = _parse_optional_iso_eat(entry.get("recorded_at") or entry.get("capturedAt"))
            normalized_items.append(
                LocationPingItem(
                    latitude=round(float(lat), 6),
                    longitude=round(float(lng), 6),
                    accuracy=float(entry["accuracy"]) if entry.get("accuracy") is not None else None,
                    recorded_at=rec_dt,
                    offline_queued=bool(entry.get("offline_queued", True)),
                    attendance_id=entry.get("attendance_id"),
                    source=str(entry.get("source") or "AUTO_30MIN")[:32],
                    client_uuid=entry.get("clientUuid") or entry.get("client_uuid"),
                    speed=float(entry["speed"]) if entry.get("speed") is not None else None,
                    heading=float(entry["heading"]) if entry.get("heading") is not None else None,
                    battery_level=(
                        float(entry["batteryLevel"])
                        if entry.get("batteryLevel") is not None
                        else (float(entry["battery_level"]) if entry.get("battery_level") is not None else None)
                    ),
                    audit_notes=entry.get("stationaryNote") or entry.get("audit_notes"),
                    event_type=entry.get("eventType") or entry.get("event_type"),
                )
            )
        payload_format = "json"

    if not normalized_items:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Empty location batch")

    result = _ingest_location_ping_items(db, guard, normalized_items)
    return {
        "status": "ok",
        "format": payload_format,
        "batch_size": len(normalized_items),
        "compressed": was_compressed,
        "reconstructed": reconstructed_meta if payload_format == "msgpack" else [],
        **result,
    }


@locations_router.post("/failed-sync")
async def report_failed_location_syncs(
    request: Request,
    db: Session = Depends(get_db),
    guard_user: User = Depends(require_guard),
):
    """Report location records that exceeded 5 retry attempts so Admins can inspect/resolve them."""
    guard = db.query(Guard).filter(Guard.id == guard_user.guard_id).first()
    if not guard:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Guard profile not found")

    try:
        payload = json.loads((await request.body()).decode("utf-8"))
    except Exception:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid JSON payload")

    items = payload.get("failed_records") or payload.get("records") or []
    recorded = 0
    for item in items[:100]:
        if not isinstance(item, dict):
            continue
        cuuid = str(item.get("clientUuid") or item.get("client_uuid") or "").strip()[:64] or None
        existing = None
        if cuuid:
            existing = db.query(FailedLocationSync).filter(
                FailedLocationSync.guard_id == guard.id,
                FailedLocationSync.client_uuid == cuuid,
            ).first()
        if existing:
            existing.sync_attempts = max(existing.sync_attempts, int(item.get("syncAttempts") or item.get("sync_attempts") or 6))
            existing.last_error = str(item.get("lastError") or item.get("last_error") or existing.last_error or "Sync exceeded max retries")[:500]
            continue

        row = FailedLocationSync(
            guard_id=guard.id,
            client_uuid=cuuid,
            latitude=float(item["lat"]) if item.get("lat") is not None else (float(item["latitude"]) if item.get("latitude") is not None else None),
            longitude=float(item["lng"]) if item.get("lng") is not None else (float(item["longitude"]) if item.get("longitude") is not None else None),
            accuracy=float(item["accuracy"]) if item.get("accuracy") is not None else None,
            captured_at=_parse_optional_iso_eat(item.get("capturedAt") or item.get("captured_at")),
            sync_attempts=int(item.get("syncAttempts") or item.get("sync_attempts") or 6),
            last_error=str(item.get("lastError") or item.get("last_error") or "Exceeded 5 failed sync attempts")[:500],
            source=str(item.get("source") or "AUTO_30MIN")[:32],
            status="FAILED",
        )
        db.add(row)
        recorded += 1

    db.commit()
    return {"status": "recorded", "recorded": recorded}


@router.get("/failed-sync")
def list_failed_location_syncs(
    status_filter: Optional[str] = Query("FAILED", alias="status"),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_supervisor),
):
    """Admin/HR/Supervisor Failed Sync queue showing guard location records skipped after >5 retries."""
    query = db.query(FailedLocationSync).options(joinedload(FailedLocationSync.guard))
    role_upper = (current_user.role or "").upper()
    if role_upper == UserRole.SUPERVISOR.value:
        assigned_gids = _get_supervisor_guard_ids(db, current_user.id)
        if not assigned_gids:
            return []
        query = query.filter(FailedLocationSync.guard_id.in_(assigned_gids))

    if status_filter and status_filter.strip().upper() != "ALL":
        query = query.filter(FailedLocationSync.status == status_filter.strip().upper())

    rows = query.order_by(FailedLocationSync.created_at.desc(), FailedLocationSync.id.desc()).limit(250).all()
    return [
        {
            "id": r.id,
            "guard_id": r.guard_id,
            "guard_name": r.guard.full_name if r.guard else f"Guard #{r.guard_id}",
            "employee_number": r.guard.employee_number if r.guard else None,
            "client_uuid": r.client_uuid,
            "latitude": r.latitude,
            "longitude": r.longitude,
            "accuracy": r.accuracy,
            "captured_at": r.captured_at.isoformat() if r.captured_at else None,
            "sync_attempts": r.sync_attempts,
            "last_error": r.last_error,
            "source": r.source,
            "status": r.status,
            "created_at": r.created_at.isoformat() if r.created_at else None,
            "resolved_at": r.resolved_at.isoformat() if r.resolved_at else None,
        }
        for r in rows
    ]


@router.post("/failed-sync/{failed_id}/resolve")
def resolve_failed_location_sync(
    failed_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_supervisor),
):
    """Resolve/acknowledge a failed location sync alert."""
    row = db.query(FailedLocationSync).filter(FailedLocationSync.id == failed_id).first()
    if not row:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Failed sync record not found")

    if (current_user.role or "").upper() == UserRole.SUPERVISOR.value:
        assigned_gids = _get_supervisor_guard_ids(db, current_user.id)
        if row.guard_id not in assigned_gids:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Guard is outside your supervision scope")

    row.status = "RESOLVED"
    row.resolved_by_user_id = current_user.id
    row.resolved_at = now_eat()
    db.add(
        AuditLog(
            user_id=current_user.id,
            user_name=current_user.email,
            role=current_user.role,
            action="FAILED_LOCATION_SYNC_RESOLVED",
            target_entity="FailedLocationSync",
            target_id=str(row.id),
            reason=f"Resolved failed sync alert #{row.id} (UUID {row.client_uuid}) for Guard #{row.guard_id}",
        )
    )
    db.commit()
    return {"status": "RESOLVED", "id": row.id}


@router.get("/monitoring/silent-guards")
def check_silent_active_guards(
    silence_minutes: int = Query(90, ge=15, le=720),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_supervisor),
):
    """Evaluate active clocked-in shifts with zero GPS pings beyond silence_minutes (default 90m)."""
    alerts = monitor_silent_active_shifts(db, silence_minutes=silence_minutes)
    role_upper = (current_user.role or "").upper()
    if role_upper == UserRole.SUPERVISOR.value:
        allowed_ids = set(_get_supervisor_guard_ids(db, current_user.id))
        alerts = [a for a in alerts if a["guard_id"] in allowed_ids]
    return {
        "silence_threshold_minutes": silence_minutes,
        "silent_count": len(alerts),
        "silent_guards": alerts,
    }


def _resolve_optional_telemetry_actor(request: Request, db: Session) -> Tuple[Optional[int], Optional[int]]:
    """Best-effort decode of Bearer JWT or cookies to attribute guard telemetry reports."""
    auth_header = request.headers.get("authorization") or ""
    token = None
    if auth_header.lower().startswith("bearer "):
        token = auth_header[7:].strip()
    if not token and hasattr(request, "cookies"):
        token = request.cookies.get("corpsec_token") or request.cookies.get("token")
    if not token:
        return None, None
    payload = decode_access_token(token)
    if not payload or payload.get("sub") is None:
        return None, None
    sub = payload.get("sub")
    user = None
    if str(sub).isdigit():
        user = db.query(User).filter(User.id == int(sub)).first()
    if not user:
        user = db.query(User).filter(User.email == str(sub)).first()
    if not user:
        return None, None
    return user.guard_id, user.id


@locations_router.post("/client-errors")
async def ingest_client_error_reports(
    request: Request,
    db: Session = Depends(get_db),
):
    """Lightweight client error reporting endpoint for sync failures, capture errors, and JS exceptions."""
    try:
        raw_body = await request.body()
        payload = json.loads(raw_body.decode("utf-8"))
    except Exception:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid JSON telemetry payload")

    events = payload.get("events") if isinstance(payload, dict) and isinstance(payload.get("events"), list) else [payload]
    actor_guard_id, actor_user_id = _resolve_optional_telemetry_actor(request, db)
    default_device_info = payload.get("deviceInfo") or payload.get("device_info") if isinstance(payload, dict) else None

    saved = 0
    for ev in events[:50]:
        if not isinstance(ev, dict):
            continue
        err_type = str(ev.get("errorType") or ev.get("error_type") or "client_error").strip()[:64] or "client_error"
        severity = str(ev.get("severity") or "ERROR").strip().upper()[:16] or "ERROR"
        message = str(ev.get("message") or "Unspecified client error")[:2000]
        stack = str(ev.get("stack") or "")[:4000] or None
        page_url = str(ev.get("pageUrl") or ev.get("page_url") or "")[:500] or None
        occ_at = _parse_optional_iso_eat(ev.get("occurredAt") or ev.get("occurred_at")) or now_eat()
        ev_gid = actor_guard_id
        if ev_gid is None and ev.get("guardId") is not None:
            try:
                ev_gid = int(ev.get("guardId"))
            except (TypeError, ValueError):
                ev_gid = None

        ctx_val = ev.get("context")
        ctx_json = json.dumps(ctx_val, default=str)[:4000] if ctx_val is not None else None
        dev_val = ev.get("deviceInfo") or ev.get("device_info") or default_device_info
        dev_json = json.dumps(dev_val, default=str)[:3000] if dev_val is not None else None

        db.add(
            ClientErrorReport(
                guard_id=ev_gid,
                user_id=actor_user_id,
                error_type=err_type,
                severity=severity,
                message=message,
                stack=stack,
                context_json=ctx_json,
                device_info_json=dev_json,
                page_url=page_url,
                occurred_at=occ_at,
                created_at=now_eat(),
            )
        )
        saved += 1

    if saved:
        db.commit()
    return {"status": "recorded", "recorded": saved}


@router.get("/client-errors")
def list_client_error_reports(
    error_type: Optional[str] = Query(None),
    limit: int = Query(100, ge=1, le=500),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_supervisor),
):
    """List recent guard PWA telemetry errors (sync failures, capture errors, unhandled exceptions)."""
    query = db.query(ClientErrorReport).options(joinedload(ClientErrorReport.guard))
    if (current_user.role or "").upper() == UserRole.SUPERVISOR.value:
        allowed_gids = _get_supervisor_guard_ids(db, current_user.id)
        if not allowed_gids:
            return []
        query = query.filter(ClientErrorReport.guard_id.in_(allowed_gids))
    if error_type:
        query = query.filter(ClientErrorReport.error_type == error_type.strip()[:64])

    rows = query.order_by(ClientErrorReport.occurred_at.desc(), ClientErrorReport.id.desc()).limit(limit).all()
    results = []
    for r in rows:
        ctx_parsed = None
        dev_parsed = None
        try:
            if r.context_json:
                ctx_parsed = json.loads(r.context_json)
        except Exception:
            ctx_parsed = r.context_json
        try:
            if r.device_info_json:
                dev_parsed = json.loads(r.device_info_json)
        except Exception:
            dev_parsed = r.device_info_json
        results.append({
            "id": r.id,
            "guard_id": r.guard_id,
            "guard_name": r.guard.full_name if r.guard else (f"Guard #{r.guard_id}" if r.guard_id else "Unauthenticated / Device"),
            "employee_number": r.guard.employee_number if r.guard else None,
            "error_type": r.error_type,
            "severity": r.severity,
            "message": r.message,
            "stack": r.stack,
            "context": ctx_parsed,
            "device_info": dev_parsed,
            "page_url": r.page_url,
            "occurred_at": r.occurred_at.isoformat() if r.occurred_at else None,
            "created_at": r.created_at.isoformat() if r.created_at else None,
        })
    return results
