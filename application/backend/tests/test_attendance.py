import os
import pytest
from datetime import datetime, timedelta, date
from application.backend.app.models.guard import Guard
from application.backend.app.models.attendance import Attendance
from application.backend.app.models.audit import AuditLog
from application.backend.app.services.attendance_service import calculate_shift_hours


from application.backend.app.core.security import create_access_token
from application.backend.app.models.user import User, UserRole


def get_guard_headers(client, employee_number="CS-00452", password="Guard@123456"):
    from application.backend.app.core.database import SessionLocal
    db = SessionLocal()
    try:
        guard_user = db.query(User).filter(User.email == "john.mwangi@corpsec.co.ke").first()
        if not guard_user:
            guard = db.query(Guard).filter(Guard.employee_number == employee_number).first()
            guard_user = User(
                email="john.mwangi@corpsec.co.ke",
                phone="0713345678",
                role=UserRole.GUARD.value,
                guard_id=guard.id if guard else 1
            )
            db.add(guard_user)
            db.commit()
            db.refresh(guard_user)
        token = create_access_token(data={"sub": str(guard_user.id), "role": guard_user.role, "user_id": guard_user.id})
        return {"Authorization": f"Bearer {token}"}
    finally:
        db.close()


def get_admin_headers(client):
    from application.backend.app.core.database import SessionLocal
    db = SessionLocal()
    try:
        admin = db.query(User).filter(User.role == UserRole.ADMIN.value).first()
        if not admin:
            admin = User(email="admin@corpsec.co.ke", role=UserRole.ADMIN.value)
            db.add(admin)
            db.commit()
            db.refresh(admin)
        token = create_access_token(data={"sub": str(admin.id), "role": admin.role, "user_id": admin.id})
        return {"Authorization": f"Bearer {token}"}
    finally:
        db.close()


def test_calculate_shift_hours():
    # 8 hour standard shift
    in_time = datetime(2026, 8, 1, 6, 0)
    out_time = datetime(2026, 8, 1, 14, 0)
    reg, ot = calculate_shift_hours(in_time, out_time)
    assert reg == 8.0
    assert ot == 0.0

    # 12 hour day shift (12h regular shift duration, 0h overtime)
    out_time_12h = datetime(2026, 8, 1, 18, 0)
    reg, ot = calculate_shift_hours(in_time, out_time_12h)
    assert reg == 12.0
    assert ot == 0.0

    # 14 hour day shift (12h regular + 2h overtime)
    out_time_14h = datetime(2026, 8, 1, 20, 0)
    reg, ot = calculate_shift_hours(in_time, out_time_14h)
    assert reg == 12.0
    assert ot == 2.0

    # Midnight crossing 12 hour night shift (18:00 to 06:00 next day = 12h reg, 0h OT)
    night_in = datetime(2026, 8, 1, 18, 0)
    night_out = datetime(2026, 8, 2, 6, 0)
    reg, ot = calculate_shift_hours(night_in, night_out)
    assert reg == 12.0
    assert ot == 0.0


def test_clock_in_and_clock_out(client, db):
    headers = get_guard_headers(client)
    
    # 1. Clock In
    clock_in_resp = client.post(
        "/api/v1/attendance/clock-in?shift_id=1",
        headers=headers
    )
    assert clock_in_resp.status_code == 200
    att_data = clock_in_resp.json()
    assert att_data["status"] == "PRESENT"
    assert att_data["actual_clock_in"] is not None

    # 2. Duplicate Clock In prevention
    dup_resp = client.post(
        "/api/v1/attendance/clock-in?shift_id=1",
        headers=headers
    )
    assert dup_resp.status_code == 400

    # 3. Clock Out
    clock_out_resp = client.post(
        "/api/v1/attendance/clock-out",
        headers=headers
    )
    assert clock_out_resp.status_code == 200
    out_data = clock_out_resp.json()
    assert out_data["actual_clock_out"] is not None


def test_my_attendance(client):
    headers = get_guard_headers(client)
    response = client.get("/api/v1/attendance", headers=headers)
    assert response.status_code == 200
    records = response.json()
    assert isinstance(records, list)


def test_attendance_anomalies_scanner(client, db):
    admin_headers = get_admin_headers(client)

    response = client.get("/api/v1/attendance/anomalies?start_date=2026-08-01&end_date=2026-08-31", headers=admin_headers)
    assert response.status_code == 200
    data = response.json()
    assert isinstance(data, list)


def test_admin_attendance_correction(client, db):
    admin_headers = get_admin_headers(client)

    now = datetime.now()
    att = Attendance(
        guard_id=1,
        shift_id=1,
        shift_date=date.today(),
        actual_clock_in=now - timedelta(hours=10),
        status="PRESENT"
    )
    db.add(att)
    db.commit()
    db.refresh(att)

    correction_payload = {
        "actual_clock_in": (now - timedelta(hours=10)).isoformat(),
        "actual_clock_out": now.isoformat(),
        "status": "PRESENT",
        "reason": "Guard phone battery died; verified with supervisor"
    }

    correct_resp = client.put(
        f"/api/v1/attendance/{att.id}/correct",
        json=correction_payload,
        headers=admin_headers
    )
    assert correct_resp.status_code == 200
    corr_data = correct_resp.json()
    assert corr_data["regular_hours"] == 10.0
    assert corr_data["overtime_hours"] == 0.0


def test_overtime_management(client, db):
    admin_headers = get_admin_headers(client)
    now = datetime.now()
    att = Attendance(
        guard_id=1,
        shift_id=1,
        shift_date=date.today(),
        actual_clock_in=now - timedelta(hours=10),
        actual_clock_out=now,
        regular_hours=8.0,
        overtime_hours=2.0,
        status="PRESENT"
    )
    db.add(att)
    db.commit()

    overtime_list_resp = client.get("/api/v1/attendance", headers=admin_headers)
    assert overtime_list_resp.status_code == 200


def test_clock_in_uses_kenya_eat_timezone(client, db, monkeypatch):
    """Clock-in records Kenya East Africa Time (UTC+3) even on a UTC server."""
    from datetime import timezone
    from application.backend.app.core import timezone as tz_mod
    from application.backend.app.api.v1 import attendance as att_api

    utc_now = datetime.now(timezone.utc)
    expected_eat = (utc_now + timedelta(hours=3)).replace(tzinfo=None)
    actual_eat = tz_mod.now_eat()
    assert abs((actual_eat - expected_eat).total_seconds()) < 5
    assert os.environ.get("TZ") == "Africa/Nairobi"

    # Simulate guard clocking in at 17:47 EAT (14:47 UTC on a UTC server)
    simulated_eat = datetime(2026, 11, 29, 17, 47, 0)
    monkeypatch.setattr(att_api, "now_eat", lambda: simulated_eat)
    monkeypatch.setattr(att_api, "today_eat", lambda: simulated_eat.date())

    headers = get_guard_headers(client)
    resp = client.post("/api/v1/attendance/clock-in?shift_id=1", headers=headers)
    assert resp.status_code == 200
    data = resp.json()
    assert data["shift_date"] == "2026-11-29"
    assert data["actual_clock_in"].startswith("2026-11-29T17:47:00")


def test_offline_clock_in_and_out_preserves_captured_gps_and_timestamp(client, db, monkeypatch):
    """Offline queued clock-in/out keeps original satellite GPS coords and tap timestamp on later sync."""
    from application.backend.app.api.v1 import attendance as att_api
    from application.backend.app.models.site import Site

    guard_headers = get_guard_headers(client)
    guard = db.query(Guard).filter(Guard.employee_number == "CS-00452").first()
    site = db.query(Site).filter(Site.id == (guard.primary_site_id or 1)).first()
    if site:
        site.latitude = -1.2921
        site.longitude = 36.8219
        site.geofence_radius = 200.0
        db.commit()

    # Guard tapped Clock In offline at 06:15 EAT inside site geofence, synced later at 08:30 EAT
    sync_time = datetime(2026, 11, 28, 8, 30, 0)
    monkeypatch.setattr(att_api, "now_eat", lambda: sync_time)
    monkeypatch.setattr(att_api, "today_eat", lambda: sync_time.date())

    captured_in = "2026-11-28T06:15:22+03:00"
    resp_in = client.post(
        f"/api/v1/attendance/clock-in?shift_id=1&latitude=-1.2921&longitude=36.8219&accuracy=11&recorded_at={captured_in.replace('+', '%2B')}&offline_queued=true",
        headers=guard_headers,
    )
    assert resp_in.status_code == 200, resp_in.text
    in_data = resp_in.json()
    assert in_data["actual_clock_in"].startswith("2026-11-28T06:15:22")
    assert "Queued offline at 06:15 EAT" in (in_data["notes"] or "")

    # Syncing offline Clock Out later at 08:30 with captured time 08:05 computes hours accurately
    captured_out = "2026-11-28T08:05:00+03:00"
    resp_out = client.post(
        f"/api/v1/attendance/clock-out?recorded_at={captured_out.replace('+', '%2B')}&offline_queued=true",
        headers=guard_headers,
    )
    assert resp_out.status_code == 200, resp_out.text
    out_data = resp_out.json()
    assert out_data["actual_clock_out"].startswith("2026-11-28T08:05:00")
    assert "Clock-out queued offline at 08:05 EAT" in (out_data["notes"] or "")
