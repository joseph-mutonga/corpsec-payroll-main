from datetime import timedelta
from sqlalchemy.orm import Session

from application.backend.app.core.security import create_access_token, get_password_hash
from application.backend.app.core.timezone import now_eat, today_eat
from application.backend.app.models.audit import AuditLog
from application.backend.app.models.call_center import GuardSMSMessage
from application.backend.app.models.guard import Guard
from application.backend.app.models.guard_access_link import GuardAccessLink
from application.backend.app.models.shift import Shift
from application.backend.app.models.site import Site
from application.backend.app.models.user import User, UserRole, UserStatus
from application.backend.app.services.guard_access_service import hash_access_token


def _mk_user(db: Session, email: str, role: str, phone: str) -> dict:
    u = db.query(User).filter(User.email == email).first()
    if not u:
        u = User(
            email=email,
            phone=phone,
            full_name=f"GA {role}",
            password_hash=get_password_hash("AdminPass123!"),
            role=role,
            status=UserStatus.ACTIVE.value,
        )
        db.add(u)
        db.commit()
        db.refresh(u)
    else:
        u.role = role
        u.status = UserStatus.ACTIVE.value
        db.commit()
        db.refresh(u)
    return {"user": u, "headers": {"Authorization": f"Bearer {create_access_token(subject=u.id, role=u.role)}"}}


def _extract_token(activation_url: str) -> str:
    return activation_url.rstrip("/").split("/")[-1]


def test_full_guard_access_links_lifecycle_and_security(client, db: Session):
    admin = _mk_user(db, "ga_admin@corpsec.co.ke", UserRole.ADMIN.value, "+254788000001")
    opmgr = _mk_user(db, "ga_opmgr@corpsec.co.ke", UserRole.OPERATIONAL_MANAGER.value, "+254788000002")
    sup_a = _mk_user(db, "ga_sup_a@corpsec.co.ke", UserRole.SUPERVISOR.value, "+254788000003")
    sup_b = _mk_user(db, "ga_sup_b@corpsec.co.ke", UserRole.SUPERVISOR.value, "+254788000004")
    staff = _mk_user(db, "ga_staff@corpsec.co.ke", UserRole.STAFF.value, "+254788000005")

    site_a = db.query(Site).filter(Site.site_name == "GA Site Alpha").first()
    if not site_a:
        site_a = Site(site_name="GA Site Alpha", location="Westlands", client_name="Alpha Client", supervisor_id=sup_a["user"].id)
        db.add(site_a)
        db.commit()
        db.refresh(site_a)

    site_b = db.query(Site).filter(Site.site_name == "GA Site Beta").first()
    if not site_b:
        site_b = Site(site_name="GA Site Beta", location="Kilimani", client_name="Beta Client", supervisor_id=sup_b["user"].id)
        db.add(site_b)
        db.commit()
        db.refresh(site_b)

    shift = db.query(Shift).filter(Shift.name == "GA Day Shift").first()
    if not shift:
        shift = Shift(name="GA Day Shift", shift_type="DAY", start_time="06:00", end_time="18:00", is_night_shift=False)
        db.add(shift)
        db.commit()
        db.refresh(shift)

    # 1. Admin/OpMgr registers Guard A -> automatic unique activation link generated
    res_g1 = client.post(
        "/api/v1/guards",
        json={
            "employee_number": "GA-001",
            "full_name": "John Kamau",
            "national_id": "88001001",
            "phone": "0788100101",
            "hire_date": today_eat().isoformat(),
            "site_id": site_a.id,
            "shift_id": shift.id,
            "supervisor_id": sup_a["user"].id,
        },
        headers=opmgr["headers"],
    )
    assert res_g1.status_code == 201, res_g1.text
    g1_data = res_g1.json()
    assert g1_data["access_link"] is not None
    url_1 = g1_data["access_link"]["activation_url"]
    assert "/guard-access/" in url_1
    tok_1 = _extract_token(url_1)
    assert len(tok_1) >= 40  # >= 256-bit urlsafe token

    # Verify DB stores SHA-256 hash + server-sealed token_encrypted (NEVER plaintext raw token)
    db_link_1 = db.query(GuardAccessLink).filter(GuardAccessLink.guard_id == g1_data["id"]).first()
    assert db_link_1 is not None
    assert db_link_1.token_hash == hash_access_token(tok_1)
    assert tok_1 not in db_link_1.token_hash
    assert db_link_1.token_encrypted and tok_1 not in db_link_1.token_encrypted
    # Verify AuditLog never contains raw token
    audit_rows = db.query(AuditLog).filter(AuditLog.target_id == str(g1_data["id"])).all()
    assert all(tok_1 not in (a.reason or "") and tok_1 not in (a.new_values or "") for a in audit_rows)

    # Verify WhatsApp +254 message payload prepared automatically
    wa_1 = g1_data["access_link"]["whatsapp"]
    assert wa_1["phone_e164"] == "+254788100101"
    assert url_1 in wa_1["message"]
    assert "wa.me/254788100101" in wa_1["wa_url"]

    # 2. Register Guard B at Site B -> distinct token & hash
    res_g2 = client.post(
        "/api/v1/guards",
        json={
            "employee_number": "GA-002",
            "full_name": "Peter Otieno",
            "national_id": "88001002",
            "phone": "0788100102",
            "hire_date": today_eat().isoformat(),
            "site_id": site_b.id,
            "shift_id": shift.id,
            "supervisor_id": sup_b["user"].id,
        },
        headers=admin["headers"],
    )
    assert res_g2.status_code == 201, res_g2.text
    g2_data = res_g2.json()
    tok_2 = _extract_token(g2_data["access_link"]["activation_url"])
    assert tok_2 != tok_1

    # 3. Scoped Supervisor A sees Guard A ONLY (and CANNOT access Guard B)
    list_sup_a = client.get("/api/v1/guard-access-links", headers=sup_a["headers"])
    assert list_sup_a.status_code == 200
    sup_a_gids = [i["guard_id"] for i in list_sup_a.json()["items"]]
    assert g1_data["id"] in sup_a_gids
    assert g2_data["id"] not in sup_a_gids

    # Unauthorized cross-supervisor checks -> 403
    assert client.get(f"/api/v1/guard-access-links/guard/{g2_data['id']}", headers=sup_a["headers"]).status_code == 403
    assert client.post(f"/api/v1/guard-access-links/guard/{g2_data['id']}/regenerate", headers=sup_a["headers"]).status_code == 403
    assert client.post(f"/api/v1/guard-access-links/guard/{g2_data['id']}/revoke", headers=sup_a["headers"]).status_code == 403
    assert client.post(f"/api/v1/guard-access-links/guard/{g2_data['id']}/send-sms", headers=sup_a["headers"]).status_code == 403

    # Supervisor cannot reset guard password directly -> 403
    assert client.post(f"/api/v1/guards/{g1_data['id']}/reset-password", json={}, headers=sup_a["headers"]).status_code == 403
    # Staff cannot access guard link management -> 403
    assert client.get("/api/v1/guard-access-links", headers=staff["headers"]).status_code == 403

    # 4. Supervisor A tracks WhatsApp share + dispatches SMS -> REUSES SAME personal link (no regeneration!)
    trk = client.post(f"/api/v1/guard-access-links/{db_link_1.id}/track-share", json={"channel": "WHATSAPP_SHARE"}, headers=sup_a["headers"])
    assert trk.status_code == 200
    assert trk.json()["sent_via"] == "WHATSAPP_SHARE"

    sms_res = client.post(f"/api/v1/guard-access-links/guard/{g1_data['id']}/send-sms", headers=sup_a["headers"])
    assert sms_res.status_code == 200, sms_res.text
    tok_after_sms = _extract_token(sms_res.json()["access_link"]["activation_url"])
    assert tok_after_sms == tok_1

    # Confirm ensure endpoint returns the exact same personal link
    ens_res = client.post(f"/api/v1/guard-access-links/guard/{g1_data['id']}/ensure", headers=sup_a["headers"])
    assert ens_res.status_code == 200
    assert _extract_token(ens_res.json()["access_link"]["activation_url"]) == tok_1

    # Confirm stored GuardSMSMessage redacted raw token
    sms_msg = db.query(GuardSMSMessage).order_by(GuardSMSMessage.id.desc()).first()
    assert sms_msg is not None
    assert tok_after_sms not in sms_msg.message_text

    # 5. Guard access page & verify-token + First-Time Terms & Conditions Gate
    page = client.get(f"/guard-access/{tok_after_sms}")
    assert page.status_code == 200
    assert "Personal Guard Access Activation" in page.text
    assert "Terms and Conditions" in page.text
    assert "live location" in page.text
    assert "btn-ga-decline" in page.text
    assert "btn-ga-accept" in page.text
    assert "guard-terms.js" in page.text
    assert page.headers.get("referrer-policy") == "no-referrer"

    terms_js = client.get("/static/js/guard-terms.js").text
    assert "START SHIFT" in terms_js.upper()
    assert "END SHIFT" in terms_js.upper()
    assert "live" in terms_js.lower() and "duty" in terms_js.lower()

    ver_ok = client.post("/api/v1/guard-access/verify-token", json={"token": tok_after_sms})
    assert ver_ok.status_code == 200
    assert ver_ok.json()["guard_name"] == "John Kamau"
    assert ver_ok.json()["employee_number"] == "GA-001"
    assert ver_ok.json()["terms_accepted"] is False
    assert "national_id" not in ver_ok.json()
    assert "basic_salary" not in ver_ok.json()

    # Before accepting Terms & Conditions: direct-login is blocked and declining stays blocked
    blocked_login = client.post("/api/v1/guard-access/direct-login", json={"token": tok_1})
    assert blocked_login.status_code == 403
    assert blocked_login.headers.get("X-Terms-Acceptance-Required") == "true"

    decline_res = client.post("/api/v1/guard-access/accept-terms", json={"token": tok_1, "accepted": False})
    assert decline_res.status_code == 400

    # 6. Guard clicks "I Accept" -> records acceptance and enters Guard A's account ONLY
    direct_ok = client.post("/api/v1/guard-access/accept-terms", json={"token": tok_1, "accepted": True})
    assert direct_ok.status_code == 200, direct_ok.text
    g1_jwt = direct_ok.json()["access_token"]
    assert direct_ok.json()["role"] == UserRole.GUARD.value
    assert direct_ok.json()["guard_id"] == g1_data["id"]
    assert direct_ok.json()["employee_number"] == "GA-001"
    assert direct_ok.json()["must_change_password"] is False
    assert direct_ok.json()["terms_accepted"] is True
    g1_headers = {"Authorization": f"Bearer {g1_jwt}"}

    # 7. Returning visit: verify-token shows terms_accepted=True & same link opens portal directly without re-prompting
    ver_after = client.post("/api/v1/guard-access/verify-token", json={"token": tok_1})
    assert ver_after.status_code == 200
    assert ver_after.json()["terms_accepted"] is True
    reuse_res = client.post("/api/v1/guard-access/direct-login", json={"token": tok_1})
    assert reuse_res.status_code == 200, reuse_res.text
    assert reuse_res.json()["guard_id"] == g1_data["id"]
    assert reuse_res.json()["must_change_password"] is False

    # Guard B link signs in ONLY to Guard B after accepting terms (strict single-guard isolation)
    g2_direct = client.post("/api/v1/guard-access/accept-terms", json={"token": tok_2, "accepted": True})
    assert g2_direct.status_code == 200
    assert g2_direct.json()["guard_id"] == g2_data["id"]
    assert g2_direct.json()["guard_id"] != g1_data["id"]

    # 8. Standard phone login also never forces password change
    login_res = client.post(
        "/api/v1/auth/login/guard",
        json={"phone": "0788100101", "password": "0788100101"},
    )
    assert login_res.status_code == 200, login_res.text
    assert login_res.json()["must_change_password"] is False

    # 9. Guard dashboard & strict data/financial isolation
    assert client.get("/api/v1/guard-portal/dashboard", headers=g1_headers).status_code == 200
    ov = client.get("/api/v1/guard-portal/self-overview", headers=g1_headers)
    assert ov.status_code == 200
    assert ov.json()["guard"]["employee_number"] == "GA-001"
    assert client.get(f"/api/v1/guards/{g2_data['id']}", headers=g1_headers).status_code == 403
    assert client.get("/api/v1/payroll/periods", headers=g1_headers).status_code == 403
    assert client.get("/api/v1/salary-advances", headers=g1_headers).status_code == 403
    assert client.get("/api/v1/guard-access-links", headers=g1_headers).status_code == 403

    # Supervisor still blocked from force-replacing guard links
    assert client.post(f"/api/v1/guard-access-links/guard/{g1_data['id']}/regenerate?force=true", headers=sup_a["headers"]).status_code == 403

    # 10. Revoked link rejection on Guard B
    rev_b = client.post(f"/api/v1/guard-access-links/guard/{g2_data['id']}/revoke", headers=sup_b["headers"])
    assert rev_b.status_code == 200
    assert rev_b.json()["revoked_count"] >= 1
    assert client.post("/api/v1/guard-access/verify-token", json={"token": tok_2}).status_code == 410
    assert client.post("/api/v1/guard-access/direct-login", json={"token": tok_2}).status_code == 410

    # 11. Existing legacy guard + Bulk generation preserves existing Guard A link!
    legacy_guard = Guard(
        employee_number="GA-LEGACY",
        full_name="Legacy Guard Unactivated",
        phone="0788100199",
        national_id="88001099",
        hire_date=today_eat(),
        primary_site_id=site_a.id,
        shift_id=shift.id,
        supervisor_id=sup_a["user"].id,
        status="ACTIVE",
    )
    db.add(legacy_guard)
    db.flush()
    legacy_user = User(
        full_name=legacy_guard.full_name,
        email="ga_legacy@corpsec.co.ke",
        phone=legacy_guard.phone,
        password_hash=get_password_hash("0788100199"),
        role=UserRole.GUARD.value,
        status=UserStatus.ACTIVE.value,
        must_change_password=False,
        guard_id=legacy_guard.id,
    )
    db.add(legacy_user)
    db.commit()

    bulk_res = client.post(
        "/api/v1/guard-access-links/bulk-generate",
        json={
            "guard_ids": [g1_data["id"], g2_data["id"], legacy_guard.id],
            "only_unactivated": False,
            "skip_with_active_link": True,
        },
        headers=opmgr["headers"],
    )
    assert bulk_res.status_code == 200, bulk_res.text
    bdata = bulk_res.json()
    gen_ids = [item["guard_id"] for item in bdata["generated_links"]]
    skip_ids = [item["guard_id"] for item in bdata["skipped"]]
    assert legacy_guard.id in gen_ids
    assert g2_data["id"] in gen_ids  # Had only revoked link -> gets fresh persistent link
    assert g1_data["id"] in skip_ids  # Already has persistent link -> skipped without regeneration!

    # Guard A's original persistent link STILL works!
    assert client.post("/api/v1/guard-access/direct-login", json={"token": tok_1}).status_code == 200

    # Supervisor blocked from bulk-generate across firm
    assert client.post("/api/v1/guard-access-links/bulk-generate", json={}, headers=sup_a["headers"]).status_code == 403

    # Frontend asset checks
    assert 'GUARD LOGIN ACCESS' in client.get("/static/js/app.js").text
    assert 'GUARD LOGIN LINKS' in client.get("/").text
    assert 'upcoming_shifts' in ov.json()
    assert 'documents' in ov.json()
    assert 'announcements' in ov.json()


def test_direct_guard_access_link_goes_straight_to_portal_without_verification(client, db: Session):
    """Opening a guard access link directly exchanges the token for a Guard Portal JWT with zero verification forms."""
    admin = _mk_user(db, "ga_direct_admin@corpsec.co.ke", UserRole.ADMIN.value, "+254788000099")
    res_g = client.post(
        "/api/v1/guards",
        json={
            "employee_number": "GA-DIRECT-1",
            "full_name": "Direct Link Guard",
            "national_id": "88009911",
            "phone": "0788109911",
            "initial_password": "AdminCreated123!",
            "hire_date": today_eat().isoformat(),
        },
        headers=admin["headers"],
    )
    assert res_g.status_code == 201, res_g.text
    g_data = res_g.json()
    tok = _extract_token(g_data["access_link"]["activation_url"])

    # Frontend HTML serves clean direct-redirect page without phone/password verification inputs
    page = client.get(f"/guard-access/{tok}")
    assert page.status_code == 200
    assert 'id="ga-activation-form"' not in page.text
    assert "guard-access.js" in page.text
    assert "guard-terms.js" in page.text

    # Before accepting terms, direct-login blocks cleanly; accept-terms grants JWT immediately
    assert client.post("/api/v1/guard-access/direct-login", json={"token": tok}).status_code == 403
    direct_res = client.post("/api/v1/guard-access/accept-terms", json={"token": tok, "accepted": True})
    assert direct_res.status_code == 200, direct_res.text
    d_body = direct_res.json()
    assert d_body["access_token"]
    assert d_body["role"] == UserRole.GUARD.value
    assert d_body["guard_id"] == g_data["id"]
    assert d_body["must_change_password"] is False
    assert d_body["terms_accepted"] is True

    # Verify Start shift / End shift buttons present on /portal
    portal_html = client.get("/portal").text
    assert 'id="btn-start-shift"' in portal_html
    assert 'id="btn-end-shift"' in portal_html
    assert "Start shift" in portal_html
    assert "End shift" in portal_html

    # Token gives immediate access to Guard Portal endpoints
    dash = client.get("/api/v1/guard-portal/dashboard", headers={"Authorization": f"Bearer {d_body['access_token']}"})
    assert dash.status_code == 200

    # Admin-created password still works on standard Guard Portal login
    pw_login = client.post(
        "/api/v1/auth/login/guard",
        json={"phone": "0788109911", "password": "AdminCreated123!"},
    )
    assert pw_login.status_code == 200

    # Persistent personal link stays reusable across repeated visits for the same guard
    reuse_direct = client.post("/api/v1/guard-access/direct-login", json={"token": tok})
    assert reuse_direct.status_code == 200
    assert reuse_direct.json()["guard_id"] == g_data["id"]
