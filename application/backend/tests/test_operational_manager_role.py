import os
import io
from datetime import date, timedelta
import pytest

from application.backend.app.core.database import SessionLocal
from application.backend.app.core.security import get_password_hash
from application.backend.app.models.user import User, UserRole, UserStatus
from application.backend.app.models.guard import Guard
from application.backend.app.models.site import Site
from application.backend.app.models.shift import Shift
from application.backend.app.models.leave import LeaveRequest
from application.backend.app.models.payroll import PayrollPeriod, PayrollRecord
from application.backend.app.models.audit import AuditLog
from application.backend.app.models.email_otp import EmailOTP
from application.backend.app.models.user_session import UserSession


@pytest.fixture(autouse=True)
def _cleanup_user_sessions():
    yield
    with SessionLocal() as db:
        db.query(UserSession).update({"is_active": False})
        db.commit()


def _login_user(client, email: str, password: str, portal: str = "management"):
    resp = client.post(
        "/api/v1/auth/login/management",
        json={"email": email, "password": password, "portal": portal},
    )
    assert resp.status_code == 200, f"Login failed for {email}: {resp.text}"
    data = resp.json()
    if data.get("access_token"):
        return data
    assert data.get("otp_required") is True
    with SessionLocal() as db:
        otp = (
            db.query(EmailOTP)
            .filter(EmailOTP.email.ilike(email.strip()), EmailOTP.is_used.is_(False))
            .order_by(EmailOTP.id.desc())
            .first()
        )
        code = otp.otp_code if otp else "123456"
    v_resp = client.post(
        "/api/v1/auth/verify-otp",
        json={"email": email, "otp_code": code},
    )
    assert v_resp.status_code == 200, f"OTP failed for {email}: {v_resp.text}"
    return v_resp.json()


def _admin_headers(client):
    data = _login_user(
        client,
        "admin@corpsec.co.ke",
        os.getenv("ADMIN_INITIAL_PASSWORD", "TestAdminSecretPass123!"),
    )
    return {"Authorization": f"Bearer {data['access_token']}"}


def _seed_operational_world(client, admin_headers):
    """Create HR, Operational Manager, Supervisor, 2 Sites, Shift, 2 Guards, PayrollRecord, LeaveRequest."""
    hr_resp = client.post(
        "/api/v1/staff",
        json={
            "email": "hr.ops@corpsec.co.ke",
            "full_name": "HR Test",
            "phone": "0790111222",
            "role": "HR",
            "password": "Password123!",
        },
        headers=admin_headers,
    )
    assert hr_resp.status_code == 201, hr_resp.text

    sup_resp = client.post(
        "/api/v1/staff",
        json={
            "email": "sup.ops@corpsec.co.ke",
            "full_name": "Supervisor Alpha",
            "phone": "0790222333",
            "role": "SUPERVISOR",
            "password": "Password123!",
        },
        headers=admin_headers,
    )
    assert sup_resp.status_code == 201, sup_resp.text
    sup_id = sup_resp.json()["id"]

    opmgr_resp = client.post(
        "/api/v1/staff",
        json={
            "email": "opmgr@corpsec.co.ke",
            "full_name": "David Operational Commander",
            "phone": "0790333444",
            "role": "OPERATIONAL_MANAGER",
            "password": "Password123!",
        },
        headers=admin_headers,
    )
    assert opmgr_resp.status_code == 201, opmgr_resp.text
    opmgr_data = opmgr_resp.json()
    assert opmgr_data["role"] == "OPERATIONAL_MANAGER"

    # Sites (site A assigned to sup_id, site B unassigned supervisor)
    site_a = client.post(
        "/api/v1/sites",
        json={
            "site_name": "Mogo HQ Site",
            "location": "Upper Hill",
            "client_name": "Mogo Ltd",
            "supervisor_id": sup_id,
            "basic_salary": 22000.0,
            "daily_rate": 1600.0,
        },
        headers=admin_headers,
    )
    assert site_a.status_code == 201, site_a.text
    site_b = client.post(
        "/api/v1/sites",
        json={
            "site_name": "Equity Plaza Site",
            "location": "CBD Nairobi",
            "client_name": "Equity Bank",
            "basic_salary": 24000.0,
            "daily_rate": 1800.0,
        },
        headers=admin_headers,
    )
    assert site_b.status_code == 201, site_b.text

    shift_res = client.post(
        "/api/v1/shifts",
        json={
            "name": "Day Alpha Shift",
            "shift_type": "DAY",
            "start_time": "06:00",
            "end_time": "18:00",
            "is_night_shift": False,
        },
        headers=admin_headers,
    )
    assert shift_res.status_code == 201, shift_res.text

    # Guards across Site A and Site B with sensitive salary, banking, statutory fields
    g1 = client.post(
        "/api/v1/guards",
        json={
            "employee_number": "OPG-001",
            "full_name": "Guard Assigned One",
            "national_id": "31000001",
            "phone": "0711000001",
            "email": "guard.one@corpsec.co.ke",
            "site_id": site_a.json()["id"],
            "shift_id": shift_res.json()["id"],
            "supervisor_id": sup_id,
            "hire_date": date.today().isoformat(),
            "basic_salary": 25500.0,
            "payment_method": "Bank Transfer",
            "bank_name": "KCB Bank",
            "bank_account": "1199887766",
            "kra_pin": "A009988776Z",
            "nssf_number": "NSSF-998877",
            "shif_number": "SHIF-998877",
        },
        headers=admin_headers,
    )
    assert g1.status_code == 201, g1.text

    g2 = client.post(
        "/api/v1/guards",
        json={
            "employee_number": "OPG-002",
            "full_name": "Guard SiteB Unassigned",
            "national_id": "31000002",
            "phone": "0711000002",
            "email": "guard.two@corpsec.co.ke",
            "site_id": site_b.json()["id"],
            "shift_id": None,
            "hire_date": date.today().isoformat(),
            "basic_salary": 27000.0,
            "payment_method": "M-Pesa",
            "mpesa_number": "0711000002",
            "kra_pin": "A001122334K",
        },
        headers=admin_headers,
    )
    assert g2.status_code == 201, g2.text

    # Seed a payroll period + record + pending leave directly in DB for isolation & dashboard testing
    with SessionLocal() as db:
        period = PayrollPeriod(
            period_name="Nov 2026 Test",
            year=2026,
            month=11,
            start_date=date(2026, 11, 1),
            end_date=date(2026, 11, 30),
            status="CALCULATED",
        )
        db.add(period)
        db.flush()
        rec = PayrollRecord(
            payroll_period_id=period.id,
            guard_id=g1.json()["id"],
            site_id=site_a.json()["id"],
            days_worked=26,
            basic_pay=25500.0,
            gross_pay=25500.0,
            nssf_deduction=1080.0,
            shif_deduction=701.25,
            housing_levy_deduction=382.5,
            paye_deduction=500.0,
            net_pay=22836.25,
        )
        db.add(rec)
        lv = LeaveRequest(
            guard_id=g2.json()["id"],
            leave_type="ANNUAL",
            start_date=date.today(),
            end_date=date.today() + timedelta(days=2),
            duration_days=3,
            reason="Family travel",
            status="PENDING",
        )
        db.add(lv)
        db.commit()
        period_id = period.id
        rec_id = rec.id
        leave_id = lv.id

    opmgr_login = _login_user(client, "opmgr@corpsec.co.ke", "Password123!")
    sup_login = _login_user(client, "sup.ops@corpsec.co.ke", "Password123!")
    hr_login = _login_user(client, "hr.ops@corpsec.co.ke", "Password123!")
    return {
        "opmgr_headers": {"Authorization": f"Bearer {opmgr_login['access_token']}"},
        "opmgr_login": opmgr_login,
        "sup_headers": {"Authorization": f"Bearer {sup_login['access_token']}"},
        "hr_headers": {"Authorization": f"Bearer {hr_login['access_token']}"},
        "sup_id": sup_id,
        "site_a": site_a.json(),
        "site_b": site_b.json(),
        "shift": shift_res.json(),
        "guard1": g1.json(),
        "guard2": g2.json(),
        "period_id": period_id,
        "rec_id": rec_id,
        "leave_id": leave_id,
    }


def test_operational_manager_auth_and_user_management_restriction(client):
    admin_headers = _admin_headers(client)
    ctx = _seed_operational_world(client, admin_headers)
    opmgr_headers = ctx["opmgr_headers"]

    assert ctx["opmgr_login"]["role"] == "OPERATIONAL_MANAGER"
    me_res = client.get("/api/v1/auth/me", headers=opmgr_headers)
    assert me_res.status_code == 200
    assert me_res.json()["role"] == "OPERATIONAL_MANAGER"

    # Cannot access System Admin user provisioning or escalate privileges
    assert client.get("/api/v1/staff", headers=opmgr_headers).status_code == 403
    assert client.post(
        "/api/v1/staff",
        json={
            "email": "rogue@corpsec.co.ke",
            "full_name": "Rogue Admin",
            "phone": "0799888777",
            "role": "ADMIN",
            "password": "Password123!",
        },
        headers=opmgr_headers,
    ).status_code == 403
    assert client.patch("/api/v1/staff/1/status", json={"status": "SUSPENDED"}, headers=opmgr_headers).status_code == 403
    assert client.post(
        "/api/v1/supervisors",
        json={"full_name": "Rogue Sup", "email": "rsup@corpsec.co.ke", "phone": "0799777666"},
        headers=opmgr_headers,
    ).status_code == 403
    assert client.get("/api/v1/settings", headers=opmgr_headers).status_code == 403
    assert client.get("/api/v1/audit-logs", headers=opmgr_headers).status_code == 403
    assert client.get("/api/v1/anonymous-reporting/messages", headers=opmgr_headers).status_code == 403
    assert client.get("/api/v1/admin/ai-insights/telemetry", headers=opmgr_headers).status_code == 403


def test_strict_financial_isolation_all_endpoints_forbidden(client):
    admin_headers = _admin_headers(client)
    ctx = _seed_operational_world(client, admin_headers)
    opmgr_headers = ctx["opmgr_headers"]
    g1_id = ctx["guard1"]["id"]
    p_id = ctx["period_id"]
    rec_id = ctx["rec_id"]

    forbidden_gets = [
        "/api/v1/payroll/periods",
        f"/api/v1/payroll/{p_id}/records",
        f"/api/v1/payroll/guard/{g1_id}/records",
        f"/api/v1/payroll/records/guard/{g1_id}",
        f"/api/v1/payroll/{p_id}/errors",
        f"/api/v1/payroll/{p_id}/export-statutory-template",
        f"/api/v1/payslips/preview/{rec_id}",
        f"/api/v1/payslips/{rec_id}/pdf",
        f"/api/v1/payslips/bulk-zip/{p_id}",
        f"/api/v1/payments/reconciliation/{p_id}",
        f"/api/v1/payments/bank/{p_id}",
        f"/api/v1/payments/mpesa/{p_id}",
        "/api/v1/salary-advances",
        "/api/v1/expenses",
        "/api/v1/expenses/summary",
        "/api/v1/invoices",
        "/api/v1/invoices/companies",
        "/api/v1/invoices/1/pdf",
        "/api/v1/clients",
        "/api/v1/clients/contracts",
        "/api/v1/clients/contracts/1/document",
        "/api/v1/statutory-rates",
        "/api/v1/statutory-rates/history",
        "/api/v1/reports/analytics",
        f"/api/v1/reports/nssf/{p_id}",
        f"/api/v1/reports/shif/{p_id}",
        f"/api/v1/reports/housing-levy/{p_id}",
        f"/api/v1/reports/p9/{g1_id}/2026",
        f"/api/v1/reports/statutory-payroll/{p_id}/export-excel",
        "/api/v1/archive",
        "/api/v1/unpaid-leave-deductions",
        "/api/v1/assets",
        "/api/v1/assets/summary/kpis",
        "/api/v1/assets/damage-deductions",
        "/api/v1/company/analytics",
        "/api/v1/chart-analytics/dashboard?year=2026",
        "/api/v1/chart-analytics/monthly-trends?year=2026",
        "/api/v1/chart-analytics/site-distribution",
        "/api/v1/documents",
    ]
    for path in forbidden_gets:
        r = client.get(path, headers=opmgr_headers)
        assert r.status_code == 403, f"Expected 403 on GET {path}, got {r.status_code}: {r.text}"

    forbidden_posts = [
        ("/api/v1/payroll/periods", {"period_name": "Dec 2026", "year": 2026, "month": 12, "start_date": "2026-12-01", "end_date": "2026-12-31"}),
        (f"/api/v1/payroll/{p_id}/calculate", {}),
        (f"/api/v1/payroll/{p_id}/confirm", {}),
        ("/api/v1/payslips/bulk-generate", {"period_id": p_id}),
        ("/api/v1/salary-advances", {"advance_type": "GUARD", "guard_id": g1_id, "amount": 2000}),
        ("/api/v1/expenses", {"category": "PETTY_CASH", "description": "Test", "amount": 500}),
        ("/api/v1/invoices/generate", {"site_id": ctx["site_a"]["id"], "billing_period": "Nov 2026", "issue_date": "2026-11-30", "due_date": "2026-12-14"}),
        (f"/api/v1/sites/{ctx['site_a']['id']}/bulk-salary-change", {"adjustment_value": 500, "effective_date": "2026-12-01", "reason": "Test"}),
        ("/api/v1/overtime/1/approve", {}),
    ]
    for path, body in forbidden_posts:
        r = client.post(path, json=body, headers=opmgr_headers)
        assert r.status_code == 403, f"Expected 403 on POST {path}, got {r.status_code}: {r.text}"


def test_global_guard_management_and_field_level_scrubbing(client):
    admin_headers = _admin_headers(client)
    ctx = _seed_operational_world(client, admin_headers)
    opmgr_headers = ctx["opmgr_headers"]
    sup_headers = ctx["sup_headers"]

    # Supervisor sees ONLY Guard 1 (Site A), whereas Operational Manager sees ALL guards (Guard 1 & Guard 2)
    sup_guards = client.get("/api/v1/guards", headers=sup_headers).json()
    assert len(sup_guards) == 1 and sup_guards[0]["employee_number"] == "OPG-001"

    op_guards = client.get("/api/v1/guards", headers=opmgr_headers).json()
    op_emp_nos = {g["employee_number"] for g in op_guards}
    assert "OPG-001" in op_emp_nos and "OPG-002" in op_emp_nos and len(op_guards) > len(sup_guards)
    for g in op_guards:
        for secret_key in (
            "basic_salary", "resolved_basic_salary", "payment_method",
            "bank_name", "bank_account", "mpesa_number",
            "kra_pin", "nssf_number", "shif_number",
        ):
            assert g[secret_key] is None, f"Financial/statutory field {secret_key} leaked in GET /guards: {g[secret_key]}"

    # Site list also strips salary & billing rates for Operational Manager
    op_sites = client.get("/api/v1/sites", headers=opmgr_headers).json()
    assert len(op_sites) >= 2
    for s in op_sites:
        for fin_key in ("basic_salary", "daily_rate", "night_allowance", "transport_allowance", "housing_allowance"):
            assert s[fin_key] is None, f"Site financial field {fin_key} leaked: {s[fin_key]}"

    # Operational Manager CAN add a client site (with financial fields stripped/defaulted), while Supervisor remains 403
    from application.backend.app.models.client_contract import Client
    db = SessionLocal()
    if not db.query(Client).first():
        db.add(Client(
            client_code="CLT-OPTEST",
            name="Kilimani Client Ltd",
            physical_address="Kilimani Rd",
            county="Nairobi",
            contact_person="Jane Doe",
            phone="0700112233",
        ))
        db.commit()
    db.close()

    client_opts = client.get("/api/v1/sites/client-options", headers=opmgr_headers)
    assert client_opts.status_code == 200
    assert len(client_opts.json()) >= 1
    assert "name" in client_opts.json()[0] and "county" in client_opts.json()[0]
    assert client.get("/api/v1/sites/client-options", headers=sup_headers).status_code == 403

    op_add_site = client.post(
        "/api/v1/sites",
        json={
            "site_name": "OpMgr Created Site",
            "location": "Kilimani, Nairobi",
            "client_name": "Kilimani Client Ltd",
            "basic_salary": 99999.0,
            "daily_rate": 8888.0,
        },
        headers=opmgr_headers,
    )
    assert op_add_site.status_code == 201, op_add_site.text
    op_site_json = op_add_site.json()
    assert op_site_json["site_name"] == "OpMgr Created Site"
    for fin_key in ("basic_salary", "daily_rate", "night_allowance", "transport_allowance", "housing_allowance"):
        assert op_site_json[fin_key] is None, f"Site financial field {fin_key} leaked on create"

    # Admin verifies Operational Manager's attempted salary/billing override was ignored (defaults preserved)
    adm_created_site = client.get(f"/api/v1/sites/{op_site_json['id']}", headers=admin_headers).json()
    assert adm_created_site["basic_salary"] == 15000.0
    assert adm_created_site["daily_rate"] == 1200.0

    assert client.post(
        "/api/v1/sites",
        json={"site_name": "Sup Unauthorized Site", "location": "Nowhere", "client_name": "X"},
        headers=sup_headers,
    ).status_code == 403

    # Detail view scrubs both Guard financial fields AND nested site rates
    g1_detail = client.get(f"/api/v1/guards/{ctx['guard1']['id']}", headers=opmgr_headers)
    assert g1_detail.status_code == 200
    g1d = g1_detail.json()
    assert g1d["basic_salary"] is None
    assert g1d["bank_account"] is None
    assert g1d["site"]["daily_rate"] is None
    assert g1d["site"]["basic_salary"] is None

    # Register new guard as Operational Manager (submitted salary/bank/KRA ignored & scrubbed)
    new_guard_res = client.post(
        "/api/v1/guards",
        json={
            "employee_number": "OPG-003",
            "full_name": "Guard Registered By OpMgr",
            "national_id": "31000003",
            "phone": "0711000003",
            "site_id": ctx["site_b"]["id"],
            "shift_id": ctx["shift"]["id"],
            "hire_date": date.today().isoformat(),
            "basic_salary": 99999.0,
            "bank_account": "EVIL-BANK",
            "kra_pin": "A999999999Z",
            "emergency_contact_name": "Grace Doe",
            "emergency_contact_phone": "0722999888",
        },
        headers=opmgr_headers,
    )
    assert new_guard_res.status_code == 201, new_guard_res.text
    g3 = new_guard_res.json()
    assert g3["basic_salary"] is None
    # Verify as Admin in DB that 99999.0 / EVIL-BANK were NOT stored
    g3_admin = client.get(f"/api/v1/guards/{g3['id']}", headers=admin_headers).json()
    assert g3_admin["basic_salary"] is None
    assert g3_admin["bank_account"] is None
    assert g3_admin["kra_pin"] is None
    assert g3_admin["emergency_contact_name"] == "Grace Doe"

    # Amend Guard 1 as Operational Manager: operational changes persist, salary/bank attempt ignored!
    put_res = client.put(
        f"/api/v1/guards/{ctx['guard1']['id']}",
        json={
            "full_name": "Guard Assigned One Amended",
            "site_id": ctx["site_b"]["id"],
            "emergency_contact_name": "Peter Kin",
            "basic_salary": 50000.0,
            "bank_account": "HACKED-ACCT",
            "kra_pin": "HACKED-KRA",
        },
        headers=opmgr_headers,
    )
    assert put_res.status_code == 200, put_res.text
    assert put_res.json()["full_name"] == "Guard Assigned One Amended"
    assert put_res.json()["basic_salary"] is None

    # Confirm Admin still sees Guard 1's untouched salary & bank account
    g1_admin_after = client.get(f"/api/v1/guards/{ctx['guard1']['id']}", headers=admin_headers).json()
    assert g1_admin_after["basic_salary"] == 25500.0
    assert g1_admin_after["bank_account"] == "1199887766"
    assert g1_admin_after["kra_pin"] == "A009988776Z"
    assert g1_admin_after["site_id"] == ctx["site_b"]["id"]
    assert g1_admin_after["emergency_contact_name"] == "Peter Kin"

    # Status lifecycle: Suspend -> Reactivate -> Deactivate -> Reactivate
    assert client.post(f"/api/v1/guards/{g3['id']}/suspend", json={"reason": "Uniform inspection pending"}, headers=opmgr_headers).json()["status"] == "SUSPENDED"
    assert client.post(f"/api/v1/guards/{g3['id']}/reactivate", headers=opmgr_headers).json()["status"] == "ACTIVE"
    assert client.post(f"/api/v1/guards/{g3['id']}/deactivate", json={"reason": "Resigned"}, headers=opmgr_headers).json()["status"] == "INACTIVE"
    assert client.post(f"/api/v1/guards/{g3['id']}/activate", headers=opmgr_headers).json()["status"] == "ACTIVE"

    # Verify Admin/HR regression still works cleanly
    hr_guards = client.get("/api/v1/guards", headers=ctx["hr_headers"]).json()
    assert any(x["basic_salary"] == 25500.0 for x in hr_guards)
    assert client.get("/api/v1/payroll/periods", headers=ctx["hr_headers"]).status_code == 200


def test_guard_documents_compliance_shifts_leave_welfare_and_dashboard(client):
    admin_headers = _admin_headers(client)
    ctx = _seed_operational_world(client, admin_headers)
    opmgr_headers = ctx["opmgr_headers"]
    g1_id = ctx["guard1"]["id"]
    g2_id = ctx["guard2"]["id"]

    # 1. Upload guard documents (one expired, one expiring soon, verify & replace)
    past_expiry = (date.today() - timedelta(days=10)).isoformat()
    soon_expiry = (date.today() + timedelta(days=12)).isoformat()

    up1 = client.post(
        f"/api/v1/guards/{g1_id}/documents",
        data={
            "document_type": "PSRA_LICENSE",
            "title": "PSRA Card 2025",
            "document_number": "PSRA-1001",
            "issue_date": "2025-01-01",
            "expiry_date": past_expiry,
            "verification_status": "PENDING",
        },
        files={"file": ("psra_old.pdf", io.BytesIO(b"%PDF-1.4 fake psra"), "application/pdf")},
        headers=opmgr_headers,
    )
    assert up1.status_code == 201, up1.text
    doc1 = up1.json()
    assert doc1["is_expired"] is True

    up2 = client.post(
        f"/api/v1/guards/{g2_id}/documents",
        data={
            "document_type": "GOOD_CONDUCT",
            "title": "DCI Good Conduct",
            "document_number": "GC-2026",
            "issue_date": "2026-01-01",
            "expiry_date": soon_expiry,
        },
        files={"file": ("good_conduct.pdf", io.BytesIO(b"%PDF-1.4 fake gc"), "application/pdf")},
        headers=opmgr_headers,
    )
    assert up2.status_code == 201, up2.text
    assert up2.json()["is_expiring_soon"] is True

    # Verify doc2
    ver_res = client.patch(
        f"/api/v1/guards/{g2_id}/documents/{up2.json()['id']}/verify",
        json={"verification_status": "VERIFIED", "verification_notes": "Checked DCI ref"},
        headers=opmgr_headers,
    )
    assert ver_res.status_code == 200
    assert ver_res.json()["verification_status"] == "VERIFIED"

    # Replace / amend doc1 with valid future date
    new_future_exp = (date.today() + timedelta(days=180)).isoformat()
    rep_res = client.put(
        f"/api/v1/guards/{g1_id}/documents/{doc1['id']}",
        data={"title": "PSRA Card Renewed", "expiry_date": new_future_exp},
        files={"file": ("psra_new.pdf", io.BytesIO(b"%PDF-1.4 renewed"), "application/pdf")},
        headers=opmgr_headers,
    )
    assert rep_res.status_code == 200
    assert rep_res.json()["title"] == "PSRA Card Renewed"
    assert rep_res.json()["is_expired"] is False

    # Download doc1 works
    dl = client.get(f"/api/v1/guards/{g1_id}/documents/{doc1['id']}/download", headers=opmgr_headers)
    assert dl.status_code == 200 and dl.content == b"%PDF-1.4 renewed"

    # Compliance summary
    comp = client.get("/api/v1/guard-documents/compliance-summary", headers=opmgr_headers)
    assert comp.status_code == 200
    comp_data = comp.json()
    assert comp_data["guards_with_missing_documents"] >= 2
    assert comp_data["expiring_soon_documents_count"] >= 1
    missing_gids = {m["guard_id"] for m in comp_data["missing_documents"]}
    assert g1_id in missing_gids and g2_id in missing_gids

    # 2. Shifts, Roster, Off-Days, Leave, Attendance, Incidents, Supervisors
    sh2 = client.post(
        "/api/v1/shifts",
        json={"name": "Night Patrol Bravo", "shift_type": "NIGHT", "start_time": "18:00", "end_time": "06:00", "is_night_shift": True},
        headers=opmgr_headers,
    )
    assert sh2.status_code == 201, sh2.text

    grid = client.get("/api/v1/roster/grid", headers=opmgr_headers)
    assert grid.status_code == 200
    pat = client.post(
        "/api/v1/roster/patterns",
        json={
            "guard_id": g1_id,
            "site_id": ctx["site_a"]["id"],
            "shift_id": ctx["shift"]["id"],
            "days_of_week": [0, 1, 2, 3, 4],
            "start_date": date.today().isoformat(),
        },
        headers=opmgr_headers,
    )
    assert pat.status_code == 201, pat.text

    allow = client.post(
        "/api/v1/off-days/allowances",
        json={"guard_id": g1_id, "year": date.today().year, "month": date.today().month, "days_allowed": 4},
        headers=opmgr_headers,
    )
    assert allow.status_code == 201, allow.text

    leaves = client.get("/api/v1/leave-requests", headers=opmgr_headers)
    assert leaves.status_code == 200 and len(leaves.json()) >= 1
    lv_patch = client.patch(
        f"/api/v1/leave-requests/{ctx['leave_id']}/status",
        json={"status": "APPROVED", "admin_remarks": "Reliever arranged by Operations"},
        headers=opmgr_headers,
    )
    assert lv_patch.status_code == 200
    assert lv_patch.json()["status"] == "APPROVED"

    att_list = client.get("/api/v1/attendance", headers=opmgr_headers)
    assert att_list.status_code == 200
    sup_att = client.get("/api/v1/supervisors/attendance", headers=opmgr_headers)
    assert sup_att.status_code == 200
    sup_att_gids = {row["guard_id"] for row in sup_att.json()}
    assert g1_id in sup_att_gids and g2_id in sup_att_gids  # global across all sites!

    # 3. Welfare & Disciplinary + Training + Operational Manager Dashboard
    w_res = client.post(
        "/api/v1/operations/welfare",
        json={
            "guard_id": g1_id,
            "category": "WELFARE",
            "title": "Raincoat & Boots Replacement",
            "description": "Night shift guard requested waterproof gear.",
            "severity": "MEDIUM",
            "action_taken": "Approved operational gear issue",
        },
        headers=opmgr_headers,
    )
    assert w_res.status_code == 201, w_res.text

    tr_res = client.post(
        "/api/v1/operations/training",
        json={
            "guard_id": g1_id,
            "course_name": "Fire Safety & First Aid",
            "completion_date": date.today().isoformat(),
            "expiry_date": new_future_exp,
        },
        headers=opmgr_headers,
    )
    assert tr_res.status_code == 201, tr_res.text

    dash_res = client.get("/api/v1/operations/dashboard", headers=opmgr_headers)
    assert dash_res.status_code == 200, dash_res.text
    dash = dash_res.json()
    assert dash["kpis"]["total_guards"] >= 2
    assert dash["kpis"]["active_guards"] >= 2
    assert dash["kpis"]["guards_on_leave"] >= 1
    assert dash["kpis"]["guards_awaiting_deployment"] >= 1  # g2 has shift_id=None
    assert dash["kpis"]["open_welfare_cases"] >= 1
    # Confirm zero financial keys appear in dashboard JSON
    dash_text = str(dash).lower()
    for banned in ("gross_pay", "net_pay", "basic_salary", "nssf", "paye", "invoice"):
        assert banned not in dash_text

    # Chart analytics is strictly restricted to System Admin and HR (403 for Operational Manager)
    for ca_ep in (
        "/api/v1/chart-analytics/dashboard?year=2026",
        "/api/v1/chart-analytics/monthly-trends?year=2026",
        "/api/v1/chart-analytics/site-distribution",
    ):
        ca_res = client.get(ca_ep, headers=opmgr_headers)
        assert ca_res.status_code == 403, f"Expected 403 for Operational Manager on {ca_ep}, got {ca_res.status_code}"

    # Audit trail records Operational Manager actions
    with SessionLocal() as db:
        op_audits = db.query(AuditLog).filter(AuditLog.role == "OPERATIONAL_MANAGER").all()
        actions = {a.action for a in op_audits}
        assert "UPLOAD_GUARD_DOCUMENT" in actions
        assert "VERIFY_GUARD_DOCUMENT" in actions
        assert "UPDATE_GUARD_DOCUMENT" in actions
        assert "CREATE_SHIFT" in actions
        assert "CREATE_ROSTER_PATTERN" in actions
        assert "CREATE_WELFARE_CASE" in actions
