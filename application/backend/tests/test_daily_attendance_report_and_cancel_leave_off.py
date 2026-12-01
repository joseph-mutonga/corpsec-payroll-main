import io
import os
from datetime import date, datetime, timedelta
import openpyxl
from starlette.testclient import TestClient
from sqlalchemy.orm import Session

from application.backend.app.core.security import create_access_token, get_password_hash
from application.backend.app.core.timezone import now_eat, today_eat
from application.backend.app.models.attendance import Attendance
from application.backend.app.models.audit import AuditLog
from application.backend.app.models.guard import Guard
from application.backend.app.models.leave import LeaveRequest
from application.backend.app.models.off_day import GuardOffDaySchedule, OffDayRequest, RelieverAssignment
from application.backend.app.models.payroll import UnpaidLeaveDeduction
from application.backend.app.models.shift import Shift
from application.backend.app.models.site import Site
from application.backend.app.models.user import User, UserRole, UserStatus


def _role_user_and_headers(
    db: Session,
    email: str,
    role: UserRole,
    full_name: str,
    phone: str,
    guard_id: int | None = None,
) -> tuple[User, dict]:
    user = db.query(User).filter(User.email == email).first()
    if not user:
        user = User(
            email=email,
            password_hash=get_password_hash("TestPass123!"),
            full_name=full_name,
            role=role.value,
            phone=phone,
            guard_id=guard_id,
            status=UserStatus.ACTIVE.value,
        )
        db.add(user)
        db.commit()
        db.refresh(user)
    return user, {"Authorization": f"Bearer {create_access_token(str(user.id))}"}


def _seed_site_shift_and_guard(db: Session, tag: str, supervisor_id: int | None = None) -> tuple[Site, Shift, Guard, User, dict]:
    site = Site(
        site_name=f"DailyReport Site {tag}",
        location="Nairobi",
        client_name="Test Corp",
        basic_salary=20000.0,
        daily_rate=1500.0,
        latitude=-1.2921,
        longitude=36.8219,
        geofence_radius=200.0,
        supervisor_id=supervisor_id,
    )
    db.add(site)
    shift = db.query(Shift).first()
    if not shift:
        shift = Shift(name="Day Standard", shift_type="DAY", start_time="06:00", end_time="18:00")
        db.add(shift)
    db.flush()

    guard = Guard(
        employee_number=f"DR-{tag}",
        full_name=f"Guard {tag}",
        national_id=f"55{int.from_bytes(os.urandom(3), 'big') % 1000000:06d}",
        phone=f"0744{int.from_bytes(os.urandom(3), 'big') % 1000000:06d}",
        email=f"dr.{tag.lower()}@corpsec.co.ke",
        primary_site_id=site.id,
        shift_id=shift.id,
        supervisor_id=supervisor_id,
        hire_date=date(2026, 1, 1),
        basic_salary=20000.0,
        status="ACTIVE",
    )
    db.add(guard)
    db.commit()
    db.refresh(site)
    db.refresh(shift)
    db.refresh(guard)

    guard_user, guard_headers = _role_user_and_headers(
        db,
        f"portal.{tag.lower()}@corpsec.co.ke",
        UserRole.GUARD,
        guard.full_name,
        guard.phone,
        guard_id=guard.id,
    )
    return site, shift, guard, guard_user, guard_headers


def test_daily_all_guards_attendance_report_and_exports(client: TestClient, db: Session):
    admin_user, admin_headers = _role_user_and_headers(
        db, "admin.dailyrep@corpsec.co.ke", UserRole.ADMIN, "Admin Daily", "0711550011"
    )
    _, hr_headers = _role_user_and_headers(
        db, "hr.dailyrep@corpsec.co.ke", UserRole.HR, "HR Daily", "0711550022"
    )
    _, opmgr_headers = _role_user_and_headers(
        db, "opmgr.dailyrep@corpsec.co.ke", UserRole.OPERATIONAL_MANAGER, "Ops Daily", "0711550033"
    )

    tag = os.urandom(3).hex().upper()
    site, shift, g_present, _, _ = _seed_site_shift_and_guard(db, f"P{tag}")
    _, _, g_leave, _, _ = _seed_site_shift_and_guard(db, f"L{tag}")
    _, _, g_off, _, _ = _seed_site_shift_and_guard(db, f"O{tag}")
    _, _, g_absent, _, _ = _seed_site_shift_and_guard(db, f"A{tag}")

    target_d = today_eat() - timedelta(days=1)

    db.add(Attendance(
        guard_id=g_present.id,
        shift_id=shift.id,
        site_id=site.id,
        shift_date=target_d,
        actual_clock_in=datetime.combine(target_d, datetime.strptime("06:02", "%H:%M").time()),
        actual_clock_out=datetime.combine(target_d, datetime.strptime("18:05", "%H:%M").time()),
        regular_hours=12.0,
        overtime_hours=0.1,
        status="PRESENT",
        notes="GPS verified",
    ))
    db.add(LeaveRequest(
        guard_id=g_leave.id,
        leave_type="Annual",
        start_date=target_d,
        end_date=target_d + timedelta(days=1),
        duration_days=2,
        reason="Annual rest",
        status="APPROVED",
    ))
    db.add(GuardOffDaySchedule(
        guard_id=g_off.id,
        supervisor_id=admin_user.id,
        year=target_d.year,
        month=target_d.month,
        off_date=target_d,
        notes="Scheduled weekly off",
    ))
    db.commit()

    # Operational Manager forbidden from /reports/* analytics module
    assert client.get(f"/api/v1/reports/daily-attendance?report_date={target_d.isoformat()}", headers=opmgr_headers).status_code == 403

    # HR & Admin can generate full report
    res = client.get(f"/api/v1/reports/daily-attendance?report_date={target_d.isoformat()}", headers=hr_headers)
    assert res.status_code == 200, res.text
    payload = res.json()
    by_id = {it["guard_id"]: it for it in payload["items"]}

    assert by_id[g_present.id]["attendance_status"] == "PRESENT"
    assert by_id[g_present.id]["clock_in_eat"] == "06:02"
    assert by_id[g_leave.id]["attendance_status"] == "ON_LEAVE"
    assert by_id[g_off.id]["attendance_status"] == "OFF_DAY"
    assert by_id[g_absent.id]["attendance_status"] == "ABSENT"
    assert payload["summary"]["total_guards"] >= 4
    assert payload["summary"]["present_count"] >= 1
    assert payload["summary"]["on_leave_count"] >= 1
    assert payload["summary"]["off_day_count"] >= 1
    assert payload["summary"]["absent_or_pending_count"] >= 1

    # Status filter works
    res_leave = client.get(
        f"/api/v1/reports/daily-attendance?report_date={target_d.isoformat()}&status_filter=ON_LEAVE",
        headers=admin_headers,
    )
    assert res_leave.status_code == 200
    assert all(it["attendance_status"] == "ON_LEAVE" for it in res_leave.json()["items"])

    # Excel export returns valid .xlsx
    xls_res = client.get(
        f"/api/v1/reports/daily-attendance/export-excel?report_date={target_d.isoformat()}",
        headers=admin_headers,
    )
    assert xls_res.status_code == 200
    wb = openpyxl.load_workbook(io.BytesIO(xls_res.content))
    assert "Daily Attendance Report" in wb.sheetnames

    # CSV export returns CSV
    csv_res = client.get(
        f"/api/v1/reports/daily-attendance/export-csv?report_date={target_d.isoformat()}",
        headers=hr_headers,
    )
    assert csv_res.status_code == 200
    assert g_present.employee_number in csv_res.text


def test_cancel_approved_leave_and_off_days_restores_guard_clock_in(client: TestClient, db: Session):
    sup_user, sup_headers = _role_user_and_headers(
        db, "sup.cancel@corpsec.co.ke", UserRole.SUPERVISOR, "Sup Cancel", "0711660011"
    )
    _, other_sup_headers = _role_user_and_headers(
        db, "sup2.cancel@corpsec.co.ke", UserRole.SUPERVISOR, "Other Sup", "0711660012"
    )
    _, admin_headers = _role_user_and_headers(
        db, "admin.cancel@corpsec.co.ke", UserRole.ADMIN, "Admin Cancel", "0711660022"
    )
    _, opmgr_headers = _role_user_and_headers(
        db, "opmgr.cancel@corpsec.co.ke", UserRole.OPERATIONAL_MANAGER, "Ops Cancel", "0711660033"
    )

    tag = os.urandom(3).hex().upper()
    site, shift, guard_a, _, g_a_headers = _seed_site_shift_and_guard(db, f"LV{tag}", supervisor_id=sup_user.id)
    _, _, guard_b, _, g_b_headers = _seed_site_shift_and_guard(db, f"OD{tag}", supervisor_id=sup_user.id)
    _, _, reliever, _, _ = _seed_site_shift_and_guard(db, f"RL{tag}", supervisor_id=sup_user.id)

    today = today_eat()

    # 1. Approved Unpaid Leave blocks clock-in & dashboard until cancelled
    lv = LeaveRequest(
        guard_id=guard_a.id,
        leave_type="Unpaid Leave",
        start_date=today,
        end_date=today + timedelta(days=2),
        duration_days=3,
        reason="Personal emergency",
        status="PENDING",
    )
    db.add(lv)
    db.commit()
    db.refresh(lv)

    app_res = client.patch(f"/api/v1/leave/{lv.id}/status", json={"status": "APPROVED"}, headers=admin_headers)
    assert app_res.status_code == 200
    assert app_res.json()["status"] == "APPROVED"

    # Guard portal shows ON APPROVED LEAVE and clock-in is blocked
    dash_lv = client.get("/api/v1/guard-portal/dashboard", headers=g_a_headers)
    assert dash_lv.status_code == 200
    assert dash_lv.json()["is_on_leave_today"] is True

    blk_res = client.post(
        f"/api/v1/attendance/clock-in?shift_id={shift.id}&latitude={site.latitude}&longitude={site.longitude}&accuracy=10",
        headers=g_a_headers,
    )
    assert blk_res.status_code == 400
    assert "approved" in blk_res.json()["detail"].lower()

    # Unassigned supervisor and Guard cannot cancel
    assert client.post(f"/api/v1/leave/{lv.id}/cancel", json={"reason": "No auth"}, headers=other_sup_headers).status_code == 403
    assert client.post(f"/api/v1/leave/{lv.id}/cancel", json={"reason": "Self"}, headers=g_a_headers).status_code == 403

    # Assigned Supervisor / OpMgr / Admin cancels approved leave
    cancel_res = client.post(
        f"/api/v1/leave/{lv.id}/cancel",
        json={"reason": "Guard recalled to cover site"},
        headers=opmgr_headers,
    )
    assert cancel_res.status_code == 200, cancel_res.text
    assert cancel_res.json()["status"] == "CANCELLED"

    # Linked unpaid deduction dismissed automatically
    db.expire_all()
    ded = db.query(UnpaidLeaveDeduction).filter(UnpaidLeaveDeduction.leave_request_id == lv.id).first()
    assert ded is not None and ded.status == "DISMISSED"

    # Guard dashboard and clock-in now succeed cleanly
    dash_after = client.get("/api/v1/guard-portal/dashboard", headers=g_a_headers)
    assert dash_after.status_code == 200
    assert dash_after.json()["is_on_leave_today"] is False

    ok_in = client.post(
        f"/api/v1/attendance/clock-in?shift_id={shift.id}&latitude={site.latitude}&longitude={site.longitude}&accuracy=10",
        headers=g_a_headers,
    )
    assert ok_in.status_code == 200, ok_in.text
    assert ok_in.json()["guard_id"] == guard_a.id

    # 2. Approved OffDayRequest + GuardOffDaySchedule block guard_b clock-in until cancelled
    off_req = OffDayRequest(
        guard_id=guard_b.id,
        start_date=today,
        end_date=today,
        days_count=1,
        status="APPROVED",
    )
    db.add(off_req)
    db.flush()
    db.add(RelieverAssignment(
        off_day_request_id=off_req.id,
        reliever_guard_id=reliever.id,
        covering_for_guard_id=guard_b.id,
        site_id=site.id,
        shift_id=shift.id,
        shift_date=today,
    ))
    sched = GuardOffDaySchedule(
        guard_id=guard_b.id,
        supervisor_id=sup_user.id,
        year=today.year,
        month=today.month,
        off_date=today,
        notes="Scheduled rest",
    )
    db.add(sched)
    db.commit()
    db.refresh(off_req)
    db.refresh(sched)

    assert client.get("/api/v1/guard-portal/dashboard", headers=g_b_headers).json()["is_today_off"] is True
    assert client.post(
        f"/api/v1/attendance/clock-in?shift_id={shift.id}&latitude={site.latitude}&longitude={site.longitude}&accuracy=10",
        headers=g_b_headers,
    ).status_code == 400

    # Cancel OffDayRequest (also removes RelieverAssignment)
    c_off_req = client.post(f"/api/v1/off-days/requests/{off_req.id}/cancel", json={"reason": "Need coverage"}, headers=sup_headers)
    assert c_off_req.status_code == 200
    assert c_off_req.json()["status"] == "CANCELLED"
    assert db.query(RelieverAssignment).filter(RelieverAssignment.off_day_request_id == off_req.id).count() == 0

    # Still blocked by GuardOffDaySchedule until scheduled date is cancelled too
    assert client.post(
        f"/api/v1/attendance/clock-in?shift_id={shift.id}&latitude={site.latitude}&longitude={site.longitude}&accuracy=10",
        headers=g_b_headers,
    ).status_code == 400

    sched_list = client.get(f"/api/v1/off-days/schedules?guard_id={guard_b.id}", headers=sup_headers)
    assert sched_list.status_code == 200
    assert any(s["id"] == sched.id for s in sched_list.json())

    c_sched = client.post(f"/api/v1/off-days/schedules/{sched.id}/cancel", json={"reason": "Emergency recall"}, headers=sup_headers)
    assert c_sched.status_code == 200

    assert client.get("/api/v1/guard-portal/dashboard", headers=g_b_headers).json()["is_today_off"] is False
    ok_b_in = client.post(
        f"/api/v1/attendance/clock-in?shift_id={shift.id}&latitude={site.latitude}&longitude={site.longitude}&accuracy=10",
        headers=g_b_headers,
    )
    assert ok_b_in.status_code == 200, ok_b_in.text
    assert db.query(AuditLog).filter(AuditLog.action.in_(["CANCEL_APPROVED_LEAVE", "CANCEL_OFF_DAY_REQUEST", "CANCEL_SCHEDULED_OFF_DAY"])).count() >= 3


def test_daily_report_and_cancel_leave_frontend_elements(client: TestClient):
    html = client.get("/").text
    assert 'id="daily-attendance-report-card"' in html
    assert 'id="daily-att-report-date"' in html
    assert 'id="daily-att-report-table-body"' in html
    assert 'id="leave-filter-cancelled"' in html
    assert 'id="offdays-cancel-management-card"' in html
    assert 'id="admin-offday-requests-tbody"' in html
    assert 'id="admin-offday-schedules-tbody"' in html

    js = client.get("/static/js/app.js").text
    assert "loadDailyAttendanceReport" in js
    assert "downloadDailyAttendanceExcel" in js
    assert "downloadDailyAttendanceCsv" in js
    assert "cancelApprovedLeave" in js
    assert "renderGuardLeaveHistoryRows(leaveRecords, g.full_name)" in js
    assert "loadAdminOffDaysManagement" in js
    assert "cancelOffDayRequestRecord" in js
    assert "cancelScheduledOffDayRecord" in js

    pjs = client.get("/static/js/portal.js").text
    assert "is_on_leave_today" in pjs
    assert "Cancel Leave to Clock In" in pjs
