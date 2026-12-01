from datetime import datetime, timedelta
import hashlib
import secrets
import urllib.parse
from typing import Any, Dict, List, Optional, Tuple
from fastapi import HTTPException, Request, status
from sqlalchemy.orm import Session

from application.backend.app.core.config import settings
from application.backend.app.core.phone import kenyan_phone_variants, normalize_kenyan_phone
from application.backend.app.core.security import create_access_token, get_password_hash
from application.backend.app.core.timezone import now_eat, to_eat_naive
from application.backend.app.models.audit import AuditLog
from application.backend.app.models.guard import Guard
from application.backend.app.models.guard_access_link import GuardAccessLink
from application.backend.app.models.shift import Shift
from application.backend.app.models.site import Site
from application.backend.app.models.user import User, UserRole, UserStatus
from application.backend.app.models.user_session import UserSession
from application.backend.app.services.voice_service import format_e164

LINK_STATUS_PENDING = "PENDING_ACTIVATION"
LINK_STATUS_USED = "USED"
LINK_STATUS_EXPIRED = "EXPIRED"
LINK_STATUS_REVOKED = "REVOKED"


def hash_access_token(raw_token: str) -> str:
    """Compute irreversible SHA-256 hex digest of an access token."""
    return hashlib.sha256((raw_token or "").strip().encode("utf-8")).hexdigest()


def resolve_guard_portal_origin(request: Optional[Request] = None) -> str:
    """Resolve HTTPS guard portal base origin without exposing admin host in production."""
    configured = (getattr(settings, "GUARD_PORTAL_PUBLIC_URL", None) or "").strip().rstrip("/")
    if configured:
        return configured

    if request is not None:
        fwd_host = (request.headers.get("x-forwarded-host") or request.headers.get("host") or "").strip()
        if fwd_host:
            host_lower = fwd_host.lower()
            if "corpsec.store" in host_lower:
                return "https://corpsec.store"
            proto = (request.headers.get("x-forwarded-proto") or request.url.scheme or "https").split(",")[0].strip().lower()
            if host_lower not in ("testserver", "localhost", "127.0.0.1") and not host_lower.startswith(("127.0.0.1:", "localhost:")):
                proto = "https"
            return f"{proto}://{fwd_host}"

    return "https://corpsec.store"


def build_guard_access_url(raw_token: str, request: Optional[Request] = None) -> str:
    """Build the guard's personal activation URL from origin and raw 256-bit token."""
    origin = resolve_guard_portal_origin(request)
    return f"{origin}/guard-access/{raw_token}"


def build_masked_guard_access_url(link_id: Optional[int], request: Optional[Request] = None) -> str:
    """Non-sensitive display URL placeholder when no raw token is in memory."""
    origin = resolve_guard_portal_origin(request)
    return f"{origin}/guard-access/••••••••"


def compute_guard_activation_state(guard: Guard, user: Optional[User]) -> Dict[str, Any]:
    """Determine activation state without invalidating existing active guard accounts."""
    if not user:
        return {
            "is_activated": False,
            "activation_status": "PENDING_ACTIVATION",
            "last_login": None,
            "activated_at": None,
        }

    act_ts = getattr(user, "activated_at", None)
    must_change = bool(getattr(user, "must_change_password", False))
    last_login = getattr(user, "last_login", None)
    is_activated = bool(act_ts is not None or last_login is not None or not must_change)

    return {
        "is_activated": is_activated,
        "activation_status": "ACTIVATED" if is_activated else "PENDING_ACTIVATION",
        "last_login": last_login.isoformat() if last_login else None,
        "activated_at": (act_ts or (last_login if is_activated else None)).isoformat()
        if (act_ts or (last_login if is_activated else None))
        else None,
    }


def compute_effective_link_status(
    link: Optional[GuardAccessLink],
    *,
    is_guard_activated: bool = False,
    now_dt: Optional[datetime] = None,
) -> Tuple[str, str]:
    """Return (canonical_status, display_label) for a guard access link."""
    if link is None:
        if is_guard_activated:
            return "ACTIVATED", "Activated"
        return "NOT_ISSUED", "Not Issued"

    cur = now_dt or now_eat()
    st = (link.status or "").upper()
    if st == LINK_STATUS_REVOKED:
        return LINK_STATUS_REVOKED, "Revoked"
    if st == LINK_STATUS_USED:
        return LINK_STATUS_USED, "Activated"
    if link.expires_at and cur > to_eat_naive(link.expires_at):
        return LINK_STATUS_EXPIRED, "Expired"
    if st == LINK_STATUS_EXPIRED:
        return LINK_STATUS_EXPIRED, "Expired"
    return LINK_STATUS_PENDING, "Active (Pending Activation)"


def build_whatsapp_share_payload(guard: Guard, activation_url: Optional[str] = None) -> Dict[str, Any]:
    """Prepare the Kenyan +254 WhatsApp click-to-chat message and URL for a guard."""
    e164 = format_e164(guard.phone) or ""
    wa_digits = e164.lstrip("+")
    link_line = activation_url or "[PERSONAL GUARD ACTIVATION LINK]"
    message = (
        f"Hello {guard.full_name},\n\n"
        f"Welcome to CorpSec Security Services.\n\n"
        f"Your Guard Portal account has been set up for you.\n\n"
        f"Tap the link below to open your Guard Dashboard directly:\n\n"
        f"{link_line}\n\n"
        f"For assistance, contact your supervisor.\n\n"
        f"CorpSec Security Services."
    )
    encoded_msg = urllib.parse.quote(message, safe="")
    wa_url = f"https://wa.me/{wa_digits}?text={encoded_msg}" if wa_digits else f"https://wa.me/?text={encoded_msg}"
    return {
        "phone_e164": e164 or guard.phone,
        "message": message,
        "wa_url": wa_url,
    }


def serialize_access_link_metadata(
    link: Optional[GuardAccessLink],
    *,
    is_guard_activated: bool = False,
    request: Optional[Request] = None,
    activation_url: Optional[str] = None,
) -> Optional[Dict[str, Any]]:
    """Serialize safe link metadata without ever exposing stored hash or guessing raw tokens."""
    if link is None:
        return None

    canon_status, display_status = compute_effective_link_status(link, is_guard_activated=is_guard_activated)
    return {
        "id": link.id,
        "link_reference": f"LNK-{link.id:05d}",
        "guard_id": link.guard_id,
        "status": canon_status,
        "display_status": display_status,
        "created_at": link.created_at.isoformat() if link.created_at else None,
        "expires_at": link.expires_at.isoformat() if link.expires_at else None,
        "used_at": link.used_at.isoformat() if link.used_at else None,
        "revoked_at": link.revoked_at.isoformat() if link.revoked_at else None,
        "last_sent_at": link.last_sent_at.isoformat() if link.last_sent_at else None,
        "sent_via": link.sent_via,
        "masked_url": build_masked_guard_access_url(link.id, request=request),
        "activation_url": activation_url,
    }


def revoke_guard_links(
    db: Session,
    guard_id: int,
    *,
    actor: Optional[User] = None,
    reason: str = "Revoked by authorized administrator",
    commit: bool = True,
) -> int:
    """Revoke all unused pending activation links for a guard without logging any token."""
    now_dt = now_eat()
    pending = (
        db.query(GuardAccessLink)
        .filter(
            GuardAccessLink.guard_id == guard_id,
            GuardAccessLink.status == LINK_STATUS_PENDING,
        )
        .all()
    )
    if not pending:
        return 0

    actor_id = getattr(actor, "id", None)
    for row in pending:
        row.status = LINK_STATUS_REVOKED
        row.revoked_at = now_dt
        row.revoked_by = actor_id

    db.add(AuditLog(
        user_id=actor_id,
        user_name=getattr(actor, "email", None) or "System",
        role=getattr(actor, "role", None) or "SYSTEM",
        action="REVOKE_GUARD_ACCESS_LINK",
        target_entity="Guard",
        target_id=str(guard_id),
        reason=f"{reason} (revoked {len(pending)} pending link(s))",
    ))
    if commit:
        db.commit()
    return len(pending)


def issue_guard_access_link(
    db: Session,
    guard: Guard,
    *,
    created_by_user: Optional[User] = None,
    created_by_user_id: Optional[int] = None,
    request: Optional[Request] = None,
    expire_hours: Optional[int] = None,
    revoke_existing: bool = True,
    sent_via: Optional[str] = "AUTO_ONBOARDING",
    commit: bool = True,
    is_regeneration: bool = False,
) -> Dict[str, Any]:
    """
    Create a cryptographically random >=256-bit single-use activation link for a guard.
    Only SHA-256 hash is persisted in the DB; raw activation_url is returned ephemerally in response.
    """
    now_dt = now_eat()
    eff_hours = expire_hours if expire_hours is not None else int(getattr(settings, "GUARD_ACCESS_LINK_EXPIRE_HOURS", 48) or 48)
    eff_hours = max(24, min(72, eff_hours))

    actor_id = created_by_user.id if created_by_user else created_by_user_id
    actor_email = created_by_user.email if created_by_user else "System"
    actor_role = created_by_user.role if created_by_user else "SYSTEM"

    if revoke_existing:
        pending = (
            db.query(GuardAccessLink)
            .filter(
                GuardAccessLink.guard_id == guard.id,
                GuardAccessLink.status == LINK_STATUS_PENDING,
            )
            .all()
        )
        for old_row in pending:
            old_row.status = LINK_STATUS_REVOKED
            old_row.revoked_at = now_dt
            old_row.revoked_by = actor_id

    # Generate 256-bit random token and ensure hash uniqueness across entire table
    raw_token = secrets.token_urlsafe(32)
    token_hash = hash_access_token(raw_token)
    while db.query(GuardAccessLink.id).filter(GuardAccessLink.token_hash == token_hash).first() is not None:
        raw_token = secrets.token_urlsafe(32)
        token_hash = hash_access_token(raw_token)

    link = GuardAccessLink(
        guard_id=guard.id,
        token_hash=token_hash,
        status=LINK_STATUS_PENDING,
        created_at=now_dt,
        expires_at=now_dt + timedelta(hours=eff_hours),
        created_by=actor_id,
        last_sent_at=now_dt if sent_via else None,
        sent_via=sent_via,
    )
    db.add(link)
    db.flush()

    db.add(AuditLog(
        user_id=actor_id,
        user_name=actor_email,
        role=actor_role,
        action="REGENERATE_GUARD_ACCESS_LINK" if is_regeneration else "GENERATE_GUARD_ACCESS_LINK",
        target_entity="Guard",
        target_id=str(guard.id),
        new_values=f"Issued LNK-{link.id:05d} (expires {link.expires_at.strftime('%Y-%m-%d %H:%M')} EAT)",
        reason=f"Personal guard self-activation link {'regenerated' if is_regeneration else 'generated'} for {guard.employee_number}",
    ))

    if commit:
        db.commit()
        db.refresh(link)

    activation_url = build_guard_access_url(raw_token, request=request)
    user_acc = db.query(User).filter(User.guard_id == guard.id).first()
    act_state = compute_guard_activation_state(guard, user_acc)
    meta = serialize_access_link_metadata(
        link,
        is_guard_activated=act_state["is_activated"],
        request=request,
        activation_url=activation_url,
    )
    wa = build_whatsapp_share_payload(guard, activation_url=activation_url)
    meta["whatsapp"] = wa
    return meta


def verify_guard_access_token(db: Session, raw_token: str) -> Tuple[GuardAccessLink, Guard, Optional[User]]:
    """Validate an incoming raw activation token via SHA-256 lookup."""
    clean = (raw_token or "").strip()
    if len(clean) < 16 or len(clean) > 256:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Invalid or unrecognized guard activation link.",
        )

    token_hash = hash_access_token(clean)
    link = db.query(GuardAccessLink).filter(GuardAccessLink.token_hash == token_hash).first()
    if not link:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Invalid or unrecognized guard activation link.",
        )

    cur = now_eat()
    if link.status == LINK_STATUS_REVOKED:
        raise HTTPException(
            status_code=status.HTTP_410_GONE,
            detail="This activation link has been revoked or replaced by a newer link. Contact your supervisor for the latest link.",
        )
    if link.status == LINK_STATUS_USED or link.used_at is not None:
        raise HTTPException(
            status_code=status.HTTP_410_GONE,
            detail="This activation link has already been used. Sign in normally on the Guard Portal using your phone number and password.",
        )
    if (link.expires_at and cur > to_eat_naive(link.expires_at)) or link.status == LINK_STATUS_EXPIRED:
        if link.status != LINK_STATUS_EXPIRED:
            link.status = LINK_STATUS_EXPIRED
            db.commit()
        raise HTTPException(
            status_code=status.HTTP_410_GONE,
            detail="This activation link has expired. Ask your supervisor or Operational Manager to issue a new activation link.",
        )

    guard = db.query(Guard).filter(Guard.id == link.guard_id).first()
    if not guard or (guard.status or "").upper() != "ACTIVE":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="This guard profile is inactive or suspended. Contact administration.",
        )

    user_acc = db.query(User).filter(User.guard_id == guard.id).first()
    if user_acc and (user_acc.status or "").upper() != UserStatus.ACTIVE.value:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="This guard portal account is currently suspended or inactive.",
        )

    return link, guard, user_acc


def _complete_guard_link_session(
    db: Session,
    *,
    link: GuardAccessLink,
    guard: Guard,
    user_acc: Optional[User],
    pw_hash: Optional[str] = None,
    ip_address: Optional[str] = None,
    user_agent: Optional[str] = None,
    audit_reason: Optional[str] = None,
) -> Dict[str, Any]:
    """Activate guard account, burn single-use link, create session & return Guard Portal JWT."""
    now_dt = now_eat()
    norm_guard_phone = normalize_kenyan_phone(guard.phone)

    if not user_acc:
        variants = kenyan_phone_variants(guard.phone)
        if variants:
            user_acc = db.query(User).filter(User.phone.in_(variants), User.role == UserRole.GUARD.value).first()
        if not user_acc:
            effective_pw_hash = pw_hash or get_password_hash(norm_guard_phone or guard.phone or secrets.token_urlsafe(16))
            candidate_email = (guard.email or f"{guard.employee_number.lower()}@corpsec.co.ke").strip().lower()
            user_acc = User(
                full_name=guard.full_name,
                email=candidate_email,
                phone=norm_guard_phone or guard.phone,
                password_hash=effective_pw_hash,
                role=UserRole.GUARD.value,
                status=UserStatus.ACTIVE.value,
                must_change_password=False,
                guard_id=guard.id,
                activated_at=now_dt,
                last_login=now_dt,
                created_at=now_dt,
                updated_at=now_dt,
            )
            db.add(user_acc)
            db.flush()

    if (user_acc.role or "").upper() != UserRole.GUARD.value:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Invalid account role linked to activation link.",
        )

    user_acc.guard_id = guard.id
    if pw_hash is not None:
        user_acc.password_hash = pw_hash
    user_acc.must_change_password = False
    user_acc.status = UserStatus.ACTIVE.value
    if not getattr(user_acc, "activated_at", None):
        user_acc.activated_at = now_dt
    user_acc.last_login = now_dt
    user_acc.updated_at = now_dt

    # Mark link USED (single-use) and revoke any other pending links for this guard
    link.status = LINK_STATUS_USED
    link.used_at = now_dt
    link.access_ip = (ip_address or "")[:64] or None
    link.access_user_agent = (user_agent or "")[:255] or None

    other_pending = (
        db.query(GuardAccessLink)
        .filter(
            GuardAccessLink.guard_id == guard.id,
            GuardAccessLink.id != link.id,
            GuardAccessLink.status == LINK_STATUS_PENDING,
        )
        .all()
    )
    for other in other_pending:
        other.status = LINK_STATUS_REVOKED
        other.revoked_at = now_dt

    session = UserSession(
        user_id=user_acc.id,
        login_time=now_dt,
        last_activity=now_dt,
        location_name="Guard Activation Portal",
        ip_address=ip_address,
        user_agent=(user_agent or "")[:500] or None,
        duration_seconds=0,
        is_active=True,
    )
    db.add(session)

    db.add(AuditLog(
        user_id=user_acc.id,
        user_name=user_acc.email,
        role=UserRole.GUARD.value,
        action="GUARD_ACCOUNT_ACTIVATED",
        target_entity="Guard",
        target_id=str(guard.id),
        reason=audit_reason or f"Guard {guard.employee_number} accessed Guard Portal via LNK-{link.id:05d}",
        ip_address=ip_address,
    ))

    db.commit()
    db.refresh(session)

    access_token = create_access_token(
        subject=user_acc.id,
        role=user_acc.role,
        data={"sub": str(user_acc.id), "role": user_acc.role, "email": user_acc.email, "guard_id": guard.id},
    )

    return {
        "access_token": access_token,
        "token_type": "bearer",
        "role": user_acc.role,
        "user_id": user_acc.id,
        "guard_id": guard.id,
        "employee_number": guard.employee_number,
        "email": user_acc.email,
        "full_name": guard.full_name,
        "session_id": session.id,
        "otp_required": False,
        "must_change_password": False,
        "message": "Your guard account is ready. Opening CorpSec Guard Portal.",
    }


def direct_login_guard_with_token(
    db: Session,
    *,
    raw_token: str,
    ip_address: Optional[str] = None,
    user_agent: Optional[str] = None,
) -> Dict[str, Any]:
    """Activate and sign a guard straight into /portal using their personal single-use link."""
    link, guard, user_acc = verify_guard_access_token(db, raw_token)
    return _complete_guard_link_session(
        db,
        link=link,
        guard=guard,
        user_acc=user_acc,
        pw_hash=None,
        ip_address=ip_address,
        user_agent=user_agent,
        audit_reason=f"Guard {guard.employee_number} opened Guard Portal directly via LNK-{link.id:05d}",
    )


def activate_guard_account_with_token(
    db: Session,
    *,
    raw_token: str,
    phone: str,
    new_password: str,
    confirm_password: str,
    ip_address: Optional[str] = None,
    user_agent: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Complete single-use first-time activation with explicit phone confirmation & new password.
    """
    if (new_password or "") != (confirm_password or ""):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Passwords do not match.")
    if len((new_password or "").strip()) < 6:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Password must be at least 6 characters long.",
        )

    link, guard, user_acc = verify_guard_access_token(db, raw_token)

    norm_input_phone = normalize_kenyan_phone(phone)
    norm_guard_phone = normalize_kenyan_phone(guard.phone)
    if norm_guard_phone:
        if not norm_input_phone or norm_input_phone != norm_guard_phone:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Registered phone number verification failed for this activation link.",
            )
    else:
        if (phone or "").strip() != (guard.phone or "").strip():
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Registered phone number verification failed for this activation link.",
            )

    # Disallow trivial password equal to guard phone number
    norm_pw_phone = normalize_kenyan_phone(new_password)
    if (norm_guard_phone and norm_pw_phone and norm_pw_phone == norm_guard_phone) or (
        guard.phone and new_password.strip() == guard.phone.strip()
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="For security, please choose a password different from your phone number.",
        )

    return _complete_guard_link_session(
        db,
        link=link,
        guard=guard,
        user_acc=user_acc,
        pw_hash=get_password_hash(new_password),
        ip_address=ip_address,
        user_agent=user_agent,
        audit_reason=f"Guard {guard.employee_number} completed self-activation via LNK-{link.id:05d}",
    )
