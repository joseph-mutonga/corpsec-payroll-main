import os
from datetime import date, datetime, timedelta
from starlette.testclient import TestClient
from sqlalchemy.orm import Session

from application.backend.app.core.security import create_access_token, get_password_hash
from application.backend.app.models.attendance import Attendance
from application.backend.app.models.audit import AuditLog
from application.backend.app.models.guard import Guard
from application.backend.app.models.guard_access_link import GuardAccessLink
from application.backend.app.models.shift import Shift
from application.backend.app.models.site import Site
from application.backend.app.models.user import User, UserRole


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


def _seed_guard_with_dependencies(db: Session, tag: str) -> tuple[Guard, Site, User]:
    site = Site(
        site_name=f"Delete Test Site {tag}",
        location="Kilimani, Nairobi",
        client_name="Delete Test Client",
        basic_salary=20000.0,
        daily_rate=1500.0,
    )
    db.add(site)
    shift = db.query(Shift).first()
    if not shift:
        shift = Shift(name="Day Delete Shift", shift_type="DAY", start_time="06:00", end_time="18:00")
        db.add(shift)
    db.flush()

    guard = Guard(
        employee_number=f"DEL-{tag}",
        full_name=f"Guard Delete {tag}",
        national_id=f"48{int.from_bytes(os.urandom(3), 'big') % 1000000:06d}",
        phone=f"0733{int.from_bytes(os.urandom(3), 'big') % 1000000:06d}",
        email=f"guard.{tag.lower()}@corpsec.co.ke",
        primary_site_id=site.id,
        shift_id=shift.id,
        hire_date=date.today(),
        basic_salary=21000.0,
        is_super_guard=True,
        status="ACTIVE",
    )
    db.add(guard)
    db.flush()

    site.super_guard_id = guard.id

    portal_user = User(
        email=f"portal.{tag.lower()}@corpsec.co.ke",
        phone=guard.phone,
        password_hash=get_password_hash("GuardPass123!"),
        full_name=guard.full_name,
        role=UserRole.GUARD.value,
        guard_id=guard.id,
    )
    db.add(portal_user)

    db.add(GuardAccessLink(
        guard_id=guard.id,
        token_hash=os.urandom(16).hex(),
        status="PENDING_ACTIVATION",
        expires_at=datetime.now() + timedelta(days=7),
    ))
    db.add(Attendance(
        guard_id=guard.id,
        shift_id=shift.id,
        site_id=site.id,
        shift_date=date.today(),
        status="PRESENT",
    ))
    db.commit()
    db.refresh(guard)
    db.refresh(site)
    db.refresh(portal_user)
    return guard, site, portal_user


def test_delete_guard_endpoint_cascade_and_rbac(client: TestClient, db: Session):
    _, admin_headers = _get_or_create_role_headers(
        db, "admin.delguard@corpsec.co.ke", UserRole.ADMIN, "Admin Delete", "0711880011"
    )
    _, opmgr_headers = _get_or_create_role_headers(
        db, "opmgr.delguard@corpsec.co.ke", UserRole.OPERATIONAL_MANAGER, "Ops Delete", "0711880022"
    )
    _, sup_headers = _get_or_create_role_headers(
        db, "sup.delguard@corpsec.co.ke", UserRole.SUPERVISOR, "Sup Delete", "0711880033"
    )
    _, plain_guard_headers = _get_or_create_role_headers(
        db, "guard.delguard@corpsec.co.ke", UserRole.GUARD, "Plain Guard", "0711880044"
    )

    guard1, site1, portal_user1 = _seed_guard_with_dependencies(db, os.urandom(3).hex().upper())
    guard2, site2, portal_user2 = _seed_guard_with_dependencies(db, os.urandom(3).hex().upper())
    g1_id, g1_emp, pu1_id, s1_id = guard1.id, guard1.employee_number, portal_user1.id, site1.id
    g2_id, pu2_id = guard2.id, portal_user2.id

    # Supervisor and Guard roles are forbidden from deleting guards
    assert client.delete(f"/api/v1/guards/{g1_id}", headers=sup_headers).status_code == 403
    assert client.delete(f"/api/v1/guards/{g1_id}", headers=plain_guard_headers).status_code == 403

    # Admin deletes guard1 cleanly (including linked portal User, Attendance, GuardAccessLink, Site.super_guard_id)
    res1 = client.delete(f"/api/v1/guards/{g1_id}", headers=admin_headers)
    assert res1.status_code == 200, res1.text
    assert res1.json()["status"] == "SUCCESS"
    assert res1.json()["id"] == g1_id

    db.expire_all()
    assert db.query(Guard).filter(Guard.id == g1_id).first() is None
    assert db.query(User).filter(User.id == pu1_id).first() is None
    assert db.query(Attendance).filter(Attendance.guard_id == g1_id).count() == 0
    assert db.query(GuardAccessLink).filter(GuardAccessLink.guard_id == g1_id).count() == 0
    refreshed_site1 = db.query(Site).filter(Site.id == s1_id).first()
    assert refreshed_site1 is not None and refreshed_site1.super_guard_id is None
    assert db.query(AuditLog).filter(AuditLog.action == "DELETE_GUARD", AuditLog.target_id == g1_emp).first() is not None

    # Deleting again returns 404
    assert client.delete(f"/api/v1/guards/{g1_id}", headers=admin_headers).status_code == 404

    # Operational Manager can also delete guard2 cleanly
    res2 = client.delete(f"/api/v1/guards/{g2_id}", headers=opmgr_headers)
    assert res2.status_code == 200, res2.text
    db.expire_all()
    assert db.query(Guard).filter(Guard.id == g2_id).first() is None
    assert db.query(User).filter(User.id == pu2_id).first() is None


def test_delete_guard_frontend_buttons_and_hooks(client: TestClient):
    html_res = client.get("/")
    assert html_res.status_code == 200
    assert "app.js?v=20261201_v26" in html_res.text

    js_res = client.get("/static/js/app.js?v=20261201_v26")
    assert js_res.status_code == 200
    js = js_res.text
    assert "async function deleteGuardRecord(" in js
    assert "window.deleteGuardRecord = deleteGuardRecord;" in js
    assert "deleteGuardRecord(${g.id}" in js
    assert "Delete Guard" in js
