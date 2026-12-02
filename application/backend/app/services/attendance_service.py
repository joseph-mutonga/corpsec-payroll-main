from datetime import datetime, date, time, timedelta
import math
from typing import Tuple, List, Dict, Any, Optional
from sqlalchemy.orm import Session

from application.backend.app.core.timezone import now_eat, to_eat_naive, today_eat
from application.backend.app.models.attendance import Attendance, OvertimeClaim
from application.backend.app.models.audit import AuditLog
from application.backend.app.models.guard import Guard
from application.backend.app.models.guard_location import GuardLocationLog
from application.backend.app.models.guard_welfare import GuardWelfareCase
from application.backend.app.models.notification import SystemNotification
from application.backend.app.models.setting import Setting
from application.backend.app.models.shift import Shift
from application.backend.app.models.site import Site

SITE_GEOFENCE_AUDIT_METERS = 500.0
GEOFENCE_AUDIT_SETTING_KEY = "geofence_audit_threshold_meters"
HABITUAL_LATENESS_MIN_MINUTES_KEY = "habitual_lateness_min_minutes"
HABITUAL_LATENESS_MIN_DAYS_KEY = "habitual_lateness_min_days"
HABITUAL_LATENESS_LOOKBACK_DAYS_KEY = "habitual_lateness_lookback_days"
DEFAULT_CLOCK_IN_LATE_GRACE_MINUTES = 15
DEFAULT_HABITUAL_MIN_LATE_MINUTES = 30
DEFAULT_HABITUAL_MIN_LATE_DAYS = 3
DEFAULT_HABITUAL_LOOKBACK_DAYS = 30


def get_geofence_audit_threshold_meters(db: Optional[Session]) -> float:
    """Return the configured geofence perimeter threshold in meters (default 500m)."""
    if db is None:
        return SITE_GEOFENCE_AUDIT_METERS
    row = db.query(Setting).filter(Setting.key == GEOFENCE_AUDIT_SETTING_KEY).first()
    if row and row.value is not None:
        try:
            val = float(str(row.value).strip())
            if 10.0 <= val <= 50000.0:
                return val
        except (TypeError, ValueError):
            pass
    return SITE_GEOFENCE_AUDIT_METERS


def calculate_haversine_meters(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Compute great-circle distance in meters between two WGS84 lat/lon points."""
    earth_radius_m = 6371000.0
    p1 = math.radians(lat1)
    p2 = math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2.0) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2.0) ** 2
    c = 2.0 * math.atan2(math.sqrt(a), math.sqrt(1.0 - a))
    return earth_radius_m * c


def evaluate_site_geofence(
    latitude: float,
    longitude: float,
    site: Optional[Site],
    threshold_meters: float = SITE_GEOFENCE_AUDIT_METERS,
) -> Tuple[Optional[float], str]:
    """Compare a GPS fix against the assigned site's coordinates using 500m threshold."""
    if not site or site.latitude is None or site.longitude is None:
        return None, "NO_SITE_COORDS"
    dist = round(calculate_haversine_meters(latitude, longitude, site.latitude, site.longitude), 1)
    return dist, ("OUT_OF_SITE" if dist > threshold_meters else "WITHIN_SITE")


def calculate_shift_hours(clock_in: datetime, clock_out: datetime, scheduled_duration_hours: float = 12.0) -> Tuple[float, float]:
    """
    Calculates total hours worked from clock-in and clock-out timestamps.
    Handles midnight-crossing shifts correctly (e.g. 18:00 to 06:00 next day = 12 hours).
    Standard regular shift hours: up to scheduled_duration_hours (default 12.0 hours).
    Overtime hours: hours beyond scheduled_duration_hours.
    Returns: (regular_hours, overtime_hours)
    """
    if not clock_in or not clock_out or clock_out <= clock_in:
        return 0.0, 0.0

    duration_seconds = (clock_out - clock_in).total_seconds()
    total_hours = round(duration_seconds / 3600.0, 2)

    if total_hours <= scheduled_duration_hours:
        regular_hours = total_hours
        overtime_hours = 0.0
    else:
        regular_hours = scheduled_duration_hours
        overtime_hours = round(total_hours - scheduled_duration_hours, 2)

    return regular_hours, overtime_hours


def sync_overtime_claim(db: Session, att: Attendance) -> Optional[OvertimeClaim]:
    """
    Synchronizes an OvertimeClaim record for an Attendance entry when overtime_hours > 0.
    Creates a claim in PENDING status if none exists, or updates hours if still PENDING.
    Determines 1.5x (standard) vs 2.0x (Sunday/Public Holiday) rate multiplier.
    """
    existing_claim = db.query(OvertimeClaim).filter(OvertimeClaim.attendance_id == att.id).first()

    if att.overtime_hours > 0:
        multiplier = 2.0 if (att.shift_date and att.shift_date.weekday() == 6) else 1.5
        reason = f"Automated shift overtime claim for {att.overtime_hours}h worked on {att.shift_date}"

        if not existing_claim:
            claim = OvertimeClaim(
                guard_id=att.guard_id,
                attendance_id=att.id,
                claim_date=att.shift_date,
                hours_claimed=att.overtime_hours,
                multiplier=multiplier,
                reason=reason,
                status="PENDING"
            )
            db.add(claim)
            return claim
        else:
            if existing_claim.status == "PENDING":
                existing_claim.hours_claimed = att.overtime_hours
                existing_claim.multiplier = multiplier
                existing_claim.reason = reason
            return existing_claim
    else:
        if existing_claim and existing_claim.status == "PENDING":
            db.delete(existing_claim)
        return None


def scan_pre_payroll_anomalies(db: Session, start_date: date, end_date: date, guard_ids: Optional[List[int]] = None) -> List[Dict[str, Any]]:
    """
    Scans attendance and GPS location records for anomalies prior to payroll processing:
    1. Missing clock-out (Clocked in but never clocked out)
    2. Excessive hours (> 16 hours in a single shift)
    3. Out-of-site GPS geofence alerts (> 500m away from assigned site)
    """
    query = db.query(Attendance).filter(
        Attendance.shift_date >= start_date,
        Attendance.shift_date <= end_date
    )
    if guard_ids is not None:
        query = query.filter(Attendance.guard_id.in_(guard_ids))

    records = query.all()
    anomalies = []

    for att in records:
        guard = db.query(Guard).filter(Guard.id == att.guard_id).first()
        gname = guard.full_name if guard else f"Guard #{att.guard_id}"

        if att.actual_clock_in and not att.actual_clock_out:
            anomalies.append({
                "guard_id": att.guard_id,
                "guard_name": gname,
                "shift_date": att.shift_date,
                "anomaly_type": "MISSING_CLOCK_OUT",
                "severity": "CRITICAL",
                "description": f"Guard {gname} clocked in at {att.actual_clock_in.strftime('%H:%M')} but has no clock-out record."
            })
        elif att.regular_hours + att.overtime_hours > 16.0:
            anomalies.append({
                "guard_id": att.guard_id,
                "guard_name": gname,
                "shift_date": att.shift_date,
                "anomaly_type": "EXCESSIVE_HOURS",
                "severity": "WARNING",
                "description": f"Guard {gname} logged {att.regular_hours + att.overtime_hours} hours on {att.shift_date}."
            })

    # Scan out-of-site (> configured threshold) GPS location alerts in period (excluding HR-approved entries)
    threshold_m = get_geofence_audit_threshold_meters(db)
    range_start = datetime.combine(start_date, time.min)
    range_end = datetime.combine(end_date, time.max)
    loc_query = db.query(GuardLocationLog).filter(
        GuardLocationLog.recorded_at >= range_start,
        GuardLocationLog.recorded_at <= range_end,
        GuardLocationLog.audit_status != "APPROVED",
    )
    if guard_ids is not None:
        loc_query = loc_query.filter(GuardLocationLog.guard_id.in_(guard_ids))

    candidate_pings = loc_query.all()
    out_pings = [
        p for p in candidate_pings
        if (p.distance_meters is not None and float(p.distance_meters) > threshold_m)
        or (p.distance_meters is None and p.geofence_status == "OUT_OF_SITE")
    ]
    grouped_out: Dict[tuple, Dict[str, Any]] = {}
    for ping in out_pings:
        pdate = ping.recorded_at.date()
        key = (ping.guard_id, ping.attendance_id or pdate)
        bucket = grouped_out.get(key)
        if not bucket:
            bucket = {
                "guard_id": ping.guard_id,
                "site_id": ping.site_id,
                "shift_date": pdate,
                "ping_count": 0,
                "max_distance": 0.0,
                "flagged": False,
            }
            grouped_out[key] = bucket
        bucket["ping_count"] += 1
        bucket["max_distance"] = max(bucket["max_distance"], float(ping.distance_meters or 0.0))
        if ping.audit_status == "FLAGGED":
            bucket["flagged"] = True

    for bucket in grouped_out.values():
        guard = db.query(Guard).filter(Guard.id == bucket["guard_id"]).first()
        gname = guard.full_name if guard else f"Guard #{bucket['guard_id']}"
        site = db.query(Site).filter(Site.id == bucket["site_id"]).first() if bucket["site_id"] else (guard.site if guard else None)
        sname = site.site_name if site else "Assigned Site"
        mins = bucket["ping_count"] * 2
        max_m = int(round(bucket["max_distance"]))
        anomalies.append({
            "guard_id": bucket["guard_id"],
            "guard_name": gname,
            "shift_date": bucket["shift_date"],
            "anomaly_type": "OUT_OF_SITE_GEOFENCE",
            "severity": "CRITICAL" if (bucket["flagged"] or max_m > 1000 or mins >= 10) else "WARNING",
            "description": (
                f"Guard {gname} logged {bucket['ping_count']} out-of-site GPS ping(s) "
                f"(~{mins} min) up to {max_m}m away from '{sname}' (>{int(round(threshold_m))}m geofence)."
            ),
        })

    return anomalies


def parse_shift_time(val: Optional[str]) -> Optional[time]:
    """Parse HH:MM or HH:MM:SS string into a time object."""
    if not val:
        return None
    try:
        parts = [int(p) for p in str(val).strip().split(":")]
        if len(parts) >= 2:
            return time(parts[0] % 24, parts[1] % 60, parts[2] % 60 if len(parts) > 2 else 0)
    except Exception:
        pass
    return None


def is_overnight_shift(shift_obj: Optional[Shift]) -> bool:
    """Return True if the shift crosses midnight (e.g. 18:00 to 06:00)."""
    if not shift_obj:
        return False
    start_t = parse_shift_time(getattr(shift_obj, "start_time", None))
    end_t = parse_shift_time(getattr(shift_obj, "end_time", None))
    if start_t is not None and end_t is not None:
        return end_t <= start_t
    return bool(getattr(shift_obj, "is_night_shift", False))


def resolve_effective_shift_date(event_dt: datetime, shift_obj: Optional[Shift]) -> date:
    """
    Resolve the logical shift_date for a clock event.
    For an overnight shift (e.g. 18:00 -> 06:00), timestamps between 00:00 and the
    morning end_time belong to yesterday's shift start date, NOT a second calendar day.
    """
    ev_naive = to_eat_naive(event_dt)
    if shift_obj and is_overnight_shift(shift_obj):
        start_t = parse_shift_time(getattr(shift_obj, "start_time", None))
        end_t = parse_shift_time(getattr(shift_obj, "end_time", None))
        if start_t is not None and end_t is not None and end_t <= start_t:
            if ev_naive.time() < end_t:
                return ev_naive.date() - timedelta(days=1)
    return ev_naive.date()


def get_night_shift_morning_block_reason(
    db: Session,
    guard_id: int,
    now_dt: datetime,
    shift_obj: Optional[Shift],
) -> Optional[str]:
    """
    Prevent accidental morning clock-ins right after a night shift (18:00 - 06:00) finishes
    or hours before the evening shift begins.
    """
    if not shift_obj or not is_overnight_shift(shift_obj):
        return None
    start_t = parse_shift_time(getattr(shift_obj, "start_time", None))
    end_t = parse_shift_time(getattr(shift_obj, "end_time", None))
    if start_t is None or end_t is None or end_t > start_t:
        return None

    ev_naive = to_eat_naive(now_dt)
    ev_date = ev_naive.date()
    early_open_dt = datetime.combine(ev_date, start_t) - timedelta(hours=4)
    morning_end_dt = datetime.combine(ev_date, end_t)

    if ev_naive < morning_end_dt or ev_naive >= early_open_dt:
        return None

    return (
        f"Your {shift_obj.name} ({start_t.strftime('%H:%M')} - {end_t.strftime('%H:%M')}) "
        f"is an overnight shift. Daytime clock-in is closed; tonight's shift opens from {early_open_dt.strftime('%H:%M')} EAT."
    )


def get_active_open_attendance(
    db: Session,
    guard_id: int,
    as_of: Optional[datetime] = None,
) -> Optional[Attendance]:
    """
    Return the guard's currently active unclosed attendance record (including
    overnight night shifts started yesterday that are still in progress after midnight).
    """
    now = to_eat_naive(as_of) if as_of else now_eat()
    open_records = db.query(Attendance).filter(
        Attendance.guard_id == guard_id,
        Attendance.actual_clock_in.isnot(None),
        Attendance.actual_clock_out.is_(None),
    ).order_by(Attendance.shift_date.desc(), Attendance.id.desc()).all()

    for att in open_records:
        if att.shift_date == now.date():
            return att
        s_obj = db.query(Shift).filter(Shift.id == att.shift_id).first() if att.shift_id else None
        shift_end_dt, _ = compute_shift_end_datetime(
            shift_date=att.shift_date,
            shift_obj=s_obj,
            actual_clock_in=att.actual_clock_in,
        )
        if now < shift_end_dt + timedelta(minutes=10):
            return att
    return None


def is_worked_attendance_record(att: Optional[Attendance]) -> bool:
    """
    True when an attendance record represents an actual worked/present shift.
    Excludes completed accidental quick clock-in/out taps (< 6 minutes / 0.1h).
    """
    if not att:
        return False
    if att.status not in ("PRESENT", "LATE", "OVERTIME") and att.actual_clock_in is None:
        return False
    if att.actual_clock_in is not None and att.actual_clock_out is not None:
        total_hrs = float(att.regular_hours or 0.0) + float(att.overtime_hours or 0.0)
        if total_hrs < 0.1:
            return False
    return True


def compute_shift_end_datetime(
    shift_date: date,
    shift_obj: Optional[Shift],
    actual_clock_in: Optional[datetime] = None,
    fallback_hours: float = 12.0,
) -> Tuple[datetime, float]:
    """
    Compute the expected end datetime of a shift in Kenya EAT (handling overnight shifts).
    Returns (shift_end_dt, scheduled_duration_hours).
    """
    duration = float(shift_obj.duration_hours) if (shift_obj and shift_obj.duration_hours) else float(fallback_hours)
    clock_in_naive = to_eat_naive(actual_clock_in) if actual_clock_in else None

    if shift_obj and getattr(shift_obj, "start_time", None) and getattr(shift_obj, "end_time", None):
        try:
            s_parts = [int(p) for p in shift_obj.start_time.strip().split(":")]
            e_parts = [int(p) for p in shift_obj.end_time.strip().split(":")]
            start_dt = datetime.combine(shift_date, time(s_parts[0], s_parts[1]))
            end_dt = datetime.combine(shift_date, time(e_parts[0], e_parts[1]))
            if end_dt <= start_dt:
                end_dt += timedelta(days=1)
            if clock_in_naive and end_dt <= clock_in_naive:
                end_dt = clock_in_naive + timedelta(hours=duration)
            return end_dt, duration
        except Exception:
            pass

    if clock_in_naive:
        return clock_in_naive + timedelta(hours=duration), duration
    return datetime.combine(shift_date, time(18, 0)), duration


def process_expired_shifts_with_grace(
    db: Session,
    grace_minutes: int = 10,
    guard_id: Optional[int] = None,
    now_override: Optional[datetime] = None,
) -> List[Attendance]:
    """
    Automatically clock out any guard who remains clocked in more than `grace_minutes`
    after their scheduled shift end, calculate regular hours, and notify Supervisor & HR.
    """
    now = to_eat_naive(now_override) if now_override else now_eat()

    query = db.query(Attendance).filter(
        Attendance.actual_clock_in.isnot(None),
        Attendance.actual_clock_out.is_(None),
    )
    if guard_id is not None:
        query = query.filter(Attendance.guard_id == guard_id)

    open_records = query.all()
    closed_records: List[Attendance] = []

    for att in open_records:
        guard = db.query(Guard).filter(Guard.id == att.guard_id).first()
        shift_obj = None
        if att.shift_id:
            shift_obj = db.query(Shift).filter(Shift.id == att.shift_id).first()
        elif guard and guard.shift_id:
            shift_obj = db.query(Shift).filter(Shift.id == guard.shift_id).first()

        shift_end_dt, shift_duration = compute_shift_end_datetime(
            shift_date=att.shift_date,
            shift_obj=shift_obj,
            actual_clock_in=att.actual_clock_in,
        )
        grace_deadline = shift_end_dt + timedelta(minutes=grace_minutes)

        if now < grace_deadline:
            continue

        att.actual_clock_out = shift_end_dt
        reg_hrs, ot_hrs = calculate_shift_hours(to_eat_naive(att.actual_clock_in), shift_end_dt, shift_duration)
        att.regular_hours = reg_hrs
        att.overtime_hours = ot_hrs
        auto_note = f"Auto clocked out after {grace_minutes}-min grace period (shift ended {shift_end_dt.strftime('%Y-%m-%d %H:%M')} EAT)"
        att.notes = f"{att.notes} | {auto_note}".strip(" |") if att.notes else auto_note

        sync_overtime_claim(db, att)

        site = db.query(Site).filter(Site.id == att.site_id).first() if att.site_id else None
        sup_id = (guard.supervisor_id if guard and guard.supervisor_id else (site.supervisor_id if site else None))
        guard_label = f"{guard.full_name} ({guard.employee_number})" if guard else f"Guard #{att.guard_id}"
        site_label = site.site_name if site else "Assigned Site"

        existing_notif = db.query(SystemNotification).filter(
            SystemNotification.attendance_id == att.id,
            SystemNotification.notification_type == "AUTO_CLOCK_OUT",
        ).first()
        if not existing_notif:
            notif = SystemNotification(
                notification_type="AUTO_CLOCK_OUT",
                title=f"Missed Clock-Out: {guard.full_name if guard else f'Guard #{att.guard_id}'}",
                message=(
                    f"{guard_label} at {site_label} did not clock out within {grace_minutes} minutes "
                    f"after shift ended at {shift_end_dt.strftime('%H:%M')} EAT and was automatically logged out."
                ),
                guard_id=att.guard_id,
                attendance_id=att.id,
                site_id=att.site_id,
                supervisor_id=sup_id,
                target_roles="ADMIN,HR,SUPERVISOR",
                created_at=now,
            )
            db.add(notif)

        db.add(AuditLog(
            user_id=None,
            user_name="System Auto-Clockout",
            role="SYSTEM",
            action="AUTO_CLOCK_OUT_GRACE_EXPIRED",
            target_entity="Attendance",
            target_id=str(att.id),
            reason=f"{guard_label} auto-logged out at {shift_end_dt.strftime('%Y-%m-%d %H:%M')} EAT after {grace_minutes}m grace period",
        ))
        closed_records.append(att)

    if closed_records:
        db.commit()
        for att in closed_records:
            db.refresh(att)

    return closed_records


def monitor_silent_active_shifts(db: Session, silence_minutes: int = 90) -> List[Dict[str, Any]]:
    """
    Detect any active clocked-in guard with zero GPS pings for over `silence_minutes`
    (possible app kill, GPS off, or device powered off) and create a deduplicated SystemNotification.
    """
    from sqlalchemy import func, or_
    from application.backend.app.models.guard_location import GuardLocationLog

    now = now_eat()
    threshold = timedelta(minutes=silence_minutes)
    open_shifts = (
        db.query(Attendance)
        .filter(
            Attendance.actual_clock_in.isnot(None),
            Attendance.actual_clock_out.is_(None),
        )
        .all()
    )

    alerts: List[Dict[str, Any]] = []
    created_any = False

    for att in open_shifts:
        clock_in_eat = to_eat_naive(att.actual_clock_in)
        if not clock_in_eat or now <= clock_in_eat + threshold:
            continue

        latest_ping_row = (
            db.query(GuardLocationLog)
            .filter(
                or_(
                    GuardLocationLog.attendance_id == att.id,
                    (
                        (GuardLocationLog.guard_id == att.guard_id)
                        & (GuardLocationLog.recorded_at >= clock_in_eat)
                    ),
                )
            )
            .order_by(GuardLocationLog.recorded_at.desc(), GuardLocationLog.id.desc())
            .first()
        )
        latest_ping_at = latest_ping_row.recorded_at if latest_ping_row else None
        last_ping_source = (latest_ping_row.source if latest_ping_row and latest_ping_row.source else "clock_in (no GPS ping yet)")
        last_activity_at = to_eat_naive(latest_ping_at) if latest_ping_at else clock_in_eat
        silence_elapsed = now - last_activity_at
        if silence_elapsed <= threshold:
            continue

        elapsed_mins = int(silence_elapsed.total_seconds() // 60)
        guard = db.query(Guard).filter(Guard.id == att.guard_id).first()
        site = db.query(Site).filter(Site.id == att.site_id).first() if att.site_id else None
        sup_id = guard.supervisor_id if guard and guard.supervisor_id else (site.supervisor_id if site else None)
        guard_name = guard.full_name if guard else f"Guard #{att.guard_id}"
        guard_label = f"{guard_name} ({guard.employee_number})" if guard and guard.employee_number else guard_name
        site_label = site.site_name if site else "Assigned Site"

        existing_notif = (
            db.query(SystemNotification)
            .filter(
                SystemNotification.attendance_id == att.id,
                SystemNotification.notification_type == "NO_GPS_PING_90M",
                SystemNotification.created_at >= last_activity_at,
            )
            .first()
        )
        notified_new = False
        if not existing_notif:
            notif = SystemNotification(
                notification_type="NO_GPS_PING_90M",
                title=f"Zero GPS Pings (>90m): {guard_label}"[:255],
                message=(
                    f"{guard_label} at {site_label} has sent zero GPS pings for {elapsed_mins} minutes "
                    f"during an active shift (last activity {last_activity_at.strftime('%Y-%m-%d %H:%M')} EAT, "
                    f"last ping source: {last_ping_source}). "
                    "Possible app kill, location disabled, battery saver throttling, or device powered off."
                ),
                guard_id=att.guard_id,
                attendance_id=att.id,
                site_id=att.site_id,
                supervisor_id=sup_id,
                target_roles="ADMIN,HR,SUPERVISOR",
                created_at=now,
            )
            db.add(notif)
            db.add(
                AuditLog(
                    user_id=None,
                    user_name="System GPS Monitor",
                    role="SYSTEM",
                    action="GUARD_SILENT_90M_ALERT",
                    target_entity="Attendance",
                    target_id=str(att.id),
                    reason=f"{guard_label} silent for {elapsed_mins}m during active shift (last source: {last_ping_source})",
                )
            )
            created_any = True
            notified_new = True

        alerts.append({
            "attendance_id": att.id,
            "guard_id": att.guard_id,
            "guard_name": guard_name,
            "employee_number": guard.employee_number if guard else None,
            "site_name": site_label,
            "silence_minutes": elapsed_mins,
            "last_activity_at": last_activity_at.isoformat(),
            "last_ping_source": last_ping_source,
            "has_any_ping": bool(latest_ping_at),
            "new_alert_created": notified_new,
        })

    if created_any:
        db.commit()

    return alerts


def _read_int_setting(db: Optional[Session], key: str, default: int, min_val: int, max_val: int) -> int:
    if db is None:
        return default
    row = db.query(Setting).filter(Setting.key == key).first()
    if row and row.value is not None:
        try:
            parsed = int(float(str(row.value).strip()))
            if min_val <= parsed <= max_val:
                return parsed
        except (TypeError, ValueError):
            pass
    return default


def get_habitual_lateness_settings(db: Optional[Session]) -> Dict[str, int]:
    """Return configured habitual lateness rule thresholds."""
    return {
        "min_late_minutes": _read_int_setting(
            db, HABITUAL_LATENESS_MIN_MINUTES_KEY, DEFAULT_HABITUAL_MIN_LATE_MINUTES, 5, 480
        ),
        "min_late_days": _read_int_setting(
            db, HABITUAL_LATENESS_MIN_DAYS_KEY, DEFAULT_HABITUAL_MIN_LATE_DAYS, 2, 30
        ),
        "lookback_days": _read_int_setting(
            db, HABITUAL_LATENESS_LOOKBACK_DAYS_KEY, DEFAULT_HABITUAL_LOOKBACK_DAYS, 7, 365
        ),
    }


def save_habitual_lateness_settings(
    db: Session,
    min_late_minutes: int,
    min_late_days: int,
    lookback_days: int,
    updated_by: str = "System",
) -> Dict[str, int]:
    """Persist habitual lateness thresholds in the settings table."""
    pairs = [
        (HABITUAL_LATENESS_MIN_MINUTES_KEY, str(min_late_minutes), "Minimum minutes after shift start to count a clock-in as significantly late"),
        (HABITUAL_LATENESS_MIN_DAYS_KEY, str(min_late_days), "Minimum late days inside window before flagging guard and notifying System Admin"),
        (HABITUAL_LATENESS_LOOKBACK_DAYS_KEY, str(lookback_days), "Rolling lookback window in days for habitual lateness detection"),
    ]
    now = now_eat()
    for key, val, desc in pairs:
        row = db.query(Setting).filter(Setting.key == key).first()
        if row:
            row.value = val
            row.updated_by = updated_by
            row.updated_at = now
        else:
            db.add(Setting(key=key, value=val, description=desc, updated_by=updated_by, updated_at=now))
    db.commit()
    return {
        "min_late_minutes": min_late_minutes,
        "min_late_days": min_late_days,
        "lookback_days": lookback_days,
    }


def calculate_attendance_lateness_minutes(
    att: Attendance,
    shift_obj: Optional[Shift] = None,
    guard_shift: Optional[Shift] = None,
) -> Tuple[int, Optional[str], Optional[str]]:
    """
    Calculate minutes late for an attendance log relative to the shift's scheduled start time in EAT.
    Returns (late_minutes, scheduled_start_HHMM, actual_clock_in_HHMM).
    """
    eff_shift = shift_obj or getattr(att, "shift", None) or guard_shift
    start_t = parse_shift_time(getattr(eff_shift, "start_time", None)) if eff_shift else None
    sched_str = start_t.strftime("%H:%M") if start_t else None

    if not att.actual_clock_in:
        return 0, sched_str, None

    clock_in_dt = to_eat_naive(att.actual_clock_in)
    actual_str = clock_in_dt.strftime("%H:%M")
    if start_t is None or not att.shift_date:
        return 0, sched_str, actual_str

    scheduled_start_dt = datetime.combine(att.shift_date, start_t)
    diff_minutes = int(round((clock_in_dt - scheduled_start_dt).total_seconds() / 60.0))
    return max(0, diff_minutes), sched_str, actual_str


def tag_attendance_lateness_on_clock_in(
    db: Session,
    att: Attendance,
    grace_minutes: int = DEFAULT_CLOCK_IN_LATE_GRACE_MINUTES,
) -> int:
    """Tag attendance as LATE if clock-in exceeds scheduled shift start by >= grace_minutes."""
    shift_obj = db.query(Shift).filter(Shift.id == att.shift_id).first() if att.shift_id else None
    late_mins, sched_str, _ = calculate_attendance_lateness_minutes(att, shift_obj=shift_obj)
    if late_mins >= grace_minutes:
        att.status = "LATE"
        note_tag = f"Late arrival: +{late_mins} min after {sched_str or 'shift'} start"
        if not att.notes:
            att.notes = note_tag
        elif "Late arrival:" not in att.notes:
            att.notes = f"{att.notes} | {note_tag}"
    return late_mins


def analyze_habitual_lateness(
    db: Session,
    lookback_days: Optional[int] = None,
    min_late_minutes: Optional[int] = None,
    min_late_days: Optional[int] = None,
    site_id: Optional[int] = None,
    guard_id: Optional[int] = None,
    search: Optional[str] = None,
    include_watchlist: bool = True,
) -> Dict[str, Any]:
    """
    Scan attendance logs across active guards to identify chronic/habitual latecomers
    (e.g., guards clocking in >= 30 or 60 min late over >= 3 days in the lookback window).
    """
    cfg = get_habitual_lateness_settings(db)
    eff_lookback = lookback_days if lookback_days is not None else cfg["lookback_days"]
    eff_min_mins = min_late_minutes if min_late_minutes is not None else cfg["min_late_minutes"]
    eff_min_days = min_late_days if min_late_days is not None else cfg["min_late_days"]

    end_date = today_eat()
    start_date = end_date - timedelta(days=eff_lookback)

    att_q = db.query(Attendance).filter(
        Attendance.shift_date >= start_date,
        Attendance.shift_date <= end_date,
    )
    if guard_id is not None:
        att_q = att_q.filter(Attendance.guard_id == guard_id)

    att_rows = att_q.order_by(Attendance.shift_date.desc(), Attendance.id.desc()).all()

    guards_map: Dict[int, Guard] = {
        g.id: g for g in db.query(Guard).filter(Guard.status == "ACTIVE").all()
    }
    shifts_map: Dict[int, Shift] = {s.id: s for s in db.query(Shift).all()}
    sites_map: Dict[int, Site] = {s.id: s for s in db.query(Site).all()}

    # Deduplicate by (guard_id, shift_date) keeping the late instance with max delay
    per_guard_days: Dict[int, Dict[date, Dict[str, Any]]] = {}
    for att in att_rows:
        g = guards_map.get(att.guard_id)
        if not g:
            continue
        if site_id is not None and (att.site_id or g.primary_site_id) != site_id:
            continue

        # Ignore <6 minute accidental completed clock taps unless marked LATE
        st_up = (att.status or "").upper()
        if att.actual_clock_in is not None and att.actual_clock_out is not None:
            total_hrs = float(att.regular_hours or 0.0) + float(att.overtime_hours or 0.0)
            if total_hrs < 0.1 and st_up != "LATE":
                continue

        att_shift = shifts_map.get(att.shift_id) if att.shift_id else None
        g_shift = shifts_map.get(g.shift_id) if g.shift_id else None
        late_mins, sched_str, actual_str = calculate_attendance_lateness_minutes(att, att_shift, g_shift)

        is_manual_late = (att.actual_clock_in is None and st_up == "LATE")
        if not is_manual_late and late_mins < eff_min_mins:
            continue

        eff_mins_val = late_mins if not is_manual_late else eff_min_mins
        eff_site = sites_map.get(att.site_id) or (sites_map.get(g.primary_site_id) if g.primary_site_id else None)
        eff_shift = att_shift or g_shift

        guard_days = per_guard_days.setdefault(g.id, {})
        existing_day = guard_days.get(att.shift_date)
        if existing_day and existing_day["late_minutes"] >= eff_mins_val:
            continue
        guard_days[att.shift_date] = {
            "attendance_id": att.id,
            "shift_date": att.shift_date.isoformat(),
            "shift_name": eff_shift.name if eff_shift else "Assigned Shift",
            "scheduled_start": sched_str or "—",
            "actual_clock_in": actual_str or "Marked Late",
            "late_minutes": eff_mins_val,
            "is_manual_mark": is_manual_late,
            "site_name": eff_site.site_name if eff_site else "Unassigned",
            "site_id": eff_site.id if eff_site else None,
            "status": att.status,
        }

    # Preload HABITUAL_LATENESS notifications & open disciplinary cases
    lateness_notifs = (
        db.query(SystemNotification)
        .filter(SystemNotification.notification_type == "HABITUAL_LATENESS")
        .order_by(SystemNotification.created_at.desc(), SystemNotification.id.desc())
        .all()
    )
    notifs_by_guard: Dict[int, List[SystemNotification]] = {}
    for n in lateness_notifs:
        if n.guard_id:
            notifs_by_guard.setdefault(n.guard_id, []).append(n)

    open_disc_cases = (
        db.query(GuardWelfareCase)
        .filter(
            GuardWelfareCase.category == "DISCIPLINARY",
            GuardWelfareCase.status.in_(["OPEN", "UNDER_REVIEW"]),
        )
        .order_by(GuardWelfareCase.id.desc())
        .all()
    )
    disc_by_guard: Dict[int, GuardWelfareCase] = {}
    for c in open_disc_cases:
        disc_by_guard.setdefault(c.guard_id, c)

    search_q = (search or "").strip().lower()
    offenders: List[Dict[str, Any]] = []
    watchlist: List[Dict[str, Any]] = []

    for gid, day_map in per_guard_days.items():
        g = guards_map[gid]
        g_site = sites_map.get(g.primary_site_id) if g.primary_site_id else None
        g_shift = shifts_map.get(g.shift_id) if g.shift_id else None

        if search_q:
            hay = f"{g.full_name or ''} {g.employee_number or ''} {g_site.site_name if g_site else ''}".lower()
            if search_q not in hay:
                continue

        incidents = sorted(day_map.values(), key=lambda x: x["shift_date"], reverse=True)
        late_days_count = len(incidents)
        total_late_mins = sum(i["late_minutes"] for i in incidents)
        avg_late_mins = int(round(total_late_mins / late_days_count)) if late_days_count else 0
        max_late_mins = max((i["late_minutes"] for i in incidents), default=0)

        is_chronic = late_days_count >= eff_min_days
        if not is_chronic and not include_watchlist:
            continue

        if is_chronic and (avg_late_mins >= 60 or late_days_count >= eff_min_days + 2):
            habit_level = "CRITICAL"
        elif is_chronic:
            habit_level = "CHRONIC"
        else:
            habit_level = "WATCHLIST"

        g_notifs = notifs_by_guard.get(gid, [])
        latest_notif = g_notifs[0] if g_notifs else None
        disc_case = disc_by_guard.get(gid)

        row = {
            "guard_id": gid,
            "employee_number": g.employee_number,
            "full_name": g.full_name,
            "phone": g.phone,
            "site_id": g_site.id if g_site else incidents[0].get("site_id"),
            "site_name": g_site.site_name if g_site else incidents[0]["site_name"],
            "shift_name": g_shift.name if g_shift else incidents[0]["shift_name"],
            "shift_start": g_shift.start_time if g_shift else incidents[0]["scheduled_start"],
            "supervisor_id": g.supervisor_id or (g_site.supervisor_id if g_site else None),
            "late_days_count": late_days_count,
            "total_late_minutes": total_late_mins,
            "avg_late_minutes": avg_late_mins,
            "max_late_minutes": max_late_mins,
            "latest_late_date": incidents[0]["shift_date"],
            "latest_attendance_id": incidents[0]["attendance_id"],
            "habit_level": habit_level,
            "is_chronic_offender": is_chronic,
            "reported_to_admin": bool(latest_notif),
            "last_reported_at": latest_notif.created_at.isoformat() if latest_notif and latest_notif.created_at else None,
            "admin_report_count": len(g_notifs),
            "latest_report_read": bool(latest_notif.is_read) if latest_notif else False,
            "open_disciplinary_case_id": disc_case.id if disc_case else None,
            "recent_late_incidents": incidents[:10],
        }
        if is_chronic:
            offenders.append(row)
        else:
            watchlist.append(row)

    offenders.sort(key=lambda r: (r["late_days_count"], r["avg_late_minutes"], r["max_late_minutes"]), reverse=True)
    watchlist.sort(key=lambda r: (r["late_days_count"], r["avg_late_minutes"]), reverse=True)

    recent_reports = [
        {
            "id": n.id,
            "title": n.title,
            "message": n.message,
            "guard_id": n.guard_id,
            "site_id": n.site_id,
            "is_read": bool(n.is_read),
            "created_at": n.created_at.isoformat() if n.created_at else None,
        }
        for n in lateness_notifs[:20]
    ]

    all_flagged = offenders + watchlist
    return {
        "window": {
            "start_date": start_date.isoformat(),
            "end_date": end_date.isoformat(),
            "lookback_days": eff_lookback,
            "min_late_minutes": eff_min_mins,
            "min_late_days": eff_min_days,
        },
        "summary": {
            "chronic_offenders_count": len(offenders),
            "watchlist_count": len(watchlist),
            "total_late_events": sum(r["late_days_count"] for r in all_flagged),
            "reported_to_admin_count": sum(1 for r in offenders if r["reported_to_admin"]),
            "worst_avg_late_minutes": max((r["avg_late_minutes"] for r in offenders), default=0),
        },
        "offenders": offenders,
        "watchlist": watchlist,
        "recent_admin_reports": recent_reports,
    }


def _should_auto_notify_admin(db: Session, guard_id: int, late_days_count: int, now_dt: datetime) -> bool:
    """Avoid duplicate notifications unless >=7 days elapsed or the guard logged more late days."""
    latest = (
        db.query(SystemNotification)
        .filter(
            SystemNotification.notification_type == "HABITUAL_LATENESS",
            SystemNotification.guard_id == guard_id,
        )
        .order_by(SystemNotification.created_at.desc(), SystemNotification.id.desc())
        .first()
    )
    if not latest:
        return True
    age = now_dt - to_eat_naive(latest.created_at)
    if age >= timedelta(days=7):
        return True
    # Also notify if guard accrued more late days than mentioned in latest title "(X late days)"
    import re
    m = re.search(r"\((\d+)\s+late\s+day", latest.title or "")
    if m and late_days_count > int(m.group(1)):
        return True
    return False


def report_habitual_lateness_to_admin(
    db: Session,
    offenders: List[Dict[str, Any]],
    *,
    lookback_days: int,
    min_late_minutes: int,
    min_late_days: int,
    force_report: bool = False,
    custom_note: Optional[str] = None,
    reported_by_user: Optional[Any] = None,
    create_disciplinary_case: bool = False,
) -> List[Dict[str, Any]]:
    """Create SystemNotification alerts and AuditLogs reporting chronic latecomers to System Admin."""
    now_dt = now_eat()
    created_reports: List[Dict[str, Any]] = []
    actor_name = (getattr(reported_by_user, "full_name", None) or getattr(reported_by_user, "email", None) or "System Lateness Monitor")
    actor_role = getattr(reported_by_user, "role", None) or "SYSTEM"
    actor_id = getattr(reported_by_user, "id", None)

    for off in offenders:
        gid = off["guard_id"]
        if not force_report and off["late_days_count"] < min_late_days:
            continue
        if not force_report and not _should_auto_notify_admin(db, gid, off["late_days_count"], now_dt):
            continue

        latest_ev = off["recent_late_incidents"][0] if off.get("recent_late_incidents") else {}
        latest_desc = (
            f"Latest on {latest_ev.get('shift_date')}: clocked in at {latest_ev.get('actual_clock_in')} EAT "
            f"vs {latest_ev.get('scheduled_start')} start (+{latest_ev.get('late_minutes')} min)."
            if latest_ev else ""
        )
        note_suffix = f" Escalation note by {actor_name}: {custom_note.strip()}" if custom_note and custom_note.strip() else ""
        title = f"Chronic Lateness Alert: {off['full_name']} ({off['late_days_count']} late days)"
        message = (
            f"{off['full_name']} ({off['employee_number']}) at {off['site_name']} has clocked in late "
            f"(>={min_late_minutes} min) on {off['late_days_count']} day(s) in the last {lookback_days} days "
            f"(avg +{off['avg_late_minutes']} min, max +{off['max_late_minutes']} min). {latest_desc}{note_suffix}"
        ).strip()

        notif = SystemNotification(
            notification_type="HABITUAL_LATENESS",
            title=title[:255],
            message=message,
            guard_id=gid,
            attendance_id=off.get("latest_attendance_id"),
            site_id=off.get("site_id"),
            supervisor_id=off.get("supervisor_id"),
            target_roles="ADMIN,HR,OPERATIONAL_MANAGER",
            created_at=now_dt,
        )
        db.add(notif)

        if create_disciplinary_case:
            existing_disc = (
                db.query(GuardWelfareCase)
                .filter(
                    GuardWelfareCase.guard_id == gid,
                    GuardWelfareCase.category == "DISCIPLINARY",
                    GuardWelfareCase.status.in_(["OPEN", "UNDER_REVIEW"]),
                )
                .first()
            )
            if not existing_disc:
                db.add(GuardWelfareCase(
                    guard_id=gid,
                    category="DISCIPLINARY",
                    title=f"Habitual Lateness ({off['late_days_count']} late days in {lookback_days}d)",
                    description=message,
                    severity="HIGH" if off.get("habit_level") == "CRITICAL" else "MEDIUM",
                    status="OPEN",
                    incident_date=today_eat(),
                    reported_by_id=actor_id,
                ))

        db.add(AuditLog(
            user_id=actor_id,
            user_name=actor_name,
            role=actor_role,
            action="HABITUAL_LATENESS_REPORTED_TO_ADMIN",
            target_entity="Guard",
            target_id=str(gid),
            reason=title,
        ))
        created_reports.append({"guard_id": gid, "title": title, "message": message})

    if created_reports:
        db.commit()
    return created_reports


def evaluate_habitual_lateness_on_clock_in(db: Session, guard_id: int) -> List[Dict[str, Any]]:
    """Run incremental habitual-lateness check for a guard right after clock-in and auto-report to Admin."""
    res = analyze_habitual_lateness(db, guard_id=guard_id, include_watchlist=False)
    offenders = res.get("offenders") or []
    if not offenders:
        return []
    win = res["window"]
    return report_habitual_lateness_to_admin(
        db,
        offenders,
        lookback_days=win["lookback_days"],
        min_late_minutes=win["min_late_minutes"],
        min_late_days=win["min_late_days"],
        force_report=False,
    )


detect_attendance_anomalies = scan_pre_payroll_anomalies
