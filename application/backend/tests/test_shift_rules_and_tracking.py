import os
import uuid
import pytest
from datetime import date, datetime, timedelta

from application.backend.app.core.security import create_access_token, get_password_hash
from application.backend.app.core.timezone import now_eat, today_eat
from application.backend.app.models.attendance import Attendance
from application.backend.app.models.guard import Guard
from application.backend.app.models.guard_location import GuardLocationLog
from application.backend.app.models.leave import LeaveRequest
from application.backend.app.models.notification import SystemNotification
from application.backend.app.models.off_day import OffDayRequest
from application.backend.app.models.payroll import PayrollPeriod, PayrollRecord
from application.backend.app.models.roster import RosterAssignment
from application.backend.app.models.shift import Shift
from application.backend.app.models.site import Site
from application.backend.app.models.user import User, UserRole, UserStatus
from application.backend.app.services.attendance_service import process_expired_shifts_with_grace
from application.backend.app.services.payroll_engine import (
    calculate_guard_payroll,
    calculate_month_to_date_guard_pay,
    calculate_prorata_daily_pay,
)


def _get_headers(client, email, password):
    resp = client.post("/api/v1/auth/login", json={"email": email, "password": password})
    assert resp.status_code == 200, resp.text
    return {"Authorization": f"Bearer {resp.json()['access_token']}"}


def _get_admin_headers(client):
    return _get_headers(client, "admin@corpsec.co.ke", os.getenv("ADMIN_INITIAL_PASSWORD", "TestAdminSecretPass123!"))


def _get_guard_headers(client, guard_id_or_phone="CS-00452", password="Guard@123456"):
    resp = client.post("/api/v1/auth/login/guard", json={"guard_id": guard_id_or_phone, "password": password})
    assert resp.status_code == 200, resp.text
    return {"Authorization": f"Bearer {resp.json()['access_token']}"}


def test_roster_grid_present_off_and_absent_statuses(client, db):
    """
    Verify Shift Roster Grid marks PRESENT when clocked in, OFF on approved off-days,
    LEAVE on approved leave, and ABSENT on past/unclocked days without off-day or leave.
    """
    headers = _get_admin_headers(client)
    guard = db.query(Guard).filter(Guard.status == "ACTIVE").first()
    site = db.query(Site).first()
    shift = db.query(Shift).first()
    assert guard and site and shift

    today = today_eat()
    # Pick a guaranteed past-in-month date and future date inside current month if possible
    month_start = date(today.year, today.month, 1)
    # Use a fixed earlier month if today is day 1 or 2 so we always have 3 distinct past dates
    if today.day >= 5:
        target_year, target_month = today.year, today.month
        present_day = month_start
        off_day = month_start + timedelta(days=1)
        leave_day = month_start + timedelta(days=2)
        absent_day = month_start + timedelta(days=3)
    else:
        prev_month_end = month_start - timedelta(days=1)
        target_year, target_month = prev_month_end.year, prev_month_end.month
        base = date(target_year, target_month, 1)
        present_day = base
        off_day = base + timedelta(days=1)
        leave_day = base + timedelta(days=2)
        absent_day = base + timedelta(days=3)

    if guard.hire_date and guard.hire_date > present_day:
        guard.hire_date = present_day
        db.commit()

    db.add(Attendance(
        guard_id=guard.id,
        site_id=site.id,
        shift_id=shift.id,
        shift_date=present_day,
        actual_clock_in=datetime.combine(present_day, datetime.min.time()).replace(hour=6),
        actual_clock_out=datetime.combine(present_day, datetime.min.time()).replace(hour=18),
        regular_hours=12.0,
        overtime_hours=0.0,
        status="PRESENT",
    ))
    db.add(OffDayRequest(
        guard_id=guard.id,
        start_date=off_day,
        end_date=off_day,
        days_count=1,
        status="APPROVED",
    ))
    db.add(LeaveRequest(
        guard_id=guard.id,
        leave_type="ANNUAL",
        start_date=leave_day,
        end_date=leave_day,
        duration_days=1,
        reason="Annual leave",
        status="APPROVED",
    ))
    # Clear any accidental attendance on absent_day
    db.query(Attendance).filter(Attendance.guard_id == guard.id, Attendance.shift_date == absent_day).delete()
    db.commit()

    resp = client.get(f"/api/v1/roster/grid?year={target_year}&month={target_month}", headers=headers)
    assert resp.status_code == 200, resp.text
    grid = resp.json()
    row = next(r for r in grid["rows"] if r["guard_id"] == guard.id)

    c_present = row["cells"][present_day.strftime("%Y-%m-%d")]
    c_off = row["cells"][off_day.strftime("%Y-%m-%d")]
    c_leave = row["cells"][leave_day.strftime("%Y-%m-%d")]
    c_absent = row["cells"][absent_day.strftime("%Y-%m-%d")]

    assert c_present["attendance_status"] == "PRESENT"
    assert c_present["is_present"] is True
    assert c_present["is_absent"] is False

    assert c_off["attendance_status"] == "OFF"
    assert c_off["is_off"] is True
    assert c_off["is_absent"] is False

    assert c_leave["attendance_status"] == "LEAVE"
    assert c_leave["is_leave"] is True
    assert c_leave["is_absent"] is False

    assert c_absent["attendance_status"] == "ABSENT"
    assert c_absent["is_absent"] is True
    assert c_absent["is_present"] is False
    assert c_absent["is_off"] is False


def test_12_hour_prorata_daily_pay_unit_and_mtd():
    """Verify 12h = full 500 KES daily rate and 10h = 416.67 KES across engine & MTD payroll."""
    assert calculate_prorata_daily_pay(500.0, 12.0) == 500.00
    assert calculate_prorata_daily_pay(500.0, 10.0) == 416.67

    calc_12 = calculate_guard_payroll(daily_rate=500.0, regular_hours=12.0, standard_shift_hours=12.0)
    calc_10 = calculate_guard_payroll(daily_rate=500.0, regular_hours=10.0, standard_shift_hours=12.0)
    assert calc_12["basic_pay"] == pytest.approx(500.00, 0.01)
    assert calc_10["basic_pay"] == pytest.approx(416.67, 0.01)

    # Monthly 13,000 over 26 expected working days in a 30-day month = 500/day
    mtd_12 = calculate_month_to_date_guard_pay(
        monthly_salary=13000.0,
        days_worked=1,
        hours_worked=12.0,
        period_start=date(2026, 11, 1),
        period_end=date(2026, 11, 30),
        as_of_date=date(2026, 11, 10),
    )
    mtd_10 = calculate_month_to_date_guard_pay(
        monthly_salary=13000.0,
        days_worked=1,
        hours_worked=10.0,
        period_start=date(2026, 11, 1),
        period_end=date(2026, 11, 30),
        as_of_date=date(2026, 11, 10),
    )
    assert mtd_12["daily_rate"] == pytest.approx(500.00, 0.01)
    assert mtd_12["accrued_amount"] == pytest.approx(500.00, 0.01)
    assert mtd_10["accrued_amount"] == pytest.approx(416.67, 0.01)


def test_payroll_api_10_hours_out_of_12_prorata_pay(client, db):
    """Integration check: a guard earning 500/day (13,000/month) working 10h receives 416.67 basic pay in MTD run."""
    headers = _get_admin_headers(client)
    site = db.query(Site).first()
    shift = db.query(Shift).first()
    uid = uuid.uuid4().hex[:6].upper()

    guard = Guard(
        employee_number=f"CS-PRORATA-{uid}",
        full_name="ProRata Test Guard",
        phone=f"0799{uid[:6]}",
        national_id=f"NID-{uid}",
        basic_salary=13000.0,  # 13000 / 26 = 500 KES per 12h shift
        primary_site_id=site.id,
        shift_id=shift.id,
        hire_date=date(2026, 11, 1),
        status="ACTIVE",
    )
    db.add(guard)
    db.commit()
    db.refresh(guard)

    period = db.query(PayrollPeriod).filter(PayrollPeriod.year == 2026, PayrollPeriod.month == 11).first()
    if not period:
        period = PayrollPeriod(
            year=2026,
            month=11,
            period_name="November 2026 ProRata",
            start_date=date(2026, 11, 1),
            end_date=date(2026, 11, 30),
            status="OPEN",
        )
        db.add(period)
        db.commit()
        db.refresh(period)
    else:
        period.status = "OPEN"
        db.commit()

    att = Attendance(
        guard_id=guard.id,
        site_id=site.id,
        shift_id=shift.id,
        shift_date=date(2026, 11, 2),
        actual_clock_in=datetime(2026, 11, 2, 6, 0),
        actual_clock_out=datetime(2026, 11, 2, 16, 0),  # 10 hours worked
        regular_hours=10.0,
        overtime_hours=0.0,
        status="PRESENT",
    )
    db.add(att)
    db.commit()

    resp = client.post(f"/api/v1/payroll/{period.id}/calculate?as_of_date=2026-11-10", headers=headers)
    assert resp.status_code == 200, resp.text
    rec = db.query(PayrollRecord).filter(
        PayrollRecord.payroll_period_id == period.id,
        PayrollRecord.guard_id == guard.id,
    ).first()
    assert rec is not None
    assert rec.regular_hours == pytest.approx(10.0, 0.01)
    assert rec.basic_pay == pytest.approx(416.67, 0.01)


def test_10_min_grace_auto_clockout_and_supervisor_hr_notifications(client, db):
    """
    Guard clocked in on a 06:00-18:00 shift remains clocked in during the 10-minute grace period
    (+5 min), then is auto clocked out at +10 min with Supervisor & HR notifications generated.
    """
    uid = uuid.uuid4().hex[:6].lower()
    sup_user = User(
        full_name="Grace Test Supervisor",
        email=f"grace.sup.{uid}@corpsec.co.ke",
        phone=f"0711{uid[:6]}",
        role=UserRole.SUPERVISOR.value,
        password_hash=get_password_hash("Sup@123456"),
        status=UserStatus.ACTIVE.value,
    )
    hr_user = User(
        full_name="Grace Test HR",
        email=f"grace.hr.{uid}@corpsec.co.ke",
        phone=f"0722{uid[:6]}",
        role=UserRole.HR.value,
        password_hash=get_password_hash("Hr@123456"),
        status=UserStatus.ACTIVE.value,
    )
    db.add_all([sup_user, hr_user])
    db.commit()
    db.refresh(sup_user)
    db.refresh(hr_user)

    site = db.query(Site).first()
    day_shift = Shift(
        name=f"12h Grace Test Shift {uid}",
        shift_type="DAY",
        start_time="06:00",
        end_time="18:00",
        is_night_shift=False,
    )
    db.add(day_shift)
    db.commit()
    db.refresh(day_shift)

    guard = Guard(
        employee_number=f"CS-GRACE-{uid}",
        full_name="Grace Window Guard",
        phone=f"0733{uid[:6]}",
        national_id=f"GRC-{uid}",
        hire_date=today_eat() - timedelta(days=30),
        basic_salary=15000.0,
        primary_site_id=site.id,
        shift_id=day_shift.id,
        supervisor_id=sup_user.id,
        status="ACTIVE",
    )
    db.add(guard)
    db.commit()
    db.refresh(guard)

    shift_day = today_eat() - timedelta(days=1)
    att = Attendance(
        guard_id=guard.id,
        site_id=site.id,
        shift_id=day_shift.id,
        shift_date=shift_day,
        actual_clock_in=datetime.combine(shift_day, datetime.min.time()).replace(hour=6, minute=0),
        actual_clock_out=None,
        status="PRESENT",
    )
    db.add(att)
    db.commit()
    db.refresh(att)

    # +5 min past 18:00 -> still inside 10-min grace window
    within_grace_time = datetime.combine(shift_day, datetime.min.time()).replace(hour=18, minute=5)
    closed_early = process_expired_shifts_with_grace(db, grace_minutes=10, guard_id=guard.id, now_override=within_grace_time)
    assert len(closed_early) == 0
    db.refresh(att)
    assert att.actual_clock_out is None

    # +10 min past 18:00 -> auto-logged out and Supervisor + HR notified
    expired_time = datetime.combine(shift_day, datetime.min.time()).replace(hour=18, minute=10)
    closed_now = process_expired_shifts_with_grace(db, grace_minutes=10, guard_id=guard.id, now_override=expired_time)
    assert len(closed_now) == 1
    db.refresh(att)
    assert att.actual_clock_out == datetime.combine(shift_day, datetime.min.time()).replace(hour=18, minute=0)
    assert att.regular_hours == pytest.approx(12.0, 0.01)

    sup_token = create_access_token(data={"sub": str(sup_user.id), "email": sup_user.email, "role": sup_user.role, "user_id": sup_user.id})
    hr_token = create_access_token(data={"sub": str(hr_user.id), "email": hr_user.email, "role": hr_user.role, "user_id": hr_user.id})
    sup_headers = {"Authorization": f"Bearer {sup_token}"}
    hr_headers = {"Authorization": f"Bearer {hr_token}"}

    sup_notifs = client.get("/api/v1/attendance/notifications", headers=sup_headers)
    assert sup_notifs.status_code == 200, sup_notifs.text
    assert any(n["guard_id"] == guard.id and n["notification_type"] == "AUTO_CLOCK_OUT" for n in sup_notifs.json())

    hr_notifs = client.get("/api/v1/attendance/notifications", headers=hr_headers)
    assert hr_notifs.status_code == 200, hr_notifs.text
    assert any(n["guard_id"] == guard.id and n["notification_type"] == "AUTO_CLOCK_OUT" for n in hr_notifs.json())

    read_resp = client.post("/api/v1/attendance/notifications/read-all", headers=hr_headers)
    assert read_resp.status_code == 200
    assert read_resp.json()["marked_read"] >= 1


def test_2min_gps_location_offline_batch_upload_and_query(client, db):
    """
    Verify guards can upload offline-queued 2-minute GPS pings in batch upon reconnect,
    duplicates are skipped safely, and Admin/HR/Supervisors can inspect logs.
    """
    guard_headers = _get_guard_headers(client, "CS-00452", "Guard@123456")
    admin_headers = _get_admin_headers(client)
    guard = db.query(Guard).filter(Guard.employee_number == "CS-00452").first()
    site = db.query(Site).filter(Site.id == guard.primary_site_id).first()

    now = now_eat().replace(microsecond=0)
    # Create an active today attendance record
    att = Attendance(
        guard_id=guard.id,
        site_id=site.id,
        shift_id=guard.shift_id,
        shift_date=now.date(),
        actual_clock_in=now - timedelta(minutes=10),
        status="PRESENT",
    )
    db.add(att)
    db.commit()
    db.refresh(att)

    pings = [
        {
            "latitude": -1.2921,
            "longitude": 36.8219,
            "accuracy": 12.0,
            "recorded_at": (now - timedelta(minutes=6)).strftime("%Y-%m-%dT%H:%M:%S+03:00"),
            "offline_queued": True,
            "source": "AUTO_2MIN",
        },
        {
            "latitude": -1.2922,
            "longitude": 36.8220,
            "accuracy": 10.0,
            "recorded_at": (now - timedelta(minutes=4)).strftime("%Y-%m-%dT%H:%M:%S+03:00"),
            "offline_queued": True,
            "source": "AUTO_2MIN",
        },
        {
            "latitude": -1.2920,
            "longitude": 36.8218,
            "accuracy": 8.0,
            "recorded_at": (now - timedelta(minutes=2)).strftime("%Y-%m-%dT%H:%M:%S+03:00"),
            "offline_queued": True,
            "source": "AUTO_2MIN",
        },
    ]

    up_resp = client.post("/api/v1/attendance/location-ping", json={"pings": pings}, headers=guard_headers)
    assert up_resp.status_code == 200, up_resp.text
    assert up_resp.json()["saved"] == 3
    assert up_resp.json()["duplicates_skipped"] == 0

    # Retry same batch -> idempotent duplicate suppression
    retry_resp = client.post("/api/v1/attendance/location-ping", json={"pings": pings}, headers=guard_headers)
    assert retry_resp.status_code == 200
    assert retry_resp.json()["saved"] == 0
    assert retry_resp.json()["duplicates_skipped"] == 3

    logs_resp = client.get(f"/api/v1/attendance/location-logs?guard_id={guard.id}", headers=admin_headers)
    assert logs_resp.status_code == 200, logs_resp.text
    logs = logs_resp.json()
    assert len(logs) >= 3
    assert logs[0]["attendance_id"] == att.id
    assert logs[0]["offline_queued"] is True


def test_500m_geofence_audit_queue_decision_and_anomaly_scan(client, db):
    """
    Verify 500m Haversine geofence validation flags OUT_OF_SITE (>500m) without blocking
    offline upload, groups duration & ping count on /geofence-audit, surfaces in
    /attendance/anomalies, and supports HR Approve / Flag decisions.
    """
    guard_headers = _get_guard_headers(client, "CS-00452", "Guard@123456")
    admin_headers = _get_admin_headers(client)
    guard = db.query(Guard).filter(Guard.employee_number == "CS-00452").first()
    site = db.query(Site).filter(Site.id == guard.primary_site_id).first()

    # Known coordinates for assigned site (Nairobi CBD)
    site.latitude = -1.286389
    site.longitude = 36.817223
    db.commit()

    now = now_eat().replace(microsecond=0)
    att = Attendance(
        guard_id=guard.id,
        site_id=site.id,
        shift_id=guard.shift_id,
        shift_date=now.date(),
        actual_clock_in=now - timedelta(minutes=15),
        actual_clock_out=now,
        regular_hours=0.25,
        status="PRESENT",
    )
    db.add(att)
    db.commit()
    db.refresh(att)

    # 1st ping: ~50m from site (WITHIN_SITE)
    # 2nd & 3rd pings: ~0.008 deg North (~890m from site -> OUT_OF_SITE > 500m)
    pings = [
        {
            "latitude": -1.286700,
            "longitude": 36.817223,
            "accuracy": 10.0,
            "recorded_at": (now - timedelta(minutes=12)).strftime("%Y-%m-%dT%H:%M:%S+03:00"),
            "offline_queued": True,
            "attendance_id": att.id,
            "source": "AUTO_2MIN",
        },
        {
            "latitude": -1.278389,
            "longitude": 36.817223,
            "accuracy": 15.0,
            "recorded_at": (now - timedelta(minutes=10)).strftime("%Y-%m-%dT%H:%M:%S+03:00"),
            "offline_queued": True,
            "attendance_id": att.id,
            "source": "AUTO_2MIN",
        },
        {
            "latitude": -1.278300,
            "longitude": 36.817223,
            "accuracy": 14.0,
            "recorded_at": (now - timedelta(minutes=8)).strftime("%Y-%m-%dT%H:%M:%S+03:00"),
            "offline_queued": True,
            "attendance_id": att.id,
            "source": "AUTO_2MIN",
        },
    ]

    ping_res = client.post("/api/v1/attendance/location-ping", json={"pings": pings}, headers=guard_headers)
    assert ping_res.status_code == 200, ping_res.text
    p_data = ping_res.json()
    assert p_data["saved"] == 3
    assert p_data["out_of_site_count"] == 2
    assert p_data["max_distance_meters"] > 800.0

    # Verify /geofence-audit aggregates duration (2 * 2 = 4 min) and allows filtering
    audit_res = client.get("/api/v1/attendance/geofence-audit?status_filter=OUT_OF_SITE", headers=admin_headers)
    assert audit_res.status_code == 200, audit_res.text
    audits = audit_res.json()
    entry = next((a for a in audits if a["guard_id"] == guard.id and a["attendance_id"] == att.id), None)
    assert entry is not None
    assert entry["alert_id"].startswith("GEO-")
    assert entry["geofence_status"] == "OUT_OF_SITE"
    assert entry["out_of_site_pings"] == 2
    assert entry["out_of_site_duration_minutes"] == 4
    assert entry["total_pings"] == 3
    assert entry["max_distance_meters"] > 800.0
    assert len(entry["logs"]) == 3

    # Verify Pre-Payroll Anomalies flags OUT_OF_SITE_GEOFENCE before HR approval
    s_day = now.date().strftime("%Y-%m-%d")
    anom_res = client.get(f"/api/v1/attendance/anomalies?start_date={s_day}&end_date={s_day}", headers=admin_headers)
    assert anom_res.status_code == 200, anom_res.text
    assert any(a["guard_id"] == guard.id and a["anomaly_type"] == "OUT_OF_SITE_GEOFENCE" for a in anom_res.json())

    # HR/Admin Flag decision -> remains anomalous
    flag_res = client.post(
        "/api/v1/attendance/geofence-audit/decision",
        json={"guard_id": guard.id, "shift_date": s_day, "attendance_id": att.id, "decision": "FLAGGED", "notes": "Verified departure"},
        headers=admin_headers,
    )
    assert flag_res.status_code == 200, flag_res.text
    assert flag_res.json()["audit_status"] == "FLAGGED"

    # HR/Admin Approve decision -> clears out-of-site anomaly from scan
    app_res = client.post(
        "/api/v1/attendance/geofence-audit/decision",
        json={"guard_id": guard.id, "shift_date": s_day, "attendance_id": att.id, "decision": "APPROVED", "notes": "Authorized perimeter patrol"},
        headers=admin_headers,
    )
    assert app_res.status_code == 200, app_res.text
    assert app_res.json()["audit_status"] == "APPROVED"

    anom_after = client.get(f"/api/v1/attendance/anomalies?start_date={s_day}&end_date={s_day}", headers=admin_headers)
    assert anom_after.status_code == 200
    assert not any(a["guard_id"] == guard.id and a["anomaly_type"] == "OUT_OF_SITE_GEOFENCE" for a in anom_after.json())


def test_geofence_audit_historical_month_and_date_retrieval(client, db):
    """
    Verify recorded GPS logs persist indefinitely and can be retrieved for last month,
    older months, custom date ranges, or specific dates via /geofence-audit and /location-logs.
    """
    admin_headers = _get_admin_headers(client)
    guard = db.query(Guard).filter(Guard.employee_number == "CS-00452").first()
    site = db.query(Site).filter(Site.id == guard.primary_site_id).first()
    site.latitude = -1.286389
    site.longitude = 36.817223
    db.commit()

    # Last month shift + 4 months ago shift
    last_month_date = date(2026, 10, 14)
    older_date = date(2026, 7, 9)

    for d_val, lat_val, status_val in [
        (last_month_date, -1.278000, "OUT_OF_SITE"),   # ~930m away -> OUT_OF_SITE
        (older_date, -1.286500, "WITHIN_SITE"),        # ~12m away -> WITHIN_SITE
    ]:
        att = Attendance(
            guard_id=guard.id,
            site_id=site.id,
            shift_id=guard.shift_id,
            shift_date=d_val,
            actual_clock_in=datetime.combine(d_val, datetime.min.time()).replace(hour=6),
            actual_clock_out=datetime.combine(d_val, datetime.min.time()).replace(hour=18),
            regular_hours=12.0,
            status="PRESENT",
        )
        db.add(att)
        db.flush()
        db.add(GuardLocationLog(
            guard_id=guard.id,
            attendance_id=att.id,
            site_id=site.id,
            latitude=lat_val,
            longitude=36.817223,
            accuracy=10.0,
            distance_meters=None,  # Verify lazy fallback computes exact distance cleanly too
            geofence_status=status_val,
            audit_status="PENDING_REVIEW" if status_val == "OUT_OF_SITE" else "AUTO_OK",
            recorded_at=datetime.combine(d_val, datetime.min.time()).replace(hour=10, minute=15),
            synced_at=now_eat(),
            offline_queued=True,
            source="AUTO_2MIN",
        ))
    db.commit()

    # 1. Retrieve last month by year & month
    oct_res = client.get("/api/v1/attendance/geofence-audit?year=2026&month=10", headers=admin_headers)
    assert oct_res.status_code == 200, oct_res.text
    oct_rows = oct_res.json()
    assert len(oct_rows) >= 1
    oct_entry = next(r for r in oct_rows if r["shift_date"] == "2026-10-14")
    assert oct_entry["geofence_status"] == "OUT_OF_SITE"
    assert oct_entry["max_distance_meters"] > 800.0

    # 2. Retrieve older month by specific shift_date
    jul_res = client.get("/api/v1/attendance/geofence-audit?shift_date=2026-07-09", headers=admin_headers)
    assert jul_res.status_code == 200, jul_res.text
    jul_rows = jul_res.json()
    assert len(jul_rows) == 1
    assert jul_rows[0]["shift_date"] == "2026-07-09"
    assert jul_rows[0]["geofence_status"] == "WITHIN_SITE"
    assert jul_rows[0]["max_distance_meters"] < 50.0

    # 3. Raw location logs queryable across date range
    range_logs = client.get(
        "/api/v1/attendance/location-logs?start_date=2026-07-01&end_date=2026-10-31",
        headers=admin_headers,
    )
    assert range_logs.status_code == 200, range_logs.text
    dates_found = {row["recorded_at"][:10] for row in range_logs.json()}
    assert "2026-10-14" in dates_found
    assert "2026-07-09" in dates_found


def test_configurable_geofence_threshold_by_hr_supervisor_and_admin(client, db):
    """
    Verify HR, Supervisor, and System Admin can set the geofence perimeter threshold
    (replacing fixed 500m), Guards are blocked (403), and /geofence-audit + anomalies re-evaluate live.
    """
    uid = uuid.uuid4().hex[:6].lower()
    hr_user = User(
        full_name="Geo Settings HR",
        email=f"geo.hr.{uid}@corpsec.co.ke",
        phone=f"0744{uid[:6]}",
        role=UserRole.HR.value,
        password_hash=get_password_hash("Hr@123456"),
        status=UserStatus.ACTIVE.value,
    )
    sup_user = User(
        full_name="Geo Settings Sup",
        email=f"geo.sup.{uid}@corpsec.co.ke",
        phone=f"0755{uid[:6]}",
        role=UserRole.SUPERVISOR.value,
        password_hash=get_password_hash("Sup@123456"),
        status=UserStatus.ACTIVE.value,
    )
    db.add_all([hr_user, sup_user])
    db.commit()
    db.refresh(hr_user)
    db.refresh(sup_user)

    hr_headers = {"Authorization": f"Bearer {create_access_token(data={'sub': str(hr_user.id), 'email': hr_user.email, 'role': hr_user.role, 'user_id': hr_user.id})}"}
    sup_headers = {"Authorization": f"Bearer {create_access_token(data={'sub': str(sup_user.id), 'email': sup_user.email, 'role': sup_user.role, 'user_id': sup_user.id})}"}
    admin_headers = _get_admin_headers(client)
    guard_headers = _get_guard_headers(client, "CS-00452", "Guard@123456")

    # Guard must be rejected with 403
    g_deny = client.post("/api/v1/attendance/geofence-settings", json={"threshold_meters": 300}, headers=guard_headers)
    assert g_deny.status_code == 403

    # Create a ~930m log row
    guard = db.query(Guard).filter(Guard.employee_number == "CS-00452").first()
    site = db.query(Site).filter(Site.id == guard.primary_site_id).first()
    site.latitude = -1.286389
    site.longitude = 36.817223
    db.commit()

    shift_day = date(2026, 9, 12)
    att = Attendance(
        guard_id=guard.id,
        site_id=site.id,
        shift_id=guard.shift_id,
        shift_date=shift_day,
        actual_clock_in=datetime.combine(shift_day, datetime.min.time()).replace(hour=6),
        actual_clock_out=datetime.combine(shift_day, datetime.min.time()).replace(hour=18),
        regular_hours=12.0,
        status="PRESENT",
    )
    db.add(att)
    db.flush()
    db.add(GuardLocationLog(
        guard_id=guard.id,
        attendance_id=att.id,
        site_id=site.id,
        latitude=-1.278000,  # ~933m north
        longitude=36.817223,
        accuracy=10.0,
        distance_meters=933.0,
        geofence_status="OUT_OF_SITE",
        audit_status="PENDING_REVIEW",
        recorded_at=datetime.combine(shift_day, datetime.min.time()).replace(hour=9, minute=0),
        synced_at=now_eat(),
        offline_queued=False,
        source="AUTO_2MIN",
    ))
    db.commit()

    # HR sets perimeter to 1000m -> 933m becomes WITHIN_SITE cleanly
    r_hr = client.post("/api/v1/attendance/geofence-settings", json={"threshold_meters": 1000}, headers=hr_headers)
    assert r_hr.status_code == 200, r_hr.text
    assert r_hr.json()["threshold_meters"] == 1000.0

    audit_1000 = client.get("/api/v1/attendance/geofence-audit?shift_date=2026-09-12", headers=hr_headers)
    assert audit_1000.status_code == 200
    assert audit_1000.json()[0]["geofence_status"] == "WITHIN_SITE"
    assert audit_1000.json()[0]["threshold_meters"] == 1000.0

    # Supervisor tightens perimeter to 300m -> 933m becomes OUT_OF_SITE again
    r_sup = client.put("/api/v1/attendance/geofence-settings", json={"threshold_meters": 300}, headers=sup_headers)
    assert r_sup.status_code == 200, r_sup.text
    assert r_sup.json()["threshold_meters"] == 300.0

    audit_300 = client.get("/api/v1/attendance/geofence-audit?shift_date=2026-09-12", headers=admin_headers)
    assert audit_300.status_code == 200
    assert audit_300.json()[0]["geofence_status"] == "OUT_OF_SITE"
    assert audit_300.json()[0]["threshold_meters"] == 300.0

    # Restore default 500m cleanly as Admin
    r_reset = client.post("/api/v1/attendance/geofence-settings", json={"threshold_meters": 500}, headers=admin_headers)
    assert r_reset.status_code == 200
    assert client.get("/api/v1/attendance/geofence-settings", headers=admin_headers).json()["threshold_meters"] == 500.0


def test_supervisor_blocked_from_payroll_and_salary_advances_api(client, db):
    """Verify Supervisors cannot access Payroll, Salary Advances, or Payment Schedule APIs (403)."""
    uid = uuid.uuid4().hex[:6].lower()
    sup_user = User(
        full_name="RBAC Sup",
        email=f"rbac.sup.{uid}@corpsec.co.ke",
        phone=f"0766{uid[:6]}",
        role=UserRole.SUPERVISOR.value,
        password_hash=get_password_hash("Sup@123456"),
        status=UserStatus.ACTIVE.value,
    )
    db.add(sup_user)
    db.commit()
    db.refresh(sup_user)

    sup_headers = {"Authorization": f"Bearer {create_access_token(data={'sub': str(sup_user.id), 'email': sup_user.email, 'role': sup_user.role, 'user_id': sup_user.id})}"}

    for method, url in [
        ("GET", "/api/v1/payroll/periods"),
        ("POST", "/api/v1/payroll/1/calculate"),
        ("GET", "/api/v1/payroll/guard/1/records"),
        ("GET", "/api/v1/salary-advances"),
        ("GET", "/api/v1/salary-advances/summary"),
        ("GET", "/api/v1/payments/reconciliation/1"),
        ("GET", "/api/v1/payments/bank/template"),
    ]:
        r = client.request(method, url, headers=sup_headers)
        assert r.status_code == 403, f"Expected 403 for SUPERVISOR on {method} {url}, got {r.status_code}"


def test_supervisor_can_amend_assigned_guard_file_but_not_unassigned(client, db):
    """
    Verify Supervisors can amend personal/deployment file fields of guards assigned to them
    (or stationed at their supervised sites), cannot alter salary/bank/statutory fields,
    and receive 403 when trying to amend an unassigned guard or move a guard to an unassigned site.
    """
    uid = uuid.uuid4().hex[:6].lower()
    sup_a = User(
        full_name="Sup Amend A",
        email=f"sup.amend.a.{uid}@corpsec.co.ke",
        phone=f"0771{uid[:6]}",
        role=UserRole.SUPERVISOR.value,
        password_hash=get_password_hash("Sup@123456"),
        status=UserStatus.ACTIVE.value,
    )
    sup_b = User(
        full_name="Sup Amend B",
        email=f"sup.amend.b.{uid}@corpsec.co.ke",
        phone=f"0772{uid[:6]}",
        role=UserRole.SUPERVISOR.value,
        password_hash=get_password_hash("Sup@123456"),
        status=UserStatus.ACTIVE.value,
    )
    db.add_all([sup_a, sup_b])
    db.commit()
    db.refresh(sup_a)
    db.refresh(sup_b)

    shift = db.query(Shift).first()
    site_a = Site(
        site_name=f"SupA Site {uid}",
        location="Westlands",
        client_name="Client A",
        supervisor_id=sup_a.id,
        basic_salary=15000.0,
        daily_rate=1200.0,
    )
    site_b = Site(
        site_name=f"SupB Site {uid}",
        location="Karen",
        client_name="Client B",
        supervisor_id=sup_b.id,
        basic_salary=15000.0,
        daily_rate=1200.0,
    )
    db.add_all([site_a, site_b])
    db.commit()
    db.refresh(site_a)
    db.refresh(site_b)

    assigned_guard = Guard(
        employee_number=f"CS-SA-{uid}",
        full_name="Assigned Guard Old",
        phone=f"0781{uid[:6]}",
        national_id=f"NSA-{uid}",
        hire_date=date(2026, 1, 10),
        basic_salary=18000.0,
        primary_site_id=site_a.id,
        shift_id=shift.id,
        supervisor_id=sup_a.id,
        kra_pin="A999999999Z",
        status="ACTIVE",
    )
    unassigned_guard = Guard(
        employee_number=f"CS-SB-{uid}",
        full_name="Unassigned Guard",
        phone=f"0782{uid[:6]}",
        national_id=f"NSB-{uid}",
        hire_date=date(2026, 1, 10),
        basic_salary=18000.0,
        primary_site_id=site_b.id,
        shift_id=shift.id,
        supervisor_id=sup_b.id,
        status="ACTIVE",
    )
    db.add_all([assigned_guard, unassigned_guard])
    db.commit()
    db.refresh(assigned_guard)
    db.refresh(unassigned_guard)

    sup_a_headers = {"Authorization": f"Bearer {create_access_token(data={'sub': str(sup_a.id), 'email': sup_a.email, 'role': sup_a.role, 'user_id': sup_a.id})}"}

    # 1. Assigned guard amend succeeds and strips restricted salary/statutory fields
    res_ok = client.put(
        f"/api/v1/guards/{assigned_guard.id}",
        json={
            "full_name": "Assigned Guard Updated",
            "education_level": "Diploma in Security",
            "emergency_contact_name": "Jane Doe",
            "emergency_contact_phone": "0711223344",
            "next_of_kin": "Jane Doe",
            "basic_salary": 99999.0,
            "kra_pin": "HACKED",
        },
        headers=sup_a_headers,
    )
    assert res_ok.status_code == 200, res_ok.text
    updated = res_ok.json()
    assert updated["full_name"] == "Assigned Guard Updated"
    assert updated["education_level"] == "Diploma in Security"
    assert updated["emergency_contact_name"] == "Jane Doe"
    assert updated["basic_salary"] == pytest.approx(18000.0, 0.01)
    assert updated["kra_pin"] == "A999999999Z"

    # 2. Moving assigned guard to another supervisor's site fails (403)
    res_bad_site = client.put(
        f"/api/v1/guards/{assigned_guard.id}",
        json={"site_id": site_b.id},
        headers=sup_a_headers,
    )
    assert res_bad_site.status_code == 403

    # 3. Amending unassigned guard fails (403)
    res_unassigned = client.put(
        f"/api/v1/guards/{unassigned_guard.id}",
        json={"full_name": "Tampered"},
        headers=sup_a_headers,
    )
    assert res_unassigned.status_code == 403


def test_night_shift_crossing_midnight_counts_two_days_not_three(client, db, monkeypatch):
    """
    Night shift (18:00 -> 06:00) crosses midnight:
    1) After midnight (e.g. 02:00 AM), guard portal still recognizes the prior evening's open shift
       as clocked-in and does NOT create a new shift_date or auto-close prematurely.
    2) At 06:18 AM right after the 06:00 AM shift end, portal reports shift_completed and blocks
       starting a phantom 3rd day for that morning.
    3) Even if a 0.0h completed tap exists, roster grid & payroll count only the 2 worked night shifts.
    """
    from application.backend.app.api.v1 import attendance as att_api
    from application.backend.app.api.v1 import guard_portal as gp_api
    from application.backend.app.services import attendance_service as att_svc

    night_shift = db.query(Shift).filter(Shift.is_night_shift.is_(True)).first()
    if not night_shift:
        night_shift = Shift(
            name="Night Shift",
            shift_type="NIGHT",
            start_time="18:00:00",
            end_time="06:00:00",
            is_night_shift=True,
        )
        db.add(night_shift)
        db.commit()
        db.refresh(night_shift)

    site = db.query(Site).first()
    uid = uuid.uuid4().hex[:6].upper()
    guard = Guard(
        employee_number=f"SAM-NS-{uid}",
        full_name=f"Samuel Night Guard {uid}",
        phone=f"0788{uid[:6]}",
        national_id=f"NSID-{uid}",
        basic_salary=15000.0,
        primary_site_id=site.id if site else 1,
        shift_id=night_shift.id,
        hire_date=date(2026, 11, 1),
        status="ACTIVE",
    )
    db.add(guard)
    db.commit()
    db.refresh(guard)

    guard_user = User(
        email=f"sam_{uid.lower()}@corpsec.co.ke",
        phone=guard.phone,
        password_hash=get_password_hash("GuardPass123!"),
        role=UserRole.GUARD.value,
        guard_id=guard.id,
        status=UserStatus.ACTIVE.value,
        full_name=guard.full_name,
    )
    db.add(guard_user)
    db.commit()
    db.refresh(guard_user)

    g_token = create_access_token(data={"sub": str(guard_user.id), "role": UserRole.GUARD.value, "guard_id": guard.id})
    g_headers = {"Authorization": f"Bearer {g_token}"}
    admin_headers = _get_admin_headers(client)

    # Shift 1: Nov 28 18:10 -> Nov 29 06:00 (11.83h)
    att_1 = Attendance(
        guard_id=guard.id,
        site_id=guard.primary_site_id,
        shift_id=night_shift.id,
        shift_date=date(2026, 11, 28),
        actual_clock_in=datetime(2026, 11, 28, 18, 10, 0),
        actual_clock_out=datetime(2026, 11, 29, 6, 0, 0),
        regular_hours=11.83,
        overtime_hours=0.0,
        status="PRESENT",
    )
    db.add(att_1)
    db.commit()

    # Shift 2 clock-in: Nov 29 18:14 EAT
    t_in_2 = datetime(2026, 11, 29, 18, 14, 0)
    monkeypatch.setattr(att_api, "now_eat", lambda: t_in_2)
    monkeypatch.setattr(att_api, "today_eat", lambda: t_in_2.date())
    monkeypatch.setattr(att_svc, "now_eat", lambda: t_in_2)
    res_in2 = client.post("/api/v1/attendance/clock-in", headers=g_headers)
    assert res_in2.status_code == 200, res_in2.text
    assert res_in2.json()["shift_date"] == "2026-11-29"

    # At 02:00 AM on Nov 30 (still inside Nov 29 night shift):
    # - Dashboard reports is_clocked_in = True
    # - auto_close_past_unclosed_shifts does NOT close Nov 29 prematurely
    t_midnight = datetime(2026, 11, 30, 2, 0, 0)
    monkeypatch.setattr(gp_api, "now_eat", lambda: t_midnight)
    monkeypatch.setattr(gp_api, "today_eat", lambda: t_midnight.date())
    monkeypatch.setattr(att_api, "now_eat", lambda: t_midnight)
    monkeypatch.setattr(att_api, "today_eat", lambda: t_midnight.date())
    monkeypatch.setattr(att_svc, "now_eat", lambda: t_midnight)

    dash_mid = client.get("/api/v1/guard-portal/dashboard", headers=g_headers)
    assert dash_mid.status_code == 200, dash_mid.text
    assert dash_mid.json()["today_shift"]["is_clocked_in"] is True

    # Attempting to clock in again at 02:00 AM returns 400 (still clocked in) and keeps shift open
    dup_mid = client.post("/api/v1/attendance/clock-in", headers=g_headers)
    assert dup_mid.status_code == 400

    # At 06:18 AM on Nov 30 (past 06:10 grace): auto-closes Nov 29 shift cleanly;
    # dashboard marks shift_completed=True and clock-in at 06:18 AM is rejected (400)
    t_morn = datetime(2026, 11, 30, 6, 18, 0)
    monkeypatch.setattr(gp_api, "now_eat", lambda: t_morn)
    monkeypatch.setattr(gp_api, "today_eat", lambda: t_morn.date())
    monkeypatch.setattr(att_api, "now_eat", lambda: t_morn)
    monkeypatch.setattr(att_api, "today_eat", lambda: t_morn.date())
    monkeypatch.setattr(att_svc, "now_eat", lambda: t_morn)

    dash_morn = client.get("/api/v1/guard-portal/dashboard", headers=g_headers)
    assert dash_morn.status_code == 200, dash_morn.text
    ts = dash_morn.json()["today_shift"]
    assert ts["is_clocked_in"] is False
    assert ts["shift_completed"] is True

    res_blocked = client.post("/api/v1/attendance/clock-in", headers=g_headers)
    assert res_blocked.status_code == 400

    # Inject a legacy 0.0h closed record on Nov 30 to verify roster grid & payroll ignore it
    db.add(Attendance(
        guard_id=guard.id,
        site_id=guard.primary_site_id,
        shift_id=night_shift.id,
        shift_date=date(2026, 11, 30),
        actual_clock_in=datetime(2026, 11, 30, 6, 18, 38),
        actual_clock_out=datetime(2026, 11, 30, 6, 18, 48),
        regular_hours=0.0,
        overtime_hours=0.0,
        status="PRESENT",
    ))
    db.commit()

    grid_res = client.get("/api/v1/roster/grid?year=2026&month=11", headers=admin_headers)
    assert grid_res.status_code == 200
    g_row = next(r for r in grid_res.json()["rows"] if r["guard_id"] == guard.id)
    present_days_in_grid = sum(1 for c in g_row["cells"].values() if c["attendance_status"] == "PRESENT")
    assert present_days_in_grid == 2, f"Expected 2 present days, got {present_days_in_grid}"

    period = db.query(PayrollPeriod).filter(PayrollPeriod.year == 2026, PayrollPeriod.month == 11).first()
    if not period:
        period = PayrollPeriod(
            year=2026,
            month=11,
            period_name="November 2026 NightTest",
            start_date=date(2026, 11, 1),
            end_date=date(2026, 11, 30),
            status="OPEN",
        )
        db.add(period)
        db.commit()
        db.refresh(period)
    run_res = client.post(f"/api/v1/payroll/{period.id}/calculate?as_of_date=2026-11-30", headers=admin_headers)
    assert run_res.status_code == 200, run_res.text
    pay_rec = db.query(PayrollRecord).filter(
        PayrollRecord.payroll_period_id == period.id,
        PayrollRecord.guard_id == guard.id,
    ).first()
    assert pay_rec is not None
    assert pay_rec.days_worked == 2
    assert pay_rec.off_day_deduction == 0.0
    assert pay_rec.net_pay > 0.0


def test_two_days_worked_on_month_end_shows_positive_net_pay(client, db):
    """
    On month end (e.g. Nov 30), a worker with 2 worked shifts (out of 26 working days)
    must receive positive Net Pay without full-month off-day deductions wiping pay to KES 0,
    unless explicit deductions (like a large Salary Advance) exceed earned pay.
    A worker with 0 worked days incurs 0 statutory and 0 off-day deductions.
    """
    from application.backend.app.models.salary_advance import SalaryAdvance

    admin_headers = _get_admin_headers(client)
    site = db.query(Site).first()
    shift = db.query(Shift).first()
    uid = uuid.uuid4().hex[:6].upper()

    g_two = Guard(
        employee_number=f"TWO-{uid}",
        full_name="Two Days Earner",
        phone=f"0712{uid[:6]}",
        national_id=f"TID-{uid}",
        basic_salary=15000.0,
        primary_site_id=site.id if site else 1,
        shift_id=shift.id if shift else 1,
        hire_date=date(2026, 11, 25),
        status="ACTIVE",
    )
    g_adv = Guard(
        employee_number=f"ADV-{uid}",
        full_name="Heavy Advance Guard",
        phone=f"0713{uid[:6]}",
        national_id=f"AID-{uid}",
        basic_salary=15000.0,
        primary_site_id=site.id if site else 1,
        shift_id=shift.id if shift else 1,
        hire_date=date(2026, 11, 1),
        status="ACTIVE",
    )
    g_zero = Guard(
        employee_number=f"ZRO-{uid}",
        full_name="Zero Days Guard",
        phone=f"0714{uid[:6]}",
        national_id=f"ZID-{uid}",
        basic_salary=15000.0,
        primary_site_id=site.id if site else 1,
        shift_id=shift.id if shift else 1,
        hire_date=date(2026, 11, 1),
        status="ACTIVE",
    )
    db.add_all([g_two, g_adv, g_zero])
    db.commit()
    db.refresh(g_two)
    db.refresh(g_adv)
    db.refresh(g_zero)

    for g in (g_two, g_adv):
        for d_num in (28, 29):
            db.add(Attendance(
                guard_id=g.id,
                site_id=g.primary_site_id,
                shift_id=g.shift_id,
                shift_date=date(2026, 11, d_num),
                actual_clock_in=datetime(2026, 11, d_num, 6, 0),
                actual_clock_out=datetime(2026, 11, d_num, 18, 0),
                regular_hours=12.0,
                overtime_hours=0.0,
                status="PRESENT",
            ))

    period = PayrollPeriod(
        year=2026,
        month=11,
        period_name=f"November 2026 2Day {uid}",
        start_date=date(2026, 11, 1),
        end_date=date(2026, 11, 30),
        status="OPEN",
    )
    db.add(period)
    db.commit()
    db.refresh(period)

    db.add(SalaryAdvance(
        advance_reference=f"ADV-2DAY-{uid}",
        advance_type="GUARD",
        guard_id=g_adv.id,
        amount=3000.0,
        disbursement_date=date(2026, 11, 20),
        status="APPROVED",
        reason="Emergency advance exceeding 2-day net",
    ))
    db.commit()

    calc_res = client.post(f"/api/v1/payroll/{period.id}/calculate?as_of_date=2026-11-30", headers=admin_headers)
    assert calc_res.status_code == 200, calc_res.text

    rec_two = db.query(PayrollRecord).filter_by(payroll_period_id=period.id, guard_id=g_two.id).first()
    rec_adv = db.query(PayrollRecord).filter_by(payroll_period_id=period.id, guard_id=g_adv.id).first()
    rec_zero = db.query(PayrollRecord).filter_by(payroll_period_id=period.id, guard_id=g_zero.id).first()

    # 1. Worker with 2 days (no advance) sees positive Net Pay and 0 off-day deduction
    assert rec_two.days_worked == 2
    assert rec_two.off_day_deduction == 0.0
    assert rec_two.basic_pay == pytest.approx(round(2.0 * (15000.0 / 26.0), 2), 0.05)
    assert rec_two.net_pay > 700.0

    # 2. Worker with 2 days whose 3,000 advance exceeds earned pay gets Net Pay = 0
    assert rec_adv.days_worked == 2
    assert rec_adv.off_day_deduction == 0.0
    assert rec_adv.net_pay == 0.0

    # 3. Worker with 0 days has 0 gross, 0 statutory, 0 off-day, 0 net
    assert rec_zero.days_worked == 0
    assert rec_zero.gross_pay == 0.0
    assert rec_zero.nssf_deduction == 0.0
    assert rec_zero.shif_deduction == 0.0
    assert rec_zero.off_day_deduction == 0.0
    assert rec_zero.net_pay == 0.0


def test_30min_gps_interval_offline_sync_and_duration(client, db):
    """
    Verify offline-queued 30-minute GPS location pings (e.g. clock-in at 06:00 -> pings at 06:30, 07:00)
    sync cleanly when back online and compute 30-minute out-of-site duration per AUTO_30MIN ping.
    """
    guard_headers = _get_guard_headers(client, "CS-00452", "Guard@123456")
    admin_headers = _get_admin_headers(client)
    guard = db.query(Guard).filter(Guard.employee_number == "CS-00452").first()
    site = db.query(Site).filter(Site.id == guard.primary_site_id).first()
    site.latitude = -1.286389
    site.longitude = 36.817223
    db.commit()

    shift_day = date(2026, 11, 27)
    att = Attendance(
        guard_id=guard.id,
        site_id=site.id,
        shift_id=guard.shift_id,
        shift_date=shift_day,
        actual_clock_in=datetime(2026, 11, 27, 6, 0, 0),
        actual_clock_out=datetime(2026, 11, 27, 18, 0, 0),
        regular_hours=12.0,
        status="PRESENT",
    )
    db.add(att)
    db.commit()
    db.refresh(att)

    pings = [
        {
            "latitude": -1.286400,
            "longitude": 36.817223,
            "accuracy": 10.0,
            "recorded_at": "2026-11-27T06:30:00+03:00",
            "offline_queued": True,
            "attendance_id": att.id,
            "source": "AUTO_30MIN",
        },
        {
            "latitude": -1.278000,
            "longitude": 36.817223,
            "accuracy": 12.0,
            "recorded_at": "2026-11-27T07:00:00+03:00",
            "offline_queued": True,
            "attendance_id": att.id,
            "source": "AUTO_30MIN",
        },
        {
            "latitude": -1.278100,
            "longitude": 36.817223,
            "accuracy": 11.0,
            "recorded_at": "2026-11-27T07:30:00+03:00",
            "offline_queued": True,
            "attendance_id": att.id,
            "source": "AUTO_30MIN",
        },
    ]

    res = client.post("/api/v1/attendance/location-ping", json={"pings": pings}, headers=guard_headers)
    assert res.status_code == 200, res.text
    assert res.json()["saved"] == 3
    assert res.json()["out_of_site_count"] == 2

    audit_res = client.get("/api/v1/attendance/geofence-audit?status_filter=OUT_OF_SITE", headers=admin_headers)
    assert audit_res.status_code == 200
    entry = next((a for a in audit_res.json() if a["guard_id"] == guard.id and a["attendance_id"] == att.id), None)
    assert entry is not None
    assert entry["out_of_site_pings"] == 2
    assert entry["out_of_site_duration_minutes"] == 60


def test_gps_trail_shows_24_half_hour_shift_locations_starting_0600(client, db):
    """Verify /geofence-audit builds a 24-slot 30-min shift timeline (06:00, 06:30, ..., 17:30) with all 24 real pings."""
    guard_headers = _get_guard_headers(client, "CS-00452", "Guard@123456")
    admin_headers = _get_admin_headers(client)
    guard = db.query(Guard).filter(Guard.employee_number == "CS-00452").first()
    site = db.query(Site).filter(Site.id == guard.primary_site_id).first()
    site.latitude = -1.286389
    site.longitude = 36.817223
    day_shift = db.query(Shift).filter(Shift.start_time == "06:00:00").first()
    if not day_shift:
        day_shift = Shift(name="Day 06-18", shift_type="DAY", start_time="06:00:00", end_time="18:00:00", is_night_shift=False)
        db.add(day_shift)
        db.commit()
        db.refresh(day_shift)

    shift_day = date(2026, 11, 20)
    att = Attendance(
        guard_id=guard.id,
        site_id=site.id,
        shift_id=day_shift.id,
        shift_date=shift_day,
        actual_clock_in=datetime(2026, 11, 20, 6, 0, 0),
        actual_clock_out=datetime(2026, 11, 20, 18, 0, 0),
        regular_hours=12.0,
        status="PRESENT",
    )
    db.add(att)
    db.commit()
    db.refresh(att)

    pings = []
    for idx in range(24):
        dt = datetime(2026, 11, 20, 6, 0, 0) + timedelta(minutes=30 * idx)
        pings.append({
            "latitude": -1.286400,
            "longitude": 36.817223,
            "accuracy": 10.0,
            "recorded_at": dt.strftime("%Y-%m-%dT%H:%M:%S+03:00"),
            "offline_queued": False,
            "attendance_id": att.id,
            "source": "CLOCK_IN" if idx == 0 else "AUTO_30MIN",
        })

    up_res = client.post("/api/v1/attendance/location-ping", json={"pings": pings}, headers=guard_headers)
    assert up_res.status_code == 200, up_res.text
    assert up_res.json()["saved"] == 24

    audit_res = client.get("/api/v1/attendance/geofence-audit?shift_date=2026-11-20", headers=admin_headers)
    assert audit_res.status_code == 200, audit_res.text
    entry = next((a for a in audit_res.json() if a["guard_id"] == guard.id and a["attendance_id"] == att.id), None)
    assert entry is not None
    assert entry["expected_interval_minutes"] == 30
    assert entry["expected_pings_per_shift"] == 24
    assert entry["captured_slots_count"] == 24
    assert len(entry["shift_timeline"]) == 24
    assert entry["shift_timeline"][0]["slot_time"] == "06:00"
    assert entry["shift_timeline"][1]["slot_time"] == "06:30"
    assert entry["shift_timeline"][23]["slot_time"] == "17:30"
    assert all(slot["status"] == "RECORDED" for slot in entry["shift_timeline"])



