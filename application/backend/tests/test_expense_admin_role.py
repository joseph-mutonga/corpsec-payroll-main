import os
from datetime import date
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from application.backend.app.core.security import create_access_token
from application.backend.app.models.guard import Guard
from application.backend.app.models.site import Site
from application.backend.app.models.user import User, UserRole


def _get_admin_headers(client: TestClient) -> dict:
    pwd = os.getenv("ADMIN_INITIAL_PASSWORD", "TestAdminSecretPass123!")
    res = client.post("/api/v1/auth/login", json={"email": "admin@corpsec.co.ke", "password": pwd})
    assert res.status_code == 200, res.text
    return {"Authorization": f"Bearer {res.json()['access_token']}"}


def test_expense_admin_lifecycle_expenses_and_scoped_guard_supervision(client: TestClient, db: Session):
    admin_headers = _get_admin_headers(client)

    # 1. Create EXPENSE_ADMIN staff user via Staff API
    create_res = client.post(
        "/api/v1/staff",
        headers=admin_headers,
        json={
            "full_name": "Grace Expense Admin",
            "email": "expadmin@corpsec.co.ke",
            "phone": "0788112233",
            "role": "EXPENSE_ADMIN",
            "password": "password123",
        },
    )
    assert create_res.status_code == 201, create_res.text
    exp_user_data = create_res.json()
    assert exp_user_data["role"] == "EXPENSE_ADMIN"
    exp_user_id = exp_user_data["id"]

    # Also verify System Admin can convert a supervisor into EXPENSE_ADMIN and back or keep assignable
    sup_list = client.get("/api/v1/supervisors", headers=admin_headers)
    assert sup_list.status_code == 200
    assert any(s["id"] == exp_user_id and s["role"] == "EXPENSE_ADMIN" for s in sup_list.json())

    # 2. Setup two guards & sites: Guard A assigned to Expense Admin, Guard B unassigned
    site_a = Site(site_name="ExpAdmin Site A", location="Westlands", client_name="Client A", basic_salary=16000.0)
    site_b = Site(site_name="Other Site B", location="Karen", client_name="Client B", basic_salary=16000.0)
    db.add_all([site_a, site_b])
    db.commit()

    guard_a = Guard(
        employee_number="CS-EXP-001",
        full_name="Guard Supervised By ExpAdmin",
        national_id="51223344",
        phone="0711880001",
        hire_date=date(2024, 1, 1),
        primary_site_id=site_a.id,
        basic_salary=16000.0,
    )
    guard_b = Guard(
        employee_number="CS-EXP-002",
        full_name="Guard Unassigned",
        national_id="51223345",
        phone="0711880002",
        hire_date=date(2024, 1, 1),
        primary_site_id=site_b.id,
        basic_salary=16000.0,
    )
    db.add_all([guard_a, guard_b])
    db.commit()

    assign_res = client.post(
        f"/api/v1/supervisors/{exp_user_id}/assign-guards",
        headers=admin_headers,
        json={"guard_ids": [guard_a.id]},
    )
    assert assign_res.status_code == 200, assign_res.text

    exp_token = create_access_token(data={"sub": str(exp_user_id), "role": "EXPENSE_ADMIN"})
    exp_headers = {"Authorization": f"Bearer {exp_token}"}

    # 3. EXPENSE_ADMIN can record company expenses, read summary, and check petty cash
    exp_post = client.post(
        "/api/v1/expenses",
        headers=exp_headers,
        json={
            "title": "Fuel for Patrol Van",
            "category": "FUEL",
            "expense_type": "ONE_OFF",
            "amount": 4500.0,
            "payment_method": "M-PESA",
            "payee": "Total Energies",
            "receipt_number": "TE-9901",
            "description": "Patrol vehicle refueling",
        },
    )
    assert exp_post.status_code == 201, exp_post.text
    assert exp_post.json()["amount"] == 4500.0

    exp_list = client.get("/api/v1/expenses", headers=exp_headers)
    assert exp_list.status_code == 200
    assert any(e["receipt_number"] == "TE-9901" for e in exp_list.json())

    exp_summary = client.get("/api/v1/expenses/summary", headers=exp_headers)
    assert exp_summary.status_code == 200

    # 4. EXPENSE_ADMIN sees ONLY their supervised guard(s) and can supervise them
    my_guards = client.get("/api/v1/guards", headers=exp_headers)
    assert my_guards.status_code == 200
    returned_ids = {g["id"] for g in my_guards.json()}
    assert guard_a.id in returned_ids
    assert guard_b.id not in returned_ids

    assert client.get(f"/api/v1/guards/{guard_a.id}", headers=exp_headers).status_code == 200
    assert client.get(f"/api/v1/guards/{guard_b.id}", headers=exp_headers).status_code == 403

    att_list = client.get("/api/v1/supervisors/attendance", headers=exp_headers)
    assert att_list.status_code == 200
    att_guard_ids = {row["guard_id"] for row in att_list.json()}
    assert guard_a.id in att_guard_ids
    assert guard_b.id not in att_guard_ids

    clock_ok = client.post(f"/api/v1/supervisors/guards/{guard_a.id}/clock-in", headers=exp_headers)
    assert clock_ok.status_code == 200, clock_ok.text
    clock_blocked = client.post(f"/api/v1/supervisors/guards/{guard_b.id}/clock-in", headers=exp_headers)
    assert clock_blocked.status_code == 403

    # 5. EXPENSE_ADMIN remains blocked from payroll, salary advances, invoices, clients, staff, and analytics
    for forbidden_url in [
        "/api/v1/payroll/periods",
        "/api/v1/salary-advances",
        "/api/v1/invoices",
        "/api/v1/clients",
        "/api/v1/staff",
        "/api/v1/chart-analytics/dashboard",
    ]:
        resp = client.get(forbidden_url, headers=exp_headers)
        assert resp.status_code == 403, f"Expected 403 for {forbidden_url}, got {resp.status_code}"

    # 6. Verify frontend exposes EXPENSE_ADMIN in Staff & Expenses UI
    html = client.get("/").text
    js = client.get("/static/js/app.js").text
    assert 'value="EXPENSE_ADMIN"' in html
    assert 'id="staff-filter-expadmin"' in html
    assert 'id="dash-quick-action-expenses"' in html
    assert "isExpenseAdminUser" in js
    assert "isGuardScopedSupervisorUser" in js
