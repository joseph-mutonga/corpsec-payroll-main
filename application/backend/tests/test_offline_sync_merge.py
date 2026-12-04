import os
from datetime import datetime, timedelta
import pytest

from application.backend.app.core.security import create_access_token
from application.backend.app.core.timezone import now_eat, today_eat, to_eat_naive
from application.backend.app.models.attendance import Attendance
from application.backend.app.models.guard import Guard
from application.backend.app.models.guard_location import GuardLocationLog, FailedLocationSync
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


def _admin_headers(client, db):
    admin = db.query(User).filter(User.role == UserRole.ADMIN.value).first()
    assert admin
    tok = create_access_token(subject=admin.id, role=admin.role)
    return {"Authorization": f"Bearer {tok}"}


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


def test_orphan_location_ping_attached_on_delayed_clock_in(client, db):
    headers, guard = _guard_headers(client, db)
    site = db.query(Site).filter(Site.id == guard.primary_site_id).first() or db.query(Site).first()
    shift = db.query(Shift).filter(Shift.id == guard.shift_id).first() or db.query(Shift).first()
    assert site and shift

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

    target_day = (now_eat() - timedelta(days=3)).date()
    t_in = datetime(target_day.year, target_day.month, target_day.day, 6, 5, 0)
    t_ping = datetime(target_day.year, target_day.month, target_day.day, 6, 30, 0)

    # 1. Ping arrives BEFORE offline clock_in exists (attendance_id initially None)
    r_p = client.post(
        "/api/v1/attendance/location-ping",
        json={
            "pings": [
                {
                    "latitude": -1.2921,
                    "longitude": 36.8219,
                    "accuracy": 14,
                    "recorded_at": f"{t_ping.isoformat()}+03:00",
                    "offline_queued": True,
                    "source": "AUTO_30MIN",
                }
            ]
        },
        headers=headers,
    )
    assert r_p.status_code == 200, r_p.text

    # 2. Delayed offline clock-in syncs afterwards -> must attach the orphan ping to att.id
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

    linked_logs = (
        db.query(GuardLocationLog)
        .filter(GuardLocationLog.attendance_id == att_id)
        .order_by(GuardLocationLog.recorded_at.asc())
        .all()
    )
    assert len(linked_logs) == 2
    assert any(l.source == "AUTO_30MIN" for l in linked_logs)


def test_overnight_shift_geofence_audit_includes_day1_and_day2_logs(client, db):
    headers, guard = _guard_headers(client, db)
    admin_user = db.query(User).filter(User.role == UserRole.ADMIN.value).first()
    assert admin_user
    admin_headers = {
        "Authorization": f"Bearer {create_access_token(subject=admin_user.id, role=admin_user.role)}"
    }

    site = db.query(Site).filter(Site.id == guard.primary_site_id).first() or db.query(Site).first()
    night_shift = db.query(Shift).filter(Shift.is_night_shift == True).first() or db.query(Shift).first()
    assert site and night_shift

    night_shift.start_time = "18:00"
    night_shift.end_time = "06:00"
    night_shift.duration_hours = 12.0
    night_shift.is_night_shift = True
    site.latitude = -1.49124
    site.longitude = 36.95540
    site.geofence_radius = 200.0
    guard.primary_site_id = site.id
    guard.shift_id = night_shift.id
    db.commit()

    day1 = (now_eat() - timedelta(days=5)).date()
    day2 = day1 + timedelta(days=1)
    att = Attendance(
        guard_id=guard.id,
        shift_id=night_shift.id,
        site_id=site.id,
        shift_date=day1,
        actual_clock_in=datetime(day1.year, day1.month, day1.day, 19, 58, 34),
        actual_clock_out=datetime(day2.year, day2.month, day2.day, 6, 52, 2),
        regular_hours=10.89,
        overtime_hours=0.0,
        status="PRESENT",
    )
    db.add(att)
    db.commit()
    db.refresh(att)

    log_day1 = GuardLocationLog(
        guard_id=guard.id,
        attendance_id=att.id,
        site_id=site.id,
        latitude=-1.49120,
        longitude=36.95540,
        accuracy=12.0,
        distance_meters=4.5,
        geofence_status="WITHIN_SITE",
        source="CLOCK_IN",
        offline_queued=True,
        recorded_at=datetime(day1.year, day1.month, day1.day, 19, 58, 34),
        synced_at=datetime(day2.year, day2.month, day2.day, 6, 55, 0),
    )
    log_day2_ping = GuardLocationLog(
        guard_id=guard.id,
        attendance_id=att.id,
        site_id=site.id,
        latitude=-1.49121,
        longitude=36.95541,
        accuracy=15.0,
        distance_meters=3.5,
        geofence_status="WITHIN_SITE",
        source="AUTO_30MIN",
        offline_queued=True,
        recorded_at=datetime(day2.year, day2.month, day2.day, 5, 30, 0),
        synced_at=datetime(day2.year, day2.month, day2.day, 6, 55, 0),
    )
    db.add_all([log_day1, log_day2_ping])
    db.commit()

    # Querying by Day 2 MUST include the Day-1 clock-in ping in the same overnight trail bucket
    res = client.get(
        "/api/v1/attendance/geofence-audit",
        params={"shift_date": day2.isoformat(), "guard_id": guard.id},
        headers=admin_headers,
    )
    assert res.status_code == 200, res.text
    rows = [r for r in res.json() if r["attendance_id"] == att.id]
    assert len(rows) == 1
    assert rows[0]["total_pings"] == 2
    sources = {p["source"] for p in rows[0]["logs"]}
    assert sources == {"CLOCK_IN", "AUTO_30MIN"}
    assert rows[0]["captured_slots_count"] == 2
    captured_slots = [s for s in rows[0]["shift_timeline"] if s["status"] == "RECORDED"]
    assert len(captured_slots) == 2


def test_locations_batch_gzip_idempotency_and_failed_sync_admin_flow(client, db):
    import gzip
    import json
    import uuid

    headers, guard = _guard_headers(client, db)
    admin_user = db.query(User).filter(User.role == UserRole.ADMIN.value).first()
    assert admin_user
    admin_headers = {
        "Authorization": f"Bearer {create_access_token(subject=admin_user.id, role=admin_user.role)}"
    }

    site = db.query(Site).filter(Site.id == guard.primary_site_id).first() or db.query(Site).first()
    assert site
    site.latitude = -1.2921
    site.longitude = 36.8219
    site.geofence_radius = 200.0
    guard.primary_site_id = site.id
    db.commit()

    u1 = str(uuid.uuid4())
    u2 = str(uuid.uuid4())
    t1 = (now_eat() - timedelta(days=4)).replace(hour=9, minute=0, second=0, microsecond=0)
    t2 = t1 + timedelta(minutes=30)

    payload = {
        "locations": [
            {
                "clientUuid": u1,
                "lat": -1.2921,
                "lng": 36.8219,
                "accuracy": 10,
                "speed": 0.4,
                "heading": 120,
                "batteryLevel": 85,
                "capturedAt": f"{t1.isoformat()}+03:00",
                "source": "AUTO_30MIN",
            },
            {
                "clientUuid": u2,
                "lat": -1.2921,
                "lng": 36.8219,
                "accuracy": 11,
                "capturedAt": f"{t2.isoformat()}+03:00",
                "source": "AUTO_30MIN",
            },
        ]
    }
    gz_body = gzip.compress(json.dumps(payload).encode("utf-8"))

    # 1. Compressed batch upload succeeds on first try
    res1 = client.post(
        "/api/locations/batch",
        content=gz_body,
        headers={**headers, "Content-Type": "application/json", "Content-Encoding": "gzip"},
    )
    assert res1.status_code == 200, res1.text
    d1 = res1.json()
    assert d1["saved"] == 2
    assert d1["compressed"] is True
    assert set(d1["synced_uuids"]) == {u1, u2}

    # 2. Exact duplicate retry (same UUIDs) is idempotent
    res2 = client.post(
        "/api/locations/batch",
        content=gz_body,
        headers={**headers, "Content-Type": "application/json", "Content-Encoding": "gzip"},
    )
    assert res2.status_code == 200, res2.text
    d2 = res2.json()
    assert d2["saved"] == 0
    assert d2["duplicates_skipped"] == 2

    # Verify stored UUID and telemetry
    saved_u1 = db.query(GuardLocationLog).filter(GuardLocationLog.client_uuid == u1).first()
    assert saved_u1 is not None
    assert saved_u1.battery_level == 85.0
    assert saved_u1.speed == 0.4

    # 3. Failed sync (>5 retries) report -> surfaced in Admin Failed Sync list -> resolve
    f_uuid = str(uuid.uuid4())
    r_rep = client.post(
        "/api/locations/failed-sync",
        json={
            "failed_records": [
                {
                    "clientUuid": f_uuid,
                    "lat": -1.2921,
                    "lng": 36.8219,
                    "accuracy": 18,
                    "capturedAt": f"{t2.isoformat()}+03:00",
                    "syncAttempts": 6,
                    "lastError": "HTTP 503 Gateway Timeout",
                    "source": "AUTO_30MIN",
                }
            ]
        },
        headers=headers,
    )
    assert r_rep.status_code == 200, r_rep.text
    assert r_rep.json()["recorded"] == 1

    r_list = client.get("/api/v1/attendance/failed-sync?status=FAILED", headers=admin_headers)
    assert r_list.status_code == 200, r_list.text
    matched = [r for r in r_list.json() if r["client_uuid"] == f_uuid]
    assert len(matched) == 1
    assert matched[0]["sync_attempts"] == 6

    r_res = client.post(f"/api/v1/attendance/failed-sync/{matched[0]['id']}/resolve", headers=admin_headers)
    assert r_res.status_code == 200
    assert r_res.json()["status"] == "RESOLVED"


def test_msgpack_delta_gzip_round_trip_and_48pt_size_reduction(client, db):
    """Verify JS Douglas-Peucker + Stationary collapse + Delta + MessagePack + Gzip -> Python server round-trip & 48-pt savings."""
    import gzip
    import json
    import subprocess
    import uuid
    from math import radians, sin, cos, sqrt, atan2

    def haversine_m(la1, lo1, la2, lo2):
        r = 6371000.0
        dl = radians(la2 - la1)
        dg = radians(lo2 - lo1)
        a = sin(dl / 2) ** 2 + cos(radians(la1)) * cos(radians(la2)) * sin(dg / 2) ** 2
        return 2 * r * atan2(sqrt(a), sqrt(1 - a))

    headers, guard = _guard_headers(client, db)
    site = db.query(Site).filter(Site.id == guard.primary_site_id).first() or db.query(Site).first()
    assert site
    site.latitude = -1.49124
    site.longitude = 36.95540
    site.geofence_radius = 200.0
    guard.primary_site_id = site.id
    db.commit()

    # Build 48 realistic 30-min GPS points over 24 hours:
    # Scenario A: 48-pt moving patrol corridor (collinear stretches + 2 turns + short stationary break)
    base_dt = (now_eat() - timedelta(days=6)).replace(hour=6, minute=0, second=0, microsecond=0)
    patrol_48 = []
    for idx in range(48):
        dt = base_dt + timedelta(minutes=30 * idx)
        if idx < 20:
            # Straight perimeter walk (~50m north per 30m)
            lat = -1.49124 + idx * 0.00045
            lng = 36.95540
        elif idx < 35:
            # East turn along perimeter (~50m east per step)
            lat = -1.49124 + 19 * 0.00045
            lng = 36.95540 + (idx - 19) * 0.00045
        else:
            # Stationary post (tiny GPS jitter <= 3m)
            lat = -1.49124 + 19 * 0.00045 + ((idx % 3) - 1) * 0.00001
            lng = 36.95540 + 15 * 0.00045 + ((idx % 2) - 0.5) * 0.00001
        patrol_48.append({
            "id": idx + 1,
            "clientUuid": str(uuid.uuid4()),
            "lat": round(lat, 7),
            "lng": round(lng, 7),
            "accuracy": 12,
            "speed": 0.0 if idx >= 35 else 1.2,
            "heading": 90,
            "batteryLevel": max(15, 95 - idx),
            "capturedAt": f"{dt.isoformat()}+03:00",
            "offline_queued": True,
            "source": "AUTO_30MIN",
        })

    # Scenario B: Pure stationary guard (48 points all within <= 5m)
    stationary_48 = []
    for idx in range(48):
        dt = (base_dt + timedelta(days=1)) + timedelta(minutes=30 * idx)
        stationary_48.append({
            "id": 100 + idx,
            "clientUuid": str(uuid.uuid4()),
            "lat": -1.49124 + ((idx % 3) - 1) * 0.00001,
            "lng": 36.95540 + ((idx % 2) - 0.5) * 0.00001,
            "accuracy": 14,
            "speed": 0.0,
            "heading": 0,
            "batteryLevel": max(20, 98 - idx),
            "capturedAt": f"{dt.isoformat()}+03:00",
            "offline_queued": True,
            "source": "AUTO_30MIN",
        })

    node_script = r"""
    const fs = require('fs');
    const vm = require('vm');
    const zlib = require('zlib');
    const [patrolRaw, statRaw] = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
    const code = fs.readFileSync('application/frontend/static/js/msgpack-trajectory.js', 'utf8');
    const sb = {
      Uint8Array, ArrayBuffer, DataView, Math, Number, String, Array, Set, Object, Date, TextEncoder,
      parseInt, isFinite,
    };
    sb.window = sb;
    vm.runInNewContext(code, sb);

    function measureScenario(pts, skipSimplify) {
      const jsonStr = JSON.stringify({ locations: pts });
      const workPts = skipSimplify ? pts : sb.trajectoryCodec.compressTrajectoryWithStationary(pts, 10);
      const deltaObj = sb.trajectoryCodec.deltaEncodeRecords(workPts);
      const mpBytes = Buffer.from(sb.trajectoryCodec.encodeMsgPack(deltaObj));
      const gzMpBytes = zlib.gzipSync(mpBytes);
      return {
        json_bytes: Buffer.byteLength(jsonStr, 'utf8'),
        compressed_items: workPts.length,
        msgpack_bytes: mpBytes.length,
        gzip_msgpack_bytes: gzMpBytes.length,
        b64: gzMpBytes.toString('base64'),
      };
    }

    process.stdout.write(JSON.stringify({
      patrol_all48_delta_msgpack: measureScenario(patrolRaw, true),
      patrol_compressed: measureScenario(patrolRaw, false),
      stationary_48: measureScenario(statRaw, false),
    }));
    """
    import base64
    import tempfile
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as tf:
        json.dump([patrol_48, stationary_48], tf)
        tmp_path = tf.name

    try:
        proc = subprocess.run(["node", "-e", node_script, tmp_path], capture_output=True, text=True)
    finally:
        os.unlink(tmp_path)
    assert proc.returncode == 0, f"Node codec failed:\nSTDERR:{proc.stderr}"
    metrics = json.loads(proc.stdout)

    # 1. Verify significant size reduction on 48-point 24h buffer
    json_len = metrics["patrol_all48_delta_msgpack"]["json_bytes"]
    all48_mp_gz = metrics["patrol_all48_delta_msgpack"]["gzip_msgpack_bytes"]
    patrol_mp_gz = metrics["patrol_compressed"]["gzip_msgpack_bytes"]
    stat_mp_gz = metrics["stationary_48"]["gzip_msgpack_bytes"]
    print(
        f"\n[48-pt 24h Payload Benchmark] Raw JSON={json_len}B | "
        f"48pt Delta+MsgPack={metrics['patrol_all48_delta_msgpack']['msgpack_bytes']}B (gzip={all48_mp_gz}B) | "
        f"Patrol DP+Stat+MsgPack+Gzip={patrol_mp_gz}B ({metrics['patrol_compressed']['compressed_items']} items) | "
        f"Stationary 48->1 MsgPack+Gzip={stat_mp_gz}B"
    )
    assert all48_mp_gz < json_len * 0.20  # >80% reduction even without DP point dropping
    assert patrol_mp_gz < json_len * 0.05  # >95% reduction with DP + stationary collapse
    assert stat_mp_gz < 150                # 48 stationary points collapsed into <150 bytes

    # 2. Send all-48-point compressed MessagePack+gzip -> server round-trip verification (<= 0.15m per coordinate)
    raw_all48 = base64.b64decode(metrics["patrol_all48_delta_msgpack"]["b64"])
    r_all = client.post(
        "/api/locations/batch",
        content=raw_all48,
        headers={**headers, "Content-Type": "application/msgpack", "Content-Encoding": "gzip"},
    )
    assert r_all.status_code == 200, r_all.text
    d_all = r_all.json()
    assert d_all["format"] == "msgpack"
    assert d_all["compressed"] is True
    assert d_all["saved"] == 48
    reconstructed = d_all["reconstructed"]
    assert len(reconstructed) == 48
    for orig, rec in zip(patrol_48, reconstructed):
        assert rec["client_uuid"] == orig["clientUuid"]
        err_m = haversine_m(orig["lat"], orig["lng"], rec["latitude"], rec["longitude"])
        assert err_m <= 0.15, f"6-decimal quantization exceeded tolerance: {err_m}m"

    # 3. Send stationary collapsed 48->1 MessagePack+gzip -> server reconstructs "Stationary from X to Y"
    raw_stat = base64.b64decode(metrics["stationary_48"]["b64"])
    r_stat = client.post(
        "/api/locations/batch",
        content=raw_stat,
        headers={**headers, "Content-Type": "application/msgpack", "Content-Encoding": "gzip"},
    )
    assert r_stat.status_code == 200, r_stat.text
    d_stat = r_stat.json()
    assert d_stat["format"] == "msgpack"
    assert d_stat["saved"] == 1
    rec_stat = d_stat["reconstructed"][0]
    assert rec_stat["source"] == "STATIONARY"
    assert "Stationary from " in (rec_stat["audit_notes"] or "")
    assert " to " in (rec_stat["audit_notes"] or "")
    assert haversine_m(stationary_48[0]["lat"], stationary_48[0]["lng"], rec_stat["latitude"], rec_stat["longitude"]) <= 10.0

    # Verify DB persisted the stationary note cleanly
    db_row = db.query(GuardLocationLog).filter(GuardLocationLog.client_uuid == stationary_48[0]["clientUuid"]).first()
    assert db_row is not None
    assert "Stationary from " in (db_row.audit_notes or "")

    # 4. Verify round-trip across ALL 8 SOURCE_TO_CODE entries (including EVENT_GEOFENCE and EVENT_MOTION)
    all_sources = ["AUTO_30MIN", "CLOCK_IN", "CLOCK_OUT", "GAP_BACKFILL", "STATIONARY", "AUTO_2MIN", "EVENT_GEOFENCE", "EVENT_MOTION"]
    src_pts = [
        {
            "id": 300 + idx,
            "clientUuid": str(uuid.uuid4()),
            "lat": round(-1.49500 + idx * 0.0005, 6),
            "lng": round(36.96000 + (idx % 2) * 0.0005, 6),
            "accuracy": 9,
            "capturedAt": f"{(base_dt + timedelta(days=2, minutes=15 * idx)).isoformat()}+03:00",
            "offline_queued": True,
            "source": src_name,
            "eventType": src_name if src_name.startswith("EVENT_") else None,
        }
        for idx, src_name in enumerate(all_sources)
    ]
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as tf_src:
        json.dump(src_pts, tf_src)
        src_tmp = tf_src.name
    src_node = r"""
    const fs = require('fs');
    const vm = require('vm');
    const zlib = require('zlib');
    const pts = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
    const sb = { Uint8Array, ArrayBuffer, DataView, Math, Number, String, Array, Set, Object, Date, TextEncoder, parseInt, isFinite };
    sb.window = sb;
    vm.runInNewContext(fs.readFileSync('application/frontend/static/js/msgpack-trajectory.js', 'utf8'), sb);
    const work = sb.trajectoryCodec.compressTrajectoryWithStationary(pts, 10);
    const delta = sb.trajectoryCodec.deltaEncodeRecords(work);
    const mp = Buffer.from(sb.trajectoryCodec.encodeMsgPack(delta));
    process.stdout.write(zlib.gzipSync(mp).toString('base64'));
    """
    try:
        src_proc = subprocess.run(["node", "-e", src_node, src_tmp], capture_output=True, text=True)
    finally:
        os.unlink(src_tmp)
    assert src_proc.returncode == 0, f"Source mapping node test failed:\n{src_proc.stderr}"
    r_src = client.post(
        "/api/locations/batch",
        content=base64.b64decode(src_proc.stdout),
        headers={**headers, "Content-Type": "application/msgpack", "Content-Encoding": "gzip"},
    )
    assert r_src.status_code == 200, r_src.text
    rec_sources = [row["source"] for row in r_src.json()["reconstructed"]]
    assert rec_sources == all_sources


def test_server_interpolation_quality_flags_and_data_completeness(client, db):
    """
    Verify:
    - accuracy > 100m flagged LOW_ACCURACY and excluded from 5-min interpolation
    - jump > 100 km/h flagged GPS_DRIFT with implied_speed_kmh and excluded from interpolation
    - constant-velocity 5-min linear interpolation fills 30-min movement gaps
    - eventType stored cleanly and /attendance/data-completeness reports coverage quality
    """
    import uuid

    headers, guard = _guard_headers(client, db)
    admin_user = db.query(User).filter(User.role == UserRole.ADMIN.value).first()
    assert admin_user
    admin_headers = {
        "Authorization": f"Bearer {create_access_token(subject=admin_user.id, role=admin_user.role)}"
    }

    site = db.query(Site).filter(Site.id == guard.primary_site_id).first() or db.query(Site).first()
    shift = db.query(Shift).filter(Shift.id == guard.shift_id).first() or db.query(Shift).first()
    assert site and shift
    shift.duration_hours = 12.0
    shift.start_time = "06:00"
    shift.end_time = "18:00"
    shift.is_night_shift = False
    site.latitude = -1.2921
    site.longitude = 36.8219
    site.geofence_radius = 200.0
    guard.primary_site_id = site.id
    guard.shift_id = shift.id
    db.commit()

    shift_day = (now_eat() - timedelta(days=7)).date()
    att = Attendance(
        guard_id=guard.id,
        shift_id=shift.id,
        site_id=site.id,
        shift_date=shift_day,
        actual_clock_in=datetime(shift_day.year, shift_day.month, shift_day.day, 6, 0, 0),
        actual_clock_out=datetime(shift_day.year, shift_day.month, shift_day.day, 18, 0, 0),
        regular_hours=12.0,
        overtime_hours=0.0,
        status="PRESENT",
    )
    db.add(att)
    db.commit()
    db.refresh(att)

    t0 = datetime(shift_day.year, shift_day.month, shift_day.day, 6, 0, 0)
    t_gap = t0 + timedelta(minutes=15)
    t1 = t0 + timedelta(minutes=30)
    t_low_acc = t0 + timedelta(minutes=40)
    t_drift = t0 + timedelta(minutes=45)

    res = client.post(
        "/api/locations/batch",
        json={
            "locations": [
                {
                    "clientUuid": str(uuid.uuid4()),
                    "lat": -1.2921,
                    "lng": 36.8219,
                    "accuracy": 10,
                    "capturedAt": f"{t0.isoformat()}+03:00",
                    "source": "CLOCK_IN",
                    "eventType": "SHIFT_CLOCK_IN",
                },
                {
                    "clientUuid": str(uuid.uuid4()),
                    "lat": -1.2925,
                    "lng": 36.8223,
                    "accuracy": 14,
                    "capturedAt": f"{t_gap.isoformat()}+03:00",
                    "source": "GAP_BACKFILL",
                },
                {
                    "clientUuid": str(uuid.uuid4()),
                    "lat": -1.2931,
                    "lng": 36.8229,
                    "accuracy": 12,
                    "capturedAt": f"{t1.isoformat()}+03:00",
                    "source": "AUTO_30MIN",
                    "eventType": "SUDDEN_MOVEMENT",
                },
                {
                    "clientUuid": str(uuid.uuid4()),
                    "lat": -1.2932,
                    "lng": 36.8230,
                    "accuracy": 185.0,  # > 100m low accuracy
                    "capturedAt": f"{t_low_acc.isoformat()}+03:00",
                    "source": "AUTO_30MIN",
                },
                {
                    "clientUuid": str(uuid.uuid4()),
                    "lat": -1.7500,  # ~50+ km jump in 15 min (> 200 km/h drift)
                    "lng": 37.2000,
                    "accuracy": 15,
                    "capturedAt": f"{t_drift.isoformat()}+03:00",
                    "source": "AUTO_30MIN",
                },
            ]
        },
        headers=headers,
    )
    assert res.status_code == 200, res.text
    assert res.json()["saved"] == 5

    # Inspect Geofence Audit response for interpolation & quality flags
    audit_res = client.get(
        "/api/v1/attendance/geofence-audit",
        params={"shift_date": shift_day.isoformat(), "guard_id": guard.id},
        headers=admin_headers,
    )
    assert audit_res.status_code == 200, audit_res.text
    entries = [r for r in audit_res.json() if r["attendance_id"] == att.id]
    assert len(entries) == 1
    entry = entries[0]
    assert entry["low_accuracy_count"] == 1
    assert entry["drift_count"] == 1
    assert entry["backfilled_gaps_count"] == 1
    assert entry["received_pings_count"] == 3  # 3 VALID points

    logs_by_src = {l["source"]: l for l in entry["logs"] if l["source"] != "AUTO_30MIN"}
    assert logs_by_src["CLOCK_IN"]["event_type"] == "SHIFT_CLOCK_IN"
    flags = {l["quality_flag"] for l in entry["logs"]}
    assert flags == {"VALID", "LOW_ACCURACY", "GPS_DRIFT"}

    # Linear interpolation: between t0->t_gap (15m => 06:05, 06:10) and t_gap->t1 (15m => 06:20, 06:25) = 4 smooth pts
    interp = entry["interpolated_trail"]
    assert len(interp) == 4
    assert all(p["interpolated"] is True and p["source"] == "INTERPOLATED_5MIN" for p in interp)
    # Neither the low-accuracy nor 50km drift point should taint interpolated coordinates
    assert all(p["latitude"] > -1.30 and p["longitude"] < 36.85 for p in interp)

    # Check Admin Data Completeness endpoint
    comp_res = client.get(
        "/api/v1/attendance/data-completeness",
        params={"shift_date": shift_day.isoformat()},
        headers=admin_headers,
    )
    assert comp_res.status_code == 200, comp_res.text
    comp_rows = [c for c in comp_res.json() if c["attendance_id"] == att.id]
    assert len(comp_rows) == 1
    assert comp_rows[0]["expected_pings"] == 24
    assert comp_rows[0]["received_pings"] == 3
    assert comp_rows[0]["backfilled_gaps"] == 1
    assert comp_rows[0]["low_accuracy_flags"] == 1
    assert comp_rows[0]["drift_flags"] == 1
    assert comp_rows[0]["completeness_pct"] > 0


def test_e2e_two_hours_offline_four_pings_reconnect_in_order(client, db):
    """
    End-to-end simulation:
    - 2 hours offline (`08:00`, `08:30`, `09:00`, `09:30` EAT) capturing 4 distinct GPS pings
      through guard-db.js + msgpack-trajectory.js + sync-engine.js while navigator.onLine = false
    - Reconnect (`navigator.onLine = true`) + trigger sync twice (simulating duplicate retry)
    - Verify compressed MessagePack+gzip batch reaches FastAPI /api/locations/batch and all 4 rows
      arrive in GuardLocationLog exactly once, in chronological order, with exact timestamps.
    """
    import base64
    import json
    import subprocess
    import tempfile

    headers, guard = _guard_headers(client, db)
    site = db.query(Site).filter(Site.id == guard.primary_site_id).first() or db.query(Site).first()
    shift = db.query(Shift).filter(Shift.id == guard.shift_id).first() or db.query(Shift).first()
    assert site and shift
    site.latitude = -1.2921
    site.longitude = 36.8219
    site.geofence_radius = 200.0
    guard.primary_site_id = site.id
    guard.shift_id = shift.id
    db.commit()

    # Use a distinct historical date so no existing logs collide
    test_day = (now_eat() - timedelta(days=9)).date()
    ts_list = [
        datetime(test_day.year, test_day.month, test_day.day, 8, 0, 0),
        datetime(test_day.year, test_day.month, test_day.day, 8, 30, 0),
        datetime(test_day.year, test_day.month, test_day.day, 9, 0, 0),
        datetime(test_day.year, test_day.month, test_day.day, 9, 30, 0),
    ]
    # Zig-zag >= 30m steps so all 4 remain distinct checkpoints
    coords = [
        (-1.292100, 36.821900),
        (-1.292450, 36.822350),
        (-1.292900, 36.821950),
        (-1.293350, 36.822450),
    ]

    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as tf:
        json.dump(
            [
                {
                    "guardId": guard.id,
                    "lat": coords[idx][0],
                    "lng": coords[idx][1],
                    "accuracy": 11,
                    "capturedAt": f"{ts_list[idx].isoformat()}+03:00",
                }
                for idx in range(4)
            ],
            tf,
        )
        pts_file = tf.name

    node_e2e = r"""
    const fs = require('fs');
    const vm = require('vm');
    const zlib = require('zlib');
    const assert = require('assert');
    const pts = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));

    const sb = {
      console: { warn: () => {}, log: () => {}, error: console.error },
      navigator: { onLine: false, getBattery: async () => ({ level: 0.90 }) },
      document: { readyState: 'complete', getElementById: () => null },
      localStorage: {
        _s: {},
        setItem(k, v) { this._s[k] = String(v); },
        getItem(k) { return this._s[k] || null; },
      },
      Uint8Array, ArrayBuffer, DataView, TextEncoder,
      Date, Math, Number, String, Array, Set, Object, Promise, Intl, Error,
      setTimeout, clearTimeout, parseInt, isFinite,
    };
    sb.window = sb;
    vm.runInNewContext(fs.readFileSync('application/frontend/static/js/guard-db.js', 'utf8'), sb);
    vm.runInNewContext(fs.readFileSync('application/frontend/static/js/msgpack-trajectory.js', 'utf8'), sb);
    vm.runInNewContext(fs.readFileSync('application/frontend/static/js/sync-engine.js', 'utf8'), sb);

    (async () => {
      // Phase 1: 2 hours offline, 4 captures buffered locally
      for (const p of pts) {
        const res = await sb.saveLocation(p);
        assert.strictEqual(res.saved, true);
      }
      let offSync = await sb.syncEngine.syncPending({ token: 't', guardId: pts[0].guardId });
      assert.strictEqual(offSync.offline, true);
      assert.strictEqual(offSync.synced, 0);
      assert.strictEqual((await sb.getPendingLocations(pts[0].guardId)).length, 4);

      // Phase 2: Reconnect -> syncPending captures MessagePack body -> gzip -> verify duplicate retry doesn't resend
      sb.navigator.onLine = true;
      const capturedWireRequests = [];
      sb.fetch = async (url, init) => {
        if (url === '/api/locations/batch') {
          const mp = Buffer.from(init.body);
          const gz = zlib.gzipSync(mp);
          capturedWireRequests.push({
            url,
            contentType: init.headers['Content-Type'],
            gzB64: gz.toString('base64'),
          });
        }
        return { ok: true, status: 200, json: async () => ({ status: 'ok', saved: 4 }) };
      };
      const r1 = await sb.syncEngine.syncPending({ token: 't', guardId: pts[0].guardId });
      const r2 = await sb.syncEngine.syncPending({ token: 't', guardId: pts[0].guardId });
      assert.strictEqual(r1.synced, 4);
      assert.strictEqual(r2.synced, 0); // Already marked synced
      assert.strictEqual((await sb.getPendingLocations(pts[0].guardId)).length, 0);
      assert.strictEqual(capturedWireRequests.length, 1);

      process.stdout.write(JSON.stringify({
        wire: capturedWireRequests[0],
        lastSyncIso: sb.localStorage.getItem('guard_last_sync_iso_v1'),
      }));
    })().catch((e) => { console.error(e); process.exit(1); });
    """

    try:
        proc = subprocess.run(["node", "-e", node_e2e, pts_file], capture_output=True, text=True)
    finally:
        os.unlink(pts_file)
    assert proc.returncode == 0, f"E2E Node client simulation failed:\n{proc.stderr}"
    sim_out = json.loads(proc.stdout)
    assert sim_out["lastSyncIso"] is not None
    gz_wire = base64.b64decode(sim_out["wire"]["gzB64"])

    # Phase 3: Reconnect hits server /api/locations/batch TWICE (testing duplicate retry dedup)
    s1 = client.post(
        "/api/locations/batch",
        content=gz_wire,
        headers={**headers, "Content-Type": "application/msgpack", "Content-Encoding": "gzip"},
    )
    assert s1.status_code == 200, s1.text
    assert s1.json()["saved"] == 4

    s2 = client.post(
        "/api/locations/batch",
        content=gz_wire,
        headers={**headers, "Content-Type": "application/msgpack", "Content-Encoding": "gzip"},
    )
    assert s2.status_code == 200, s2.text
    assert s2.json()["saved"] == 0
    assert s2.json()["duplicates_skipped"] == 4

    # Phase 4: Verify all 4 records exist in DB exactly once, in order, with exact timestamps
    day_start = datetime(test_day.year, test_day.month, test_day.day, 0, 0, 0)
    day_end = day_start + timedelta(days=1)
    stored = (
        db.query(GuardLocationLog)
        .filter(
            GuardLocationLog.guard_id == guard.id,
            GuardLocationLog.recorded_at >= day_start,
            GuardLocationLog.recorded_at < day_end,
        )
        .order_by(GuardLocationLog.recorded_at.asc(), GuardLocationLog.id.asc())
        .all()
    )
    assert len(stored) == 4
    assert [r.recorded_at for r in stored] == ts_list
    assert [(round(r.latitude, 6), round(r.longitude, 6)) for r in stored] == coords


def test_offline_auto_sync_and_merge_frontend_hooks(client):
    portal_html = client.get("/portal").text
    assert "native-config.js?v=20261203_v4" in portal_html
    assert "dexie.min.js?v=20261203_v4" in portal_html
    assert "error-reporter.js?v=20261203_v4" in portal_html
    assert "guard-db.js?v=20261203_v4" in portal_html
    assert "msgpack-trajectory.js?v=20261203_v4" in portal_html
    assert "sync-engine.js?v=20261203_v4" in portal_html
    assert "location-service.js?v=20261203_v4" in portal_html
    assert "guard-terms.js?v=20261203_v4" in portal_html
    assert "portal.js?v=20261203_v4" in portal_html
    assert 'id="modal-bg-permission-explain"' in portal_html
    assert 'id="modal-oem-battery-onboarding"' in portal_html

    ver_resp = client.get("/version.json")
    assert ver_resp.status_code == 200
    assert ver_resp.json()["version"] == "2.6.0"
    assert int(ver_resp.json()["android_version_code"]) >= 2
    assert 'id="portal-idb-warning-banner"' in portal_html
    assert 'id="portal-ios-warning-banner"' in portal_html
    assert 'id="modal-pwa-diagnostics"' in portal_html
    assert 'id="portal-brand-tap"' in portal_html
    assert 'id="tracking-active-banner"' not in portal_html
    assert 'id="btn-sync-now"' not in portal_html
    assert 'id="sync-status-summary"' not in portal_html
    assert 'id="dash-announcements-card"' not in portal_html
    assert 'id="portal-toast"' in portal_html
    assert "Tracking Active" not in portal_html

    dexie_resp = client.get("/static/js/dexie.min.js")
    assert dexie_resp.status_code == 200
    assert len(dexie_resp.text) > 10000

    guard_db_resp = client.get("/static/js/guard-db.js")
    assert guard_db_resp.status_code == 200
    guard_db_js = guard_db_resp.text
    for sym in (
        "GuardTrackingDB",
        "saveLocation",
        "getPendingLocations",
        "markSynced",
        "incrementSyncAttempt",
        "getFailedSyncLocations",
        "generateLocationUuid",
        "purgeExpiredSyncedLocations",
        "enforcePendingQueueCap",
        "showIndexedDbWarningBanner",
        "migrateLocalStorageLocationsToIdb",
    ):
        assert sym in guard_db_js

    err_rep_resp = client.get("/static/js/error-reporter.js")
    assert err_rep_resp.status_code == 200
    assert "/api/locations/client-errors" in err_rep_resp.text
    assert "unhandled_exception" in err_rep_resp.text

    sync_eng_resp = client.get("/static/js/sync-engine.js")
    assert sync_eng_resp.status_code == 200
    sync_eng_js = sync_eng_resp.text
    for sym in (
        "/api/locations/batch",
        "MAX_BATCH_SIZE = 100",
        "MAX_RETRY_ATTEMPTS = 5",
        "syncPending",
        "sync-locations",
        "CompressionStream",
        "computeBackoffDelayMs",
        "clientUuid",
    ):
        assert sym in sync_eng_js

    portal_js = client.get("/static/js/portal.js").text
    assert "reconcileOfflineQueuesWithIdb" in portal_js
    assert "syncOfflineRequestsQueue" in portal_js
    assert "syncAllOfflineQueues" in portal_js
    assert "renderMergedLeaveRequests" in portal_js
    assert "renderMergedIncidents" in portal_js
    assert "renderMergedOffDayRequests" in portal_js
    assert "await syncAllOfflineQueues({ refreshUiAfter: false })" in portal_js
    assert "GUARD_PORTAL_REFRESH_INTERVAL_MS = 5000" in portal_js
    assert "LOCATION_WATCHDOG_CHECK_MS = 5000" in portal_js
    assert "refreshGuardPortalTick" in portal_js
    assert "saveLastKnownGpsFix" in portal_js
    assert "getLastKnownGpsFix" in portal_js
    assert "await saveLocation(" in portal_js
    assert "syncEngine.syncPending" in portal_js
    assert "handleManualSyncNow" in portal_js
    assert "sync-locations" in portal_js
    assert "setInterval(" not in portal_js
    assert "scheduleNextLocationCapture" in portal_js
    assert "acquireShiftWakeLock" in portal_js
    assert "updateTrackingStatusBanner" in portal_js
    assert "GAP_BACKFILL" in portal_js
    assert "logCaptureError" in portal_js
    assert "ADAPTIVE_MOVING_INTERVAL_MS = 300000" in portal_js
    assert "handleDeviceMotionEvent" in portal_js
    assert "GEOFENCE_ENTRY" in portal_js
    assert "GEOFENCE_EXIT" in portal_js
    assert "SUDDEN_MOVEMENT" in portal_js
    assert "GUARD_PORTAL_REFRESH_INTERVAL_MS = 5000" in portal_js
    assert "applyCachedOfflineShiftUiState" in portal_js
    assert "acquireShiftTapPosition" in portal_js
    assert "enqueueNativeClockAction" in client.get("/static/js/location-service.js").text
    assert "SHIFT_CLOCK_IN" in portal_js
    assert "SHIFT_CLOCK_OUT" in portal_js
    assert "requestPersistentStorage" in portal_js
    assert "navigator.storage.persist" in portal_js
    assert "applyIosSafariSafeguards" in portal_js
    assert "openPwaDiagnosticsModal" in portal_js
    assert "showInstallBannerIfEligible" in portal_js
    assert "{ enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 60000 }" in portal_js
    assert "{ enableHighAccuracy: false, timeout: timeoutMs, maximumAge: 60000 }" in portal_js

    # Verify captureAndSendLocationPing no longer calls apiFetch directly
    cap_start = portal_js.index("async function captureAndSendLocationPing(")
    cap_end = portal_js.index("async function maybeRecordScheduledLocationPing")
    assert "apiFetch(" not in portal_js[cap_start:cap_end]
    assert "saveLocation(" in portal_js[cap_start:cap_end]

    guard_sw = client.get("/guard-sw.js").text
    assert "20261203_v4" in guard_sw
    assert "ignoreSearch: true" in guard_sw
    assert "importScripts('/static/js/dexie.min.js', '/static/js/error-reporter.js', '/static/js/guard-db.js', '/static/js/msgpack-trajectory.js', '/static/js/sync-engine.js')" in guard_sw
    assert "syncEngine.syncPending" in guard_sw
    assert "sync-locations" in guard_sw
    assert "requests_queue" in guard_sw
    assert "idbMarkRecentlySynced" in guard_sw
    assert "res.status === 400 || res.status === 422" not in guard_sw

    admin_html = client.get("/").text
    admin_js = client.get("/static/js/app.js").text
    mgmt_sw = client.get("/portal-sw.js").text
    assert "app.js?v=20261203_v4" in admin_html
    assert "failed-sync-panel" in admin_html
    assert "coverage-completeness-panel" in admin_html
    assert "coverage-comparison-summary" in admin_html
    assert "pilot-summary-panel" in admin_html
    assert "modal-admin-pwa-diagnostics" in admin_html
    assert "openAdminPwaDiagnostics" in admin_js
    assert "NO_GPS_PING_90M" in admin_js
    assert "loadFailedLocationSyncs" in admin_js
    assert "loadTrackingCompleteness" in admin_js
    assert "loadPilotSummary" in admin_js
    assert "&lt;95%" in admin_js
    assert "30-Min Shift Checkpoints" in admin_js
    assert "corpsec-auto-update-v68" in mgmt_sw
    assert "_syncMgmtAfterReconnect" in admin_js


def test_guard_db_runtime_behaviors_in_node():
    import subprocess
    script = r"""
    const fs = require('fs');
    const vm = require('vm');
    const assert = require('assert');
    const code = fs.readFileSync('application/frontend/static/js/guard-db.js', 'utf8');
    const warnings = [];
    const bannerEl = { hidden: true, style: { display: 'none' }, textContent: '' };
    const sandbox = {
      console: { warn: (...a) => warnings.push(a.join(' ')), log: console.log, error: console.error },
      navigator: { getBattery: async () => ({ level: 0.78 }) },
      document: {
        readyState: 'complete',
        getElementById: (id) => (id === 'portal-idb-warning-banner' ? bannerEl : null),
      },
      Date,
      Math,
      Number,
      String,
      Array,
      Set,
      Object,
      Promise,
      Intl,
      Error,
      setTimeout,
      clearTimeout,
    };
    sandbox.window = sandbox;
    vm.runInNewContext(code, sandbox);

    (async () => {
      // 1. Private-browsing fallback triggers banner and still stores records
      const res1 = await sandbox.saveLocation({
        guardId: 15, lat: -1.4912, lng: 36.9554, accuracy: 12, speed: 0.5, heading: 90
      });
      assert.strictEqual(res1.saved, true);
      assert.strictEqual(res1.storage, 'memory');
      assert.strictEqual(bannerEl.hidden, false);
      assert.ok(bannerEl.textContent.includes('Private browsing'));
      assert.strictEqual(res1.record.guardId, 15);
      assert.strictEqual(res1.record.batteryLevel, 78);
      assert.strictEqual(res1.record.synced, false);
      assert.strictEqual(res1.record.syncAttempts, 0);
      assert.ok(res1.record.capturedAt && res1.record.createdAt);

      // 2. incrementSyncAttempt & markSynced & getPendingLocations
      const att = await sandbox.incrementSyncAttempt(res1.id);
      assert.strictEqual(att, 1);
      let pending = await sandbox.getPendingLocations(15);
      assert.strictEqual(pending.length, 1);
      assert.strictEqual(pending[0].syncAttempts, 1);
      await sandbox.markSynced([res1.id]);
      pending = await sandbox.getPendingLocations(15);
      assert.strictEqual(pending.length, 0);

      // 3. 7-day retention purge removes old synced records, preserves recent & pending
      const oldIso = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
      const oldSynced = await sandbox.saveLocation({ guardId: 15, lat: -1.4, lng: 36.9, createdAt: oldIso });
      await sandbox.markSynced([oldSynced.id]);
      const memAfterOld = sandbox.__guardTrackingDbInternals.getMemoryRecords();
      assert.ok(memAfterOld.every((r) => r.id !== oldSynced.id));

      // 4. 500-pending cap drops oldest with console.warn
      warnings.length = 0;
      for (let i = 0; i < 505; i++) {
        await sandbox.saveLocation({ guardId: 15, lat: -1.4, lng: 36.9 });
      }
      const capped = await sandbox.getPendingLocations(15);
      assert.strictEqual(capped.length, 500);
      assert.strictEqual(capped[0].id, 8); // first 5 of the 505 pending records dropped (ids 1..2 synced earlier, ids 3..7 pending dropped)
      assert.ok(warnings.some((w) => w.includes('500')));

      // 5. captureErrors logging (permission_denied, timeout, no_fix) + gap backfill
      await sandbox.logCaptureError({ guardId: 15, code: 1, message: 'User denied', stage: 'high_accuracy_fallback' });
      await sandbox.logCaptureError({ guardId: 15, code: 3, message: 'Timed out', stage: 'low_accuracy_failed' });
      await sandbox.logCaptureError({ guardId: 15, code: 2, message: 'Unavailable', stage: 'capture_no_fix' });
      const errs = await sandbox.getCaptureErrors(15, 10);
      assert.strictEqual(errs.length, 3);
      assert.strictEqual(
        JSON.stringify(errs.map((e) => e.reason)),
        JSON.stringify(['no_fix', 'timeout', 'permission_denied'])
      );

      const gapRes = await sandbox.saveLocation({
        guardId: 15,
        lat: -1.4912,
        lng: 36.9554,
        source: 'GAP_BACKFILL',
        isGap: true,
        gapStartAt: '2026-12-02T07:00:00+03:00',
        gapEndAt: '2026-12-02T08:15:00+03:00',
        gapDurationMinutes: 75,
      });
      assert.strictEqual(gapRes.saved, true);
      assert.strictEqual(gapRes.record.isGap, true);
      assert.strictEqual(gapRes.record.gapDurationMinutes, 75);
      assert.strictEqual(gapRes.record.source, 'GAP_BACKFILL');
      assert.ok(gapRes.record.clientUuid && gapRes.record.clientUuid.length >= 32);

      // 6. syncEngine + msgpack-trajectory: batch<=100, MessagePack binary, marks covered synced only on 2xx
      const mpCode = fs.readFileSync('application/frontend/static/js/msgpack-trajectory.js', 'utf8');
      const syncCode = fs.readFileSync('application/frontend/static/js/sync-engine.js', 'utf8');
      sandbox.Uint8Array = Uint8Array;
      sandbox.ArrayBuffer = ArrayBuffer;
      sandbox.DataView = DataView;
      sandbox.TextEncoder = TextEncoder;
      sandbox.parseInt = parseInt;
      sandbox.isFinite = isFinite;
      vm.runInNewContext(mpCode, sandbox);
      sandbox.__guardTrackingDbInternals.resetForTests();
      let fetchCalls = [];
      let mockStatus = 200;
      sandbox.navigator = {
        onLine: true,
        getBattery: async () => ({ level: 0.78 }),
      };
      sandbox.fetch = async (url, init) => {
        fetchCalls.push({ url, init });
        return {
          ok: mockStatus >= 200 && mockStatus < 300,
          status: mockStatus,
          json: async () => ({ status: mockStatus >= 200 && mockStatus < 300 ? 'ok' : 'fail', saved: 1 }),
        };
      };
      vm.runInNewContext(syncCode, sandbox);

      // Push 105 moving records (>= 25m apart so DP keeps them distinct across batches)
      for (let i = 0; i < 105; i++) {
        await sandbox.saveLocation({
          guardId: 15,
          lat: -1.49 + (i * 0.0005),
          lng: 36.95 + ((i % 2) * 0.0005),
        });
      }
      // First batch fails (500) -> NOT marked synced, syncAttempts incremented to 1
      mockStatus = 500;
      let sRes = await sandbox.syncEngine.syncPending({ token: 'tok', guardId: 15, manual: true });
      assert.strictEqual(sRes.synced, 0);
      assert.strictEqual(sRes.failed, 100);
      assert.strictEqual(fetchCalls[0].url, '/api/locations/batch');
      assert.strictEqual(fetchCalls[0].init.headers['Content-Type'], 'application/msgpack');
      assert.ok(fetchCalls[0].init.body instanceof Uint8Array);

      // Simulate 5 more failures on one record so total syncAttempts = 6 (> 5)
      const recs = sandbox.__guardTrackingDbInternals.getMemoryRecords();
      for (let k = 0; k < 5; k++) {
        await sandbox.incrementSyncAttempt(recs[0].id, 'Persistent error');
      }
      const permFailed = await sandbox.getFailedSyncLocations(15);
      assert.strictEqual(permFailed.length, 1);

      // Subsequent manual/reconnect sync with 200 OK uploads ALL 105 buffered records (never abandoning >5-attempt records)
      mockStatus = 200;
      fetchCalls = [];
      sRes = await sandbox.syncEngine.syncPending({ token: 'tok', guardId: 15, manual: true });
      assert.strictEqual(sRes.synced, 105);
      assert.strictEqual(sRes.skippedFailed, 0);
      assert.ok(fetchCalls.some((c) => c.url === '/api/locations/failed-sync'));
    })().catch((e) => { console.error(e); process.exit(1); });
    """
    proc = subprocess.run(["node", "-e", script], capture_output=True, text=True)
    assert proc.returncode == 0, f"Node guard-db test failed:\nSTDOUT: {proc.stdout}\nSTDERR: {proc.stderr}"


def test_silent_active_shift_90m_monitoring_alert(client, db):
    """Server-side monitor flags open shifts with zero GPS pings >90m and deduplicates notifications."""
    from application.backend.app.models.attendance import Attendance
    from application.backend.app.models.notification import SystemNotification
    from application.backend.app.services.attendance_service import monitor_silent_active_shifts

    admin_hdrs = _admin_headers(client, db)
    _, guard = _guard_headers(client, db)
    site = db.query(Site).filter(Site.id == guard.primary_site_id).first() or db.query(Site).first()
    shift = db.query(Shift).filter(Shift.id == guard.shift_id).first() or db.query(Shift).first()
    assert site and shift

    # Close any existing open attendances for clean isolation
    db.query(Attendance).filter(Attendance.guard_id == guard.id, Attendance.actual_clock_out.is_(None)).update(
        {"actual_clock_out": now_eat()}, synchronize_session=False
    )
    db.commit()

    silent_att = Attendance(
        guard_id=guard.id,
        site_id=site.id,
        shift_id=shift.id,
        shift_date=today_eat(),
        actual_clock_in=now_eat() - timedelta(minutes=115),
        actual_clock_out=None,
        status="PRESENT",
    )
    db.add(silent_att)
    db.commit()
    db.refresh(silent_att)

    res = client.get("/api/v1/attendance/monitoring/silent-guards?silence_minutes=90", headers=admin_hdrs)
    assert res.status_code == 200, res.text
    data = res.json()
    matched = [g for g in data["silent_guards"] if g["attendance_id"] == silent_att.id]
    assert len(matched) == 1
    assert matched[0]["silence_minutes"] >= 114
    assert matched[0]["new_alert_created"] is True

    # Calling a second time must NOT duplicate SystemNotification
    alerts_second = monitor_silent_active_shifts(db, silence_minutes=90)
    matched2 = [g for g in alerts_second if g["attendance_id"] == silent_att.id]
    assert len(matched2) == 1
    assert matched2[0]["new_alert_created"] is False

    notif_count = (
        db.query(SystemNotification)
        .filter(
            SystemNotification.attendance_id == silent_att.id,
            SystemNotification.notification_type == "NO_GPS_PING_90M",
        )
        .count()
    )
    assert notif_count == 1

    # Notifications API exposes NO_GPS_PING_90M cleanly
    notif_resp = client.get("/api/v1/attendance/notifications?unread_only=true", headers=admin_hdrs)
    assert notif_resp.status_code == 200
    assert any(n["notification_type"] == "NO_GPS_PING_90M" and n["attendance_id"] == silent_att.id for n in notif_resp.json())


def test_client_error_reporting_endpoint_and_list(client, db):
    """Client error reporter ingests sync failures, capture errors, and exceptions with device info."""
    admin_hdrs = _admin_headers(client, db)
    guard_hdrs, guard = _guard_headers(client, db)

    payload = {
        "events": [
            {
                "errorType": "sync_failure",
                "severity": "ERROR",
                "message": "HTTP 503 during /api/locations/batch upload",
                "context": {"batchSize": 12, "httpStatus": 503},
                "deviceInfo": {"platform": "Linux armv8l", "standalone": True, "appVersion": "20261202_v8"},
                "pageUrl": "https://guard.corpsec.store/portal",
            },
            {
                "errorType": "unhandled_exception",
                "severity": "ERROR",
                "message": "ReferenceError: testBoom is not defined",
                "stack": "at line 1:1",
                "deviceInfo": {"platform": "iPhone", "standalone": False},
            },
        ]
    }
    post_res = client.post("/api/locations/client-errors", json=payload, headers=guard_hdrs)
    assert post_res.status_code == 200, post_res.text
    assert post_res.json()["recorded"] == 2

    list_res = client.get("/api/v1/attendance/client-errors?error_type=sync_failure", headers=admin_hdrs)
    assert list_res.status_code == 200, list_res.text
    rows = list_res.json()
    assert len(rows) >= 1
    hit = next((r for r in rows if "HTTP 503 during /api/locations/batch" in r["message"]), None)
    assert hit is not None
    assert hit["guard_id"] == guard.id
    assert hit["device_info"]["standalone"] is True


def test_localstorage_to_indexeddb_migration_in_node():
    """Verify migrateLocalStorageLocationsToIdb imports legacy localStorage queues cleanly and deduplicates."""
    import subprocess

    script = r"""
    const fs = require('fs');
    const vm = require('vm');
    const assert = require('assert');

    const memStore = new Map();
    const removedKeys = [];
    const lsMap = {
      guard_offline_location_queue_v1_15: JSON.stringify([
        { id: 'legacy-1', latitude: -1.4912, longitude: 36.9554, accuracy: 12, recorded_at: '2026-12-02T07:00:00+03:00' },
        { id: 'legacy-2', latitude: -1.4918, longitude: 36.9560, accuracy: 15, recorded_at: '2026-12-02T07:30:00+03:00' },
      ]),
      offline_locations: JSON.stringify([
        { clientUuid: 'legacy-2', lat: -1.4918, lng: 36.9560, capturedAt: '2026-12-02T07:30:00+03:00' }, // duplicate
        { clientUuid: 'legacy-3', lat: -1.4922, lng: 36.9565, capturedAt: '2026-12-02T08:00:00+03:00' },
      ]),
    };

    let autoId = 1;
    function FakeDexie() {
      const table = {
        async open() {},
        async count() { return memStore.size; },
        async toArray() { return Array.from(memStore.values()); },
        async add(rec) { const id = autoId++; const row = { ...rec, id }; memStore.set(id, row); return id; },
        async bulkDelete(ids) { ids.forEach((id) => memStore.delete(id)); },
        filter(fn) {
          return {
            toArray: async () => Array.from(memStore.values()).filter(fn),
            sortBy: async (field) => Array.from(memStore.values()).filter(fn).sort((a, b) => (a[field] || 0) - (b[field] || 0)),
          };
        },
      };
      this.open = async () => {};
      this.version = () => ({ stores: () => this });
      this.locations = table;
      this.captureErrors = {
        async count() { return 0; },
        async add() { return 1; },
      };
    }

    const sb = {
      console: { warn: () => {}, log: () => {}, error: console.error },
      Dexie: FakeDexie,
      indexedDB: {},
      localStorage: {
        get length() { return Object.keys(lsMap).length; },
        key(i) { return Object.keys(lsMap)[i] || null; },
        getItem(k) { return Object.prototype.hasOwnProperty.call(lsMap, k) ? lsMap[k] : null; },
        setItem(k, v) { lsMap[k] = String(v); },
        removeItem(k) { delete lsMap[k]; removedKeys.push(k); },
      },
      navigator: { getBattery: async () => ({ level: 0.85 }) },
      document: { readyState: 'complete', getElementById: () => null },
      Date, Math, Number, String, Array, Set, Object, Promise, Intl, Error, setTimeout, clearTimeout,
    };
    sb.window = sb;
    vm.runInNewContext(fs.readFileSync('application/frontend/static/js/guard-db.js', 'utf8'), sb);

    (async () => {
      const res = await sb.migrateLocalStorageLocationsToIdb(15);
      assert.strictEqual(res.migrated, 3);
      assert.strictEqual(res.skippedDuplicates, 1);
      assert.ok(removedKeys.includes('guard_offline_location_queue_v1_15'));
      assert.ok(removedKeys.includes('offline_locations'));
      const pending = await sb.getPendingLocations();
      assert.strictEqual(pending.length, 3);
      assert.strictEqual(pending[0].clientUuid, 'legacy-1');
      assert.strictEqual(pending[2].clientUuid, 'legacy-3');
      const summary = JSON.parse(sb.localStorage.getItem('guard_idb_migration_v1'));
      assert.strictEqual(summary.importedCount, 3);
    })().catch((e) => { console.error(e); process.exit(1); });
    """
    proc = subprocess.run(["node", "-e", script], capture_output=True, text=True)
    assert proc.returncode == 0, f"Migration test failed:\n{proc.stderr}"


def test_buffered_locations_survive_401_expiry_then_relogin(client, db):
    """Verify HTTP 401 pauses syncPending without burning retries or marking FAILED, then resumes after re-login."""
    import base64
    import json
    import subprocess
    import tempfile

    fresh_headers, guard = _guard_headers(client, db)
    site = db.query(Site).filter(Site.id == guard.primary_site_id).first() or db.query(Site).first()
    assert site
    site.latitude = -1.2921
    site.longitude = 36.8219
    site.geofence_radius = 200.0
    guard.primary_site_id = site.id
    db.commit()

    # Confirm server actually rejects expired/invalid token with 401
    expired_hdrs = {"Authorization": "Bearer expired.jwt.token"}
    pre_check = client.post(
        "/api/locations/batch",
        json={"locations": [{"lat": -1.2921, "lng": 36.8219, "capturedAt": f"{now_eat().isoformat()}+03:00"}]},
        headers=expired_hdrs,
    )
    assert pre_check.status_code == 401

    test_day = (now_eat() - timedelta(days=11)).date()
    pts = [
        {
            "guardId": guard.id,
            "lat": -1.2921,
            "lng": 36.8219,
            "accuracy": 10,
            "capturedAt": f"{datetime(test_day.year, test_day.month, test_day.day, 10, 0, 0).isoformat()}+03:00",
        },
        {
            "guardId": guard.id,
            "lat": -1.2925,
            "lng": 36.8224,
            "accuracy": 12,
            "capturedAt": f"{datetime(test_day.year, test_day.month, test_day.day, 10, 30, 0).isoformat()}+03:00",
        },
    ]
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as tf:
        json.dump(pts, tf)
        pts_file = tf.name

    node_script = r"""
    const fs = require('fs');
    const vm = require('vm');
    const zlib = require('zlib');
    const assert = require('assert');
    const pts = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));

    const sb = {
      console: { warn: () => {}, log: () => {}, error: console.error },
      navigator: { onLine: true, getBattery: async () => ({ level: 0.92 }) },
      document: { readyState: 'complete', getElementById: () => null },
      localStorage: {
        _s: { guard_auth_token: 'expired-tok' },
        setItem(k, v) { this._s[k] = String(v); },
        getItem(k) { return Object.prototype.hasOwnProperty.call(this._s, k) ? this._s[k] : null; },
        removeItem(k) { delete this._s[k]; },
      },
      Uint8Array, ArrayBuffer, DataView, TextEncoder,
      Date, Math, Number, String, Array, Set, Object, Promise, Intl, Error,
      setTimeout, clearTimeout, parseInt, isFinite,
    };
    sb.window = sb;
    vm.runInNewContext(fs.readFileSync('application/frontend/static/js/guard-db.js', 'utf8'), sb);
    vm.runInNewContext(fs.readFileSync('application/frontend/static/js/msgpack-trajectory.js', 'utf8'), sb);
    vm.runInNewContext(fs.readFileSync('application/frontend/static/js/sync-engine.js', 'utf8'), sb);

    (async () => {
      for (const p of pts) await sb.saveLocation(p);
      let serverHits = 0;
      const uploads = [];
      sb.fetch = async (url, init) => {
        serverHits += 1;
        const auth = init.headers && init.headers.Authorization;
        if (url === '/api/locations/failed-sync') {
          throw new Error('401 must never trigger failed-sync reporting');
        }
        if (auth === 'Bearer expired-tok') {
          return { ok: false, status: 401, json: async () => ({ detail: 'Token expired' }) };
        }
        const gz = zlib.gzipSync(Buffer.from(init.body));
        uploads.push({ url, gzB64: gz.toString('base64') });
        return { ok: true, status: 200, json: async () => ({ status: 'ok', saved: 2 }) };
      };

      // 1. Expired session gets 401 -> paused without incrementing syncAttempts
      const res401 = await sb.syncEngine.syncPending({ token: 'expired-tok', guardId: pts[0].guardId });
      assert.strictEqual(res401.unauthenticated, true);
      assert.strictEqual(res401.pausedAuth, true);
      assert.strictEqual(res401.failed, 0);
      assert.strictEqual(res401.synced, 0);
      assert.strictEqual(sb.syncEngine.isAuthPaused(), true);

      const pendingAfter401 = await sb.getPendingLocations(pts[0].guardId);
      assert.strictEqual(pendingAfter401.length, 2);
      assert.strictEqual(pendingAfter401[0].syncAttempts, 0);
      assert.strictEqual(pendingAfter401[1].syncAttempts, 0);
      assert.strictEqual((await sb.getFailedSyncLocations(pts[0].guardId)).length, 0);

      // 2. Subsequent background tick with unchanged expired token stays paused (0 server hits)
      const hitsBeforeTick = serverHits;
      const resPaused = await sb.syncEngine.syncPending({ token: 'expired-tok', guardId: pts[0].guardId });
      assert.strictEqual(resPaused.pausedAuth, true);
      assert.strictEqual(serverHits, hitsBeforeTick);

      // 3. Guard re-logs in -> token updated -> syncPending resumes automatically and uploads
      sb.localStorage.setItem('guard_auth_token', 'fresh-tok');
      sb.syncEngine.resetAuthPause();
      const resOk = await sb.syncEngine.syncPending({ token: 'fresh-tok', guardId: pts[0].guardId });
      assert.strictEqual(resOk.ok, true);
      assert.strictEqual(resOk.synced, 2);
      assert.strictEqual(sb.syncEngine.isAuthPaused(), false);
      assert.strictEqual((await sb.getPendingLocations(pts[0].guardId)).length, 0);
      assert.strictEqual(uploads.length, 1);

      process.stdout.write(JSON.stringify(uploads[0]));
    })().catch((e) => { console.error(e); process.exit(1); });
    """
    try:
        proc = subprocess.run(["node", "-e", node_script, pts_file], capture_output=True, text=True)
    finally:
        os.unlink(pts_file)
    assert proc.returncode == 0, f"401 survival node test failed:\n{proc.stderr}"
    upload_wire = json.loads(proc.stdout)
    r_fresh = client.post(
        "/api/locations/batch",
        content=base64.b64decode(upload_wire["gzB64"]),
        headers={**fresh_headers, "Content-Type": "application/msgpack", "Content-Encoding": "gzip"},
    )
    assert r_fresh.status_code == 200, r_fresh.text
    assert r_fresh.json()["saved"] == 2


def test_capacitor_native_config_and_cors_origins(client):
    """Verify native-config.js leaves browser behavior intact and rewrites API URLs + skips SW in Capacitor native shell."""
    import subprocess

    script = r"""
    const fs = require('fs');
    const vm = require('vm');
    const assert = require('assert');
    const code = fs.readFileSync('application/frontend/static/js/native-config.js', 'utf8');

    // 1. Browser mode (no Capacitor runtime)
    const webSb = { window: null, location: { protocol: 'https:' } };
    webSb.window = webSb;
    vm.runInNewContext(code, webSb);
    assert.strictEqual(webSb.nativeConfig.isNative(), false);
    assert.strictEqual(webSb.nativeConfig.getApiV1Base(), '/api/v1');
    assert.strictEqual(webSb.nativeConfig.resolveApiUrl('/api/locations/batch'), '/api/locations/batch');
    assert.strictEqual(webSb.nativeConfig.shouldRegisterServiceWorker(), true);

    // 2. Native Capacitor WebView mode
    const capSb = {
      window: null,
      location: { protocol: 'https:', host: 'localhost' },
      Capacitor: { isNativePlatform: () => true },
    };
    capSb.window = capSb;
    vm.runInNewContext(code, capSb);
    assert.strictEqual(capSb.nativeConfig.isNative(), true);
    assert.strictEqual(capSb.nativeConfig.getApiV1Base(), 'https://corpsec.store/api/v1');
    assert.strictEqual(capSb.nativeConfig.resolveApiUrl('/api/locations/batch'), 'https://corpsec.store/api/locations/batch');
    assert.strictEqual(capSb.nativeConfig.resolveApiUrl('/api/locations/client-errors'), 'https://corpsec.store/api/locations/client-errors');
    assert.strictEqual(capSb.nativeConfig.shouldRegisterServiceWorker(), false);
    """
    proc = subprocess.run(["node", "-e", script], capture_output=True, text=True)
    assert proc.returncode == 0, f"native-config test failed:\n{proc.stderr}"

    # Verify FastAPI CORS preflight permits Capacitor origins (https://localhost and capacitor://localhost)
    for origin in ("https://localhost", "capacitor://localhost"):
        cors_res = client.options(
            "/api/locations/batch",
            headers={
                "Origin": origin,
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "authorization,content-type,content-encoding",
            },
        )
        assert cors_res.status_code == 200
        assert cors_res.headers.get("access-control-allow-origin") == origin
        assert cors_res.headers.get("access-control-allow-credentials") == "true"


def test_location_service_native_and_pwa_paths_in_node():
    """Unit-test location-service.js in both Capacitor native (mocked plugins) and browser PWA paths."""
    import subprocess

    script = r"""
    const fs = require('fs');
    const vm = require('vm');
    const assert = require('assert');

    const dbCode = fs.readFileSync('application/frontend/static/js/guard-db.js', 'utf8');
    const mpCode = fs.readFileSync('application/frontend/static/js/msgpack-trajectory.js', 'utf8');
    const errCode = fs.readFileSync('application/frontend/static/js/error-reporter.js', 'utf8');
    const syncCode = fs.readFileSync('application/frontend/static/js/sync-engine.js', 'utf8');
    const natCfgCode = fs.readFileSync('application/frontend/static/js/native-config.js', 'utf8');
    const locSvcCode = fs.readFileSync('application/frontend/static/js/location-service.js', 'utf8');

    // --- PART A: Native Capacitor path with mocked BackgroundGeolocation + DeviceCompliance ---
    let watcherCb = null;
    let removeWatcherIds = [];
    let bgPermReturn = false; // Simulate user declining "Allow all the time" -> PERMISSION_LIMITED
    let fgPermReturn = true;
    const telemetryPosts = [];
    const batchPosts = [];

    const nativeSb = {
      console: { warn: () => {}, log: () => {}, error: console.error },
      navigator: { onLine: true, userAgent: 'Android', getBattery: async () => ({ level: 0.88 }) },
      document: { readyState: 'complete', getElementById: () => null, querySelectorAll: () => [] },
      location: { protocol: 'https:', href: 'https://localhost/' },
      localStorage: {
        _s: { guard_auth_token: 'nat-tok' },
        setItem(k, v) { this._s[k] = String(v); },
        getItem(k) { return Object.prototype.hasOwnProperty.call(this._s, k) ? this._s[k] : null; },
        removeItem(k) { delete this._s[k]; },
      },
      fetch: async (url, init) => {
        if (String(url).includes('/api/locations/client-errors')) {
          telemetryPosts.push({ url, body: JSON.parse(init.body) });
          return { ok: true, status: 200, json: async () => ({ status: 'recorded', recorded: 1 }) };
        }
        batchPosts.push({ url, init });
        return { ok: true, status: 200, json: async () => ({ status: 'ok', saved: 1 }) };
      },
      Capacitor: {
        isNativePlatform: () => true,
        Plugins: {
          BackgroundGeolocation: {
            addWatcher: async (opts, cb) => { watcherCb = cb; return 'watcher-1'; },
            removeWatcher: async ({ id }) => { removeWatcherIds.push(id); },
          },
          DeviceCompliance: {
            getPermissionStatus: async () => ({
              locationFine: fgPermReturn,
              locationCoarse: fgPermReturn,
              locationBackground: bgPermReturn,
              postNotifications: true,
              androidSdk: 34,
              manufacturer: 'Xiaomi',
              model: 'Redmi Note 13',
              ignoringBatteryOptimizations: false,
            }),
            requestForegroundLocation: async () => ({
              granted: true,
              locationFine: true,
              locationCoarse: true,
              locationBackground: false,
              postNotifications: true,
              androidSdk: 34,
            }),
            requestBackgroundLocation: async () => ({
              granted: bgPermReturn,
              locationBackground: bgPermReturn,
              androidSdk: 34,
            }),
            checkBatteryOptimization: async () => ({
              ignoring: false,
              manufacturer: 'Xiaomi',
              model: 'Redmi Note 13',
              sdkInt: 34,
              packageName: 'com.corpsec.guardportal',
            }),
            requestIgnoreBatteryOptimizations: async () => ({ ignoring: true, launchedIntent: true }),
          },
        },
      },
      Uint8Array, ArrayBuffer, DataView, TextEncoder,
      Date, Math, Number, String, Array, Set, Object, Promise, Intl, Error,
      setTimeout, clearTimeout, parseInt, isFinite,
    };
    nativeSb.window = nativeSb;
    nativeSb.window.addEventListener = () => {};
    [natCfgCode, errCode, dbCode, mpCode, syncCode, locSvcCode].forEach((c) => vm.runInNewContext(c, nativeSb));

    (async () => {
      assert.strictEqual(nativeSb.locationService.getTrackingMode(), 'native');
      assert.strictEqual(nativeSb.locationService.getLocationSourceTag(), 'native');

      let revokedFired = 0;
      let limitedFired = 0;
      nativeSb.locationService.configure({
        getGuardId: () => 42,
        onPermissionRevoked: () => { revokedFired += 1; },
        onPermissionLimited: () => { limitedFired += 1; },
        explainBackgroundPermission: async () => true,
      });

      // 1. Two-step permission flow declines BG -> falls back foreground-only + logs PERMISSION_LIMITED
      const pFlow = await nativeSb.locationService.runShiftClockInPermissionFlow(42);
      assert.strictEqual(pFlow.ok, true);
      assert.strictEqual(pFlow.limited, true);
      assert.strictEqual(limitedFired, 1);
      assert.ok(telemetryPosts.some((p) => p.body.events.some((e) => e.errorType === 'PERMISSION_LIMITED')));

      // 2. OEM Battery Onboarding check detects Xiaomi + logs BATTERY_OPTIMIZATION_STATE
      const bat = await nativeSb.locationService.inspectBatteryOptimizationState(42, { forceReport: true });
      assert.strictEqual(bat.ignoring, false);
      assert.strictEqual(bat.manufacturer, 'Xiaomi');
      const guide = nativeSb.locationService.getOemBatteryInstructions(bat.manufacturer);
      assert.strictEqual(guide.oemKey, 'xiaomi');
      assert.ok(guide.steps.some((s) => s.includes('Autostart')));
      assert.ok(telemetryPosts.some((p) => p.body.events.some((e) => e.errorType === 'BATTERY_OPTIMIZATION_STATE')));

      // 3. Start native shift tracking -> emits GPS fix -> persists source='native' into GuardTrackingDB & syncs to production URL
      await nativeSb.locationService.startShiftTracking({ guardId: 42, eventType: 'SHIFT_CLOCK_IN' });
      assert.strictEqual(typeof watcherCb, 'function');
      watcherCb({ latitude: -1.4912, longitude: 36.9554, accuracy: 8, speed: 0.4, bearing: 90, time: Date.now() }, null);
      await new Promise((r) => setTimeout(r, 40));

      assert.ok(batchPosts.some((b) => b.url === 'https://corpsec.store/api/locations/batch'));
      const savedMem = nativeSb.__guardTrackingDbInternals.getMemoryRecords();
      assert.strictEqual(savedMem.length, 1);
      assert.strictEqual(savedMem[0].source, 'native');
      assert.strictEqual(savedMem[0].eventType, 'SHIFT_CLOCK_IN');

      // 4. Mid-shift permission revocation -> alerts guard immediately + logs PERMISSION_REVOKED
      fgPermReturn = false;
      await nativeSb.locationService.checkMidShiftPermissions(42);
      assert.strictEqual(revokedFired, 1);
      assert.ok(telemetryPosts.some((p) => p.body.events.some((e) => e.errorType === 'PERMISSION_REVOKED')));

      // 5. Stop tracking on clock-out removes native watcher
      await nativeSb.locationService.stopShiftTracking();
      assert.deepStrictEqual(removeWatcherIds, ['watcher-1']);

      // --- PART B: Browser PWA fallback path ---
      let browserStarted = 0;
      let browserStopped = 0;
      const pwaSb = {
        console: { warn: () => {}, log: () => {}, error: console.error },
        navigator: { onLine: true, getBattery: async () => ({ level: 0.9 }) },
        document: { readyState: 'complete', getElementById: () => null },
        location: { protocol: 'https:' },
        Date, Math, Number, String, Array, Set, Object, Promise, Intl, Error,
        setTimeout, clearTimeout,
      };
      pwaSb.window = pwaSb;
      [natCfgCode, dbCode, locSvcCode].forEach((c) => vm.runInNewContext(c, pwaSb));
      assert.strictEqual(pwaSb.locationService.getTrackingMode(), 'pwa');
      assert.strictEqual(pwaSb.locationService.getLocationSourceTag(), 'pwa');
      pwaSb.locationService.configure({
        startBrowserTracking: () => { browserStarted += 1; },
        stopBrowserTracking: () => { browserStopped += 1; },
      });
      await pwaSb.locationService.startShiftTracking({ guardId: 42 });
      await pwaSb.locationService.stopShiftTracking();
      assert.strictEqual(browserStarted, 1);
      assert.strictEqual(browserStopped, 1);
    })().catch((e) => { console.error(e); process.exit(1); });
    """
    proc = subprocess.run(["node", "-e", script], capture_output=True, text=True)
    assert proc.returncode == 0, f"location-service test failed:\n{proc.stderr}"


def test_native_and_pwa_msgpack_roundtrip_completeness_and_silent_source(client, db):
    """Verify source='native'|'pwa' flows through msgpack -> GuardLocationLog -> /data-completeness -> 90m alert."""
    import base64
    import json
    import subprocess
    import tempfile
    import uuid
    from application.backend.app.models.attendance import Attendance
    from application.backend.app.models.notification import SystemNotification

    admin_hdrs = _admin_headers(client, db)
    guard_hdrs, guard = _guard_headers(client, db)
    site = db.query(Site).filter(Site.id == guard.primary_site_id).first() or db.query(Site).first()
    shift = db.query(Shift).filter(Shift.id == guard.shift_id).first() or db.query(Shift).first()
    assert site and shift

    # Isolate attendance row from 13 days ago for completeness check
    sdate = (now_eat() - timedelta(days=13)).date()
    t_in = datetime(sdate.year, sdate.month, sdate.day, 6, 0, 0)
    t_p1 = datetime(sdate.year, sdate.month, sdate.day, 6, 30, 0)
    t_p2 = datetime(sdate.year, sdate.month, sdate.day, 7, 0, 0)

    att = Attendance(
        guard_id=guard.id,
        site_id=site.id,
        shift_id=shift.id,
        shift_date=sdate,
        actual_clock_in=t_in,
        actual_clock_out=datetime(sdate.year, sdate.month, sdate.day, 18, 0, 0),
        status="PRESENT",
    )
    db.add(att)
    db.commit()
    db.refresh(att)

    pts = [
        {
            "id": 1,
            "clientUuid": str(uuid.uuid4()),
            "lat": -1.49124,
            "lng": 36.95540,
            "accuracy": 10,
            "capturedAt": f"{t_p1.isoformat()}+03:00",
            "offline_queued": True,
            "source": "native",
            "eventType": "SHIFT_CLOCK_IN",
        },
        {
            "id": 2,
            "clientUuid": str(uuid.uuid4()),
            "lat": -1.49174,
            "lng": 36.95590,
            "accuracy": 14,
            "capturedAt": f"{t_p2.isoformat()}+03:00",
            "offline_queued": True,
            "source": "pwa",
        },
    ]
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as tf:
        json.dump(pts, tf)
        pts_file = tf.name

    node_script = r"""
    const fs = require('fs');
    const vm = require('vm');
    const zlib = require('zlib');
    const pts = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
    const sb = { Uint8Array, ArrayBuffer, DataView, Math, Number, String, Array, Set, Object, Date, TextEncoder, parseInt, isFinite };
    sb.window = sb;
    vm.runInNewContext(fs.readFileSync('application/frontend/static/js/msgpack-trajectory.js', 'utf8'), sb);
    const work = sb.trajectoryCodec.compressTrajectoryWithStationary(pts, 10);
    const delta = sb.trajectoryCodec.deltaEncodeRecords(work);
    const mp = Buffer.from(sb.trajectoryCodec.encodeMsgPack(delta));
    process.stdout.write(zlib.gzipSync(mp).toString('base64'));
    """
    try:
        proc = subprocess.run(["node", "-e", node_script, pts_file], capture_output=True, text=True)
    finally:
        os.unlink(pts_file)
    assert proc.returncode == 0, proc.stderr

    r_batch = client.post(
        "/api/locations/batch",
        content=base64.b64decode(proc.stdout),
        headers={**guard_hdrs, "Content-Type": "application/msgpack", "Content-Encoding": "gzip"},
    )
    assert r_batch.status_code == 200, r_batch.text
    rec_srcs = [x["source"] for x in r_batch.json()["reconstructed"]]
    assert rec_srcs == ["native", "pwa"]

    comp_res = client.get(f"/api/v1/attendance/data-completeness?shift_date={sdate.isoformat()}", headers=admin_hdrs)
    assert comp_res.status_code == 200, comp_res.text
    row = next((r for r in comp_res.json() if r["attendance_id"] == att.id), None)
    assert row is not None
    assert row["native_pings"] == 1
    assert row["pwa_pings"] == 1
    assert row["tracking_source"] == "MIXED"
    assert row["last_ping_source"] == "pwa"

    # Active open shift with last ping source 'native' > 90m ago includes last ping source in NO_GPS_PING_90M alert
    db.query(Attendance).filter(Attendance.guard_id == guard.id, Attendance.actual_clock_out.is_(None)).update(
        {"actual_clock_out": now_eat()}, synchronize_session=False
    )
    open_att = Attendance(
        guard_id=guard.id,
        site_id=site.id,
        shift_id=shift.id,
        shift_date=today_eat(),
        actual_clock_in=now_eat() - timedelta(minutes=160),
        actual_clock_out=None,
        status="PRESENT",
    )
    db.add(open_att)
    db.commit()
    db.refresh(open_att)

    db.add(
        GuardLocationLog(
            guard_id=guard.id,
            attendance_id=open_att.id,
            site_id=site.id,
            latitude=-1.49124,
            longitude=36.95540,
            accuracy=10.0,
            geofence_status="WITHIN_SITE",
            audit_status="AUTO_OK",
            recorded_at=now_eat() - timedelta(minutes=105),
            synced_at=now_eat() - timedelta(minutes=105),
            offline_queued=False,
            source="native",
        )
    )
    db.commit()

    sil_res = client.get("/api/v1/attendance/monitoring/silent-guards?silence_minutes=90", headers=admin_hdrs)
    assert sil_res.status_code == 200
    sil_match = next((g for g in sil_res.json()["silent_guards"] if g["attendance_id"] == open_att.id), None)
    assert sil_match is not None
    assert sil_match["last_ping_source"] == "native"
    notif = (
        db.query(SystemNotification)
        .filter(
            SystemNotification.attendance_id == open_att.id,
            SystemNotification.notification_type == "NO_GPS_PING_90M",
        )
        .first()
    )
    assert notif is not None
    assert "last ping source: native" in notif.message


def test_pilot_summary_and_coverage_comparison_and_native_telemetry(client, db):
    """
    Phase 4 verification:
    - GET /api/v1/attendance/data-completeness returns below_target (<95%) and source counts
    - GET /api/v1/attendance/pilot-summary aggregates native vs PWA comparison, GAP_BACKFILL,
      average gap length, permission revocations, battery state, and device metadata
    - error-reporter.js + location-service.js attach deviceModel/manufacturer/androidSdk/androidRelease
      on native plugin/permission telemetry and schedule the daily pilot reminder opening #diagnostics
    """
    import json
    import subprocess
    from application.backend.app.models.attendance import Attendance

    admin_hdrs = _admin_headers(client, db)
    guard_hdrs, native_guard = _guard_headers(client, db)
    site = db.query(Site).filter(Site.id == native_guard.primary_site_id).first() or db.query(Site).first()
    shift = db.query(Shift).filter(Shift.id == native_guard.shift_id).first() or db.query(Shift).first()
    assert site and shift

    sdate = (now_eat() - timedelta(days=20)).date()

    # Second guard acting as PWA control cohort in the isolated test window
    pwa_guard = Guard(
        full_name="Pilot PWA Control Guard",
        employee_number="PLT-PWA-001",
        phone="+254700009901",
        national_id="39990001",
        primary_site_id=site.id,
        shift_id=shift.id,
        hire_date=sdate,
        status="ACTIVE",
    )
    db.add(pwa_guard)
    db.commit()
    db.refresh(pwa_guard)

    # Use an isolated past window (-20 days) with day shift 06:00-18:00 (24 expected 30-min slots)
    shift.start_time = "06:00"
    shift.end_time = "18:00"
    shift.duration_hours = 12.0
    shift.is_night_shift = False
    db.commit()
    att_native = Attendance(
        guard_id=native_guard.id,
        site_id=site.id,
        shift_id=shift.id,
        shift_date=sdate,
        actual_clock_in=datetime(sdate.year, sdate.month, sdate.day, 6, 0, 0),
        actual_clock_out=datetime(sdate.year, sdate.month, sdate.day, 18, 0, 0),
        status="PRESENT",
    )
    att_pwa = Attendance(
        guard_id=pwa_guard.id,
        site_id=site.id,
        shift_id=shift.id,
        shift_date=sdate,
        actual_clock_in=datetime(sdate.year, sdate.month, sdate.day, 6, 0, 0),
        actual_clock_out=datetime(sdate.year, sdate.month, sdate.day, 18, 0, 0),
        status="PRESENT",
    )
    db.add_all([att_native, att_pwa])
    db.commit()
    db.refresh(att_native)
    db.refresh(att_pwa)

    # Native guard receives all 24 slots (100% coverage)
    t0 = datetime(sdate.year, sdate.month, sdate.day, 6, 0, 0)
    for slot_idx in range(24):
        db.add(
            GuardLocationLog(
                guard_id=native_guard.id,
                attendance_id=att_native.id,
                site_id=site.id,
                latitude=-1.49124,
                longitude=36.95540,
                accuracy=12.0,
                geofence_status="WITHIN_SITE",
                audit_status="AUTO_OK",
                recorded_at=t0 + timedelta(minutes=30 * slot_idx),
                synced_at=t0 + timedelta(minutes=30 * slot_idx),
                offline_queued=False,
                source="native",
                quality_flag="VALID",
            )
        )

    # PWA control guard receives 2 valid pings (06:00 and 09:00 = 180-min gap) + 1 GAP_BACKFILL
    db.add(
        GuardLocationLog(
            guard_id=pwa_guard.id,
            attendance_id=att_pwa.id,
            site_id=site.id,
            latitude=-1.49124,
            longitude=36.95540,
            accuracy=20.0,
            geofence_status="WITHIN_SITE",
            audit_status="AUTO_OK",
            recorded_at=t0,
            synced_at=t0,
            offline_queued=False,
            source="pwa",
            quality_flag="VALID",
        )
    )
    db.add(
        GuardLocationLog(
            guard_id=pwa_guard.id,
            attendance_id=att_pwa.id,
            site_id=site.id,
            latitude=-1.49124,
            longitude=36.95540,
            accuracy=0.0,
            geofence_status="WITHIN_SITE",
            audit_status="AUTO_OK",
            recorded_at=t0 + timedelta(minutes=90),
            synced_at=t0 + timedelta(minutes=180),
            offline_queued=False,
            source="GAP_BACKFILL",
            quality_flag="VALID",
            audit_notes="Recovered gap segment (180 min)",
        )
    )
    db.add(
        GuardLocationLog(
            guard_id=pwa_guard.id,
            attendance_id=att_pwa.id,
            site_id=site.id,
            latitude=-1.49124,
            longitude=36.95540,
            accuracy=22.0,
            geofence_status="WITHIN_SITE",
            audit_status="AUTO_OK",
            recorded_at=t0 + timedelta(minutes=180),
            synced_at=t0 + timedelta(minutes=180),
            offline_queued=False,
            source="pwa",
            quality_flag="VALID",
        )
    )
    db.commit()

    # Post native telemetry events inside the same date window with Android device model & SDK
    tel_ts = f"{sdate.isoformat()}T09:15:00+03:00"
    tel_res = client.post(
        "/api/locations/client-errors",
        json={
            "events": [
                {
                    "errorType": "BATTERY_OPTIMIZATION_STATE",
                    "severity": "INFO",
                    "message": "Guard device battery optimization exempt",
                    "guardId": native_guard.id,
                    "context": {"ignoring": True, "stage": "shift_clock_in"},
                    "deviceInfo": {
                        "nativePlatform": True,
                        "manufacturer": "Xiaomi",
                        "deviceModel": "Redmi Note 13",
                        "androidSdk": 34,
                        "androidRelease": "14",
                    },
                    "occurredAt": tel_ts,
                },
                {
                    "errorType": "PERMISSION_REVOKED",
                    "severity": "ERROR",
                    "message": "Simulated test mid-shift revocation check",
                    "guardId": native_guard.id,
                    "context": {"stage": "mid_shift_watchdog"},
                    "deviceInfo": {
                        "nativePlatform": True,
                        "manufacturer": "Xiaomi",
                        "deviceModel": "Redmi Note 13",
                        "androidSdk": 34,
                        "androidRelease": "14",
                    },
                    "occurredAt": tel_ts,
                },
                {
                    "errorType": "native_plugin_error",
                    "severity": "ERROR",
                    "message": "Native geolocation watcher error: GPS provider timeout",
                    "guardId": native_guard.id,
                    "context": {"code": "TIMEOUT"},
                    "deviceInfo": {
                        "nativePlatform": True,
                        "manufacturer": "Xiaomi",
                        "deviceModel": "Redmi Note 13",
                        "androidSdk": 34,
                        "androidRelease": "14",
                    },
                    "occurredAt": tel_ts,
                },
            ]
        },
        headers=guard_hdrs,
    )
    assert tel_res.status_code == 200, tel_res.text

    # 1. Verify data-completeness below_target & breakdown
    comp_res = client.get(f"/api/v1/attendance/data-completeness?shift_date={sdate.isoformat()}", headers=admin_hdrs)
    assert comp_res.status_code == 200, comp_res.text
    comp_rows = comp_res.json()
    nat_comp = next((r for r in comp_rows if r["attendance_id"] == att_native.id), None)
    pwa_comp = next((r for r in comp_rows if r["attendance_id"] == att_pwa.id), None)
    assert nat_comp is not None and pwa_comp is not None
    assert nat_comp["tracking_source"] == "NATIVE"
    assert nat_comp["native_pings"] == 24
    assert nat_comp["completeness_pct"] == 100.0
    assert nat_comp["below_target"] is False
    assert pwa_comp["tracking_source"] == "PWA"
    assert pwa_comp["pwa_pings"] == 2
    assert pwa_comp["completeness_pct"] < 95.0
    assert pwa_comp["below_target"] is True

    # 2. Verify pilot-summary endpoint
    pilot_res = client.get(
        f"/api/v1/attendance/pilot-summary?start_date={sdate.isoformat()}&end_date={sdate.isoformat()}",
        headers=admin_hdrs,
    )
    assert pilot_res.status_code == 200, pilot_res.text
    pilot = pilot_res.json()
    assert pilot["target_pct"] == 95.0
    nat_sum = next((g for g in pilot["guards"] if g["guard_id"] == native_guard.id), None)
    pwa_sum = next((g for g in pilot["guards"] if g["guard_id"] == pwa_guard.id), None)
    assert nat_sum is not None and pwa_sum is not None

    assert nat_sum["tracking_mode"] == "NATIVE"
    assert nat_sum["coverage_pct"] == 100.0
    assert nat_sum["below_95_flag"] is False
    assert nat_sum["battery_optimization_exempt"] is True
    assert nat_sum["permission_revoked_count"] == 1
    assert nat_sum["native_plugin_error_count"] == 1
    assert "Redmi Note 13" in (nat_sum["device_model"] or "")
    assert nat_sum["android_release"] == "14"

    assert pwa_sum["tracking_mode"] == "PWA"
    assert pwa_sum["below_95_flag"] is True
    assert pwa_sum["gap_backfill_count"] == 1
    assert pwa_sum["avg_gap_length_minutes"] > 0

    cmp_block = pilot["comparison"]
    assert cmp_block["native"]["guard_count"] == 1
    assert cmp_block["native"]["mean_coverage_pct"] == 100.0
    assert cmp_block["pwa"]["guard_count"] == 1
    assert cmp_block["pwa"]["mean_coverage_pct"] < 95.0
    assert cmp_block["total_guards_below_95"] == 1
    assert cmp_block["recommendation"] == "PROCEED_FULL_ROLLOUT"

    # 3. Verify JS client telemetry + daily reminder hook in Node VM
    node_script = r"""
    const fs = require('fs');
    const vm = require('vm');
    (async () => {
      const store = {};
      const postedBatches = [];
      let scheduledCall = null;
      let watcherCb = null;
      const CompliancePlugin = {
        getPermissionStatus: async () => ({
          locationFine: true,
          locationBackground: false,
          androidSdk: 34,
          androidRelease: '14',
          manufacturer: 'Xiaomi',
          model: 'Redmi Note 13',
        }),
        scheduleDailyPilotReminder: async (opts) => {
          scheduledCall = opts;
          return { scheduled: true, hour: opts.hour, minute: opts.minute };
        },
      };
      const sandbox = {
        console, Date, Math, Number, String, Boolean, Array, Object, JSON, Promise, setTimeout, clearTimeout,
        navigator: { onLine: true, platform: 'Linux armv8l', language: 'en-US', userAgent: 'CapacitorWebView' },
        screen: { width: 393, height: 873 },
        location: { href: 'https://localhost/#portal' },
        localStorage: {
          getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
          setItem: (k, v) => { store[k] = String(v); },
          removeItem: (k) => { delete store[k]; },
        },
        sessionStorage: { getItem: () => null, setItem: () => {} },
        fetch: async (url, init) => {
          postedBatches.push({ url, body: JSON.parse(init.body) });
          return { ok: true, status: 200 };
        },
        Capacitor: {
          isNativePlatform: () => true,
          Plugins: {
            DeviceCompliance: CompliancePlugin,
            BackgroundGeolocation: { addWatcher: async (_o, cb) => { watcherCb = cb; return 'w-1'; }, removeWatcher: async () => {} },
          },
        },
      };
      sandbox.window = sandbox;
      sandbox.window.addEventListener = () => {};
      vm.runInNewContext(fs.readFileSync('application/frontend/static/js/error-reporter.js', 'utf8'), sandbox);
      vm.runInNewContext(fs.readFileSync('application/frontend/static/js/location-service.js', 'utf8'), sandbox);

      await sandbox.locationService.getPermissionStatus();
      await sandbox.locationService.startShiftTracking({ guardId: 42 });
      watcherCb(null, { code: 'TIMEOUT', message: 'No satellite lock' });
      const remRes = await sandbox.locationService.scheduleDailyPilotReminder({ hour: 10, minute: 0 });
      await new Promise((r) => setTimeout(r, 20));

      if (!remRes || !remRes.scheduled || !scheduledCall || scheduledCall.hour !== 10) {
        throw new Error('Daily pilot reminder did not invoke DeviceCompliance');
      }
      const errBatch = postedBatches.find((b) => b.body && b.body.events && b.body.events[0].errorType === 'native_plugin_error');
      if (!errBatch) throw new Error('native_plugin_error telemetry was not emitted');
      const dev = errBatch.body.events[0].deviceInfo;
      if (dev.deviceModel !== 'Redmi Note 13' || dev.manufacturer !== 'Xiaomi' || dev.androidRelease !== '14' || dev.androidSdk !== 34) {
        throw new Error('Missing native device info on error telemetry: ' + JSON.stringify(dev));
      }
      process.stdout.write(JSON.stringify({ ok: true, model: dev.deviceModel, androidRelease: dev.androidRelease }));
    })().catch((err) => { console.error(err); process.exit(1); });
    """
    proc = subprocess.run(["node", "-e", node_script], capture_output=True, text=True)
    assert proc.returncode == 0, proc.stdout + "\n" + proc.stderr
    out = json.loads(proc.stdout)
    assert out["ok"] is True
    assert out["model"] == "Redmi Note 13"
    assert out["androidRelease"] == "14"


def test_online_clock_in_reopens_closed_same_day_row_and_updates_ui_hooks(client, db):
    """
    Verify:
    1. Tapping online Clock-In (offline_queued=False with recorded_at supplied) when an earlier
       same-day Attendance row already has actual_clock_out set clears actual_clock_out instead of
       returning 200 OK with a still-closed row, so /guard-portal/dashboard reports is_clocked_in=True.
    2. Guard portal UI has no manual Sync Now bar while preserving background syncEngine hooks,
       and portal.js immediately updates clock-out button state + force-refreshes dashboard.
    """
    guard_hdrs, guard = _guard_headers(client, db)
    site = db.query(Site).filter(Site.id == guard.primary_site_id).first() or db.query(Site).first()
    shift = db.query(Shift).filter(Shift.id == guard.shift_id).first() or db.query(Shift).first()
    assert site and shift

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

    now_dt = now_eat()
    t_in = now_dt - timedelta(hours=3)
    t_out = now_dt - timedelta(hours=2)

    closed_today = Attendance(
        guard_id=guard.id,
        site_id=site.id,
        shift_id=shift.id,
        shift_date=now_dt.date(),
        actual_clock_in=t_in,
        actual_clock_out=t_out,
        regular_hours=1.0,
        overtime_hours=0.0,
        status="PRESENT",
        notes="Earlier clock out today",
    )
    db.add(closed_today)
    db.commit()

    # Live online clock-in (passes recorded_at, offline_queued=False)
    live_res = client.post(
        "/api/v1/attendance/clock-in",
        params={
            "shift_id": shift.id,
            "latitude": -1.2921,
            "longitude": 36.8219,
            "accuracy": 10,
            "recorded_at": f"{now_dt.isoformat()}+03:00",
            "offline_queued": False,
        },
        headers=guard_hdrs,
    )
    assert live_res.status_code == 200, live_res.text
    assert live_res.json()["actual_clock_out"] is None

    dash_res = client.get("/api/v1/guard-portal/dashboard", headers=guard_hdrs)
    assert dash_res.status_code == 200, dash_res.text
    assert dash_res.json()["today_shift"]["is_clocked_in"] is True

    portal_html = client.get("/portal").text
    portal_js = client.get("/static/js/portal.js").text
    assert 'id="btn-sync-now"' not in portal_html
    assert 'id="sync-status-summary"' not in portal_html
    assert 'id="dash-announcements-card"' not in portal_html
    assert "applyClockActionButtonState(true)" in portal_js
    assert "loadDashboard({ force: true })" in portal_js
    assert "dashboardFetchEpoch" in portal_js
