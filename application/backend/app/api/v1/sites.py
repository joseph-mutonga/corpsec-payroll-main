from datetime import datetime
from typing import List, Optional
from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import func
from sqlalchemy.orm import Session, joinedload

from application.backend.app.api.deps import (
    get_db, require_admin, require_admin_or_hr, require_operations_access, get_current_user, is_financial_restricted_role, is_supervisor_role
)
from application.backend.app.models.site import Site
from application.backend.app.models.region import Region
from application.backend.app.models.guard import Guard
from application.backend.app.models.user import User, UserRole
from application.backend.app.models.audit import AuditLog
from application.backend.app.schemas.site import (
    SiteCreate, SiteUpdate, SiteResponse, BulkSalaryChangeRequest, BulkSalaryChangePreviewResponse
)

router = APIRouter(prefix="/sites", tags=["Client Sites & Billing Rates"])


def _format_site(site: Site, strip_financial: bool = False) -> dict:
    sup_name = None
    sup_email = None
    if getattr(site, "supervisor", None):
        sup_name = site.supervisor.full_name or site.supervisor.email
        sup_email = site.supervisor.email

    sup_guard_name = None
    if getattr(site, "super_guard", None):
        sup_guard_name = f"{site.super_guard.full_name} ({site.super_guard.employee_number})"

    client_id = None
    client_code = None
    try:
        from sqlalchemy.orm import object_session
        s = object_session(site)
        if s and site.client_name:
            from application.backend.app.models.client_contract import Client
            clt = s.query(Client).filter(Client.name == site.client_name).first()
            if clt:
                client_id = clt.id
                client_code = clt.client_code
    except Exception:
        pass

    return {
        "id": site.id,
        "site_name": site.site_name,
        "location": site.location,
        "client_name": site.client_name,
        "client_id": client_id,
        "client_code": client_code,
        "region_id": site.region_id,
        "region_name": site.region.name if getattr(site, "region", None) else None,
        "supervisor_id": site.supervisor_id,
        "supervisor_name": sup_name,
        "supervisor_email": sup_email,
        "super_guard_id": site.super_guard_id,
        "super_guard_name": sup_guard_name,
        "latitude": site.latitude,
        "longitude": site.longitude,
        "geofence_radius": site.geofence_radius if site.geofence_radius is not None else 200.0,
        "basic_salary": None if strip_financial else site.basic_salary,
        "daily_rate": None if strip_financial else site.daily_rate,
        "night_allowance": None if strip_financial else site.night_allowance,
        "transport_allowance": None if strip_financial else site.transport_allowance,
        "housing_allowance": None if strip_financial else site.housing_allowance,
        "guard_count": site.guard_count,
        "created_at": site.created_at
    }


@router.get("/client-options")
def list_site_client_options(
    db: Session = Depends(get_db),
    current_user: User = Depends(require_operations_access)
):
    """Non-financial client organization lookup for site onboarding (Admin, HR, Operational Manager)."""
    from application.backend.app.models.client_contract import Client
    clients = db.query(Client).order_by(Client.name.asc()).all()
    return [
        {
            "id": c.id,
            "name": c.name,
            "client_code": c.client_code,
            "county": c.county,
            "physical_address": c.physical_address,
        }
        for c in clients
    ]


@router.post("", response_model=SiteResponse, status_code=status.HTTP_201_CREATED)
def create_client_site(
    payload: SiteCreate,
    db: Session = Depends(get_db),
    admin: User = Depends(require_operations_access)
):
    """Create a new Client Site (Admin, HR, or Operational Manager; financial fields restricted to Admin/HR)."""
    existing = db.query(Site).filter(Site.site_name == payload.site_name).first()
    if existing:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Site with name '{payload.site_name}' already exists."
        )

    if payload.region_id:
        region = db.query(Region).filter(Region.id == payload.region_id).first()
        if not region:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Region #{payload.region_id} not found")

    if payload.supervisor_id:
        sup_user = db.query(User).filter(
            User.id == payload.supervisor_id,
            func.upper(User.role).in_([UserRole.SUPERVISOR.value, UserRole.EXPENSE_ADMIN.value, UserRole.HR.value, UserRole.OPERATIONAL_MANAGER.value])
        ).first()
        if not sup_user:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Supervisor / HR Manager #{payload.supervisor_id} not found")

    if payload.super_guard_id:
        sg_guard = db.query(Guard).filter(Guard.id == payload.super_guard_id).first()
        if sg_guard:
            sg_guard.is_super_guard = True

    from application.backend.app.models.client_contract import Client
    resolved_client_name = payload.client_name
    if payload.client_id:
        clt = db.query(Client).filter(Client.id == payload.client_id).first()
        if clt:
            resolved_client_name = clt.name
    elif payload.client_name:
        clt = db.query(Client).filter(Client.name == payload.client_name).first()
        if clt:
            resolved_client_name = clt.name

    if not resolved_client_name:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="A client company must be selected or provided from Clients & Contracts."
        )

    strip_fin = is_financial_restricted_role(admin.role)
    site = Site(
        site_name=payload.site_name,
        location=payload.location,
        client_name=resolved_client_name,
        region_id=payload.region_id,
        supervisor_id=payload.supervisor_id,
        super_guard_id=payload.super_guard_id,
        latitude=payload.latitude if payload.latitude is not None else -1.286389,
        longitude=payload.longitude if payload.longitude is not None else 36.817223,
        geofence_radius=payload.geofence_radius if payload.geofence_radius is not None else 200.0,
        basic_salary=15000.0 if strip_fin else payload.basic_salary,
        daily_rate=1200.0 if strip_fin else payload.daily_rate,
        night_allowance=200.0 if strip_fin else payload.night_allowance,
        transport_allowance=100.0 if strip_fin else payload.transport_allowance,
        housing_allowance=150.0 if strip_fin else payload.housing_allowance,
    )
    db.add(site)
    db.commit()
    db.refresh(site)

    audit_summary = (
        f"Created site '{site.site_name}' (Location: {site.location}, Supervisor: {site.supervisor_id})"
        if strip_fin
        else f"Created site '{site.site_name}' (Basic Salary: KES {site.basic_salary}, Supervisor: {site.supervisor_id})"
    )
    audit_entry = AuditLog(
        user_id=admin.id,
        user_name=admin.email,
        role=admin.role,
        action="CREATE_SITE",
        target_entity="Site",
        target_id=str(site.id),
        new_values=audit_summary,
        reason="Administrative onboarding"
    )
    db.add(audit_entry)
    db.commit()

    return _format_site(site, strip_financial=strip_fin)


@router.get("", response_model=List[SiteResponse])
def list_client_sites(
    search: Optional[str] = Query(None),
    region_id: Optional[int] = Query(None),
    supervisor_id: Optional[int] = Query(None),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user)
):
    """List client sites."""
    query = db.query(Site).options(joinedload(Site.region), joinedload(Site.supervisor), joinedload(Site.guards))
    if region_id:
        query = query.filter(Site.region_id == region_id)
    if supervisor_id:
        query = query.filter(Site.supervisor_id == supervisor_id)
    if search:
        query = query.filter(
            (Site.site_name.ilike(f"%{search}%")) |
            (Site.client_name.ilike(f"%{search}%")) |
            (Site.location.ilike(f"%{search}%"))
        )
    sites = query.order_by(Site.id.desc()).all()
    strip_fin = is_financial_restricted_role(current_user.role)
    return [_format_site(s, strip_financial=strip_fin) for s in sites]


@router.get("/{site_id}/guards")
def list_site_guards(
    site_id: int,
    status_filter: Optional[str] = Query(None, alias="status"),
    search: Optional[str] = Query(None),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user)
):
    """List all guards assigned to a client site (with strict financial scrubbing for restricted roles)."""
    site = (
        db.query(Site)
        .options(joinedload(Site.region), joinedload(Site.supervisor))
        .filter(Site.id == site_id)
        .first()
    )
    if not site:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Site not found")

    role_upper = (current_user.role or "").upper()
    allowed_roles = {
        UserRole.ADMIN.value,
        UserRole.HR.value,
        UserRole.OPERATIONAL_MANAGER.value,
        UserRole.EXPENSE_ADMIN.value,
        UserRole.SUPERVISOR.value,
    }
    if role_upper not in allowed_roles:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Authorized operations access required.")

    if is_supervisor_role(role_upper) and site.supervisor_id != current_user.id:
        assigned_here = (
            db.query(Guard.id)
            .filter(Guard.primary_site_id == site_id, Guard.supervisor_id == current_user.id)
            .first()
        )
        if not assigned_here:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Not authorized to view guards for this site.")

    strip_fin = is_financial_restricted_role(current_user.role)

    query = (
        db.query(Guard)
        .options(joinedload(Guard.shift), joinedload(Guard.supervisor))
        .filter(Guard.primary_site_id == site_id)
    )
    if status_filter and status_filter.strip() and status_filter.strip().upper() != "ALL":
        query = query.filter(func.upper(Guard.status) == status_filter.strip().upper())
    if search and search.strip():
        term = f"%{search.strip()}%"
        query = query.filter(
            (Guard.full_name.ilike(term)) |
            (Guard.employee_number.ilike(term)) |
            (Guard.phone.ilike(term)) |
            (Guard.national_id.ilike(term))
        )

    guards = query.order_by(Guard.status.asc(), Guard.full_name.asc()).all()
    active_count = sum(1 for g in guards if (g.status or "").upper() == "ACTIVE")
    inactive_count = len(guards) - active_count

    guards_data = []
    for g in guards:
        eff_salary = None if strip_fin else (g.basic_salary if g.basic_salary is not None else site.basic_salary)
        sup_name = None
        if g.supervisor:
            sup_name = g.supervisor.full_name or g.supervisor.email
        elif site.supervisor:
            sup_name = site.supervisor.full_name or site.supervisor.email
        guards_data.append({
            "id": g.id,
            "employee_number": g.employee_number,
            "full_name": g.full_name,
            "phone": g.phone,
            "national_id": g.national_id,
            "status": g.status,
            "shift_id": g.shift_id,
            "shift_name": g.shift.name if g.shift else None,
            "shift_time": f"{g.shift.start_time} - {g.shift.end_time}" if g.shift else None,
            "supervisor_id": g.supervisor_id or site.supervisor_id,
            "supervisor_name": sup_name,
            "is_reliever": bool(g.is_reliever),
            "is_super_guard": bool(g.is_super_guard) or (site.super_guard_id == g.id),
            "hire_date": str(g.hire_date) if g.hire_date else None,
            "basic_salary": eff_salary,
        })

    return {
        "site": _format_site(site, strip_financial=strip_fin),
        "total_guards": len(guards_data),
        "active_guards": active_count,
        "inactive_guards": inactive_count,
        "guards": guards_data,
    }


@router.get("/{site_id}", response_model=SiteResponse)
def get_site_details(
    site_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user)
):
    """Get client site details."""
    site = db.query(Site).options(joinedload(Site.region), joinedload(Site.supervisor)).filter(Site.id == site_id).first()
    if not site:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Site not found")
    return _format_site(site, strip_financial=is_financial_restricted_role(current_user.role))


@router.put("/{site_id}", response_model=SiteResponse)
@router.patch("/{site_id}", response_model=SiteResponse)
def update_site_rates(
    site_id: int,
    payload: SiteUpdate,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin_or_hr)
):
    """Update site details, basic salary, billing rates, allowances, and assigned supervisor."""
    site = db.query(Site).options(joinedload(Site.region), joinedload(Site.supervisor)).filter(Site.id == site_id).first()
    if not site:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Site not found")

    update_data = payload.model_dump(exclude_unset=True)
    if "site_name" in update_data and update_data["site_name"]:
        existing_dup = db.query(Site).filter(Site.site_name == update_data["site_name"], Site.id != site_id).first()
        if existing_dup:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Another site with name '{update_data['site_name']}' already exists."
            )

    if "region_id" in update_data and update_data["region_id"] is not None:
        region = db.query(Region).filter(Region.id == update_data["region_id"]).first()
        if not region:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Region #{update_data['region_id']} not found")

    if "client_id" in update_data and update_data["client_id"]:
        from application.backend.app.models.client_contract import Client
        clt = db.query(Client).filter(Client.id == update_data["client_id"]).first()
        if clt:
            site.client_name = clt.name
    elif "client_name" in update_data and update_data["client_name"]:
        from application.backend.app.models.client_contract import Client
        clt = db.query(Client).filter(Client.name == update_data["client_name"]).first()
        if clt:
            site.client_name = clt.name
        else:
            site.client_name = update_data["client_name"]

    old_supervisor_id = site.supervisor_id
    new_supervisor_id = update_data.get("supervisor_id") if "supervisor_id" in update_data else old_supervisor_id

    if "supervisor_id" in update_data and new_supervisor_id is not None:
        sup_user = db.query(User).filter(
            User.id == new_supervisor_id,
            func.upper(User.role).in_([UserRole.SUPERVISOR.value, UserRole.EXPENSE_ADMIN.value, UserRole.HR.value, UserRole.OPERATIONAL_MANAGER.value])
        ).first()
        if not sup_user:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Supervisor / HR Manager #{new_supervisor_id} not found")

    old_sg_id = site.super_guard_id
    if "super_guard_id" in update_data:
        new_sg_id = update_data["super_guard_id"]
        if new_sg_id != old_sg_id:
            # 1. If previous super guard is removed or changed, demote them if they have no other super guard site
            if old_sg_id:
                other_sg_site = db.query(Site).filter(Site.id != site.id, Site.super_guard_id == old_sg_id).first()
                if not other_sg_site:
                    old_guard = db.query(Guard).filter(Guard.id == old_sg_id).first()
                    if old_guard:
                        old_guard.is_super_guard = False

            # 2. If new super guard is assigned, promote them
            if new_sg_id is not None:
                new_guard = db.query(Guard).filter(Guard.id == new_sg_id).first()
                if new_guard:
                    new_guard.is_super_guard = True

    for key, value in update_data.items():
        setattr(site, key, value)

    site.updated_at = datetime.now()

    # Synchronize guards deployed at this site if supervisor was updated
    if "supervisor_id" in update_data and new_supervisor_id != old_supervisor_id:
        if new_supervisor_id is not None:
            db.query(Guard).filter(Guard.primary_site_id == site.id, Guard.status == "ACTIVE").update(
                {Guard.supervisor_id: new_supervisor_id},
                synchronize_session=False
            )
        else:
            db.query(Guard).filter(Guard.primary_site_id == site.id, Guard.supervisor_id == old_supervisor_id).update(
                {Guard.supervisor_id: None},
                synchronize_session=False
            )

    audit_entry = AuditLog(
        user_id=admin.id,
        user_name=admin.email,
        role=admin.role,
        action="UPDATE_SITE_RATES",
        target_entity="Site",
        target_id=str(site.id),
        new_values=str(update_data),
        reason="Updated site details / supervisor / billing rates"
    )
    db.add(audit_entry)
    db.commit()
    db.refresh(site)
    return _format_site(site)


@router.post("/{site_id}/bulk-salary-change", response_model=BulkSalaryChangePreviewResponse)
def execute_bulk_salary_change(
    site_id: int,
    payload: BulkSalaryChangeRequest,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin)
):
    """Bulk Salary & Rate Change Modal."""
    site = db.query(Site).filter(Site.id == site_id).first()
    if not site:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Site not found")

    guards = db.query(Guard).filter(Guard.primary_site_id == site.id, Guard.status == "ACTIVE").all()
    affected_count = len(guards)

    old_daily = site.daily_rate
    new_daily = payload.new_daily_rate if payload.new_daily_rate is not None else old_daily
    new_night = payload.new_night_allowance if payload.new_night_allowance is not None else site.night_allowance

    if not payload.is_preview:
        site.daily_rate = new_daily
        site.night_allowance = new_night
        site.updated_at = datetime.now()

        audit = AuditLog(
            user_id=admin.id,
            user_name=admin.email,
            role=admin.role,
            action="BULK_SALARY_CHANGE",
            target_entity="Site",
            target_id=str(site.id),
            new_values=f"Updated site daily rate to {new_daily}, night allowance to {new_night}",
            reason=payload.reason
        )
        db.add(audit)
        db.commit()

    return BulkSalaryChangePreviewResponse(
        site_name=site.site_name,
        guards_affected=affected_count,
        affected_guards_count=affected_count,
        old_daily_rate=old_daily,
        new_daily_rate=new_daily,
        new_night_allowance=new_night,
        applied=not payload.is_preview,
        effective_date=payload.effective_date
    )
