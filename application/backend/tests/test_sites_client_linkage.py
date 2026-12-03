import pytest
from datetime import date
from starlette.testclient import TestClient
from sqlalchemy.orm import Session
import os

from application.backend.app.models.user import User, UserRole
from application.backend.app.models.guard import Guard
from application.backend.app.models.client_contract import Client, ClientContract
from application.backend.app.models.site import Site
from application.backend.app.core.security import create_access_token, get_password_hash


def get_admin_headers(db: Session) -> dict:
    admin = db.query(User).filter(User.role == UserRole.ADMIN.value).first()
    if not admin:
        admin = User(
            email="admin.sites@corpsec.co.ke",
            password_hash=get_password_hash("AdminPass123!"),
            full_name="Sites Admin",
            role=UserRole.ADMIN.value,
            phone="0711990011"
        )
        db.add(admin)
        db.commit()
        db.refresh(admin)
    token = create_access_token(str(admin.id))
    return {"Authorization": f"Bearer {token}"}


def test_site_creation_and_client_linkage(client: TestClient, db: Session):
    headers = get_admin_headers(db)

    # 1. Ensure a registered client organization exists in Clients & Contracts
    client_name = "Safeguard Logistics East Africa"
    test_client = db.query(Client).filter(Client.name == client_name).first()
    if not test_client:
        test_client = Client(
            client_code=f"CLT-{os.urandom(2).hex()}",
            name=client_name,
            industry="Logistics",
            physical_address="JKIA Cargo Village, Nairobi",
            contact_person="Mary Wanjiku",
            phone="0722334455",
            status="ACTIVE"
        )
        db.add(test_client)
        db.commit()
        db.refresh(test_client)

    # 2. Create a new site attached to this client organization using client_name
    site_suffix = os.urandom(2).hex()
    site_payload = {
        "site_name": f"JKIA Airside Cargo Bay {site_suffix}",
        "location": "JKIA Airside, Gate 4",
        "client_name": client_name,
        "basic_salary": 16500.0,
        "daily_rate": 1400.0,
        "night_allowance": 250.0,
        "transport_allowance": 150.0,
        "housing_allowance": 200.0
    }

    create_res = client.post("/api/v1/sites", json=site_payload, headers=headers)
    assert create_res.status_code == 201, create_res.text
    site_data = create_res.json()
    assert site_data["site_name"] == site_payload["site_name"]
    assert site_data["client_name"] == client_name
    assert site_data["client_id"] == test_client.id
    assert site_data["client_code"] == test_client.client_code

    site_id = site_data["id"]

    # 3. Verify site retrieval includes resolved client_id and client_code
    get_res = client.get(f"/api/v1/sites/{site_id}", headers=headers)
    assert get_res.status_code == 200
    details = get_res.json()
    assert details["client_id"] == test_client.id
    assert details["client_code"] == test_client.client_code

    # 4. Verify site appears under the Client's profile in Clients & Contracts
    profile_res = client.get(f"/api/v1/clients/{test_client.id}/profile", headers=headers)
    assert profile_res.status_code == 200
    profile_data = profile_res.json()
    attached_sites = profile_data.get("sites", [])
    matching_site = next((s for s in attached_sites if s["id"] == site_id), None)
    assert matching_site is not None, f"Site {site_id} not found in client profile sites"
    assert matching_site["site_name"] == site_payload["site_name"]
    assert matching_site["location"] == site_payload["location"]

    # 5. Create another site attached directly using client_id
    site_payload_2 = {
        "site_name": f"JKIA Terminal 2 Screening {site_suffix}",
        "location": "JKIA Terminal 2",
        "client_id": test_client.id,
        "basic_salary": 17000.0,
        "daily_rate": 1500.0
    }
    create_res_2 = client.post("/api/v1/sites", json=site_payload_2, headers=headers)
    assert create_res_2.status_code == 201, create_res_2.text
    site_data_2 = create_res_2.json()
    assert site_data_2["client_name"] == client_name
    assert site_data_2["client_id"] == test_client.id

    # 6. Verify GET /api/v1/clients populates sites_count for the Protected Sites KPI
    list_res = client.get("/api/v1/clients", headers=headers)
    assert list_res.status_code == 200
    matched_client = next((c for c in list_res.json() if c["id"] == test_client.id), None)
    assert matched_client is not None
    assert matched_client["sites_count"] >= 2


def test_site_frontend_elements_for_client_linkage():
    with open("application/frontend/index.html", "r", encoding="utf-8") as f:
        html = f.read()

    # Dropdowns for client selection exist
    assert '<select id="new-site-client"' in html
    assert '<select id="edit-site-client"' in html
    # Link to register new client exists in modal
    assert 'openRegisterClientModal()' in html

    with open("application/frontend/static/js/app.js", "r", encoding="utf-8") as f:
        js = f.read()

    assert "loadClientsForSiteDropdown" in js
    assert "handleNewSiteClientChange" in js
    assert "openAddSiteModal" in js
    assert "openEditSiteModal" in js
    assert 'id="modal-site-guards"' in html
    assert 'id="site-guards-table-body"' in html
    assert "openSiteGuardsModal" in js
    assert "filterSiteGuardsTable" in js


def _get_or_create_role_headers(db: Session, email: str, role: UserRole, full_name: str, phone: str) -> tuple[User, dict]:
    user = db.query(User).filter(User.email == email).first()
    if not user:
        user = User(
            email=email,
            password_hash=get_password_hash("RolePass123!"),
            full_name=full_name,
            role=role.value,
            phone=phone,
        )
        db.add(user)
        db.commit()
        db.refresh(user)
    return user, {"Authorization": f"Bearer {create_access_token(str(user.id))}"}


def test_list_site_guards_endpoint_and_rbac(client: TestClient, db: Session):
    admin_headers = get_admin_headers(db)
    _, opmgr_headers = _get_or_create_role_headers(
        db, "opmgr.siteguards@corpsec.co.ke", UserRole.OPERATIONAL_MANAGER, "Ops Site Mgr", "0711990022"
    )
    _, unassigned_sup_headers = _get_or_create_role_headers(
        db, "sup.unassigned.guards@corpsec.co.ke", UserRole.SUPERVISOR, "Unassigned Sup", "0711990033"
    )
    _, guard_headers = _get_or_create_role_headers(
        db, "guard.siteguards@corpsec.co.ke", UserRole.GUARD, "Plain Guard", "0711990044"
    )

    site_name = f"View Guards Test Site {os.urandom(3).hex()}"
    site = Site(
        site_name=site_name,
        location="Westlands, Nairobi",
        client_name="Safeguard Logistics East Africa",
        basic_salary=22000.0,
        daily_rate=1800.0,
    )
    db.add(site)
    db.commit()
    db.refresh(site)

    guard = Guard(
        employee_number=f"SG-{os.urandom(3).hex().upper()}",
        full_name="Deployed Sentinel Guard",
        national_id=f"39{int.from_bytes(os.urandom(3), 'big') % 1000000:06d}",
        phone=f"0722{int.from_bytes(os.urandom(3), 'big') % 1000000:06d}",
        primary_site_id=site.id,
        hire_date=date.today(),
        basic_salary=25500.0,
        status="ACTIVE",
    )
    db.add(guard)
    db.commit()
    db.refresh(guard)

    # Admin sees guard and financial salary + site guard_count populated
    sites_res = client.get("/api/v1/sites", headers=admin_headers)
    assert sites_res.status_code == 200
    site_row = next((s for s in sites_res.json() if s["id"] == site.id), None)
    assert site_row is not None
    assert site_row["guard_count"] >= 1

    admin_guards_res = client.get(f"/api/v1/sites/{site.id}/guards", headers=admin_headers)
    assert admin_guards_res.status_code == 200, admin_guards_res.text
    payload = admin_guards_res.json()
    assert payload["total_guards"] >= 1
    assert payload["active_guards"] >= 1
    matched_admin = next((g for g in payload["guards"] if g["id"] == guard.id), None)
    assert matched_admin is not None
    assert matched_admin["basic_salary"] == 25500.0

    # Operational Manager sees guards at the site, with salary scrubbed to None
    opmgr_res = client.get(f"/api/v1/sites/{site.id}/guards", headers=opmgr_headers)
    assert opmgr_res.status_code == 200, opmgr_res.text
    op_payload = opmgr_res.json()
    assert op_payload["site"]["basic_salary"] is None
    assert op_payload["site"]["daily_rate"] is None
    matched_op = next((g for g in op_payload["guards"] if g["id"] == guard.id), None)
    assert matched_op is not None
    assert matched_op["basic_salary"] is None

    # Unassigned supervisor and guard users are denied
    assert client.get(f"/api/v1/sites/{site.id}/guards", headers=unassigned_sup_headers).status_code == 403
    assert client.get(f"/api/v1/sites/{site.id}/guards", headers=guard_headers).status_code == 403


def test_renaming_client_syncs_sites_and_prevents_duplicate_invoice_companies(client: TestClient, db: Session):
    """Renaming a Client in Clients & Contracts propagates to Sites & avoids duplicate old/new entries in /invoices/companies."""
    headers = get_admin_headers(db)

    old_name = f"Moga Legacy {os.urandom(2).hex()}"
    new_name = f"Mogo Updated {os.urandom(2).hex()}"
    c_obj = Client(
        client_code=f"CLT-{os.urandom(2).hex().upper()}",
        name=old_name,
        industry="Finance",
        physical_address="Nairobi CBD",
        contact_person="Ops Lead",
        phone="0700112233",
        status="ACTIVE",
    )
    db.add(c_obj)
    db.commit()
    db.refresh(c_obj)

    s1 = Site(
        site_name=f"Mogo Site A {os.urandom(2).hex()}",
        location="Kitengela",
        client_name=old_name,
        basic_salary=15000.0,
        daily_rate=1200.0,
    )
    s2 = Site(
        site_name=f"Mogo Site B {os.urandom(2).hex()}",
        location="Ruiru",
        client_name=old_name,
        basic_salary=15000.0,
        daily_rate=1200.0,
    )
    db.add_all([s1, s2])
    db.commit()
    db.refresh(s1)
    db.refresh(s2)

    upd_res = client.put(
        f"/api/v1/clients/{c_obj.id}",
        json={"name": new_name},
        headers=headers,
    )
    assert upd_res.status_code == 200, upd_res.text
    assert upd_res.json()["name"] == new_name

    db.expire_all()
    assert db.query(Site).filter(Site.id == s1.id).first().client_name == new_name
    assert db.query(Site).filter(Site.id == s2.id).first().client_name == new_name

    comp_res = client.get("/api/v1/invoices/companies", headers=headers)
    assert comp_res.status_code == 200, comp_res.text
    companies = comp_res.json()
    assert not any(c["client_name"] == old_name for c in companies)
    matched = next((c for c in companies if c["client_name"] == new_name), None)
    assert matched is not None
    assert matched["client_id"] == c_obj.id
    assert matched["site_count"] == 2
