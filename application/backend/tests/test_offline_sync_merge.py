import os
from datetime import datetime, timedelta
import pytest

from application.backend.app.core.security import create_access_token
from application.backend.app.core.timezone import now_eat, to_eat_naive
from application.backend.app.models.attendance import Attendance
from application.backend.app.models.guard import Guard
from application.backend.app.models.guard_location import GuardLocationLog
from application.backend.app.models.shift import Shift
from application.backend.app.models.site import Site
from application.backend.app.models.user import User, UserRole
from application.backend.app.services.attendance_service import process_expired_shifts_with_grace


def _guard_headers(client, db):
    user = db.query(User).filter(User.role == UserRole.GUARD.value).first()
    assert user and user.guard_id
    tok = create_access_token(subject=user.id, role=user.role)
    guard = db.query(Guard).filter(Guard.id == user.guard_id).first()
    return {"Authorization": f"Bearer {tok}"}, guard


def test_offline_clock_in_pings_and_auto_closed_clock_out_merge(client, db):
    headers, guard = _guard_headers(client, db)
    site = db.query(Site).filter(Site.id == guard.primary_site_id).first() or db.query(Site).first()
    shift = db.query(Shift).filter(Shift.id == guard.shift_id).first() or db.query(Shift).first()
    assert site and shift

    # Set day shift 06:00-18:00 and valid site coordinates matching test coordinates
    shift.start_time = "06:00"
    shift.end_time = "18:00"
    shift.duration_hours = 12.0
    shift.is_night_shift = False
    site.latitude = -1.2921
    site.longitude = 36.8219
    site.geofence_radius = 200.0
    guard.primary_site_id = site.id
    guard.shift_id = shift.id
    db.commit()

    # Use yesterday so clock-out at 18:45 is strictly in the past relative to now_eat()
    yesterday = (now_eat() - timedelta(days=1)).date()
    t_in = datetime(yesterday.year, yesterday.month, yesterday.day, 6, 0, 0)
    t_p1 = datetime(yesterday.year, yesterday.month, yesterday.day, 6, 30, 0)
    t_p2 = datetime(yesterday.year, yesterday.month, yesterday.day, 7, 0, 0)
    t_out = datetime(yesterday.year, yesterday.month, yesterday.day, 18, 45, 0)

    # 1. Simulate offline clock-in synced at shift start
    r_in = client.post(
        "/api/v1/attendance/clock-in",
        params={
            "shift_id": shift.id,
            "latitude": -1.2921,
            "longitude": 36.8219,
            "accuracy": 10,
            "recorded_at": f"{t_in.isoformat()}+03:00",
            "offline_queued": True,
        },
        headers=headers,
    )
    assert r_in.status_code == 200, r_in.text
    att_id = r_in.json()["id"]

    # 2. Simulate server grace monitor auto-closing the shift at 18:00 while phone was still offline
    closed = process_expired_shifts_with_grace(
        db, grace_minutes=10, guard_id=guard.id, now_override=t_out + timedelta(minutes=30)
    )
    assert len(closed) >= 1
    att_obj = db.query(Attendance).filter(Attendance.id == att_id).first()
    assert att_obj.actual_clock_out is not None
    assert "Auto clocked out" in (att_obj.notes or "")

    # 3. Guard opens app online: duplicate offline GPS batch + idempotent clock-in + real offline clock-out merge
    r_pings = client.post(
        "/api/v1/attendance/location-ping",
        json={
            "pings": [
                {"latitude": -1.2921, "longitude": 36.8219, "accuracy": 12, "recorded_at": f"{t_p1.isoformat()}+03:00", "offline_queued": True, "source": "AUTO_30MIN"},
                {"latitude": -1.2921, "longitude": 36.8219, "accuracy": 12, "recorded_at": f"{t_p1.isoformat()}+03:00", "offline_queued": True, "source": "AUTO_30MIN"},
                {"latitude": -1.2921, "longitude": 36.8219, "accuracy": 14, "recorded_at": f"{t_p2.isoformat()}+03:00", "offline_queued": True, "source": "AUTO_30MIN"},
            ]
        },
        headers=headers,
    )
    assert r_pings.status_code == 200, r_pings.text
    ping_data = r_pings.json()
    assert ping_data["saved"] == 2
    assert ping_data["duplicates_skipped"] == 1

    # Replaying clock_in should be idempotent and preserve auto/merged state
    r_in_replay = client.post(
        "/api/v1/attendance/clock-in",
        params={
            "shift_id": shift.id,
            "latitude": -1.2921,
            "longitude": 36.8219,
            "accuracy": 10,
            "recorded_at": f"{t_in.isoformat()}+03:00",
            "offline_queued": True,
        },
        headers=headers,
    )
    assert r_in_replay.status_code == 200, r_in_replay.text
    assert r_in_replay.json()["actual_clock_out"] is not None

    # Syncing offline clock_out (18:45) merges into the auto-closed record and recalculates hours
    r_out = client.post(
        "/api/v1/attendance/clock-out",
        params={
            "latitude": -1.2921,
            "longitude": 36.8219,
            "accuracy": 11,
            "recorded_at": f"{t_out.isoformat()}+03:00",
            "offline_queued": True,
        },
        headers=headers,
    )
    assert r_out.status_code == 200, r_out.text
    out_data = r_out.json()
    assert out_data["id"] == att_id
    assert out_data["regular_hours"] == 12.0
    assert out_data["overtime_hours"] == 0.75
    assert "Merged offline clock-out" in (out_data["notes"] or "")

    # Verify GPS logs linked to att_id (1 CLOCK_IN + 2 AUTO_30MIN + 1 CLOCK_OUT = 4 logs)
    logs = db.query(GuardLocationLog).filter(GuardLocationLog.attendance_id == att_id).all()
    assert len(logs) == 4


def test_offline_auto_sync_and_merge_frontend_hooks(client):
    portal_html = client.get("/portal").text
    assert "portal.js?v=20261201_v13" in portal_html

    portal_js = client.get("/static/js/portal.js").text
    assert "reconcileOfflineQueuesWithIdb" in portal_js
    assert "syncOfflineRequestsQueue" in portal_js
    assert "syncAllOfflineQueues" in portal_js
    assert "renderMergedLeaveRequests" in portal_js
    assert "renderMergedIncidents" in portal_js
    assert "renderMergedOffDayRequests" in portal_js
    assert "await syncAllOfflineQueues({ refreshUiAfter: false })" in portal_js

    guard_sw = client.get("/guard-sw.js").text
    assert "20261201_v13" in guard_sw
    assert "requests_queue" in guard_sw
    assert "idbMarkRecentlySynced" in guard_sw

    admin_html = client.get("/").text
    admin_js = client.get("/static/js/app.js").text
    mgmt_sw = client.get("/portal-sw.js").text
    assert "app.js?v=20261201_v24" in admin_html
    assert "corpsec-auto-update-v50" in mgmt_sw
    assert "_syncMgmtAfterReconnect" in admin_js
