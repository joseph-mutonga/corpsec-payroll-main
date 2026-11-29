import pytest
from application.backend.app.core.security import create_access_token, get_password_hash
from application.backend.app.models.user import User, UserRole, UserStatus
from application.backend.app.models.site import Site
from application.backend.app.models.invoice import SiteInvoice


def get_or_create_user(db, email: str, role: UserRole, full_name: str) -> User:
    user = db.query(User).filter(User.email == email).first()
    if not user:
        user = User(
            email=email,
            phone=f"+25470000{abs(hash(email)) % 10000:04d}",
            password_hash=get_password_hash("TestPass123!"),
            full_name=full_name,
            role=role.value,
            status=UserStatus.ACTIVE.value
        )
        db.add(user)
        db.commit()
        db.refresh(user)
    return user


def test_invoices_rbac(client, db):
    admin = get_or_create_user(db, "admin@corpsec.co.ke", UserRole.ADMIN, "System Administrator")
    hr = get_or_create_user(db, "hr@corpsec.co.ke", UserRole.HR, "HR Manager")
    sup = get_or_create_user(db, "supervisor@corpsec.co.ke", UserRole.SUPERVISOR, "Field Supervisor")

    admin_token = create_access_token(data={"sub": str(admin.id)})
    hr_token = create_access_token(data={"sub": str(hr.id)})
    sup_token = create_access_token(data={"sub": str(sup.id)})

    # Admin has access
    res = client.get("/api/v1/invoices", headers={"Authorization": f"Bearer {admin_token}"})
    assert res.status_code == 200

    # HR has access
    res = client.get("/api/v1/invoices", headers={"Authorization": f"Bearer {hr_token}"})
    assert res.status_code == 200

    # Supervisor is forbidden
    res = client.get("/api/v1/invoices", headers={"Authorization": f"Bearer {sup_token}"})
    assert res.status_code == 403


def test_generate_amend_download_invoice(client, db):
    admin = get_or_create_user(db, "admin@corpsec.co.ke", UserRole.ADMIN, "System Administrator")
    hr = get_or_create_user(db, "hr@corpsec.co.ke", UserRole.HR, "HR Manager")

    admin_token = create_access_token(data={"sub": str(admin.id)})
    hr_token = create_access_token(data={"sub": str(hr.id)})

    site = db.query(Site).first()
    assert site is not None, "At least one site must exist"

    # 1. Generate Site Invoice
    gen_payload = {
        "site_id": site.id,
        "billing_period": "November 2026",
        "tax_rate": 16.0,
        "include_supervision": True
    }
    res = client.post(
        "/api/v1/invoices/generate",
        json=gen_payload,
        headers={"Authorization": f"Bearer {admin_token}"}
    )
    assert res.status_code == 201
    data = res.json()
    invoice_id = data["id"]
    assert data["site_name"] == site.site_name
    assert len(data["items"]) >= 1

    # 2. Amend Invoice (by HR)
    amend_payload = {
        "notes": "Amended terms for corporate client.",
        "status": "ISSUED",
        "items": [
            {
                "item_name": "Static Security Guarding",
                "description": "Deployment of 4 guards",
                "quantity": 4.0,
                "unit_price": 20000.0,
                "tax_rate": 16.0,
                "amount": 80000.0
            }
        ]
    }
    res_amend = client.put(
        f"/api/v1/invoices/{invoice_id}",
        json=amend_payload,
        headers={"Authorization": f"Bearer {hr_token}"}
    )
    assert res_amend.status_code == 200
    amended = res_amend.json()
    assert amended["subtotal"] == 80000.0
    assert amended["total_amount"] == 92800.0

    # 3. Download PDF (Admin & HR)
    res_pdf_admin = client.get(
        f"/api/v1/invoices/{invoice_id}/pdf",
        headers={"Authorization": f"Bearer {admin_token}"}
    )
    assert res_pdf_admin.status_code == 200
    assert res_pdf_admin.headers.get("content-type") == "application/pdf"
    assert len(res_pdf_admin.content) > 1000

    res_pdf_hr = client.get(
        f"/api/v1/invoices/{invoice_id}/pdf",
        headers={"Authorization": f"Bearer {hr_token}"}
    )
    assert res_pdf_hr.status_code == 200

    # 4. Update status
    res_st = client.post(
        f"/api/v1/invoices/{invoice_id}/status?new_status=PAID",
        headers={"Authorization": f"Bearer {hr_token}"}
    )
    assert res_st.status_code == 200

    # 5. Delete invoice
    res_del = client.delete(
        f"/api/v1/invoices/{invoice_id}",
        headers={"Authorization": f"Bearer {admin_token}"}
    )
    assert res_del.status_code == 200


def test_company_wide_consolidated_invoice_combines_all_sites_and_guards(client, db):
    import datetime
    from application.backend.app.models.client_contract import Client
    from application.backend.app.models.guard import Guard

    admin = get_or_create_user(db, "admin@corpsec.co.ke", UserRole.ADMIN, "System Administrator")
    admin_token = create_access_token(data={"sub": str(admin.id)})
    headers = {"Authorization": f"Bearer {admin_token}"}

    # Register company Mogo with 10 sites and 2 active guards per site (= 20 guards combined)
    company_name = "Mogo MultiSite Test Corp"
    client_org = Client(
        client_code="CLT-MOGO-99",
        name=company_name,
        physical_address="Mogo Plaza, Nairobi",
        contact_person="Grace Wanjiku",
        phone="0722111222",
        email="billing@mogo.example.com",
        status="ACTIVE",
    )
    db.add(client_org)
    db.commit()
    db.refresh(client_org)

    for idx in range(1, 11):
        site_rate = 15000.0 if idx <= 8 else 20000.0  # 16 guards @ 15,000 + 4 guards @ 20,000
        site = Site(
            site_name=f"Mogo Branch {idx}",
            location=f"Branch {idx} Road",
            client_name=company_name,
            basic_salary=site_rate,
            daily_rate=1200.0,
            supervisor_id=admin.id if idx == 1 else None,
        )
        db.add(site)
        db.commit()
        db.refresh(site)

        for g_num in range(1, 3):
            g = Guard(
                employee_number=f"MG-{idx:02d}-{g_num}",
                full_name=f"Mogo Guard {idx}-{g_num}",
                national_id=f"9900{idx:02d}{g_num}",
                phone=f"0711{idx:02d}00{g_num}",
                gender="Male",
                primary_site_id=site.id,
                hire_date=datetime.date(2026, 1, 1),
                status="ACTIVE",
            )
            db.add(g)
        db.commit()

    # 1. Verify /api/v1/invoices/companies aggregates all 10 sites and 20 guards
    comp_res = client.get("/api/v1/invoices/companies", headers=headers)
    assert comp_res.status_code == 200
    mogo_summary = next((c for c in comp_res.json() if c["client_name"] == company_name), None)
    assert mogo_summary is not None
    assert mogo_summary["site_count"] == 10
    assert mogo_summary["total_guards"] == 20
    # 16 * 15000 + 4 * 20000 = 240000 + 80000 = 320000
    assert mogo_summary["estimated_guard_subtotal"] == 320000.0

    # 2. Generate company-wide invoice without specifying any site_id
    gen_res = client.post(
        "/api/v1/invoices/generate",
        json={
            "client_id": client_org.id,
            "client_name": company_name,
            "billing_scope": "COMPANY",
            "billing_period": "November 2026",
            "tax_rate": 16.0,
            "include_supervision": True,
        },
        headers=headers,
    )
    assert gen_res.status_code == 201, gen_res.text
    inv = gen_res.json()
    assert inv["site_id"] is None
    assert inv["client_id"] == client_org.id
    assert inv["billing_scope"] == "COMPANY"
    assert inv["client_name"] == company_name
    # Subtotal = 320000 + 5000 (supervision) = 325000; VAT 16% = 52000; Total = 377000
    assert inv["subtotal"] == 325000.0
    assert inv["tax_amount"] == 52000.0
    assert inv["total_amount"] == 377000.0
    guard_qty_sum = sum(
        it["quantity"] for it in inv["items"] if "Guarding Services" in it["item_name"]
    )
    assert guard_qty_sum == 20.0

    # 3. Filter invoices by company name and confirm PDF downloads cleanly
    list_res = client.get(f"/api/v1/invoices?client_name={company_name}", headers=headers)
    assert list_res.status_code == 200
    assert any(row["id"] == inv["id"] for row in list_res.json())

    pdf_res = client.get(f"/api/v1/invoices/{inv['id']}/pdf", headers=headers)
    assert pdf_res.status_code == 200
    assert pdf_res.headers.get("content-type") == "application/pdf"
    assert len(pdf_res.content) > 1000
