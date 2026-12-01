import io
import csv
from datetime import datetime, date
from typing import List, Optional, Dict, Any
from fastapi import APIRouter, Depends, HTTPException, Response, status, Query
from sqlalchemy.orm import Session, joinedload
from sqlalchemy import func

from application.backend.app.api.deps import get_db, require_admin, require_admin_or_hr, get_current_user
from application.backend.app.core.timezone import today_eat, now_eat
from application.backend.app.models.payroll import PayrollPeriod, PayrollRecord
from application.backend.app.models.guard import Guard
from application.backend.app.models.site import Site
from application.backend.app.models.shift import Shift
from application.backend.app.models.attendance import Attendance
from application.backend.app.models.leave import LeaveRequest
from application.backend.app.models.off_day import OffDayRequest, GuardOffDaySchedule
from application.backend.app.models.roster import RosterAssignment
from application.backend.app.models.user import User
from application.backend.app.models.audit import AuditLog
from application.backend.app.services.p9_service import build_p9_data, generate_p9_pdf
from application.backend.app.services.excel_service import (
    generate_statutory_payroll_template_excel,
    generate_daily_attendance_excel,
)

router = APIRouter(prefix="/reports", tags=["Statutory Reports"])


@router.get("/analytics")
def get_analytics_overview(
    period_id: Optional[int] = Query(None, description="Specific payroll period ID to inspect"),
    year: Optional[int] = Query(None, description="Calendar year for monthly activity trend"),
    month: Optional[int] = Query(None, description="Specific calendar month (1-12) to inspect"),
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin_or_hr)
):
    """
    Performance Overview Analytics endpoint.
    Retrieves live aggregated metrics from MySQL database:
    1. Top KPI Summary Cards (Gross Payroll, Shifts Logged, Active Guards, Overtime Hours, Company Outflow)
    2. Monthly Activity Trend for the bar chart (Gross & Net payroll per month)
    3. Statutory Deductions Breakdown (PAYE, NSSF, SHIF, Housing Levy)
    4. Site Placement Distribution (guards per site, percentage)
    5. Financial Transactions Ledger for any month & year (Bank & M-Pesa disbursements)
    6. Available Payroll Periods and Active Guards for statutory report downloads
    """
    target_year = year or 2026
    all_periods = db.query(PayrollPeriod).order_by(PayrollPeriod.year.desc(), PayrollPeriod.month.desc()).all()

    active_period = None
    if period_id:
        active_period = db.query(PayrollPeriod).filter(PayrollPeriod.id == period_id).first()
    elif month:
        active_period = db.query(PayrollPeriod).filter(
            PayrollPeriod.year == target_year,
            PayrollPeriod.month == month
        ).first()

    if not active_period and all_periods:
        # Match period in target_year with records, else first in year, else first period
        year_periods = [p for p in all_periods if p.year == target_year]
        for p in year_periods:
            if db.query(PayrollRecord).filter(PayrollRecord.payroll_period_id == p.id).count() > 0:
                active_period = p
                break
        if not active_period and year_periods:
            active_period = year_periods[0]
        elif not active_period:
            active_period = all_periods[0]

    # 1. Selected period payroll calculations & transactions
    total_gross = 0.0
    total_net = 0.0
    total_paye = 0.0
    total_nssf_emp = 0.0
    total_nssf_employer = 0.0
    total_shif = 0.0
    total_housing_emp = 0.0
    total_housing_employer = 0.0
    period_record_count = 0

    transactions_list = []
    bank_total = 0.0
    mpesa_total = 0.0
    bank_count = 0
    mpesa_count = 0

    if active_period:
        records = db.query(PayrollRecord).filter(PayrollRecord.payroll_period_id == active_period.id).all()
        period_record_count = len(records)
        for r in records:
            total_gross += float(r.gross_pay or 0.0)
            total_net += float(r.net_pay or 0.0)
            total_paye += float(r.paye_deduction or 0.0)
            emp_nssf = float(r.nssf_deduction or 0.0)
            employer_nssf = float(getattr(r, "employer_nssf_deduction", None) or emp_nssf)
            total_nssf_emp += emp_nssf
            total_nssf_employer += employer_nssf
            total_shif += float(r.shif_deduction or 0.0)
            emp_hl = float(r.housing_levy_deduction or 0.0)
            employer_hl = float(getattr(r, "employer_housing_levy_deduction", None) or emp_hl)
            total_housing_emp += emp_hl
            total_housing_employer += employer_hl

            # Transactions compilation
            g = db.query(Guard).filter(Guard.id == r.guard_id).first()
            g_name = g.full_name if g else f"Guard #{r.guard_id}"
            g_emp = g.employee_number if g else "CS-00000"
            pay_method = (g.payment_method if g and g.payment_method else "Bank Transfer")
            acc_num = (g.bank_account if pay_method == "Bank Transfer" and g else (g.mpesa_number if g else "-")) or "-"
            bank_name = g.bank_name if g and pay_method == "Bank Transfer" and g.bank_name else ("Safaricom M-Pesa" if pay_method == "M-Pesa" else "Equity Bank")

            net_amt = float(r.net_pay or 0.0)
            if pay_method == "Bank Transfer":
                bank_total += net_amt
                bank_count += 1
            else:
                mpesa_total += net_amt
                mpesa_count += 1

            transactions_list.append({
                "transaction_ref": f"TXN-{active_period.year}{active_period.month:02d}-{r.id:04d}",
                "record_id": r.id,
                "guard_id": r.guard_id,
                "guard_name": g_name,
                "guard_employee_number": g_emp,
                "payment_method": pay_method,
                "institution": bank_name,
                "account_number": acc_num,
                "gross_pay": round(float(r.gross_pay or 0.0), 2),
                "total_deductions": round(float(r.total_deductions or 0.0), 2),
                "amount": round(net_amt, 2),
                "status": "DISBURSED" if active_period.status in ["CONFIRMED", "CLOSED"] else "SCHEDULED",
                "payment_date": active_period.end_date.strftime("%Y-%m-%d") if active_period.end_date else str(date.today())
            })

    total_nssf = total_nssf_emp + total_nssf_employer
    total_housing = total_housing_emp + total_housing_employer
    total_statutory = total_paye + total_nssf + total_shif + total_housing
    total_company_outflow = total_gross + total_nssf_employer + total_housing_employer

    # 2. System-wide KPIs
    active_guards_count = db.query(Guard).filter(Guard.status == "ACTIVE").count()
    all_shifts_count = db.query(Attendance).count()
    all_ot_hours = float(db.query(func.coalesce(func.sum(Attendance.overtime_hours), 0.0)).scalar() or 0.0)

    # 3. Monthly Activity Trend for the requested calendar year
    month_names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
    monthly_trend = []
    max_month_gross = 1.0

    for m in range(1, 13):
        m_period = db.query(PayrollPeriod).filter(PayrollPeriod.year == target_year, PayrollPeriod.month == m).first()
        if m_period:
            m_recs = db.query(PayrollRecord).filter(PayrollRecord.payroll_period_id == m_period.id).all()
            m_gross = sum(float(r.gross_pay or 0.0) for r in m_recs)
            m_net = sum(float(r.net_pay or 0.0) for r in m_recs)
            m_shifts = db.query(Attendance).filter(
                Attendance.shift_date >= m_period.start_date,
                Attendance.shift_date <= m_period.end_date
            ).count()
            if m_gross > max_month_gross:
                max_month_gross = m_gross

            monthly_trend.append({
                "month_num": m,
                "month_label": month_names[m - 1],
                "period_id": m_period.id,
                "period_name": m_period.period_name,
                "status": m_period.status,
                "gross_pay": round(m_gross, 2),
                "net_pay": round(m_net, 2),
                "shifts_logged": m_shifts,
                "has_data": len(m_recs) > 0
            })
        else:
            monthly_trend.append({
                "month_num": m,
                "month_label": month_names[m - 1],
                "period_id": None,
                "period_name": f"{month_names[m - 1]} {target_year}",
                "status": "UNCONFIGURED",
                "gross_pay": 0.0,
                "net_pay": 0.0,
                "shifts_logged": 0,
                "has_data": False
            })

    for m in monthly_trend:
        if m["has_data"] and max_month_gross > 0:
            m["gross_pct"] = max(12, min(100, round((m["gross_pay"] / max_month_gross) * 100)))
            m["net_pct"] = max(10, min(95, round((m["net_pay"] / max_month_gross) * 100)))
        else:
            m["gross_pct"] = 8
            m["net_pct"] = 8

    # 4. Site Placement Distribution
    sites = db.query(Site).all()
    site_distribution = []
    for s in sites:
        cnt = db.query(Guard).filter(Guard.primary_site_id == s.id, Guard.status == "ACTIVE").count()
        pct = round((cnt / active_guards_count * 100), 1) if active_guards_count > 0 else 0.0
        site_distribution.append({
            "site_id": s.id,
            "site_name": s.site_name,
            "location": s.location or "Nairobi",
            "guard_count": cnt,
            "percentage": pct
        })

    # 5. List of available periods and available years
    available_years = sorted(list({2024, 2025, 2026, 2027}.union({p.year for p in all_periods})), reverse=True)
    periods_list = [
        {
            "id": p.id,
            "period_name": p.period_name,
            "year": p.year,
            "month": p.month,
            "status": p.status,
            "is_selected": active_period is not None and p.id == active_period.id
        }
        for p in all_periods
    ]

    # 6. Active guards for P9 export
    guards_list = [
        {
            "id": g.id,
            "employee_number": g.employee_number,
            "full_name": g.full_name,
            "national_id": g.national_id,
            "kra_pin": g.kra_pin or "Pending"
        }
        for g in db.query(Guard).filter(Guard.status == "ACTIVE").order_by(Guard.employee_number.asc()).all()
    ]

    return {
        "active_period": {
            "id": active_period.id if active_period else None,
            "name": active_period.period_name if active_period else "No Period Active",
            "status": active_period.status if active_period else "NONE",
            "year": active_period.year if active_period else target_year,
            "month": active_period.month if active_period else None,
            "records_count": period_record_count
        },
        "kpis": {
            "monthly_payroll_gross": round(total_gross, 2),
            "monthly_payroll_net": round(total_net, 2),
            "total_company_cost": round(total_company_outflow, 2),
            "completed_shifts": all_shifts_count,
            "active_guards": active_guards_count,
            "overtime_hours": round(all_ot_hours, 1)
        },
        "company_finances": {
            "period_name": active_period.period_name if active_period else f"{target_year}",
            "gross_payroll": round(total_gross, 2),
            "net_disbursed": round(total_net, 2),
            "employer_statutory_obligations": round(total_nssf_employer + total_housing_employer, 2),
            "total_company_outflow": round(total_company_outflow, 2),
            "total_transactions_count": period_record_count,
            "bank_disbursed": round(bank_total, 2),
            "bank_transactions_count": bank_count,
            "mpesa_disbursed": round(mpesa_total, 2),
            "mpesa_transactions_count": mpesa_count,
            "transactions": transactions_list
        },
        "statutory_deductions": {
            "total_deductions": round(total_statutory, 2),
            "paye": round(total_paye, 2),
            "nssf_employee": round(total_nssf_emp, 2),
            "nssf_employer": round(total_nssf_employer, 2),
            "nssf_total": round(total_nssf, 2),
            "shif": round(total_shif, 2),
            "housing_employee": round(total_housing_emp, 2),
            "housing_employer": round(total_housing_employer, 2),
            "housing_total": round(total_housing, 2)
        },
        "available_years": available_years,
        "monthly_trend": monthly_trend,
        "site_distribution": site_distribution,
        "periods": periods_list,
        "guards": guards_list
    }


@router.get("/nssf/{period_id}")
def get_nssf_report(
    period_id: int,
    format: Optional[str] = Query("json", description="json or csv"),
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin_or_hr)
):
    """NSSF Monthly Statutory Return matching Screen 21."""
    period = db.query(PayrollPeriod).filter(PayrollPeriod.id == period_id).first()
    if not period:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Period not found")

    records = db.query(PayrollRecord).filter(PayrollRecord.payroll_period_id == period.id).all()
    
    rows = []
    total_employee_nssf = 0.0
    total_employer_nssf = 0.0

    for rec in records:
        guard = db.query(Guard).filter(Guard.id == rec.guard_id).first()
        if not guard:
            continue

        emp_nssf = rec.nssf_deduction or 0.0
        stored_employer = getattr(rec, "employer_nssf_deduction", None)
        employer_nssf = emp_nssf if stored_employer is None else stored_employer
        tot_nssf = emp_nssf + employer_nssf

        total_employee_nssf += emp_nssf
        total_employer_nssf += employer_nssf

        rows.append({
            "employee_number": guard.employee_number,
            "guard_name": guard.full_name,
            "national_id": guard.national_id,
            "nssf_number": guard.nssf_number or "N/A",
            "gross_pay": rec.gross_pay,
            "employee_deduction": emp_nssf,
            "employer_contribution": employer_nssf,
            "total_nssf": round(tot_nssf, 2)
        })

    if format == "csv":
        output = io.StringIO()
        writer = csv.writer(output)
        writer.writerow(["Employee ID", "Guard Name", "National ID", "NSSF No", "Gross Pay", "Employee NSSF", "Employer NSSF", "Total NSSF"])
        for r in rows:
            writer.writerow([r["employee_number"], r["guard_name"], r["national_id"], r["nssf_number"], r["gross_pay"], r["employee_deduction"], r["employer_contribution"], r["total_nssf"]])
        
        filename = f"NSSF_Return_{period.period_name.replace(' ', '_')}.csv"
        return Response(
            content=output.getvalue(),
            media_type="text/csv",
            headers={"Content-Disposition": f"attachment; filename={filename}"}
        )

    return {
        "period_id": period.id,
        "period_name": period.period_name,
        "total_employees": len(rows),
        "total_employee_nssf": round(total_employee_nssf, 2),
        "total_employer_nssf": round(total_employer_nssf, 2),
        "grand_total_nssf": round(total_employee_nssf + total_employer_nssf, 2),
        "items": rows
    }


@router.get("/shif/{period_id}")
def get_shif_report(
    period_id: int,
    format: Optional[str] = Query("json", description="json or csv"),
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin_or_hr)
):
    """SHIF Monthly Statutory Return matching Screen 22."""
    period = db.query(PayrollPeriod).filter(PayrollPeriod.id == period_id).first()
    if not period:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Period not found")

    records = db.query(PayrollRecord).filter(PayrollRecord.payroll_period_id == period.id).all()

    rows = []
    total_shif = 0.0

    for rec in records:
        guard = db.query(Guard).filter(Guard.id == rec.guard_id).first()
        if not guard:
            continue

        shif_ded = rec.shif_deduction
        total_shif += shif_ded

        rows.append({
            "employee_number": guard.employee_number,
            "guard_name": guard.full_name,
            "national_id": guard.national_id,
            "shif_number": guard.shif_number or "N/A",
            "gross_pay": rec.gross_pay,
            "shif_deduction": shif_ded
        })

    if format == "csv":
        output = io.StringIO()
        writer = csv.writer(output)
        writer.writerow(["Employee ID", "Guard Name", "National ID", "SHIF No", "Gross Pay", "SHIF Deduction"])
        for r in rows:
            writer.writerow([r["employee_number"], r["guard_name"], r["national_id"], r["shif_number"], r["gross_pay"], r["shif_deduction"]])

        filename = f"SHIF_Return_{period.period_name.replace(' ', '_')}.csv"
        return Response(
            content=output.getvalue(),
            media_type="text/csv",
            headers={"Content-Disposition": f"attachment; filename={filename}"}
        )

    return {
        "period_id": period.id,
        "period_name": period.period_name,
        "total_employees": len(rows),
        "total_shif_deduction": round(total_shif, 2),
        "items": rows
    }


@router.get("/housing-levy/{period_id}")
def get_housing_levy_report(
    period_id: int,
    format: Optional[str] = Query("json", description="json or csv"),
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin_or_hr)
):
    """Housing Levy Monthly Statutory Return matching Screen 23."""
    period = db.query(PayrollPeriod).filter(PayrollPeriod.id == period_id).first()
    if not period:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Period not found")

    records = db.query(PayrollRecord).filter(PayrollRecord.payroll_period_id == period.id).all()

    rows = []
    total_employee_levy = 0.0
    total_employer_levy = 0.0

    for rec in records:
        guard = db.query(Guard).filter(Guard.id == rec.guard_id).first()
        if not guard:
            continue

        emp_levy = rec.housing_levy_deduction or 0.0
        stored_employer_levy = getattr(rec, "employer_housing_levy_deduction", None)
        if stored_employer_levy is None:
            employer_levy = emp_levy
        else:
            employer_levy = stored_employer_levy
        tot_levy = emp_levy + employer_levy

        total_employee_levy += emp_levy
        total_employer_levy += employer_levy

        rows.append({
            "employee_number": guard.employee_number,
            "guard_name": guard.full_name,
            "kra_pin": guard.kra_pin or "N/A",
            "gross_pay": rec.gross_pay,
            "employee_contribution": emp_levy,
            "employer_contribution": employer_levy,
            "total_levy": round(tot_levy, 2)
        })

    if format == "csv":
        output = io.StringIO()
        writer = csv.writer(output)
        writer.writerow(["Employee ID", "Guard Name", "KRA PIN", "Gross Pay", "Employee Levy (1.5%)", "Employer Levy (1.5%)", "Total Levy (3.0%)"])
        for r in rows:
            writer.writerow([r["employee_number"], r["guard_name"], r["kra_pin"], r["gross_pay"], r["employee_contribution"], r["employer_contribution"], r["total_levy"]])

        filename = f"Housing_Levy_Return_{period.period_name.replace(' ', '_')}.csv"
        return Response(
            content=output.getvalue(),
            media_type="text/csv",
            headers={"Content-Disposition": f"attachment; filename={filename}"}
        )

    return {
        "period_id": period.id,
        "period_name": period.period_name,
        "total_employees": len(rows),
        "total_employee_levy": round(total_employee_levy, 2),
        "total_employer_levy": round(total_employer_levy, 2),
        "grand_total_housing_levy": round(total_employee_levy + total_employer_levy, 2),
        "items": rows
    }


@router.get("/p9/{guard_id}/{year}")
def get_p9_report(
    guard_id: int,
    year: int,
    format: Optional[str] = Query("json", description="json or pdf"),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user)
):
    """KRA P9 Tax Deduction Card Form matching Screen 24."""
    role_upper = (current_user.role or "").strip().upper()
    if role_upper == "GUARD":
        if current_user.guard_id != guard_id:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Unauthorized to view P9 for other guards")
    elif role_upper not in ["ADMIN", "HR", "HR MANAGER", "SYSTEM ADMIN", "SUPER ADMIN"]:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Your role is unauthorized to view KRA P9 statutory reports."
        )

    p9_data = build_p9_data(db, guard_id, year)
    if not p9_data:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Guard not found")

    if format == "pdf":
        pdf_bytes = generate_p9_pdf(p9_data)
        filename = f"KRA_P9_{p9_data['employee_number']}_{year}.pdf"
        return Response(
            content=pdf_bytes,
            media_type="application/pdf",
            headers={"Content-Disposition": f"attachment; filename={filename}"}
        )

    return p9_data


@router.get("/statutory-payroll/template")
def download_statutory_payroll_template(
    admin: User = Depends(require_admin_or_hr)
):
    """
    Download official blank Statutory Payroll Template (.xlsx) matching User Reference Image 1.
    Columns: PAYROLL NUMBER | FIRSTNAME | LASTNAME | IDENTITY TYPE (Dropdown) | ID NO | KRA PIN | NHIF NO | CONTRIBUTION AMOUNT | PHONE
    """
    excel_bytes = generate_statutory_payroll_template_excel([], period_name="Template")
    filename = "Payroll_Template_Statutory.xlsx"
    return Response(
        content=excel_bytes,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f"attachment; filename={filename}"}
    )


@router.get("/statutory-payroll/{period_id}/export-excel")
def export_statutory_payroll_excel(
    period_id: int,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin_or_hr)
):
    """
    Export populated official Statutory NHIF/SHIF Payroll Template (.xlsx) matching User Reference Image 1.
    Populated with active period guards, split names, identification numbers, and contribution amounts.
    """
    period = db.query(PayrollPeriod).filter(PayrollPeriod.id == period_id).first()
    if not period:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Period not found")

    records = db.query(PayrollRecord).filter(PayrollRecord.payroll_period_id == period.id).all()
    records_data = []

    for rec in records:
        guard = db.query(Guard).filter(Guard.id == rec.guard_id).first()
        if not guard:
            continue

        records_data.append({
            "employee_number": guard.employee_number,
            "payroll_number": guard.employee_number,
            "full_name": guard.full_name,
            "guard_name": guard.full_name,
            "identity_type": "National ID",
            "national_id": guard.national_id,
            "id_no": guard.national_id,
            "kra_pin": guard.kra_pin or "",
            "nhif_no": guard.shif_number or guard.national_id or "",
            "shif_number": guard.shif_number or "",
            "contribution_amount": rec.shif_deduction or 0.0,
            "shif_deduction": rec.shif_deduction or 0.0,
            "phone": guard.phone or ""
        })

    excel_bytes = generate_statutory_payroll_template_excel(records_data, period_name=period.period_name)

    audit_entry = AuditLog(
        user_id=admin.id,
        user_name=admin.email,
        role=admin.role,
        action="EXPORT_STATUTORY_PAYROLL_TEMPLATE",
        target_entity="StatutoryReport",
        target_id=str(period.id),
        new_values=f"Exported {len(records_data)} records for '{period.period_name}'",
        reason="Exported Statutory Payroll Return Excel matching Image 1"
    )
    db.add(audit_entry)
    db.commit()

    filename = f"Statutory_Payroll_Return_{period.period_name.replace(' ', '_')}.xlsx"
    return Response(
        content=excel_bytes,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f"attachment; filename={filename}"}
    )


def _build_daily_attendance_report(
    db: Session,
    target_date: date,
    site_id: Optional[int] = None,
    status_filter: Optional[str] = None,
) -> Dict[str, Any]:
    """Assemble full daily attendance roster & summary across all active guards for a given date."""
    today = today_eat()

    guard_q = (
        db.query(Guard)
        .options(joinedload(Guard.site), joinedload(Guard.shift), joinedload(Guard.supervisor))
        .filter(Guard.status == "ACTIVE")
    )
    if site_id is not None:
        guard_q = guard_q.filter(Guard.primary_site_id == site_id)
    guards = guard_q.order_by(Guard.employee_number.asc()).all()

    att_rows = db.query(Attendance).options(joinedload(Attendance.site), joinedload(Attendance.shift)).filter(
        Attendance.shift_date == target_date
    ).all()
    att_by_guard = {a.guard_id: a for a in att_rows}

    leaves = db.query(LeaveRequest).filter(
        LeaveRequest.status == "APPROVED",
        LeaveRequest.start_date <= target_date,
        LeaveRequest.end_date >= target_date,
    ).all()
    leave_by_guard = {lv.guard_id: lv for lv in leaves}

    off_reqs = db.query(OffDayRequest).filter(
        OffDayRequest.status == "APPROVED",
        OffDayRequest.start_date <= target_date,
        OffDayRequest.end_date >= target_date,
    ).all()
    off_req_by_guard = {o.guard_id: o for o in off_reqs}

    sched_offs = db.query(GuardOffDaySchedule).filter(GuardOffDaySchedule.off_date == target_date).all()
    sched_off_by_guard = {s.guard_id: s for s in sched_offs}

    roster_rows = (
        db.query(RosterAssignment)
        .options(joinedload(RosterAssignment.site), joinedload(RosterAssignment.shift))
        .filter(RosterAssignment.shift_date == target_date)
        .all()
    )
    roster_by_guard = {r.guard_id: r for r in roster_rows}

    present_count = 0
    on_duty_count = 0
    completed_count = 0
    late_count = 0
    on_leave_count = 0
    off_day_count = 0
    absent_or_pending_count = 0

    all_items: List[Dict[str, Any]] = []
    for g in guards:
        att = att_by_guard.get(g.id)
        lv = leave_by_guard.get(g.id)
        off_r = off_req_by_guard.get(g.id)
        sched_off = sched_off_by_guard.get(g.id)
        roster = roster_by_guard.get(g.id)

        site_obj = (att.site if att and att.site else None) or (roster.site if roster and roster.site else None) or g.site
        shift_obj = (att.shift if att and att.shift else None) or (roster.shift if roster and roster.shift else None) or g.shift

        site_name = site_obj.site_name if site_obj else "Unassigned"
        shift_name = (
            f"{shift_obj.name} ({shift_obj.start_time}-{shift_obj.end_time})"
            if shift_obj
            else "Unassigned"
        )

        clock_in_eat = att.actual_clock_in.strftime("%H:%M") if (att and att.actual_clock_in) else None
        clock_out_eat = att.actual_clock_out.strftime("%H:%M") if (att and att.actual_clock_out) else None
        reg_hrs = round(float(att.regular_hours or 0.0), 2) if att else 0.0
        ot_hrs = round(float(att.overtime_hours or 0.0), 2) if att else 0.0
        is_late = bool(att and (att.status == "LATE" or getattr(att, "lateness_status", None) == "LATE"))

        if att and (att.actual_clock_in is not None or att.status in ("PRESENT", "LATE", "OVERTIME")):
            present_count += 1
            if is_late:
                late_count += 1
            if att.actual_clock_in and not att.actual_clock_out:
                on_duty_count += 1
                att_status = "LATE" if is_late else "ON_DUTY"
                status_label = "LATE (On Duty)" if is_late else "ON DUTY (Clocked In)"
            else:
                completed_count += 1
                att_status = "LATE" if is_late else "PRESENT"
                status_label = "LATE (Completed)" if is_late else "PRESENT (Completed)"
            remarks = att.notes or ("Verified shift attendance" if not is_late else "Clocked in past grace window")
        elif lv:
            on_leave_count += 1
            att_status = "ON_LEAVE"
            status_label = f"ON LEAVE ({lv.leave_type})"
            remarks = f"Approved {lv.leave_type}: {lv.start_date} to {lv.end_date}"
        elif sched_off or off_r or (att and att.status == "OFF") or (roster and getattr(roster, "is_override", False) and roster.site_id is None):
            off_day_count += 1
            att_status = "OFF_DAY"
            status_label = "OFF DUTY"
            if sched_off:
                remarks = f"Scheduled off-day ({sched_off.notes or 'Monthly rest day'})"
            elif off_r:
                remarks = f"Approved off-day ({off_r.start_date} to {off_r.end_date})"
            else:
                remarks = (att.notes if att and att.notes else "Off duty / rest day")
        elif target_date < today or (att and att.status == "ABSENT"):
            absent_or_pending_count += 1
            att_status = "ABSENT"
            status_label = "ABSENT"
            remarks = (att.notes if att and att.notes else "No clock-in logged for shift date")
        else:
            absent_or_pending_count += 1
            att_status = "NOT_CLOCKED_IN"
            status_label = "NOT CLOCKED IN"
            remarks = "Awaiting clock-in for today"

        all_items.append({
            "guard_id": g.id,
            "employee_number": g.employee_number,
            "full_name": g.full_name,
            "phone": g.phone or "",
            "site_id": site_obj.id if site_obj else g.primary_site_id,
            "site_name": site_name,
            "shift_name": shift_name,
            "clock_in_eat": clock_in_eat,
            "clock_out_eat": clock_out_eat,
            "regular_hours": reg_hrs,
            "overtime_hours": ot_hrs,
            "is_late": is_late,
            "attendance_status": att_status,
            "status_label": status_label,
            "remarks": remarks,
        })

    expected_on_duty = max(len(guards) - on_leave_count - off_day_count, 0)
    attendance_rate = round((present_count / expected_on_duty) * 100.0, 1) if expected_on_duty > 0 else 0.0

    filtered_items = all_items
    if status_filter and status_filter.strip().upper() not in ("", "ALL"):
        sf = status_filter.strip().upper()
        filtered_items = [it for it in all_items if it["attendance_status"] == sf]

    sites_list = [{"id": s.id, "site_name": s.site_name} for s in db.query(Site).order_by(Site.site_name.asc()).all()]

    return {
        "report_date": target_date.isoformat(),
        "formatted_date": target_date.strftime("%a, %d %b %Y"),
        "generated_at_eat": now_eat().strftime("%Y-%m-%d %H:%M EAT"),
        "summary": {
            "total_guards": len(guards),
            "present_count": present_count,
            "on_duty_count": on_duty_count,
            "completed_count": completed_count,
            "late_count": late_count,
            "on_leave_count": on_leave_count,
            "off_day_count": off_day_count,
            "absent_or_pending_count": absent_or_pending_count,
            "expected_on_duty": expected_on_duty,
            "attendance_rate_pct": attendance_rate,
        },
        "sites": sites_list,
        "items": filtered_items,
    }


@router.get("/daily-attendance")
def get_daily_attendance_report(
    report_date: Optional[date] = Query(None, description="Calendar date YYYY-MM-DD (defaults to today EAT)"),
    site_id: Optional[int] = Query(None, description="Optional Client Site ID filter"),
    status_filter: Optional[str] = Query(None, description="ALL, PRESENT, ON_DUTY, LATE, ON_LEAVE, OFF_DAY, ABSENT, NOT_CLOCKED_IN"),
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin_or_hr),
):
    """Generate the Daily All-Guards Attendance Report for Charts & Reports (Admin / HR)."""
    target_date = report_date or today_eat()
    return _build_daily_attendance_report(db, target_date=target_date, site_id=site_id, status_filter=status_filter)


@router.get("/daily-attendance/export-excel")
def export_daily_attendance_report_excel(
    report_date: Optional[date] = Query(None, description="Calendar date YYYY-MM-DD (defaults to today EAT)"),
    site_id: Optional[int] = Query(None),
    status_filter: Optional[str] = Query(None),
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin_or_hr),
):
    """Export the Daily All-Guards Attendance Report as formatted Excel (.xlsx)."""
    target_date = report_date or today_eat()
    report_data = _build_daily_attendance_report(db, target_date=target_date, site_id=site_id, status_filter=status_filter)
    excel_bytes = generate_daily_attendance_excel(report_data)

    db.add(AuditLog(
        user_id=admin.id,
        user_name=admin.email,
        role=admin.role,
        action="EXPORT_DAILY_ATTENDANCE_REPORT",
        target_entity="DailyAttendanceReport",
        target_id=target_date.isoformat(),
        new_values=f"Exported daily attendance Excel for {target_date.isoformat()} ({len(report_data['items'])} guards)",
        reason="Daily guard attendance Excel export",
    ))
    db.commit()

    filename = f"Daily_Guard_Attendance_Report_{target_date.isoformat()}.xlsx"
    return Response(
        content=excel_bytes,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f"attachment; filename={filename}"}
    )


@router.get("/daily-attendance/export-csv")
def export_daily_attendance_report_csv(
    report_date: Optional[date] = Query(None),
    site_id: Optional[int] = Query(None),
    status_filter: Optional[str] = Query(None),
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin_or_hr),
):
    """Export the Daily All-Guards Attendance Report as CSV."""
    target_date = report_date or today_eat()
    report_data = _build_daily_attendance_report(db, target_date=target_date, site_id=site_id, status_filter=status_filter)

    output = io.StringIO()
    writer = csv.writer(output)
    writer.writerow(["Emp No", "Guard Name", "Client Site", "Assigned Shift", "Clock-In (EAT)", "Clock-Out (EAT)", "Regular Hrs", "Overtime Hrs", "Status", "Remarks"])
    for it in report_data["items"]:
        writer.writerow([
            it["employee_number"],
            it["full_name"],
            it["site_name"],
            it["shift_name"],
            it["clock_in_eat"] or "—",
            it["clock_out_eat"] or "—",
            it["regular_hours"],
            it["overtime_hours"],
            it["status_label"],
            it["remarks"],
        ])

    filename = f"Daily_Guard_Attendance_Report_{target_date.isoformat()}.csv"
    return Response(
        content=output.getvalue(),
        media_type="text/csv",
        headers={"Content-Disposition": f"attachment; filename={filename}"}
    )
