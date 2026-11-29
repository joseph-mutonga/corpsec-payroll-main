import datetime
from collections import defaultdict
from typing import Dict, List, Optional
from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from sqlalchemy import func
from sqlalchemy.orm import Session

from application.backend.app.api.deps import get_db, require_admin_or_hr, get_current_user
from application.backend.app.models.user import User
from application.backend.app.models.site import Site
from application.backend.app.models.guard import Guard
from application.backend.app.models.invoice import SiteInvoice, InvoiceItem
from application.backend.app.models.audit import AuditLog
from application.backend.app.models.setting import Setting
from application.backend.app.models.client_contract import Client, ClientContract, ContractDeployment
from application.backend.app.schemas.invoice import (
    SiteInvoiceCreate,
    SiteInvoiceUpdate,
    SiteInvoiceResponse,
    GenerateInvoiceRequest
)
from application.backend.app.services.invoice_pdf_service import generate_invoice_pdf

router = APIRouter(prefix="/invoices", tags=["Site Invoices & Billing"])


def _normalize_company_key(name: Optional[str]) -> str:
    return (name or "").strip().lower()


def _site_billing_rate(site: Site) -> float:
    return float(site.basic_salary if getattr(site, "basic_salary", None) and site.basic_salary > 0 else 18000.0)


def _collect_company_billing_summary(
    db: Session,
    client_id: Optional[int] = None,
    client_name: Optional[str] = None,
):
    """
    Resolve a client company, all its sites (via Site.client_name and active contract deployments),
    and aggregate all ACTIVE guards allocated across every site belonging to that company.
    """
    client: Optional[Client] = None
    if client_id:
        client = db.query(Client).filter(Client.id == client_id).first()
    if not client and client_name and client_name.strip():
        target_key = _normalize_company_key(client_name)
        for c in db.query(Client).all():
            if _normalize_company_key(c.name) == target_key:
                client = c
                break

    canonical_name = client.name.strip() if client and client.name else (client_name or "").strip()
    target_key = _normalize_company_key(canonical_name)

    matched_sites_by_id: Dict[int, Site] = {}
    if target_key:
        for s in db.query(Site).all():
            if _normalize_company_key(s.client_name) == target_key:
                matched_sites_by_id[s.id] = s

    if client:
        dep_sites = (
            db.query(Site)
            .join(ContractDeployment, ContractDeployment.site_id == Site.id)
            .join(ClientContract, ClientContract.id == ContractDeployment.contract_id)
            .filter(ClientContract.client_id == client.id)
            .all()
        )
        for s in dep_sites:
            matched_sites_by_id[s.id] = s

    sites = list(matched_sites_by_id.values())
    site_ids = [s.id for s in sites]
    guard_counts_by_site: Dict[int, int] = {sid: 0 for sid in site_ids}
    if site_ids:
        rows = (
            db.query(Guard.primary_site_id, func.count(Guard.id))
            .filter(Guard.primary_site_id.in_(site_ids), Guard.status == "ACTIVE")
            .group_by(Guard.primary_site_id)
            .all()
        )
        for sid, cnt in rows:
            if sid in guard_counts_by_site:
                guard_counts_by_site[sid] = int(cnt or 0)

    total_guards = sum(guard_counts_by_site.values())
    rate_buckets: Dict[float, int] = defaultdict(int)
    for s in sites:
        cnt = guard_counts_by_site.get(s.id, 0)
        if cnt > 0:
            rate_buckets[_site_billing_rate(s)] += cnt

    return {
        "client": client,
        "client_id": client.id if client else None,
        "client_name": canonical_name,
        "sites": sites,
        "site_count": len(sites),
        "total_guards": total_guards,
        "rate_buckets": dict(rate_buckets),
        "has_supervisor": any(bool(s.supervisor_id) for s in sites),
        "fallback_rate": _site_billing_rate(sites[0]) if sites else 18000.0,
    }


def enrich_invoice_from_database(inv: SiteInvoice, db: Session) -> SiteInvoice:
    """
    Enrich an invoice instance with official company settings and client details
    retrieved dynamically from the database.
    """
    settings_map = {s.key: s.value for s in db.query(Setting).all()}
    client = None
    if getattr(inv, "client_id", None):
        client = db.query(Client).filter(Client.id == inv.client_id).first()
    if not client and inv.client_name:
        client = db.query(Client).filter(Client.name.ilike(inv.client_name.strip())).first()
    if not getattr(inv, "billing_scope", None):
        inv.billing_scope = "COMPANY" if getattr(inv, "site_id", None) is None else "SITE"

    # Client details from DB
    inv.client_kra_pin = client.kra_pin if client and client.kra_pin else "P051288491A"
    if client and not inv.billing_address and client.physical_address:
        inv.billing_address = client.physical_address
    if client and not inv.client_email and client.email:
        inv.client_email = client.email
    if client and not inv.client_phone and client.phone:
        inv.client_phone = client.phone

    # Company settings from DB
    inv.company_name = settings_map.get("company_name", "CORPSEC INVESTIGATIONS LIMITED")
    inv.company_division = settings_map.get("company_division", "Guarding Services Division | Nairobi, Kenya")
    inv.company_kra_pin = settings_map.get("company_kra_pin", "P051234567Z")
    inv.company_phone = settings_map.get("company_phone", "0726 058 358 / 0739 058 358")
    inv.company_email = settings_map.get("company_email", "info@corpsecinvestigations.com")
    inv.company_alt_email = settings_map.get("company_alt_email", "corpsec.investigations@gmail.com")
    inv.company_website = settings_map.get("company_website", "www.corpsecinvestigations.com")
    inv.company_location = settings_map.get("company_location", "Nairobi, Kenya")
    inv.company_director = settings_map.get("company_director", "Moses Alango")
    inv.company_director_title = settings_map.get("company_director_title", "Director — CorpSec Investigations Limited")
    inv.bank_name = settings_map.get("bank_name", "KCB Bank Kenya Ltd")
    inv.bank_account_name = settings_map.get("bank_account_name", "CorpSec Investigations Limited")
    inv.bank_account_number = settings_map.get("bank_account_number", "1234567890")
    inv.bank_branch = settings_map.get("bank_branch", "Upper Hill, Nairobi")
    inv.bank_swift = settings_map.get("bank_swift", "KCBLKENX")
    inv.mpesa_paybill = settings_map.get("mpesa_paybill", "522522")
    inv.psra_license_number = settings_map.get("psra_license_number", "PSRA/2026/0892")

    return inv


def generate_next_invoice_number(db: Session) -> str:
    """Generate a clean sequential invoice number: INV-YYYY-XXXX."""
    current_year = datetime.date.today().year
    prefix = f"INV-{current_year}-"
    last_inv = db.query(SiteInvoice).filter(SiteInvoice.invoice_number.like(f"{prefix}%")).order_by(SiteInvoice.id.desc()).first()
    if last_inv and last_inv.invoice_number:
        try:
            last_num_str = last_inv.invoice_number.split("-")[-1]
            next_num = int(last_num_str) + 1
        except Exception:
            next_num = 1
    else:
        next_num = 1
    return f"{prefix}{next_num:04d}"


@router.get("/companies")
def list_invoiceable_companies(
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_hr)
):
    """
    List all client companies with their aggregated sites, allocated active guards,
    and combined billing rate summary for company-wide invoicing.
    """
    clients = db.query(Client).all()
    sites = db.query(Site).all()

    guard_counts_rows = (
        db.query(Guard.primary_site_id, func.count(Guard.id))
        .filter(Guard.primary_site_id.isnot(None), Guard.status == "ACTIVE")
        .group_by(Guard.primary_site_id)
        .all()
    )
    guards_by_site = {sid: int(cnt or 0) for sid, cnt in guard_counts_rows}

    companies: Dict[str, dict] = {}
    for c in clients:
        key = _normalize_company_key(c.name)
        if not key:
            continue
        companies[key] = {
            "client_id": c.id,
            "client_name": c.name.strip(),
            "kra_pin": c.kra_pin,
            "billing_address": c.physical_address,
            "client_email": c.email,
            "client_phone": c.phone,
            "site_ids": set(),
            "sites": [],
        }

    for s in sites:
        key = _normalize_company_key(s.client_name)
        if not key:
            continue
        if key not in companies:
            companies[key] = {
                "client_id": None,
                "client_name": (s.client_name or "").strip(),
                "kra_pin": None,
                "billing_address": s.location,
                "client_email": None,
                "client_phone": None,
                "site_ids": set(),
                "sites": [],
            }
        companies[key]["site_ids"].add(s.id)
        companies[key]["sites"].append(s)
        if not companies[key]["billing_address"] and s.location:
            companies[key]["billing_address"] = s.location

    # Also include sites linked via ContractDeployment even if Site.client_name differs
    dep_rows = (
        db.query(ClientContract.client_id, ContractDeployment.site_id)
        .join(ContractDeployment, ContractDeployment.contract_id == ClientContract.id)
        .all()
    )
    sites_by_id = {s.id: s for s in sites}
    clients_by_id = {c.id: _normalize_company_key(c.name) for c in clients}
    for cid, sid in dep_rows:
        ckey = clients_by_id.get(cid)
        s_obj = sites_by_id.get(sid)
        if ckey and ckey in companies and s_obj and sid not in companies[ckey]["site_ids"]:
            companies[ckey]["site_ids"].add(sid)
            companies[ckey]["sites"].append(s_obj)

    results = []
    for entry in companies.values():
        c_sites = entry["sites"]
        total_guards = sum(guards_by_site.get(s.id, 0) for s in c_sites)
        rate_buckets: Dict[float, int] = defaultdict(int)
        for s in c_sites:
            cnt = guards_by_site.get(s.id, 0)
            if cnt > 0:
                rate_buckets[_site_billing_rate(s)] += cnt

        guard_subtotal = sum(rate * cnt for rate, cnt in rate_buckets.items())
        fallback_rate = _site_billing_rate(c_sites[0]) if c_sites else 18000.0
        avg_rate = round(guard_subtotal / total_guards, 2) if total_guards > 0 else fallback_rate

        results.append({
            "client_id": entry["client_id"],
            "client_name": entry["client_name"],
            "site_count": len(c_sites),
            "total_guards": total_guards,
            "estimated_guard_subtotal": round(guard_subtotal if total_guards > 0 else fallback_rate, 2),
            "avg_unit_rate": avg_rate,
            "has_supervisor": any(bool(s.supervisor_id) for s in c_sites),
            "rate_tiers": [
                {"rate": r, "guards": cnt}
                for r, cnt in sorted(rate_buckets.items())
            ],
            "billing_address": entry["billing_address"],
            "client_email": entry["client_email"],
            "client_phone": entry["client_phone"],
            "kra_pin": entry["kra_pin"],
        })

    results.sort(key=lambda item: (item["client_name"] or "").lower())
    return results


@router.get("", response_model=List[SiteInvoiceResponse])
def list_site_invoices(
    site_id: Optional[int] = Query(None),
    client_name: Optional[str] = Query(None),
    billing_scope: Optional[str] = Query(None),
    status_filter: Optional[str] = Query(None, alias="status"),
    billing_period: Optional[str] = Query(None),
    search: Optional[str] = Query(None),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_hr)
):
    """
    List all generated invoices (company-wide and site-level) with filtering and dynamic database enrichment.
    Accessible to System Admin and HR.
    """
    query = db.query(SiteInvoice)
    if site_id:
        query = query.filter(SiteInvoice.site_id == site_id)
    if client_name and client_name.strip():
        query = query.filter(SiteInvoice.client_name.ilike(client_name.strip()))
    if billing_scope and billing_scope.strip() and billing_scope.upper() != "ALL":
        query = query.filter(SiteInvoice.billing_scope == billing_scope.strip().upper())
    if status_filter and status_filter.strip() and status_filter.upper() != "ALL":
        query = query.filter(SiteInvoice.status == status_filter.strip().upper())
    if billing_period and billing_period.strip():
        query = query.filter(SiteInvoice.billing_period == billing_period.strip())
    if search and search.strip():
        term = f"%{search.strip()}%"
        query = query.filter(
            (SiteInvoice.invoice_number.ilike(term)) |
            (SiteInvoice.client_name.ilike(term)) |
            (SiteInvoice.site_name.ilike(term)) |
            (SiteInvoice.billing_period.ilike(term))
        )
    invoices = query.order_by(SiteInvoice.id.desc()).all()
    for inv in invoices:
        enrich_invoice_from_database(inv, db)
    return invoices


@router.post("/generate", response_model=SiteInvoiceResponse, status_code=status.HTTP_201_CREATED)
def generate_site_invoice(
    payload: GenerateInvoiceRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_hr)
):
    """
    Auto-generate a commercial invoice for either:
    - An entire client company (combining all active guards across all sites allocated to that company), OR
    - A specific client site (when site_id is explicitly provided with billing_scope='SITE').
    """
    requested_scope = (payload.billing_scope or ("SITE" if payload.site_id else "COMPANY")).strip().upper()
    settings_map = {s.key: s.value for s in db.query(Setting).all()}
    invoice_number = generate_next_invoice_number(db)
    issue_date = payload.issue_date or datetime.date.today()
    due_date = payload.due_date or (issue_date + datetime.timedelta(days=14))

    bank_name = settings_map.get("bank_name", "KCB Bank Kenya Ltd")
    bank_acc = settings_map.get("bank_account_number", "1234567890")
    paybill = settings_map.get("mpesa_paybill", "522522")
    default_payment_terms = f"Bank: {bank_name} | Acc: {bank_acc} | M-PESA Paybill: {paybill}"

    items_to_create: List[InvoiceItem] = []

    if requested_scope == "COMPANY":
        if not payload.client_id and not (payload.client_name and payload.client_name.strip()):
            if payload.site_id:
                src_site = db.query(Site).filter(Site.id == payload.site_id).first()
                if not src_site:
                    raise HTTPException(status_code=404, detail="Client site not found")
                summary = _collect_company_billing_summary(db, client_name=src_site.client_name)
            else:
                raise HTTPException(status_code=400, detail="Please select a client company to generate an invoice.")
        else:
            summary = _collect_company_billing_summary(db, client_id=payload.client_id, client_name=payload.client_name)

        client = summary["client"]
        canonical_client_name = summary["client_name"]
        sites = summary["sites"]
        if not client and not sites:
            raise HTTPException(status_code=404, detail="Client company or allocated sites not found")

        total_guards = summary["total_guards"]
        site_count = summary["site_count"]
        rate_buckets = summary["rate_buckets"]
        has_supervisor = summary["has_supervisor"]

        billing_address = (
            (client.physical_address if client and client.physical_address else None)
            or (sites[0].location if sites else None)
            or "Nairobi, Kenya"
        )
        client_email = client.email if client else None
        client_phone = client.phone if client else None
        site_label = f"All Assigned Sites ({site_count})" if site_count > 0 else "All Assigned Sites"

        invoice = SiteInvoice(
            invoice_number=invoice_number,
            site_id=None,
            client_id=summary["client_id"],
            billing_scope="COMPANY",
            client_name=canonical_client_name,
            site_name=site_label,
            billing_period=payload.billing_period,
            issue_date=issue_date,
            due_date=due_date,
            billing_address=billing_address,
            client_email=client_email,
            client_phone=client_phone,
            status="ISSUED",
            tax_rate=payload.tax_rate,
            currency="KES",
            notes=payload.custom_notes or "Payment is due within 14 days of invoice date. Thank you for choosing CorpSec Investigations Limited.",
            payment_terms=payload.custom_payment_terms or default_payment_terms,
            created_by_user_id=current_user.id,
        )

        if payload.custom_items and len(payload.custom_items) > 0:
            for c_item in payload.custom_items:
                unit_price = float(c_item.unit_price)
                qty = float(c_item.quantity)
                amt = round(unit_price * qty, 2)
                items_to_create.append(
                    InvoiceItem(
                        item_name=c_item.item_name,
                        description=c_item.description,
                        quantity=qty,
                        unit_price=unit_price,
                        tax_rate=c_item.tax_rate if c_item.tax_rate is not None else payload.tax_rate,
                        amount=amt,
                    )
                )
        else:
            if total_guards > 0:
                if len(rate_buckets) == 1:
                    rate, g_cnt = next(iter(rate_buckets.items()))
                    line_amt = round(float(g_cnt) * float(rate), 2)
                    desc = (
                        f"Deployment of {g_cnt} professional uniformed security guard{'s' if g_cnt != 1 else ''} "
                        f"allocated to {canonical_client_name} across {site_count} site{'s' if site_count != 1 else ''} "
                        f"for the period of {payload.billing_period}"
                    )
                    items_to_create.append(
                        InvoiceItem(
                            item_name="Security Guarding Services (Company-Wide)",
                            description=desc,
                            quantity=float(g_cnt),
                            unit_price=float(rate),
                            tax_rate=payload.tax_rate,
                            amount=line_amt,
                        )
                    )
                else:
                    for rate, g_cnt in sorted(rate_buckets.items()):
                        line_amt = round(float(g_cnt) * float(rate), 2)
                        desc = (
                            f"Deployment of {g_cnt} allocated security guard{'s' if g_cnt != 1 else ''} "
                            f"for {canonical_client_name} ({payload.billing_period})"
                        )
                        items_to_create.append(
                            InvoiceItem(
                                item_name=f"Security Guarding Services (@ KES {rate:,.0f})",
                                description=desc,
                                quantity=float(g_cnt),
                                unit_price=float(rate),
                                tax_rate=payload.tax_rate,
                                amount=line_amt,
                            )
                        )
            else:
                unit_price = summary["fallback_rate"]
                desc = (
                    f"Monthly security guarding retainer for {canonical_client_name} "
                    f"across {site_count} site{'s' if site_count != 1 else ''} ({payload.billing_period})"
                )
                items_to_create.append(
                    InvoiceItem(
                        item_name="Security Guarding Services (Company-Wide)",
                        description=desc,
                        quantity=1.0,
                        unit_price=unit_price,
                        tax_rate=payload.tax_rate,
                        amount=round(unit_price, 2),
                    )
                )

            if payload.include_supervision and has_supervisor:
                sup_price = 5000.0
                items_to_create.append(
                    InvoiceItem(
                        item_name="Field Patrol Supervision & Safety Oversight",
                        description=f"24/7 dedicated patrol supervisor inspections, clock-in monitoring & safety audits for {canonical_client_name}",
                        quantity=1.0,
                        unit_price=sup_price,
                        tax_rate=payload.tax_rate,
                        amount=sup_price,
                    )
                )

        audit_detail = (
            f"Generated consolidated company invoice {invoice.invoice_number} for {canonical_client_name} "
            f"({site_count} sites, {total_guards} guards)"
        )
    else:
        if not payload.site_id:
            raise HTTPException(status_code=400, detail="Client site ID is required for single-site invoice")
        site = db.query(Site).filter(Site.id == payload.site_id).first()
        if not site:
            raise HTTPException(status_code=404, detail="Client site not found")

        client = db.query(Client).filter(Client.name.ilike(site.client_name)).first()
        site_guards = db.query(Guard).filter(
            Guard.primary_site_id == site.id,
            Guard.status == "ACTIVE"
        ).all()
        guard_count = len(site_guards)

        billing_address = (client.physical_address if client and client.physical_address else site.location) or "Nairobi, Kenya"
        client_email = client.email if client else None
        client_phone = client.phone if client else None

        invoice = SiteInvoice(
            invoice_number=invoice_number,
            site_id=site.id,
            client_id=client.id if client else None,
            billing_scope="SITE",
            client_name=site.client_name,
            site_name=site.site_name,
            billing_period=payload.billing_period,
            issue_date=issue_date,
            due_date=due_date,
            billing_address=billing_address,
            client_email=client_email,
            client_phone=client_phone,
            status="ISSUED",
            tax_rate=payload.tax_rate,
            currency="KES",
            notes=payload.custom_notes or "Payment is due within 14 days of invoice date. Thank you for choosing CorpSec Investigations Limited.",
            payment_terms=payload.custom_payment_terms or default_payment_terms,
            created_by_user_id=current_user.id
        )

        if payload.custom_items and len(payload.custom_items) > 0:
            for c_item in payload.custom_items:
                unit_price = float(c_item.unit_price)
                qty = float(c_item.quantity)
                amt = unit_price * qty
                items_to_create.append(
                    InvoiceItem(
                        item_name=c_item.item_name,
                        description=c_item.description,
                        quantity=qty,
                        unit_price=unit_price,
                        tax_rate=c_item.tax_rate if c_item.tax_rate is not None else payload.tax_rate,
                        amount=amt
                    )
                )
        else:
            qty = float(guard_count if guard_count > 0 else 1)
            unit_price = float(site.basic_salary if site.basic_salary > 0 else 18000.0)
            line_amt = qty * unit_price
            desc = (
                f"Deployment of {int(qty)} professional uniformed security guard{'s' if qty != 1 else ''} "
                f"at {site.site_name} for the period of {payload.billing_period}"
            )
            items_to_create.append(
                InvoiceItem(
                    item_name="Security Guarding Services (Static)",
                    description=desc,
                    quantity=qty,
                    unit_price=unit_price,
                    tax_rate=payload.tax_rate,
                    amount=line_amt
                )
            )
            if payload.include_supervision and site.supervisor_id:
                sup_price = 5000.0
                items_to_create.append(
                    InvoiceItem(
                        item_name="Field Patrol Supervision & Safety Oversight",
                        description=f"24/7 dedicated patrol supervisor inspections, clock-in monitoring & safety audits for {site.site_name}",
                        quantity=1.0,
                        unit_price=sup_price,
                        tax_rate=payload.tax_rate,
                        amount=sup_price
                    )
                )

        audit_detail = f"Generated invoice {invoice.invoice_number} for site {site.site_name}"

    subtotal = round(sum(it.amount for it in items_to_create), 2)
    tax_amount = round(subtotal * (payload.tax_rate / 100.0), 2) if payload.tax_rate > 0 else 0.0
    total_amount = round(subtotal + tax_amount, 2)

    invoice.subtotal = subtotal
    invoice.tax_amount = tax_amount
    invoice.total_amount = total_amount
    invoice.items = items_to_create

    db.add(invoice)
    db.commit()
    db.refresh(invoice)

    # Log audit entry
    try:
        db.add(AuditLog(
            user_id=current_user.id,
            action="GENERATE_INVOICE",
            details=f"{audit_detail} (Total: KES {total_amount:,.2f})"
        ))
        db.commit()
    except Exception:
        pass

    return enrich_invoice_from_database(invoice, db)


@router.post("", response_model=SiteInvoiceResponse, status_code=status.HTTP_201_CREATED)
def create_site_invoice(
    payload: SiteInvoiceCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_hr)
):
    """Create a manual company or site invoice."""
    if payload.site_id:
        site = db.query(Site).filter(Site.id == payload.site_id).first()
        if not site:
            raise HTTPException(status_code=404, detail="Site not found")

    invoice_number = payload.invoice_number or generate_next_invoice_number(db)
    existing = db.query(SiteInvoice).filter(SiteInvoice.invoice_number == invoice_number).first()
    if existing:
        raise HTTPException(status_code=400, detail=f"Invoice number '{invoice_number}' already exists")

    items_to_create = []
    for it in payload.items:
        qty = float(it.quantity)
        price = float(it.unit_price)
        amt = it.amount if it.amount is not None else round(qty * price, 2)
        items_to_create.append(InvoiceItem(
            item_name=it.item_name,
            description=it.description,
            quantity=qty,
            unit_price=price,
            tax_rate=it.tax_rate,
            amount=amt
        ))

    subtotal = sum(i.amount for i in items_to_create)
    tax_rate = payload.tax_rate
    tax_amount = round(subtotal * (tax_rate / 100.0), 2) if tax_rate > 0 else 0.0
    discount = float(payload.discount_amount or 0.0)
    total_amount = round(subtotal + tax_amount - discount, 2)

    invoice = SiteInvoice(
        invoice_number=invoice_number,
        site_id=payload.site_id,
        client_id=payload.client_id,
        billing_scope=(payload.billing_scope or ("SITE" if payload.site_id else "COMPANY")).upper(),
        client_name=payload.client_name,
        site_name=payload.site_name or "All Assigned Sites",
        billing_period=payload.billing_period,
        issue_date=payload.issue_date,
        due_date=payload.due_date,
        billing_address=payload.billing_address,
        client_email=payload.client_email,
        client_phone=payload.client_phone,
        status=payload.status,
        tax_rate=tax_rate,
        discount_amount=discount,
        subtotal=subtotal,
        tax_amount=tax_amount,
        total_amount=total_amount,
        currency=payload.currency,
        notes=payload.notes,
        payment_terms=payload.payment_terms,
        created_by_user_id=current_user.id,
        items=items_to_create
    )

    db.add(invoice)
    db.commit()
    db.refresh(invoice)
    return enrich_invoice_from_database(invoice, db)


@router.get("/{invoice_id}", response_model=SiteInvoiceResponse)
def get_site_invoice(
    invoice_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_hr)
):
    """Retrieve full details of a specific site invoice, enriched with database settings and client profile."""
    inv = db.query(SiteInvoice).filter(SiteInvoice.id == invoice_id).first()
    if not inv:
        raise HTTPException(status_code=404, detail="Invoice not found")
    return enrich_invoice_from_database(inv, db)


@router.put("/{invoice_id}", response_model=SiteInvoiceResponse)
def amend_site_invoice(
    invoice_id: int,
    payload: SiteInvoiceUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_hr)
):
    """
    Amend / update a site invoice and its line items.
    Accessible to System Admin and HR.
    """
    inv = db.query(SiteInvoice).filter(SiteInvoice.id == invoice_id).first()
    if not inv:
        raise HTTPException(status_code=404, detail="Invoice not found")

    if payload.invoice_number and payload.invoice_number != inv.invoice_number:
        existing = db.query(SiteInvoice).filter(
            SiteInvoice.invoice_number == payload.invoice_number,
            SiteInvoice.id != invoice_id
        ).first()
        if existing:
            raise HTTPException(status_code=400, detail=f"Invoice number '{payload.invoice_number}' already in use")
        inv.invoice_number = payload.invoice_number

    if payload.client_name is not None:
        inv.client_name = payload.client_name
    if payload.site_name is not None:
        inv.site_name = payload.site_name
    if payload.billing_period is not None:
        inv.billing_period = payload.billing_period
    if payload.issue_date is not None:
        inv.issue_date = payload.issue_date
    if payload.due_date is not None:
        inv.due_date = payload.due_date
    if payload.billing_address is not None:
        inv.billing_address = payload.billing_address
    if payload.client_email is not None:
        inv.client_email = payload.client_email
    if payload.client_phone is not None:
        inv.client_phone = payload.client_phone
    if payload.status is not None:
        inv.status = payload.status.upper()
    if payload.tax_rate is not None:
        inv.tax_rate = float(payload.tax_rate)
    if payload.discount_amount is not None:
        inv.discount_amount = float(payload.discount_amount)
    if payload.currency is not None:
        inv.currency = payload.currency
    if payload.notes is not None:
        inv.notes = payload.notes
    if payload.payment_terms is not None:
        inv.payment_terms = payload.payment_terms

    # If items are updated
    if payload.items is not None:
        # Delete old items
        db.query(InvoiceItem).filter(InvoiceItem.invoice_id == invoice_id).delete()
        new_items = []
        for it in payload.items:
            qty = float(it.quantity)
            price = float(it.unit_price)
            amt = it.amount if it.amount is not None else round(qty * price, 2)
            new_items.append(
                InvoiceItem(
                    invoice_id=invoice_id,
                    item_name=it.item_name,
                    description=it.description,
                    quantity=qty,
                    unit_price=price,
                    tax_rate=it.tax_rate if it.tax_rate is not None else inv.tax_rate,
                    amount=amt
                )
            )
        db.add_all(new_items)
        db.flush()

        # Recalculate totals
        subtotal = sum(i.amount for i in new_items)
        tax_amount = round(subtotal * (inv.tax_rate / 100.0), 2) if inv.tax_rate > 0 else 0.0
        total_amount = round(subtotal + tax_amount - inv.discount_amount, 2)
        inv.subtotal = subtotal
        inv.tax_amount = tax_amount
        inv.total_amount = total_amount

    inv.updated_at = datetime.datetime.now()
    db.commit()
    db.refresh(inv)

    # Log audit entry
    try:
        db.add(AuditLog(
            user_id=current_user.id,
            action="AMEND_INVOICE",
            details=f"Amended invoice {inv.invoice_number} (New Total: KES {inv.total_amount:,.2f}, Status: {inv.status})"
        ))
        db.commit()
    except Exception:
        pass

    return enrich_invoice_from_database(inv, db)


@router.delete("/{invoice_id}")
def delete_site_invoice(
    invoice_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_hr)
):
    """Delete a site invoice."""
    inv = db.query(SiteInvoice).filter(SiteInvoice.id == invoice_id).first()
    if not inv:
        raise HTTPException(status_code=404, detail="Invoice not found")

    num = inv.invoice_number
    db.delete(inv)
    db.commit()

    try:
        db.add(AuditLog(
            user_id=current_user.id,
            action="DELETE_INVOICE",
            details=f"Deleted invoice {num}"
        ))
        db.commit()
    except Exception:
        pass

    return {"message": f"Invoice {num} deleted successfully"}


@router.post("/{invoice_id}/status")
def update_invoice_status(
    invoice_id: int,
    new_status: str = Query(..., pattern="^(DRAFT|ISSUED|PAID|CANCELLED|OVERDUE)$"),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin_or_hr)
):
    """Quickly update the payment/operational status of an invoice."""
    inv = db.query(SiteInvoice).filter(SiteInvoice.id == invoice_id).first()
    if not inv:
        raise HTTPException(status_code=404, detail="Invoice not found")

    old = inv.status
    inv.status = new_status.upper()
    inv.updated_at = datetime.datetime.now()
    db.commit()
    return {"message": f"Invoice {inv.invoice_number} status updated from {old} to {inv.status}"}


@router.get("/{invoice_id}/pdf")
def download_invoice_pdf(
    invoice_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user)
):
    """
    Download official PDF of the site invoice, with all data retrieved from the database.
    Accessible to Admin and HR.
    """
    if current_user.role not in ["ADMIN", "HR"]:
        raise HTTPException(status_code=403, detail="Only Admin and HR can download site invoices")

    inv = db.query(SiteInvoice).filter(SiteInvoice.id == invoice_id).first()
    if not inv:
        raise HTTPException(status_code=404, detail="Invoice not found")

    pdf_bytes = generate_invoice_pdf(inv, db=db)
    filename = f"Invoice-{inv.invoice_number}.pdf"

    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"'
        }
    )
