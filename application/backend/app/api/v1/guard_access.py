from typing import List, Optional
from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from pydantic import BaseModel, Field
from sqlalchemy import or_
from sqlalchemy.orm import Session, joinedload

from application.backend.app.api.deps import (
    get_db,
    is_operational_manager_role,
    is_supervisor_role,
    require_admin_or_supervisor,
    require_operations_access,
)
from application.backend.app.api.v1.attendance import is_guard_under_supervisor
from application.backend.app.core.limiter import limiter
from application.backend.app.core.timezone import now_eat
from application.backend.app.models.audit import AuditLog
from application.backend.app.models.guard import Guard
from application.backend.app.models.guard_access_link import GuardAccessLink
from application.backend.app.models.shift import Shift
from application.backend.app.models.site import Site
from application.backend.app.models.user import User, UserRole
from application.backend.app.services.guard_access_service import (
    GUARD_TERMS_VERSION,
    LINK_STATUS_ACTIVE,
    LINK_STATUS_PENDING,
    activate_guard_account_with_token,
    build_whatsapp_share_payload,
    compute_effective_link_status,
    compute_guard_activation_state,
    decrypt_access_token,
    direct_login_guard_with_token,
    issue_guard_access_link,
    revoke_guard_links,
    serialize_access_link_metadata,
    verify_guard_access_token,
)
from application.backend.app.services.sms_service import GuardSMSService
from application.backend.app.services.voice_service import format_e164

router = APIRouter(tags=["Guard Personal Access Links"])


class VerifyTokenPayload(BaseModel):
    token: str = Field(..., min_length=16, max_length=256)
    accept_terms: bool = False


class AcceptTermsPayload(BaseModel):
    token: str = Field(..., min_length=16, max_length=256)
    accepted: bool = True
    terms_version: Optional[str] = None


class ActivateAccountPayload(BaseModel):
    token: str = Field(..., min_length=16, max_length=256)
    phone: str = Field(..., min_length=6, max_length=30)
    new_password: str = Field(..., min_length=6, max_length=128)
    confirm_password: str = Field(..., min_length=6, max_length=128)


class TrackSharePayload(BaseModel):
    channel: str = Field("WHATSAPP_SHARE", max_length=32)


class BulkGenerateLinksPayload(BaseModel):
    guard_ids: Optional[List[int]] = None
    only_unactivated: bool = True
    skip_with_active_link: bool = True


def _authorize_guard_scope(db: Session, current_user: User, guard: Guard) -> None:
    """Enforce Admin/HR/OpMgr global access vs Supervisor scoped access."""
    if is_supervisor_role(current_user.role):
        if not is_guard_under_supervisor(db, guard.id, current_user.id, guard.primary_site_id):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="You are not authorized to access login links for guards outside your supervision scope.",
            )
    elif (current_user.role or "").strip().upper() not in (
        UserRole.ADMIN.value,
        UserRole.HR.value,
        UserRole.OPERATIONAL_MANAGER.value,
        "OPERATIONAL MANAGER",
        "HR MANAGER",
        "SYSTEM ADMIN",
        "SUPER ADMIN",
    ):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Insufficient privileges to manage guard access links.",
        )


def _load_guard_links_map(db: Session, guard_ids: List[int]) -> dict[int, List[GuardAccessLink]]:
    if not guard_ids:
        return {}
    rows = (
        db.query(GuardAccessLink)
        .filter(GuardAccessLink.guard_id.in_(guard_ids))
        .order_by(GuardAccessLink.created_at.desc(), GuardAccessLink.id.desc())
        .all()
    )
    grouped: dict[int, List[GuardAccessLink]] = {}
    for row in rows:
        grouped.setdefault(row.guard_id, []).append(row)
    return grouped


def _pick_preferred_link(links: List[GuardAccessLink]) -> Optional[GuardAccessLink]:
    if not links:
        return None
    non_revoked = [l for l in links if (l.status or "").upper() != "REVOKED" and l.revoked_at is None]
    for l in non_revoked:
        if decrypt_access_token(getattr(l, "token_encrypted", None)):
            return l
    return non_revoked[0] if non_revoked else links[0]


def _build_guard_access_summary(
    guard: Guard,
    user_acc: Optional[User],
    links: List[GuardAccessLink],
    request: Optional[Request] = None,
) -> dict:
    act_state = compute_guard_activation_state(guard, user_acc)
    latest_link = _pick_preferred_link(links)
    latest_meta = serialize_access_link_metadata(
        latest_link,
        is_guard_activated=act_state["is_activated"],
        request=request,
    )
    eff_status, eff_label = compute_effective_link_status(
        latest_link,
        is_guard_activated=act_state["is_activated"],
    )
    wa_template = build_whatsapp_share_payload(
        guard,
        activation_url=latest_meta.get("activation_url") if latest_meta else None,
    )
    return {
        "guard_id": guard.id,
        "guard_name": guard.full_name,
        "employee_number": guard.employee_number,
        "phone": guard.phone,
        "phone_e164": format_e164(guard.phone) or guard.phone,
        "site_id": guard.primary_site_id,
        "site_name": guard.site.site_name if guard.site else "Unassigned",
        "shift_name": guard.shift.name if guard.shift else "Unassigned",
        "guard_status": guard.status,
        "is_activated": act_state["is_activated"],
        "activation_status": act_state["activation_status"],
        "activated_at": act_state["activated_at"],
        "last_login": act_state["last_login"],
        "link_status": eff_status,
        "link_status_label": eff_label,
        "latest_link": latest_meta,
        "whatsapp_phone": wa_template["phone_e164"],
    }


# ── Public Rate-Limited Activation Endpoints ─────────────────────────────────


@router.post("/guard-access/verify-token")
@limiter.limit("15/1minute")
def verify_guard_access_link_token(
    request: Request,
    payload: VerifyTokenPayload,
    db: Session = Depends(get_db),
):
    """Validate a personal guard activation link token and return non-sensitive guard onboarding info."""
    link, guard, user_acc = verify_guard_access_token(db, payload.token)
    site = db.query(Site).filter(Site.id == guard.primary_site_id).first() if guard.primary_site_id else None
    shift = db.query(Shift).filter(Shift.id == guard.shift_id).first() if guard.shift_id else None
    act_state = compute_guard_activation_state(guard, user_acc)
    return {
        "valid": True,
        "guard_id": guard.id,
        "guard_name": guard.full_name,
        "employee_number": guard.employee_number,
        "site_name": site.site_name if site else "Assigned Site",
        "shift_name": shift.name if shift else "Assigned Shift",
        "link_reference": f"LNK-{link.id:05d}",
        "expires_at": link.expires_at.isoformat() if link.expires_at else None,
        "is_already_activated": act_state["is_activated"],
        "terms_accepted": bool(user_acc and getattr(user_acc, "terms_accepted_at", None) is not None),
        "terms_version": GUARD_TERMS_VERSION,
        "requires_phone_verification": False,
    }


@router.post("/guard-access/direct-login")
@limiter.limit("15/1minute")
def direct_guard_portal_login_via_link(
    request: Request,
    payload: VerifyTokenPayload,
    db: Session = Depends(get_db),
):
    """Sign a guard into /portal with their personal link once Terms & Conditions have been accepted."""
    ip_addr = request.client.host if request.client else None
    user_agent = request.headers.get("user-agent", "") if request.headers else None
    return direct_login_guard_with_token(
        db,
        raw_token=payload.token,
        ip_address=ip_addr,
        user_agent=user_agent,
        accept_terms=bool(payload.accept_terms),
    )


@router.post("/guard-access/accept-terms")
@limiter.limit("15/1minute")
def accept_guard_portal_terms_via_link(
    request: Request,
    payload: AcceptTermsPayload,
    db: Session = Depends(get_db),
):
    """Record first-time Terms & Conditions acceptance for the personal guard link and open Guard Portal."""
    if not payload.accepted:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="You must accept the Terms and Conditions to enter the Guard Portal.",
        )
    ip_addr = request.client.host if request.client else None
    user_agent = request.headers.get("user-agent", "") if request.headers else None
    return direct_login_guard_with_token(
        db,
        raw_token=payload.token,
        ip_address=ip_addr,
        user_agent=user_agent,
        accept_terms=True,
    )


@router.post("/guard-access/activate")
@limiter.limit("8/1minute")
def activate_guard_via_link(
    request: Request,
    payload: ActivateAccountPayload,
    db: Session = Depends(get_db),
):
    """Verify phone identity, set personal password, activate guard account, and sign in to Guard Portal."""
    ip_addr = request.client.host if request.client else None
    user_agent = request.headers.get("user-agent", "") if request.headers else None
    return activate_guard_account_with_token(
        db,
        raw_token=payload.token,
        phone=payload.phone,
        new_password=payload.new_password,
        confirm_password=payload.confirm_password,
        ip_address=ip_addr,
        user_agent=user_agent,
    )


# ── Authorized Management & Scoped Supervisor Endpoints ──────────────────────


@router.get("/guard-access-links")
def list_guard_access_links(
    request: Request,
    search: Optional[str] = Query(None),
    status_filter: Optional[str] = Query(None, alias="status"),
    site_id: Optional[int] = Query(None),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_supervisor),
):
    """
    List guard activation status and access link summaries.
    - Admin, HR, Operational Manager: company-wide scope.
    - Supervisor: strictly scoped to guards/sites assigned to them.
    """
    q = db.query(Guard).options(joinedload(Guard.site), joinedload(Guard.shift))
    if is_supervisor_role(current_user.role):
        sup_site_ids = [s[0] for s in db.query(Site.id).filter(Site.supervisor_id == current_user.id).all()]
        if sup_site_ids:
            q = q.filter(or_(Guard.supervisor_id == current_user.id, Guard.primary_site_id.in_(sup_site_ids)))
        else:
            q = q.filter(Guard.supervisor_id == current_user.id)

    if site_id:
        q = q.filter(Guard.primary_site_id == site_id)
    if search and search.strip():
        s_term = f"%{search.strip()}%"
        q = q.filter(
            or_(
                Guard.full_name.ilike(s_term),
                Guard.employee_number.ilike(s_term),
                Guard.phone.ilike(s_term),
            )
        )

    guards = q.filter(Guard.status == "ACTIVE").order_by(Guard.id.desc()).all()
    gids = [g.id for g in guards]
    users_by_gid = {
        u.guard_id: u for u in (db.query(User).filter(User.guard_id.in_(gids)).all() if gids else [])
    }
    links_map = _load_guard_links_map(db, gids)

    items = []
    activated_cnt = 0
    pending_cnt = 0
    expired_cnt = 0
    revoked_cnt = 0
    st_up = (status_filter or "").strip().upper()

    for g in guards:
        row = _build_guard_access_summary(g, users_by_gid.get(g.id), links_map.get(g.id, []), request=request)
        if row["is_activated"]:
            activated_cnt += 1
        else:
            pending_cnt += 1
        if row["link_status"] == "EXPIRED":
            expired_cnt += 1
        elif row["link_status"] == "REVOKED":
            revoked_cnt += 1

        if st_up and st_up != "ALL":
            if st_up == "ACTIVATED" and not row["is_activated"]:
                continue
            elif st_up == "PENDING" and row["is_activated"]:
                continue
            elif st_up in ("PENDING_ACTIVATION", "EXPIRED", "REVOKED", "NOT_ISSUED") and row["link_status"] != st_up:
                continue
        items.append(row)

    return {
        "summary": {
            "total_guards": len(guards),
            "activated_count": activated_cnt,
            "pending_activation_count": pending_cnt,
            "expired_links_count": expired_cnt,
            "revoked_links_count": revoked_cnt,
        },
        "items": items,
    }


@router.get("/guard-access-links/guard/{guard_id}")
def get_single_guard_access_details(
    guard_id: int,
    request: Request,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_supervisor),
):
    """Retrieve a single guard's login access status, active link metadata, and historical link audit trail."""
    guard = (
        db.query(Guard)
        .options(joinedload(Guard.site), joinedload(Guard.shift))
        .filter(Guard.id == guard_id)
        .first()
    )
    if not guard:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Guard not found")
    _authorize_guard_scope(db, current_user, guard)

    user_acc = db.query(User).filter(User.guard_id == guard.id).first()
    links = (
        db.query(GuardAccessLink)
        .filter(GuardAccessLink.guard_id == guard.id)
        .order_by(GuardAccessLink.created_at.desc(), GuardAccessLink.id.desc())
        .all()
    )
    summary = _build_guard_access_summary(guard, user_acc, links, request=request)

    creator_ids = {l.created_by for l in links if l.created_by} | {l.revoked_by for l in links if l.revoked_by}
    user_lookup = {
        u.id: (u.full_name or u.email)
        for u in (db.query(User).filter(User.id.in_(list(creator_ids))).all() if creator_ids else [])
    }

    history = []
    for l in links:
        meta = serialize_access_link_metadata(l, is_guard_activated=summary["is_activated"], request=request)
        meta["created_by_name"] = user_lookup.get(l.created_by, "System") if l.created_by else "System"
        meta["revoked_by_name"] = user_lookup.get(l.revoked_by) if l.revoked_by else None
        meta["access_ip"] = l.access_ip
        history.append(meta)

    audit_events = (
        db.query(AuditLog)
        .filter(
            AuditLog.target_entity == "Guard",
            AuditLog.target_id == str(guard.id),
            AuditLog.action.in_([
                "GENERATE_GUARD_ACCESS_LINK",
                "REGENERATE_GUARD_ACCESS_LINK",
                "REVOKE_GUARD_ACCESS_LINK",
                "SHARE_GUARD_ACCESS_LINK",
                "SEND_GUARD_ACCESS_SMS",
                "GUARD_ACCOUNT_ACTIVATED",
            ]),
        )
        .order_by(AuditLog.timestamp.desc(), AuditLog.id.desc())
        .limit(20)
        .all()
    )

    summary["history"] = history
    summary["audit_events"] = [
        {
            "id": a.id,
            "action": a.action,
            "actor": a.user_name,
            "role": a.role,
            "reason": a.reason,
            "timestamp": a.timestamp.isoformat() if a.timestamp else None,
        }
        for a in audit_events
    ]
    return summary


@router.post("/guard-access-links/guard/{guard_id}/ensure")
def ensure_guard_access_link_endpoint(
    guard_id: int,
    request: Request,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_supervisor),
):
    """
    Return the guard's existing persistent personal link URL without regenerating it,
    or issue one permanent link if none exists or its sealed copy is unavailable.
    """
    guard = db.query(Guard).options(joinedload(Guard.site)).filter(Guard.id == guard_id).first()
    if not guard:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Guard not found")
    if (guard.status or "").upper() != "ACTIVE":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Cannot issue an access link for an inactive or suspended guard.")

    _authorize_guard_scope(db, current_user, guard)
    meta = issue_guard_access_link(
        db,
        guard,
        created_by_user=current_user,
        request=request,
        revoke_existing=False,
        sent_via="MANUAL_COPY",
        commit=True,
        is_regeneration=False,
        require_recoverable_url=True,
    )
    return {
        "status": "SUCCESS",
        "guard_id": guard.id,
        "guard_name": guard.full_name,
        "employee_number": guard.employee_number,
        "access_link": meta,
    }


@router.post("/guard-access-links/guard/{guard_id}/regenerate")
def regenerate_guard_access_link_endpoint(
    guard_id: int,
    request: Request,
    force: bool = Query(False),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_supervisor),
):
    """
    Return existing persistent guard link unless `force=true` is explicitly requested by Admin/HR/OpMgr.
    """
    guard = db.query(Guard).options(joinedload(Guard.site)).filter(Guard.id == guard_id).first()
    if not guard:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Guard not found")
    if (guard.status or "").upper() != "ACTIVE":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Cannot issue an access link for an inactive or suspended guard.")

    _authorize_guard_scope(db, current_user, guard)
    if force and is_supervisor_role(current_user.role):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only Admin, HR, or Operational Manager can replace an existing guard access link.",
        )

    meta = issue_guard_access_link(
        db,
        guard,
        created_by_user=current_user,
        request=request,
        revoke_existing=bool(force),
        sent_via="REGENERATED" if force else "MANUAL_COPY",
        commit=True,
        is_regeneration=bool(force),
        require_recoverable_url=True,
    )
    return {
        "status": "SUCCESS",
        "guard_id": guard.id,
        "guard_name": guard.full_name,
        "employee_number": guard.employee_number,
        "access_link": meta,
    }


@router.post("/guard-access-links/guard/{guard_id}/revoke")
def revoke_guard_access_link_endpoint(
    guard_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_supervisor),
):
    """Revoke any pending unused activation links for a guard."""
    guard = db.query(Guard).filter(Guard.id == guard_id).first()
    if not guard:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Guard not found")
    _authorize_guard_scope(db, current_user, guard)

    revoked_count = revoke_guard_links(
        db,
        guard.id,
        actor=current_user,
        reason=f"Manual revocation by {current_user.role}",
        commit=True,
    )
    return {"status": "SUCCESS", "guard_id": guard.id, "revoked_count": revoked_count}


@router.post("/guard-access-links/guard/{guard_id}/send-sms")
def send_guard_access_link_via_sms(
    guard_id: int,
    request: Request,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_supervisor),
):
    """Send the guard's persistent personal portal access link via SMS without regenerating active links."""
    guard = db.query(Guard).filter(Guard.id == guard_id).first()
    if not guard:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Guard not found")
    if (guard.status or "").upper() != "ACTIVE":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Guard is not active.")
    _authorize_guard_scope(db, current_user, guard)

    meta = issue_guard_access_link(
        db,
        guard,
        created_by_user=current_user,
        request=request,
        revoke_existing=False,
        sent_via="SMS",
        commit=True,
        is_regeneration=False,
        require_recoverable_url=True,
    )
    activation_url = meta["activation_url"]
    sms_text = (
        f"Hello {guard.full_name}, open your CorpSec Guard Portal using your personal link: {activation_url} "
        f"(for your account only, no password required). Support: contact your supervisor."
    )
    redacted_text = (
        f"Hello {guard.full_name}, CorpSec Guard activation link {meta['link_reference']} "
        f"dispatched via SMS (token redacted for security)."
    )
    try:
        sms_res = GuardSMSService.send_guard_sms(
            db,
            sender=current_user,
            message_text=sms_text,
            recipient_type="SPECIFIED",
            guard_ids=[guard.id],
            category="ACTIVATION_LINK",
            stored_text_override=redacted_text,
        )
    except ValueError as ve:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(ve))

    db.add(AuditLog(
        user_id=current_user.id,
        user_name=current_user.email,
        role=current_user.role,
        action="SEND_GUARD_ACCESS_SMS",
        target_entity="Guard",
        target_id=str(guard.id),
        reason=f"Dispatched {meta['link_reference']} via SMS ({sms_res.get('provider')})",
    ))
    db.commit()

    return {
        "status": "SUCCESS",
        "guard_id": guard.id,
        "guard_name": guard.full_name,
        "provider": sms_res.get("provider"),
        "delivered_count": sms_res.get("delivered_count", 0),
        "access_link": meta,
    }


@router.post("/guard-access-links/{link_id}/track-share")
def track_guard_access_link_share(
    link_id: int,
    payload: TrackSharePayload,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_supervisor),
):
    """Audit when an authorized supervisor or manager copies or opens WhatsApp to share a link."""
    link = db.query(GuardAccessLink).filter(GuardAccessLink.id == link_id).first()
    if not link:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Access link record not found")
    guard = db.query(Guard).filter(Guard.id == link.guard_id).first()
    if not guard:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Guard not found")
    _authorize_guard_scope(db, current_user, guard)

    channel = (payload.channel or "WHATSAPP_SHARE").strip().upper()[:32]
    link.last_sent_at = now_eat()
    link.sent_via = channel
    db.add(AuditLog(
        user_id=current_user.id,
        user_name=current_user.email,
        role=current_user.role,
        action="SHARE_GUARD_ACCESS_LINK",
        target_entity="Guard",
        target_id=str(guard.id),
        reason=f"Initiated {channel} share for LNK-{link.id:05d}",
    ))
    db.commit()
    return {"status": "SUCCESS", "link_id": link.id, "sent_via": link.sent_via, "last_sent_at": link.last_sent_at.isoformat()}


@router.post("/guard-access-links/bulk-generate")
def bulk_generate_guard_access_links(
    request: Request,
    payload: BulkGenerateLinksPayload,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_operations_access),
):
    """
    Authorized Admin / HR / Operational Manager action to safely generate individual activation links
    for existing unactivated guards without altering passwords or creating duplicate accounts.
    """
    q = db.query(Guard).filter(Guard.status == "ACTIVE")
    if payload.guard_ids:
        q = q.filter(Guard.id.in_(payload.guard_ids))
    guards = q.order_by(Guard.id.asc()).all()

    gids = [g.id for g in guards]
    users_by_gid = {
        u.guard_id: u for u in (db.query(User).filter(User.guard_id.in_(gids)).all() if gids else [])
    }
    links_map = _load_guard_links_map(db, gids)

    generated_links = []
    skipped = []
    errors = []

    for g in guards:
        try:
            u = users_by_gid.get(g.id)
            act_state = compute_guard_activation_state(g, u)
            if payload.only_unactivated and act_state["is_activated"]:
                skipped.append({
                    "guard_id": g.id,
                    "guard_name": g.full_name,
                    "employee_number": g.employee_number,
                    "reason": "Already activated — existing credentials preserved.",
                })
                continue

            existing_links = links_map.get(g.id, [])
            non_revoked_links = [l for l in existing_links if (l.status or "").upper() != "REVOKED" and l.revoked_at is None]
            if payload.skip_with_active_link and non_revoked_links:
                skipped.append({
                    "guard_id": g.id,
                    "guard_name": g.full_name,
                    "employee_number": g.employee_number,
                    "reason": "Persistent personal access link already exists.",
                })
                continue

            meta = issue_guard_access_link(
                db,
                g,
                created_by_user=current_user,
                request=request,
                revoke_existing=False,
                sent_via="BULK_GENERATE",
                commit=True,
                is_regeneration=False,
            )
            generated_links.append({
                "guard_id": g.id,
                "guard_name": g.full_name,
                "employee_number": g.employee_number,
                "phone": g.phone,
                "access_link": meta,
            })
        except Exception as err:
            errors.append({
                "guard_id": g.id,
                "guard_name": g.full_name,
                "employee_number": g.employee_number,
                "error": str(err),
            })

    return {
        "status": "COMPLETED",
        "generated_count": len(generated_links),
        "skipped_count": len(skipped),
        "failed_count": len(errors),
        "generated_links": generated_links,
        "skipped": skipped,
        "errors": errors,
    }
