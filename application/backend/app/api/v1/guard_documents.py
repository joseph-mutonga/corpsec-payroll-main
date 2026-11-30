import os
import re
import secrets
import datetime
import mimetypes
from typing import List, Optional
from fastapi import APIRouter, Depends, HTTPException, Query, UploadFile, File, Form, status
from fastapi.responses import FileResponse
from pydantic import BaseModel
from sqlalchemy import or_
from sqlalchemy.orm import Session, joinedload

from application.backend.app.api.deps import (
    get_db, get_current_user, require_operations_access, require_admin_or_supervisor, is_supervisor_role
)
from application.backend.app.core.timezone import today_eat
from application.backend.app.models.guard import Guard
from application.backend.app.models.site import Site
from application.backend.app.models.user import User, UserRole
from application.backend.app.models.guard_document import GuardDocument
from application.backend.app.models.audit import AuditLog

router = APIRouter(tags=["Guard Documents & Compliance"])

GUARD_DOCS_DIR = os.path.join(os.getcwd(), "uploads", "guard_documents")
os.makedirs(GUARD_DOCS_DIR, exist_ok=True)

ALLOWED_DOC_EXTS = {".pdf", ".jpg", ".jpeg", ".png", ".webp", ".doc", ".docx"}
VALID_VERIFICATION_STATUSES = {"PENDING", "VERIFIED", "REJECTED"}
MANDATORY_DOC_TYPES = ["NATIONAL_ID", "GOOD_CONDUCT", "PSRA_LICENSE", "MEDICAL_CERT", "CONTRACT"]
DOC_TYPE_LABELS = {
    "NATIONAL_ID": "National ID",
    "GOOD_CONDUCT": "Certificate of Good Conduct",
    "PSRA_LICENSE": "PSRA Licence / Registration",
    "TRAINING_CERT": "Security Training Certificate",
    "MEDICAL_CERT": "Medical Fitness Certificate",
    "CONTRACT": "Employment / Deployment Contract",
    "OTHER": "Other Compliance Document",
}


class GuardDocumentVerifyPayload(BaseModel):
    verification_status: str
    verification_notes: Optional[str] = None


def _parse_optional_date(val: Optional[str]) -> Optional[datetime.date]:
    if not val or not str(val).strip():
        return None
    clean = str(val).strip()[:10]
    try:
        return datetime.date.fromisoformat(clean)
    except ValueError:
        raise HTTPException(status_code=400, detail=f"Invalid date format '{val}'. Expected YYYY-MM-DD.")


def _supervisor_guard_ids(db: Session, supervisor_user_id: int) -> set[int]:
    sup_site_ids = [s[0] for s in db.query(Site.id).filter(Site.supervisor_id == supervisor_user_id).all()]
    filters = [Guard.supervisor_id == supervisor_user_id]
    if sup_site_ids:
        filters.append(Guard.primary_site_id.in_(sup_site_ids))
    return {g[0] for g in db.query(Guard.id).filter(or_(*filters)).all()}


def _authorize_guard_doc_access(db: Session, current_user: User, guard_id: int, write_verify: bool = False) -> Guard:
    guard = db.query(Guard).options(joinedload(Guard.site)).filter(Guard.id == guard_id).first()
    if not guard:
        raise HTTPException(status_code=404, detail="Guard not found")

    role_upper = (current_user.role or "").strip().upper()
    if role_upper == UserRole.GUARD.value:
        if write_verify or current_user.guard_id != guard_id:
            raise HTTPException(status_code=403, detail="Unauthorized to access or modify guard documents.")
        return guard

    if role_upper in [
        UserRole.ADMIN.value, UserRole.HR.value, UserRole.OPERATIONAL_MANAGER.value,
        "OPERATIONAL MANAGER", "HR MANAGER", "SYSTEM ADMIN", "SUPER ADMIN"
    ]:
        return guard

    if role_upper == UserRole.SUPERVISOR.value:
        if write_verify:
            raise HTTPException(status_code=403, detail="Verification status updates require Operations Manager, HR, or Admin privileges.")
        if guard_id not in _supervisor_guard_ids(db, current_user.id):
            raise HTTPException(status_code=403, detail="Unauthorized to access documents for guards outside your supervision.")
        return guard

    raise HTTPException(status_code=403, detail="Insufficient privileges to access guard documents.")


def _serialize_guard_doc(doc: GuardDocument, today: datetime.date) -> dict:
    expiry = doc.expiry_date
    days_left = (expiry - today).days if expiry else None
    is_expired = bool(expiry and expiry < today)
    is_expiring_soon = bool(expiry and today <= expiry <= (today + datetime.timedelta(days=30)))
    return {
        "id": doc.id,
        "guard_id": doc.guard_id,
        "guard_name": doc.guard.full_name if doc.guard else None,
        "employee_number": doc.guard.employee_number if doc.guard else None,
        "site_name": doc.guard.site.site_name if (doc.guard and doc.guard.site) else None,
        "document_type": doc.document_type,
        "document_type_label": DOC_TYPE_LABELS.get(doc.document_type, doc.document_type),
        "title": doc.title,
        "document_number": doc.document_number,
        "issue_date": doc.issue_date.isoformat() if doc.issue_date else None,
        "expiry_date": doc.expiry_date.isoformat() if doc.expiry_date else None,
        "days_to_expiry": days_left,
        "is_expired": is_expired,
        "is_expiring_soon": is_expiring_soon,
        "verification_status": doc.verification_status,
        "verified_by_id": doc.verified_by_id,
        "verified_by_name": (doc.verified_by.full_name or doc.verified_by.email) if doc.verified_by else None,
        "verified_at": doc.verified_at.isoformat() if doc.verified_at else None,
        "verification_notes": doc.verification_notes,
        "notes": doc.notes,
        "filename": doc.filename,
        "file_size_bytes": doc.file_size_bytes,
        "mime_type": doc.mime_type,
        "uploaded_by_id": doc.uploaded_by_id,
        "uploaded_by_name": (doc.uploaded_by.full_name or doc.uploaded_by.email) if doc.uploaded_by else None,
        "created_at": doc.created_at.isoformat() if doc.created_at else None,
        "updated_at": doc.updated_at.isoformat() if doc.updated_at else None,
    }


@router.get("/guard-documents/compliance-summary")
def get_guard_documents_compliance_summary(
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_supervisor)
):
    """Company-wide (or Supervisor-scoped) summary of missing, expired, expiring-soon, and pending guard documents."""
    today = today_eat()
    soon_cutoff = today + datetime.timedelta(days=30)

    guards_q = db.query(Guard).options(joinedload(Guard.site)).filter(Guard.status == "ACTIVE")
    if is_supervisor_role(current_user.role):
        sup_ids = _supervisor_guard_ids(db, current_user.id)
        if not sup_ids:
            return {
                "total_active_guards": 0,
                "guards_with_missing_documents": 0,
                "expired_documents_count": 0,
                "expiring_soon_documents_count": 0,
                "pending_verification_count": 0,
                "mandatory_types": MANDATORY_DOC_TYPES,
                "missing_documents": [],
                "expired_documents": [],
                "expiring_soon_documents": [],
                "pending_verification_documents": [],
            }
        guards_q = guards_q.filter(Guard.id.in_(sup_ids))

    active_guards = guards_q.order_by(Guard.full_name.asc()).all()
    guard_ids = [g.id for g in active_guards]
    docs = (
        db.query(GuardDocument)
        .options(joinedload(GuardDocument.guard).joinedload(Guard.site), joinedload(GuardDocument.uploaded_by), joinedload(GuardDocument.verified_by))
        .filter(GuardDocument.guard_id.in_(guard_ids))
        .order_by(GuardDocument.expiry_date.asc(), GuardDocument.id.desc())
        .all()
    ) if guard_ids else []

    docs_by_guard = {}
    for d in docs:
        docs_by_guard.setdefault(d.guard_id, []).append(d)

    missing_list = []
    for g in active_guards:
        g_docs = docs_by_guard.get(g.id, [])
        present_types = {d.document_type.upper() for d in g_docs}
        missing = [t for t in MANDATORY_DOC_TYPES if t not in present_types]
        if missing:
            missing_list.append({
                "guard_id": g.id,
                "employee_number": g.employee_number,
                "full_name": g.full_name,
                "site_name": g.site.site_name if g.site else "Unassigned",
                "missing_types": missing,
                "missing_labels": [DOC_TYPE_LABELS.get(t, t) for t in missing],
            })

    expired_docs = [_serialize_guard_doc(d, today) for d in docs if d.expiry_date and d.expiry_date < today]
    expiring_soon = [_serialize_guard_doc(d, today) for d in docs if d.expiry_date and today <= d.expiry_date <= soon_cutoff]
    pending_docs = [_serialize_guard_doc(d, today) for d in docs if d.verification_status == "PENDING"]

    return {
        "total_active_guards": len(active_guards),
        "guards_with_missing_documents": len(missing_list),
        "expired_documents_count": len(expired_docs),
        "expiring_soon_documents_count": len(expiring_soon),
        "pending_verification_count": len(pending_docs),
        "mandatory_types": MANDATORY_DOC_TYPES,
        "missing_documents": missing_list,
        "expired_documents": expired_docs,
        "expiring_soon_documents": expiring_soon,
        "pending_verification_documents": pending_docs,
    }


@router.get("/guard-documents")
def list_all_guard_documents(
    guard_id: Optional[int] = Query(None),
    document_type: Optional[str] = Query(None),
    verification_status: Optional[str] = Query(None),
    expiry_state: Optional[str] = Query(None, description="EXPIRED, EXPIRING_SOON, or VALID"),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_supervisor)
):
    """List guard documents globally (Admin/HR/Operational Manager) or scoped (Supervisor)."""
    today = today_eat()
    soon_cutoff = today + datetime.timedelta(days=30)

    q = db.query(GuardDocument).options(
        joinedload(GuardDocument.guard).joinedload(Guard.site),
        joinedload(GuardDocument.uploaded_by),
        joinedload(GuardDocument.verified_by),
    )

    if is_supervisor_role(current_user.role):
        sup_ids = _supervisor_guard_ids(db, current_user.id)
        if not sup_ids:
            return []
        q = q.filter(GuardDocument.guard_id.in_(sup_ids))

    if guard_id is not None:
        q = q.filter(GuardDocument.guard_id == guard_id)
    if document_type:
        q = q.filter(GuardDocument.document_type == document_type.strip().upper())
    if verification_status:
        q = q.filter(GuardDocument.verification_status == verification_status.strip().upper())

    docs = q.order_by(GuardDocument.id.desc()).all()
    if expiry_state:
        st = expiry_state.strip().upper()
        if st == "EXPIRED":
            docs = [d for d in docs if d.expiry_date and d.expiry_date < today]
        elif st == "EXPIRING_SOON":
            docs = [d for d in docs if d.expiry_date and today <= d.expiry_date <= soon_cutoff]
        elif st == "VALID":
            docs = [d for d in docs if not d.expiry_date or d.expiry_date > soon_cutoff]

    return [_serialize_guard_doc(d, today) for d in docs]


@router.get("/guards/{guard_id}/documents")
def list_single_guard_documents(
    guard_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user)
):
    """List all uploaded compliance documents for a specific guard."""
    _authorize_guard_doc_access(db, current_user, guard_id)
    today = today_eat()
    docs = (
        db.query(GuardDocument)
        .options(joinedload(GuardDocument.guard).joinedload(Guard.site), joinedload(GuardDocument.uploaded_by), joinedload(GuardDocument.verified_by))
        .filter(GuardDocument.guard_id == guard_id)
        .order_by(GuardDocument.id.desc())
        .all()
    )
    return [_serialize_guard_doc(d, today) for d in docs]


@router.post("/guards/{guard_id}/documents", status_code=status.HTTP_201_CREATED)
async def upload_guard_document(
    guard_id: int,
    document_type: str = Form(...),
    title: str = Form(...),
    document_number: Optional[str] = Form(None),
    issue_date: Optional[str] = Form(None),
    expiry_date: Optional[str] = Form(None),
    verification_status: Optional[str] = Form("PENDING"),
    notes: Optional[str] = Form(None),
    file: UploadFile = File(...),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_supervisor)
):
    """Upload a compliance/identity/certificate document for a guard."""
    guard = _authorize_guard_doc_access(db, current_user, guard_id)

    if not file or not file.filename:
        raise HTTPException(status_code=400, detail="Document file is required.")

    orig_name = os.path.basename(file.filename).strip()
    ext = os.path.splitext(orig_name)[1].lower()
    if ext not in ALLOWED_DOC_EXTS and not (file.content_type and file.content_type.startswith("image/")):
        raise HTTPException(status_code=400, detail=f"Unsupported file type '{ext}'. Allowed: PDF, Images, Word.")

    content = await file.read()
    if len(content) > 20 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="Document file exceeds 20MB size limit.")

    ver_status = (verification_status or "PENDING").strip().upper()
    if ver_status not in VALID_VERIFICATION_STATUSES or is_supervisor_role(current_user.role):
        ver_status = "PENDING"

    parsed_issue = _parse_optional_date(issue_date)
    parsed_expiry = _parse_optional_date(expiry_date)
    if parsed_issue and parsed_expiry and parsed_expiry < parsed_issue:
        raise HTTPException(status_code=400, detail="Expiry date cannot be earlier than issue date.")

    guard_dir = os.path.join(GUARD_DOCS_DIR, str(guard_id))
    os.makedirs(guard_dir, exist_ok=True)
    safe_base = re.sub(r"[^a-zA-Z0-9_.-]", "_", orig_name)
    stored_name = f"{datetime.datetime.now().strftime('%Y%m%d_%H%M%S')}_{secrets.token_hex(4)}_{safe_base}"
    stored_path = os.path.join(guard_dir, stored_name)
    with open(stored_path, "wb") as f:
        f.write(content)

    doc_type_clean = document_type.strip().upper()
    doc = GuardDocument(
        guard_id=guard_id,
        document_type=doc_type_clean,
        title=title.strip(),
        document_number=document_number.strip() if document_number else None,
        issue_date=parsed_issue,
        expiry_date=parsed_expiry,
        verification_status=ver_status,
        verified_by_id=current_user.id if ver_status == "VERIFIED" else None,
        verified_at=datetime.datetime.now() if ver_status == "VERIFIED" else None,
        notes=notes.strip() if notes else None,
        filename=orig_name,
        file_path=stored_path,
        file_size_bytes=len(content),
        mime_type=file.content_type or "application/pdf",
        uploaded_by_id=current_user.id,
    )
    db.add(doc)
    db.flush()

    db.add(AuditLog(
        user_id=current_user.id,
        user_name=current_user.email,
        role=current_user.role,
        action="UPLOAD_GUARD_DOCUMENT",
        target_entity="GuardDocument",
        target_id=str(doc.id),
        new_values=f"Guard #{guard_id} ({guard.full_name}): {doc_type_clean} - {doc.title}",
        reason="Guard compliance document upload",
    ))
    db.commit()
    db.refresh(doc)
    doc = (
        db.query(GuardDocument)
        .options(joinedload(GuardDocument.guard).joinedload(Guard.site), joinedload(GuardDocument.uploaded_by), joinedload(GuardDocument.verified_by))
        .filter(GuardDocument.id == doc.id)
        .first()
    )
    return _serialize_guard_doc(doc, today_eat())


@router.put("/guards/{guard_id}/documents/{doc_id}")
async def update_guard_document(
    guard_id: int,
    doc_id: int,
    document_type: Optional[str] = Form(None),
    title: Optional[str] = Form(None),
    document_number: Optional[str] = Form(None),
    issue_date: Optional[str] = Form(None),
    expiry_date: Optional[str] = Form(None),
    verification_status: Optional[str] = Form(None),
    notes: Optional[str] = Form(None),
    file: Optional[UploadFile] = File(None),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_operations_access)
):
    """Amend guard document metadata or replace the stored file (Admin, HR, or Operational Manager)."""
    guard = _authorize_guard_doc_access(db, current_user, guard_id)
    doc = db.query(GuardDocument).filter(GuardDocument.id == doc_id, GuardDocument.guard_id == guard_id).first()
    if not doc:
        raise HTTPException(status_code=404, detail="Guard document not found.")

    if document_type is not None and document_type.strip():
        doc.document_type = document_type.strip().upper()
    if title is not None and title.strip():
        doc.title = title.strip()
    if document_number is not None:
        doc.document_number = document_number.strip() or None
    if issue_date is not None:
        doc.issue_date = _parse_optional_date(issue_date)
    if expiry_date is not None:
        doc.expiry_date = _parse_optional_date(expiry_date)
    if doc.issue_date and doc.expiry_date and doc.expiry_date < doc.issue_date:
        raise HTTPException(status_code=400, detail="Expiry date cannot be earlier than issue date.")
    if notes is not None:
        doc.notes = notes.strip() or None
    if verification_status is not None and verification_status.strip().upper() in VALID_VERIFICATION_STATUSES:
        vs = verification_status.strip().upper()
        doc.verification_status = vs
        doc.verified_by_id = current_user.id if vs in ("VERIFIED", "REJECTED") else None
        doc.verified_at = datetime.datetime.now() if vs in ("VERIFIED", "REJECTED") else None

    if file and file.filename:
        orig_name = os.path.basename(file.filename).strip()
        ext = os.path.splitext(orig_name)[1].lower()
        if ext not in ALLOWED_DOC_EXTS and not (file.content_type and file.content_type.startswith("image/")):
            raise HTTPException(status_code=400, detail=f"Unsupported file type '{ext}'.")
        content = await file.read()
        if len(content) > 20 * 1024 * 1024:
            raise HTTPException(status_code=413, detail="Document file exceeds 20MB size limit.")
        guard_dir = os.path.join(GUARD_DOCS_DIR, str(guard_id))
        os.makedirs(guard_dir, exist_ok=True)
        safe_base = re.sub(r"[^a-zA-Z0-9_.-]", "_", orig_name)
        stored_name = f"{datetime.datetime.now().strftime('%Y%m%d_%H%M%S')}_{secrets.token_hex(4)}_{safe_base}"
        stored_path = os.path.join(guard_dir, stored_name)
        with open(stored_path, "wb") as f:
            f.write(content)
        old_path = doc.file_path
        doc.filename = orig_name
        doc.file_path = stored_path
        doc.file_size_bytes = len(content)
        doc.mime_type = file.content_type or "application/pdf"
        if old_path and old_path != stored_path and os.path.exists(old_path):
            try:
                os.remove(old_path)
            except Exception:
                pass

    doc.updated_at = datetime.datetime.now()
    db.add(AuditLog(
        user_id=current_user.id,
        user_name=current_user.email,
        role=current_user.role,
        action="UPDATE_GUARD_DOCUMENT",
        target_entity="GuardDocument",
        target_id=str(doc.id),
        new_values=f"Updated doc '{doc.title}' ({doc.document_type}) for Guard #{guard_id} ({guard.full_name})",
        reason="Guard document amendment/replacement",
    ))
    db.commit()
    doc = (
        db.query(GuardDocument)
        .options(joinedload(GuardDocument.guard).joinedload(Guard.site), joinedload(GuardDocument.uploaded_by), joinedload(GuardDocument.verified_by))
        .filter(GuardDocument.id == doc.id)
        .first()
    )
    return _serialize_guard_doc(doc, today_eat())


@router.patch("/guards/{guard_id}/documents/{doc_id}/verify")
def verify_guard_document(
    guard_id: int,
    doc_id: int,
    payload: GuardDocumentVerifyPayload,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_operations_access)
):
    """Update document verification status (VERIFIED, REJECTED, PENDING)."""
    guard = _authorize_guard_doc_access(db, current_user, guard_id, write_verify=True)
    doc = db.query(GuardDocument).filter(GuardDocument.id == doc_id, GuardDocument.guard_id == guard_id).first()
    if not doc:
        raise HTTPException(status_code=404, detail="Guard document not found.")

    vs = payload.verification_status.strip().upper()
    if vs not in VALID_VERIFICATION_STATUSES:
        raise HTTPException(status_code=400, detail=f"Invalid verification status '{vs}'. Must be VERIFIED, REJECTED, or PENDING.")

    doc.verification_status = vs
    doc.verification_notes = payload.verification_notes.strip() if payload.verification_notes else None
    doc.verified_by_id = current_user.id
    doc.verified_at = datetime.datetime.now()
    doc.updated_at = datetime.datetime.now()

    db.add(AuditLog(
        user_id=current_user.id,
        user_name=current_user.email,
        role=current_user.role,
        action="VERIFY_GUARD_DOCUMENT",
        target_entity="GuardDocument",
        target_id=str(doc.id),
        new_values=f"{vs}: {doc.title} (Guard #{guard_id} {guard.full_name})",
        reason=doc.verification_notes or f"Document marked {vs}",
    ))
    db.commit()
    doc = (
        db.query(GuardDocument)
        .options(joinedload(GuardDocument.guard).joinedload(Guard.site), joinedload(GuardDocument.uploaded_by), joinedload(GuardDocument.verified_by))
        .filter(GuardDocument.id == doc.id)
        .first()
    )
    return _serialize_guard_doc(doc, today_eat())


@router.get("/guards/{guard_id}/documents/{doc_id}/view")
@router.get("/guards/{guard_id}/documents/{doc_id}/download")
def download_guard_document(
    guard_id: int,
    doc_id: int,
    download: bool = Query(False),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user)
):
    """View inline or download a guard document."""
    _authorize_guard_doc_access(db, current_user, guard_id)
    doc = db.query(GuardDocument).filter(GuardDocument.id == doc_id, GuardDocument.guard_id == guard_id).first()
    if not doc:
        raise HTTPException(status_code=404, detail="Guard document not found.")
    if not doc.file_path or not os.path.exists(doc.file_path):
        raise HTTPException(status_code=404, detail="Document file is missing from storage.")

    mime_type, _ = mimetypes.guess_type(doc.file_path)
    media = doc.mime_type or mime_type or "application/octet-stream"
    disposition = "attachment" if download else "inline"
    return FileResponse(
        path=doc.file_path,
        media_type=media,
        filename=doc.filename,
        headers={"Content-Disposition": f'{disposition}; filename="{doc.filename}"'},
    )


@router.delete("/guards/{guard_id}/documents/{doc_id}", status_code=status.HTTP_200_OK)
def delete_guard_document(
    guard_id: int,
    doc_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_operations_access)
):
    """Delete a guard document (Admin, HR, or Operational Manager)."""
    guard = _authorize_guard_doc_access(db, current_user, guard_id)
    doc = db.query(GuardDocument).filter(GuardDocument.id == doc_id, GuardDocument.guard_id == guard_id).first()
    if not doc:
        raise HTTPException(status_code=404, detail="Guard document not found.")

    file_path = doc.file_path
    title = doc.title
    db.delete(doc)
    db.add(AuditLog(
        user_id=current_user.id,
        user_name=current_user.email,
        role=current_user.role,
        action="DELETE_GUARD_DOCUMENT",
        target_entity="GuardDocument",
        target_id=str(doc_id),
        reason=f"Deleted document '{title}' for Guard #{guard_id} ({guard.full_name})",
    ))
    db.commit()
    if file_path and os.path.exists(file_path):
        try:
            os.remove(file_path)
        except Exception:
            pass
    return {"message": f"Document '{title}' deleted.", "id": doc_id}
