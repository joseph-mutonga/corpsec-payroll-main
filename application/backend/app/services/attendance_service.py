from datetime import datetime, date, time, timedelta
import math
from typing import Tuple, List, Dict, Any, Optional
from sqlalchemy.orm import Session

from application.backend.app.core.timezone import now_eat, to_eat_naive
from application.backend.app.models.attendance import Attendance, OvertimeClaim
from application.backend.app.models.audit import AuditLog
from application.backend.app.models.guard import Guard
from application.backend.app.models.guard_location import GuardLocationLog
from application.backend.app.models.notification import SystemNotification
from application.backend.app.models.setting import Setting
from application.backend.app.models.shift import Shift
from application.backend.app.models.site import Site

SITE_GEOFENCE_AUDIT_METERS = 500.0
GEOFENCE_AUDIT_SETTING_KEY = "geofence_audit_threshold_meters"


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


detect_attendance_anomalies = scan_pre_payroll_anomalies
