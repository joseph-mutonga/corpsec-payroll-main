from datetime import datetime, timedelta
from sqlalchemy.orm import Session

from application.backend.app.core.security import create_access_token, get_password_hash
from application.backend.app.core.timezone import now_eat, today_eat
from application.backend.app.models.attendance import Attendance
from application.backend.app.models.audit import AuditLog
from application.backend.app.models.guard import Guard
from application.backend.app.models.guard_welfare import GuardWelfareCase
from application.backend.app.models.notification import SystemNotification
from application.backend.app.models.shift import Shift
from application.backend.app.models.site import Site
from application.backend.app.models.user import User, UserRole, UserStatus


def _ensure_user(db: Session, email: str, role: str, phone: str, guard_id=None) -> dict:
    u = db.query(User).filter(User.email == email).first()
    if not u:
        u = User(
            email=email,
            phone=phone,
            full_name=f"{role} User",
            password_hash=get_password_hash("Pass123!"),
            role=role,
            status=UserStatus.ACTIVE.value,
            guard_id=guard_id,
        )
        db.add(u)
        db.commit()
        db.refresh(u)
    else:
        u.role = role
        u.status = UserStatus.ACTIVE.value
        u.guard_id = guard_id
        db.commit()
        db.refresh(u)
    tok = create_access_token(subject=u.id, role=u.role)
    return {"user": u, "headers": {"Authorization": f"Bearer {tok}"}}


def test_habitual_lateness_detection_auto_admin_report_and_rbac(client, db: Session):
    admin = _ensure_user(db, "hl_admin@corpsec.co.ke", UserRole.ADMIN.value, "+254799100001")
    hr = _ensure_user(db, "hl_hr@corpsec.co.ke", UserRole.HR.value, "+254799100002")
    opmgr = _ensure_user(db, "hl_opmgr@corpsec.co.ke", UserRole.OPERATIONAL_MANAGER.value, "+254799100003")
    sup = _ensure_user(db, "hl_sup@corpsec.co.ke", UserRole.SUPERVISOR.value, "+254799100004")
    staff = _ensure_user(db, "hl_staff@corpsec.co.ke", UserRole.STAFF.value, "+254799100005")

    site = db.query(Site).filter(Site.site_name == "HL Test Site").first()
    if not site:
        site = Site(
            site_name="HL Test Site",
            location="Nairobi",
            client_name="HL Corp",
            supervisor_id=sup["user"].id,
        )
        db.add(site)
        db.commit()
        db.refresh(site)

    day_shift = db.query(Shift).filter(Shift.name == "HL Day 06-18").first()
    if not day_shift:
        day_shift = Shift(
            name="HL Day 06-18",
            shift_type="DAY",
            start_time="06:00",
            end_time="18:00",
            is_night_shift=False,
        )
        db.add(day_shift)
        db.commit()
        db.refresh(day_shift)

    today = today_eat()
    # Guard A: Chronic latecomer (3 days clocking in ~1 hour late at 07:05 vs 06:00 start)
    g_late = db.query(Guard).filter(Guard.employee_number == "HL-001").first()
    if not g_late:
        g_late = Guard(
            employee_number="HL-001",
            full_name="Mary Chronic Late",
            phone="+254799200001",
            national_id="39910001",
            hire_date=today,
            primary_site_id=site.id,
            shift_id=day_shift.id,
            supervisor_id=sup["user"].id,
            status="ACTIVE",
        )
        db.add(g_late)
        db.commit()
        db.refresh(g_late)

    # Guard B: Watchlist guard (only 1 late day in window, plus 2 on-time days)
    g_watch = db.query(Guard).filter(Guard.employee_number == "HL-002").first()
    if not g_watch:
        g_watch = Guard(
            employee_number="HL-002",
            full_name="John Watchlist",
            phone="+254799200002",
            national_id="39910002",
            hire_date=today,
            primary_site_id=site.id,
            shift_id=day_shift.id,
            supervisor_id=sup["user"].id,
            status="ACTIVE",
        )
        db.add(g_watch)
        db.commit()
        db.refresh(g_watch)

    guard_user = _ensure_user(db, "hl_guard@corpsec.co.ke", UserRole.GUARD.value, "+254799100006", guard_id=g_late.id)
    for d_off in (5, 4, 3):
        s_date = today - timedelta(days=d_off)
        if not db.query(Attendance).filter(Attendance.guard_id == g_late.id, Attendance.shift_date == s_date).first():
            c_in = datetime.combine(s_date, datetime.strptime("07:05", "%H:%M").time())
            c_out = datetime.combine(s_date, datetime.strptime("18:00", "%H:%M").time())
            db.add(Attendance(
                guard_id=g_late.id,
                shift_id=day_shift.id,
                site_id=site.id,
                shift_date=s_date,
                actual_clock_in=c_in,
                actual_clock_out=c_out,
                regular_hours=10.92,
                overtime_hours=0.0,
                status="PRESENT",
            ))

    # Guard B: 1 day late by 45 min, 2 days on time at 05:55
    for idx, hm in enumerate(("06:45", "05:55", "05:58"), start=1):
        s_date = today - timedelta(days=idx + 1)
        if not db.query(Attendance).filter(Attendance.guard_id == g_watch.id, Attendance.shift_date == s_date).first():
            c_in = datetime.combine(s_date, datetime.strptime(hm, "%H:%M").time())
            c_out = datetime.combine(s_date, datetime.strptime("18:00", "%H:%M").time())
            db.add(Attendance(
                guard_id=g_watch.id,
                shift_id=day_shift.id,
                site_id=site.id,
                shift_date=s_date,
                actual_clock_in=c_in,
                actual_clock_out=c_out,
                regular_hours=12.0,
                overtime_hours=0.0,
                status="PRESENT",
            ))
    db.commit()

    # 1. Operational Manager, HR, and System Admin can all access & see chronic offender
    for allowed_headers in (opmgr["headers"], hr["headers"], admin["headers"]):
        res = client.get("/api/v1/operations/habitual-lateness?min_late_minutes=60&min_late_days=3", headers=allowed_headers)
        assert res.status_code == 200, res.text
        data = res.json()
        offender_ids = [o["guard_id"] for o in data["offenders"]]
        assert g_late.id in offender_ids
        assert g_watch.id not in offender_ids
        mary = next(o for o in data["offenders"] if o["guard_id"] == g_late.id)
        assert mary["late_days_count"] == 3
        assert mary["avg_late_minutes"] == 65
        assert mary["reported_to_admin"] is True

    # 2. Supervisor, Staff, and Guard are strictly blocked (403)
    for blocked in (sup["headers"], staff["headers"], guard_user["headers"]):
        r_get = client.get("/api/v1/operations/habitual-lateness", headers=blocked)
        assert r_get.status_code == 403
        r_set = client.post("/api/v1/operations/habitual-lateness/settings", json={"min_late_minutes": 30, "min_late_days": 3, "lookback_days": 30}, headers=blocked)
        assert r_set.status_code == 403
        r_rep = client.post(f"/api/v1/operations/habitual-lateness/{g_late.id}/report-admin", json={}, headers=blocked)
        assert r_rep.status_code == 403

    # 3. Auto-created SystemNotification is visible to System Admin, HR, OpMgr, but NOT Supervisor
    notif_admin = client.get("/api/v1/attendance/notifications", headers=admin["headers"])
    assert notif_admin.status_code == 200
    assert any(n["notification_type"] == "HABITUAL_LATENESS" and n["guard_id"] == g_late.id for n in notif_admin.json())

    notif_sup = client.get("/api/v1/attendance/notifications", headers=sup["headers"])
    assert notif_sup.status_code == 200
    assert not any(n["notification_type"] == "HABITUAL_LATENESS" for n in notif_sup.json())

    # 4. Operational Manager manually sends formal escalation + disciplinary warning to System Admin
    esc_res = client.post(
        f"/api/v1/operations/habitual-lateness/{g_late.id}/report-admin",
        json={"escalation_note": "Confirmed 3 days 1hr late; escalating to Admin.", "create_disciplinary_case": True},
        headers=opmgr["headers"],
    )
    assert esc_res.status_code == 200, esc_res.text
    assert db.query(GuardWelfareCase).filter(GuardWelfareCase.guard_id == g_late.id, GuardWelfareCase.category == "DISCIPLINARY").count() >= 1
    assert db.query(AuditLog).filter(AuditLog.action == "HABITUAL_LATENESS_REPORTED_TO_ADMIN", AuditLog.target_id == str(g_late.id)).count() >= 1

    # 5. Update rule settings cleanly
    upd = client.post(
        "/api/v1/operations/habitual-lateness/settings",
        json={"min_late_minutes": 45, "min_late_days": 3, "lookback_days": 30},
        headers=opmgr["headers"],
    )
    assert upd.status_code == 200, upd.text
    assert upd.json()["saved_settings"]["min_late_minutes"] == 45

    # 6. Watchlist check under >=30 min rule picks up John Watchlist (1 day of +45m)
    watch_res = client.get("/api/v1/operations/habitual-lateness?min_late_minutes=30&min_late_days=3", headers=hr["headers"])
    assert watch_res.status_code == 200
    assert any(w["guard_id"] == g_watch.id and w["late_days_count"] == 1 for w in watch_res.json()["watchlist"])

    # 7. Real-time clock-in tags LATE and triggers evaluation on clock-in
    cur_eat = now_eat()
    ci_date = today if datetime.combine(today, datetime.strptime("07:10", "%H:%M").time()) <= cur_eat else (today - timedelta(days=1))
    clock_dt = datetime.combine(ci_date, datetime.strptime("07:10", "%H:%M").time())
    ci_res = client.post(
        f"/api/v1/attendance/clock-in?recorded_at={clock_dt.isoformat()}",
        headers=guard_user["headers"],
    )
    assert ci_res.status_code == 200, ci_res.text
    assert ci_res.json()["status"] == "LATE"

    # 8. Frontend UI wiring checks
    html = client.get("/").text
    assert 'id="nav-item-habitual-lateness"' in html
    assert 'id="panel-habitual-lateness"' in html
    js = client.get("/static/js/app.js").text
    assert "loadHabitualLatenessPanel" in js
    assert "submitEscalateLatecomerToAdmin" in js
