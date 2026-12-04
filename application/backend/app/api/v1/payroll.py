from datetime import datetime, date
from typing import List, Optional
from fastapi import APIRouter, Depends, HTTPException, Query, status, Response
from application.backend.app.services.excel_service import generate_statutory_payroll_template_excel
from sqlalchemy.orm import Session, joinedload

from application.backend.app.api.deps import get_db, require_admin, require_admin_or_hr, get_current_user
from application.backend.app.models.payroll import (
    PayrollPeriod, PayrollRecord, PayrollError, Payslip, BankPaymentSchedule, BankPaymentItem, UnpaidLeaveDeduction
)
from application.backend.app.models.guard import Guard
from application.backend.app.models.site import Site
from application.backend.app.models.attendance import Attendance
from application.backend.app.models.user import User, UserRole
from application.backend.app.models.audit import AuditLog
from application.backend.app.models.off_day import OffDayAllowance, OffDayRequest, RelieverAssignment
from application.backend.app.models.salary_advance import SalaryAdvance
from application.backend.app.models.asset import AssetDamageDeduction
from sqlalchemy import or_, and_
from application.backend.app.schemas.payroll import (
    PayrollPeriodCreate, PayrollPeriodEnsureRequest, PayrollPeriodResponse, PayrollRecordResponse,
    PayrollCalculationSummary, PayrollErrorResponse, ResolveErrorRequest
)
from application.backend.app.services.payroll_engine import (
    calculate_guard_payroll, get_active_statutory_rates, calculate_nssf, calculate_shif, calculate_housing_levy, calculate_paye_details,
    calculate_month_to_date_guard_pay, format_pay_period_label
)
from application.backend.app.models.attendance import OvertimeClaim
from application.backend.app.services.payroll_validator import validate_payroll_period

router = APIRouter(prefix="/payroll", tags=["Payroll Calculation Engine"])


@router.post("/periods", response_model=PayrollPeriodResponse, status_code=status.HTTP_201_CREATED)
def create_payroll_period(
    payload: PayrollPeriodCreate,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin_or_hr)
):
    """Create a new payroll period (Screen 11)."""
    existing = db.query(PayrollPeriod).filter(
        PayrollPeriod.year == payload.year,
        PayrollPeriod.month == payload.month
    ).first()

    if existing:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Payroll period for {payload.period_name} already exists."
        )

    period = PayrollPeriod(
        year=payload.year,
        month=payload.month,
        period_name=payload.period_name,
        start_date=payload.start_date,
        end_date=payload.end_date,
        status="DRAFT"
    )
    db.add(period)
    
    audit_entry = AuditLog(
        user_id=admin.id,
        user_name=admin.email,
        role=admin.role,
        action="CREATE_PAYROLL_PERIOD",
        target_entity="PayrollPeriod",
        target_id=payload.period_name,
        reason="Created payroll calculation period"
    )
    db.add(audit_entry)
    db.commit()
    db.refresh(period)
    return period


@router.post("/periods/ensure", response_model=PayrollPeriodResponse)
def ensure_payroll_period_for_month(
    payload: PayrollPeriodEnsureRequest,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin_or_hr)
):
    """Retrieve or create the PayrollPeriod row for any requested year/month (Admin/HR)."""
    import calendar

    existing = db.query(PayrollPeriod).filter(
        PayrollPeriod.year == payload.year,
        PayrollPeriod.month == payload.month
    ).first()
    if existing:
        return existing

    _, last_day = calendar.monthrange(payload.year, payload.month)
    start_d = date(payload.year, payload.month, 1)
    end_d = date(payload.year, payload.month, last_day)
    period_name = start_d.strftime("%B %Y")

    period = PayrollPeriod(
        year=payload.year,
        month=payload.month,
        period_name=period_name,
        start_date=start_d,
        end_date=end_d,
        status="DRAFT",
    )
    db.add(period)
    db.add(AuditLog(
        user_id=admin.id,
        user_name=admin.email,
        role=admin.role,
        action="CREATE_PAYROLL_PERIOD",
        target_entity="PayrollPeriod",
        target_id=period_name,
        reason=f"Auto-initialized payroll period for {period_name} on run request",
    ))
    db.commit()
    db.refresh(period)
    return period


def ensure_current_month_payroll_period(db: Session, admin_user: Optional[User] = None) -> PayrollPeriod:
    """
    Ensures that a payroll period for the current month and year always exists,
    and has calculated records generated so payment schedules can be viewed
    in advance even if payment has not yet been disbursed to workers.
    """
    import calendar
    now = datetime.now()
    cur_year = now.year
    cur_month = now.month
    period_name = now.strftime("%B %Y")
    _, last_day = calendar.monthrange(cur_year, cur_month)

    period = db.query(PayrollPeriod).filter(
        PayrollPeriod.year == cur_year,
        PayrollPeriod.month == cur_month
    ).first()

    if not period:
        period = PayrollPeriod(
            year=cur_year,
            month=cur_month,
            period_name=period_name,
            start_date=date(cur_year, cur_month, 1),
            end_date=date(cur_year, cur_month, last_day),
            status="CALCULATED",
            created_at=now,
            calculated_at=now
        )
        db.add(period)
        db.commit()
        db.refresh(period)

    # Check if records are calculated
    rec_count = db.query(PayrollRecord).filter(PayrollRecord.payroll_period_id == period.id).count()
    if rec_count == 0:
        if not admin_user:
            admin_user = db.query(User).filter(User.role == "ADMIN").first()
        if admin_user:
            try:
                execute_payroll_calculation(period.id, db, admin_user)
            except Exception as e:
                pass

    return period


@router.get("/periods", response_model=List[PayrollPeriodResponse])
def list_payroll_periods(
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin_or_hr)
):
    """Fetch all payroll periods, ensuring the current month period is present and calculated."""
    ensure_current_month_payroll_period(db, admin)
    return db.query(PayrollPeriod).order_by(PayrollPeriod.year.desc(), PayrollPeriod.month.desc()).all()


@router.post("/{period_id}/calculate", response_model=PayrollCalculationSummary)
def execute_payroll_calculation(
    period_id: int,
    as_of_date: Optional[str] = Query(None, description="Optional YYYY-MM-DD evaluation cutoff date"),
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin_or_hr)
):
    """
    Guided Payroll Engine Step: Execute calculations (Screen 11).
    Dynamically calculates Month-to-Date (MTD) accrued salary strictly based on actual
    days worked (job entries) from Day 1 up to today's date (inclusive),
    accounting for 4 paid off-days per month.
    """
    period = db.query(PayrollPeriod).filter(PayrollPeriod.id == period_id).first()
    if not period:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Payroll period not found")

    if period.status in ["CONFIRMED", "CLOSED"]:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Payroll period is Closed ({period.status}) and cannot be recalculated."
        )

    from application.backend.app.services.attendance_service import process_expired_shifts_with_grace
    process_expired_shifts_with_grace(db, grace_minutes=10)

    # Determine cutoff date for month-to-date calculation
    now = datetime.now()
    today_date = now.date()

    # Check if this payroll period has any attendance tracking captured
    period_has_attendance = db.query(Attendance).filter(
        Attendance.shift_date >= period.start_date,
        Attendance.shift_date <= period.end_date
    ).first() is not None

    if as_of_date:
        try:
            today_date = datetime.strptime(as_of_date.strip(), "%Y-%m-%d").date()
        except Exception:
            pass
        eval_end_date = min(period.end_date, today_date)
        is_month_to_date = bool(eval_end_date < period.end_date)
    else:
        # Check if attendance records exist beyond today in this period (e.g. simulated batch test or completed month)
        future_attendance = db.query(Attendance).filter(
            Attendance.shift_date >= period.start_date,
            Attendance.shift_date <= period.end_date,
            Attendance.shift_date > today_date
        ).first()

        is_current_month = bool(period.year == today_date.year and period.month == today_date.month)
        if is_current_month and not future_attendance:
            eval_end_date = min(period.end_date, today_date)
            is_month_to_date = bool(eval_end_date < period.end_date)
        else:
            eval_end_date = period.end_date
            is_month_to_date = False

    billing_period = format_pay_period_label(period.start_date, eval_end_date)
    days_in_month = (period.end_date - period.start_date).days + 1
    elapsed_days = (eval_end_date - period.start_date).days + 1

    # Reset any salary advances previously deducted for this period back to APPROVED
    prev_advances = db.query(SalaryAdvance).filter(
        SalaryAdvance.payroll_period_id == period.id,
        SalaryAdvance.status == "DEDUCTED"
    ).all()
    for p_adv in prev_advances:
        p_adv.status = "APPROVED"
        p_adv.deducted_at = None

    # Reset any property damage deductions previously deducted for this period back to PENDING
    prev_damages = db.query(AssetDamageDeduction).filter(
        AssetDamageDeduction.payroll_period_id == period.id,
        AssetDamageDeduction.status == "DEDUCTED"
    ).all()
    for p_dmg in prev_damages:
        p_dmg.status = "PENDING"
        p_dmg.deducted_at = None

    # Preserve any active salary holds or hold notes across recalculations
    existing_holds = {}
    for r in db.query(PayrollRecord).filter(
        PayrollRecord.payroll_period_id == period.id,
        PayrollRecord.is_on_hold == True
    ).all():
        existing_holds[r.guard_id] = {
            "is_on_hold": r.is_on_hold,
            "hold_reason": r.hold_reason,
            "held_by": r.held_by,
            "held_at": r.held_at,
            "released_by": r.released_by,
            "released_at": r.released_at,
            "release_notes": r.release_notes
        }

    # Clear previous draft records for this period
    db.query(PayrollRecord).filter(PayrollRecord.payroll_period_id == period.id).delete()

    active_guards = db.query(Guard).filter(Guard.status == "ACTIVE").all()
    calculated_records = []
    
    total_gross = 0.0
    total_net = 0.0
    total_nssf = 0.0
    total_shif = 0.0
    total_housing = 0.0
    total_paye = 0.0
    total_advances = 0.0
    total_damages = 0.0

    for guard in active_guards:
        # Sum guard attendance strictly up to eval_end_date (Month-to-Date only)
        attendances = db.query(Attendance).filter(
            Attendance.guard_id == guard.id,
            Attendance.shift_date >= period.start_date,
            Attendance.shift_date <= eval_end_date,
            Attendance.status.in_(["PRESENT", "LATE", "OVERTIME"])
        ).all()

        # Contractual standard working days for a full month
        contractual_target_days = 26

        # Exclude accidental completed 0.0h clock-in/out taps when counting days worked
        from application.backend.app.services.attendance_service import is_worked_attendance_record
        worked_attendances = [a for a in attendances if is_worked_attendance_record(a)]

        if worked_attendances:
            days_worked = len(worked_attendances)
            # Regular hours per shift attended capped at 12.0h (standard shift duration);
            # Default to 12.0h if regular_hours was not recorded for a manual present shift
            reg_hours = sum(min(a.regular_hours if a.regular_hours > 0 else 12.0, 12.0) for a in worked_attendances)
        elif not period_has_attendance:
            # If no attendance has been captured across the entire period in the system,
            # active guards receive their standard contractual monthly baseline
            days_worked = contractual_target_days
            reg_hours = contractual_target_days * 12.0  # 312.0 hours
        else:
            # Attendance is actively tracked for this period, but this guard had 0 shifts attended
            days_worked = 0
            reg_hours = 0.0

        # Overtime calculation: ONLY include hours & pay from APPROVED OvertimeClaims up to eval_end_date
        att_ids = [a.id for a in attendances]
        approved_ot_hours = 0.0
        approved_ot_pay = 0.0

        site = db.query(Site).filter(Site.id == guard.primary_site_id).first()
        try:
            effective_basic_salary = guard.effective_basic_salary
        except ValueError as err:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=str(err)
            )

        hourly_rate = effective_basic_salary / 26.0 / 12.0
        night_allowance = site.night_allowance if site else 0.0

        if att_ids:
            approved_claims = db.query(OvertimeClaim).filter(
                OvertimeClaim.attendance_id.in_(att_ids),
                OvertimeClaim.status == "APPROVED"
            ).all()

            raw_ot_pay = 0.0
            for claim in approved_claims:
                approved_ot_hours += claim.hours_claimed
                raw_ot_pay += (claim.hours_claimed * hourly_rate * claim.multiplier)
            approved_ot_pay = round(raw_ot_pay, 2)

        # Query Reliever Assignments for this guard up to eval_end_date
        reliever_asgns = db.query(RelieverAssignment).filter(
            RelieverAssignment.reliever_guard_id == guard.id,
            RelieverAssignment.shift_date >= period.start_date,
            RelieverAssignment.shift_date <= eval_end_date
        ).all()
        raw_reliever_earnings = 0.0
        for r_asgn in reliever_asgns:
            c_site = db.query(Site).filter(Site.id == r_asgn.site_id).first()
            if not c_site or c_site.basic_salary is None:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=f"Reliever calculation error: Site #{r_asgn.site_id} has no basic salary configured."
                )
            raw_reliever_earnings += (c_site.basic_salary / 26.0)
        reliever_earnings = round(raw_reliever_earnings, 2)

        # Query APPROVED Off-Day Requests for this guard overlapping [period.start_date, eval_end_date]
        approved_off_requests = db.query(OffDayRequest).filter(
            OffDayRequest.guard_id == guard.id,
            OffDayRequest.status == "APPROVED",
            OffDayRequest.start_date <= eval_end_date,
            OffDayRequest.end_date >= period.start_date
        ).all()

        off_day_count = 0
        for off_req in approved_off_requests:
            c_start = max(off_req.start_date, period.start_date)
            c_end = min(off_req.end_date, eval_end_date)
            if c_end >= c_start:
                off_day_count += (c_end - c_start).days + 1

        # Also count attendance entries logged as 'OFF' up to eval_end_date
        off_attendance_count = db.query(Attendance).filter(
            Attendance.guard_id == guard.id,
            Attendance.shift_date >= period.start_date,
            Attendance.shift_date <= eval_end_date,
            Attendance.status == "OFF"
        ).count()
        off_day_count += off_attendance_count

        has_explicit_off = (off_day_count > 0 or len(approved_off_requests) > 0)

        # Off-day allowance (standard company entitlement is 4 days per month)
        allowance_entry = db.query(OffDayAllowance).filter(
            OffDayAllowance.guard_id == guard.id,
            OffDayAllowance.year == period.year,
            OffDayAllowance.month == period.month
        ).first()
        allowed_off_days = allowance_entry.days_allowed if allowance_entry else 4

        # Dynamic Month-to-Date Guard Pay Calculation (12-hour standard workday pro-rata)
        mtd_calc = calculate_month_to_date_guard_pay(
            monthly_salary=effective_basic_salary,
            days_worked=days_worked,
            off_days_taken=off_day_count,
            has_explicit_off_days=has_explicit_off,
            period_start=period.start_date,
            period_end=period.end_date,
            as_of_date=eval_end_date,
            monthly_off_days_allowance=allowed_off_days,
            hours_worked=reg_hours if attendances else None
        )

        if is_month_to_date:
            basic_pay = mtd_calc["accrued_amount"]
            proration_factor = mtd_calc["total_payable_days"] / float(days_in_month) if days_in_month > 0 else 1.0
        elif period_has_attendance:
            # 26 working days is the monthly target: pay directly for days/hours worked without deducting off-days
            earned_days = min(float(contractual_target_days), max(0.0, float(reg_hours) / 12.0)) if worked_attendances else 0.0
            daily_rate_26 = effective_basic_salary / float(contractual_target_days)
            basic_pay = round(min(effective_basic_salary, earned_days * daily_rate_26), 2)
            proration_factor = earned_days / float(contractual_target_days) if contractual_target_days > 0 else 0.0
        else:
            # Baseline contractual salary (no attendance logged yet in period): prorate only for mid-month hire dates
            emp_start = max(period.start_date, guard.hire_date) if guard.hire_date else period.start_date
            emp_end = period.end_date
            if emp_start > period.end_date:
                days_employed = 0
            else:
                days_employed = (emp_end - emp_start).days + 1
            days_employed = min(days_employed, days_in_month)
            proration_factor = days_employed / float(days_in_month) if days_in_month > 0 else 1.0
            basic_pay = round(effective_basic_salary * proration_factor, 2)

        total_allowances = round(night_allowance * proration_factor, 2)
        gross_pay = round(basic_pay + approved_ot_pay + total_allowances + reliever_earnings, 2)

        # Statutory deductions (NSSF, SHIF, Housing Levy, PAYE) calculated on actual earned gross_pay
        stat_rates = get_active_statutory_rates(db, period.start_date)
        if gross_pay <= 0.0:
            nssf_ded = 0.0
            shif_ded = 0.0
            housing_levy_ded = 0.0
            paye_details = {
                "taxable_pay": 0.0,
                "gross_tax_before_relief": 0.0,
                "bands_applied": [],
                "which_band": "N/A",
                "personal_relief": 2400.0,
                "personal_relief_applied": 0.0,
                "net_paye": 0.0,
                "final_paye": 0.0,
            }
        elif stat_rates:
            nssf_ded = calculate_nssf(gross_pay, nssf_tiers=stat_rates["nssf_tiers"])
            shif_ded = calculate_shif(gross_pay, shif_obj=stat_rates["shif"])
            housing_levy_ded = calculate_housing_levy(gross_pay, housing_obj=stat_rates["housing"])
            taxable_pay = max(0.0, gross_pay - nssf_ded)
            paye_details = calculate_paye_details(taxable_pay, paye_bands=stat_rates["paye_bands"], relief_obj=stat_rates["paye_relief"])
        else:
            nssf_ded = calculate_nssf(gross_pay)
            shif_ded = calculate_shif(gross_pay)
            housing_levy_ded = calculate_housing_levy(gross_pay)
            taxable_pay = max(0.0, gross_pay - nssf_ded)
            paye_details = calculate_paye_details(taxable_pay)

        paye_ded = paye_details["net_paye"]
        statutory_deds = round(nssf_ded + shif_ded + housing_levy_ded + paye_ded, 2)

        # Query APPLIED unpaid leave deductions up to eval_end_date
        applied_leave_deds = db.query(UnpaidLeaveDeduction).filter(
            UnpaidLeaveDeduction.guard_id == guard.id,
            UnpaidLeaveDeduction.payroll_period_id == period.id,
            UnpaidLeaveDeduction.status == "APPLIED"
        ).all()
        raw_unpaid_leave_amount = round(sum(d.amount for d in applied_leave_deds), 2)
        unpaid_leave_amount = min(raw_unpaid_leave_amount, basic_pay)

        # Reliever coverage deduction: only deduct when a reliever explicitly covered shifts for this guard.
        # Because pay is already based on 26 working days earned, off-days / unworked days are NOT deducted.
        reliever_covered_asgns = db.query(RelieverAssignment).filter(
            RelieverAssignment.covering_for_guard_id == guard.id,
            RelieverAssignment.shift_date >= period.start_date,
            RelieverAssignment.shift_date <= eval_end_date
        ).all()
        reliever_coverage_deduction = 0.0
        for r_cov in reliever_covered_asgns:
            cov_site = db.query(Site).filter(Site.id == r_cov.site_id).first()
            site_basic = (cov_site.basic_salary if cov_site and cov_site.basic_salary else effective_basic_salary)
            reliever_coverage_deduction += (site_basic / 26.0)
        reliever_coverage_deduction = round(reliever_coverage_deduction, 2)

        off_day_deduction_amount = min(reliever_coverage_deduction, basic_pay)

        # Query Mid-Month Salary Advances up to eval_end_date
        guard_advances = db.query(SalaryAdvance).filter(
            SalaryAdvance.advance_type == "GUARD",
            SalaryAdvance.guard_id == guard.id,
            SalaryAdvance.status.in_(["APPROVED", "PENDING"]),
            or_(
                SalaryAdvance.payroll_period_id == period.id,
                and_(
                    SalaryAdvance.disbursement_date >= period.start_date,
                    SalaryAdvance.disbursement_date <= eval_end_date
                )
            )
        ).all()
        total_adv_amount = sum(float(a.amount) for a in guard_advances)
        net_before_advance = max(0.0, gross_pay - (statutory_deds + unpaid_leave_amount + off_day_deduction_amount))
        advance_deduction_amount = min(round(total_adv_amount, 2), net_before_advance)

        for a in guard_advances:
            a.status = "DEDUCTED"
            a.payroll_period_id = period.id
            a.deducted_at = datetime.now()

        # Query Mid-Month Property / Equipment Damage Deductions up to eval_end_date
        guard_damage_deds = db.query(AssetDamageDeduction).filter(
            AssetDamageDeduction.guard_id == guard.id,
            AssetDamageDeduction.status.in_(["PENDING", "APPROVED"]),
            or_(
                AssetDamageDeduction.payroll_period_id == period.id,
                and_(
                    AssetDamageDeduction.payroll_period_id.is_(None),
                    AssetDamageDeduction.incident_date <= eval_end_date
                )
            )
        ).all()
        total_dmg_amount = sum(float(d.deduction_amount) for d in guard_damage_deds)
        net_before_damage = max(0.0, net_before_advance - advance_deduction_amount)
        damage_deduction_amount = min(round(total_dmg_amount, 2), net_before_damage)

        for d in guard_damage_deds:
            d.status = "DEDUCTED"
            d.payroll_period_id = period.id
            d.deducted_at = datetime.now()

        total_deductions = round(statutory_deds + unpaid_leave_amount + off_day_deduction_amount + advance_deduction_amount + damage_deduction_amount, 2)
        net_pay = round(max(0.0, gross_pay - total_deductions), 2)

        employer_nssf = nssf_ded
        employer_housing_levy = housing_levy_ded
        import json
        paye_json_str = json.dumps(paye_details)

        rec = PayrollRecord(
            payroll_period_id=period.id,
            guard_id=guard.id,
            site_id=guard.primary_site_id or (site.id if site else 1),
            days_worked=mtd_calc["days_worked"] if is_month_to_date else days_worked,
            off_days_taken=mtd_calc["off_days_used"] if is_month_to_date else off_day_count,
            off_days_remaining=mtd_calc["off_days_remaining"] if is_month_to_date else max(0, allowed_off_days - off_day_count),
            total_payable_days=mtd_calc["total_payable_days"] if is_month_to_date else days_worked,
            accrued_payable=net_pay,
            calculation_cutoff_date=eval_end_date,
            regular_hours=reg_hours,
            overtime_hours=approved_ot_hours,
            basic_pay=basic_pay,
            overtime_pay=approved_ot_pay,
            allowances=total_allowances,
            gross_pay=gross_pay,
            nssf_deduction=nssf_ded,
            shif_deduction=shif_ded,
            housing_levy_deduction=housing_levy_ded,
            paye_deduction=paye_ded,
            employer_nssf_deduction=employer_nssf,
            employer_housing_levy_deduction=employer_housing_levy,
            paye_breakdown_json=paye_json_str,
            other_deductions=0.0,
            unpaid_leave_deduction=unpaid_leave_amount,
            off_day_deduction=off_day_deduction_amount,
            salary_advance_deduction=advance_deduction_amount,
            damage_deduction=damage_deduction_amount,
            reliever_earnings=reliever_earnings,
            total_deductions=total_deductions,
            net_pay=net_pay,
            is_on_hold=existing_holds.get(guard.id, {}).get("is_on_hold", False),
            hold_reason=existing_holds.get(guard.id, {}).get("hold_reason"),
            held_by=existing_holds.get(guard.id, {}).get("held_by"),
            held_at=existing_holds.get(guard.id, {}).get("held_at"),
            released_by=existing_holds.get(guard.id, {}).get("released_by"),
            released_at=existing_holds.get(guard.id, {}).get("released_at"),
            release_notes=existing_holds.get(guard.id, {}).get("release_notes")
        )
        calculated_records.append(rec)

        total_gross += gross_pay
        total_net += net_pay
        total_nssf += nssf_ded
        total_shif += shif_ded
        total_housing += housing_levy_ded
        total_paye += paye_ded
        total_advances += advance_deduction_amount
        total_damages += damage_deduction_amount

    db.add_all(calculated_records)
    db.commit()

    # Run Pre-payroll Validation Scanner after records are generated
    errors = validate_payroll_period(db, period)

    period.status = "CALCULATED"
    period.calculated_at = datetime.now()

    audit_entry = AuditLog(
        user_id=admin.id,
        user_name=admin.email,
        role=admin.role,
        action="CALCULATE_PAYROLL",
        target_entity="PayrollPeriod",
        target_id=str(period.id),
        new_values=f"Calculated {len(active_guards)} guards (Cutoff: {eval_end_date}, Total Gross: KES {total_gross:,.2f})",
        reason="Executed guided payroll calculation engine"
    )
    db.add(audit_entry)
    db.commit()

    return PayrollCalculationSummary(
        period_id=period.id,
        period_name=period.period_name,
        billing_period=billing_period,
        is_month_to_date=is_month_to_date,
        cutoff_date=eval_end_date.isoformat(),
        total_employees=len(active_guards),
        total_gross_payroll=round(total_gross, 2),
        total_net_payroll=round(total_net, 2),
        total_nssf=round(total_nssf, 2),
        total_shif=round(total_shif, 2),
        total_housing_levy=round(total_housing, 2),
        total_paye=round(total_paye, 2),
        total_employer_nssf=round(total_nssf, 2),
        total_employer_housing_levy=round(total_housing, 2),
        total_employer_statutory=round(total_nssf + total_housing, 2),
        total_salary_advances=round(total_advances, 2),
        total_damage_deductions=round(total_damages, 2),
        error_count=len([e for e in errors if e.status in ["UNRESOLVED", "OPEN"]]),
        status=period.status
    )


@router.get("/{period_id}/records", response_model=List[PayrollRecordResponse])
def get_payroll_records(
    period_id: int,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin_or_hr)
):
    """Gross-to-Net Payroll Review Table (Screen 11)."""
    import json
    records = db.query(PayrollRecord).options(
        joinedload(PayrollRecord.guard)
    ).filter(PayrollRecord.payroll_period_id == period_id).all()

    # Fetch period for date context
    period = db.query(PayrollPeriod).filter(PayrollPeriod.id == period_id).first()
    ref_date = period.start_date if period else date.today()

    result = []
    for rec in records:
        paye_b = None
        if rec.paye_breakdown_json:
            try:
                paye_b = json.loads(rec.paye_breakdown_json)
            except Exception:
                paye_b = None

        if not paye_b:
            # Recompute on the fly for display if legacy record
            taxable = max(0.0, rec.gross_pay - rec.nssf_deduction)
            from application.backend.app.services.payroll_engine import calculate_paye_details, get_active_statutory_rates
            rates = get_active_statutory_rates(db, ref_date)
            paye_b = calculate_paye_details(
                taxable,
                paye_bands=rates.get("paye_bands"),
                relief_obj=rates.get("paye_relief")
            )

        emp_nssf = getattr(rec, 'employer_nssf_deduction', None) or rec.nssf_deduction
        emp_housing = getattr(rec, 'employer_housing_levy_deduction', None) or rec.housing_levy_deduction
        total_emp_stat = round(emp_nssf + emp_housing, 2)

        result.append(PayrollRecordResponse(
            id=rec.id,
            payroll_period_id=rec.payroll_period_id,
            guard_id=rec.guard_id,
            employee_number=rec.guard.employee_number if rec.guard else f"CS-{rec.guard_id:05d}",
            guard_name=rec.guard.full_name if rec.guard else "N/A",
            days_worked=rec.days_worked,
            regular_hours=rec.regular_hours,
            overtime_hours=rec.overtime_hours,
            basic_pay=rec.basic_pay,
            overtime_pay=rec.overtime_pay,
            allowances=rec.allowances,
            gross_pay=rec.gross_pay,
            nssf_deduction=rec.nssf_deduction,
            shif_deduction=rec.shif_deduction,
            housing_levy_deduction=rec.housing_levy_deduction,
            paye_deduction=rec.paye_deduction,
            other_deductions=getattr(rec, 'other_deductions', 0.0),
            unpaid_leave_deduction=getattr(rec, 'unpaid_leave_deduction', 0.0),
            off_day_deduction=getattr(rec, 'off_day_deduction', 0.0),
            salary_advance_deduction=getattr(rec, 'salary_advance_deduction', 0.0),
            damage_deduction=getattr(rec, 'damage_deduction', 0.0),
            reliever_earnings=getattr(rec, 'reliever_earnings', 0.0),
            total_deductions=rec.total_deductions,
            net_pay=rec.net_pay,
            is_on_hold=getattr(rec, 'is_on_hold', False),
            hold_reason=getattr(rec, 'hold_reason', None),
            held_by=getattr(rec, 'held_by', None),
            held_at=getattr(rec, 'held_at', None),
            released_by=getattr(rec, 'released_by', None),
            released_at=getattr(rec, 'released_at', None),
            release_notes=getattr(rec, 'release_notes', None),
            employer_nssf_deduction=emp_nssf,
            employer_housing_levy_deduction=emp_housing,
            total_employer_statutory=total_emp_stat,
            paye_breakdown=paye_b
        ))
    return result



@router.get("/guard/{guard_id}/records", response_model=List[PayrollRecordResponse])
@router.get("/records/guard/{guard_id}", response_model=List[PayrollRecordResponse])
def get_guard_payroll_records(
    guard_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user)
):
    """Fetch payroll records history for a specific guard from the database."""
    role_upper = (current_user.role or "").strip().upper()
    if role_upper == UserRole.GUARD.value:
        if current_user.guard_id != guard_id:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Access denied: Cannot view other guards' payroll records")
    elif role_upper not in [UserRole.ADMIN.value, UserRole.HR.value, "HR MANAGER", "SYSTEM ADMIN", "SUPER ADMIN"]:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Access denied: Your role is not authorized to view payroll records")

    records = db.query(PayrollRecord).options(
        joinedload(PayrollRecord.guard),
        joinedload(PayrollRecord.period)
    ).filter(PayrollRecord.guard_id == guard_id).order_by(PayrollRecord.id.desc()).all()

    result = []
    for rec in records:
        emp_nssf = getattr(rec, 'employer_nssf_deduction', None) or rec.nssf_deduction
        emp_housing = getattr(rec, 'employer_housing_levy_deduction', None) or rec.housing_levy_deduction
        total_emp_stat = round(emp_nssf + emp_housing, 2)

        result.append(PayrollRecordResponse(
            id=rec.id,
            payroll_period_id=rec.payroll_period_id,
            guard_id=rec.guard_id,
            employee_number=rec.guard.employee_number if rec.guard else f"CS-{rec.guard_id:05d}",
            guard_name=rec.guard.full_name if rec.guard else "N/A",
            days_worked=rec.days_worked,
            regular_hours=rec.regular_hours,
            overtime_hours=rec.overtime_hours,
            basic_pay=rec.basic_pay,
            overtime_pay=rec.overtime_pay,
            allowances=rec.allowances,
            gross_pay=rec.gross_pay,
            nssf_deduction=rec.nssf_deduction,
            shif_deduction=rec.shif_deduction,
            housing_levy_deduction=rec.housing_levy_deduction,
            paye_deduction=rec.paye_deduction,
            other_deductions=getattr(rec, 'other_deductions', 0.0),
            unpaid_leave_deduction=getattr(rec, 'unpaid_leave_deduction', 0.0),
            off_day_deduction=getattr(rec, 'off_day_deduction', 0.0),
            salary_advance_deduction=getattr(rec, 'salary_advance_deduction', 0.0),
            damage_deduction=getattr(rec, 'damage_deduction', 0.0),
            reliever_earnings=getattr(rec, 'reliever_earnings', 0.0),
            total_deductions=rec.total_deductions,
            net_pay=rec.net_pay,
            is_on_hold=getattr(rec, 'is_on_hold', False),
            hold_reason=getattr(rec, 'hold_reason', None),
            held_by=getattr(rec, 'held_by', None),
            held_at=getattr(rec, 'held_at', None),
            released_by=getattr(rec, 'released_by', None),
            released_at=getattr(rec, 'released_at', None),
            release_notes=getattr(rec, 'release_notes', None),
            employer_nssf_deduction=emp_nssf,
            employer_housing_levy_deduction=emp_housing,
            total_employer_statutory=total_emp_stat,
            paye_breakdown=None
        ))
    return result


@router.get("/{period_id}/errors", response_model=List[PayrollErrorResponse])
def get_payroll_validation_errors(
    period_id: int,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin_or_hr)
):
    """Pre-payroll Error Table matching Screen 11."""
    errors = db.query(PayrollError).options(
        joinedload(PayrollError.guard)
    ).filter(PayrollError.payroll_period_id == period_id).all()

    result = []
    for err in errors:
        result.append(PayrollErrorResponse(
            id=err.id,
            payroll_period_id=err.payroll_period_id,
            guard_id=err.guard_id,
            employee_number=err.guard.employee_number if err.guard else None,
            guard_name=err.guard.full_name if err.guard else None,
            error_code=err.error_code,
            error_message=err.error_message,
            severity=err.severity,
            status=err.status,
            resolution_notes=err.resolution_notes
        ))
    return result


@router.post("/errors/{error_id}/resolve")
def resolve_payroll_validation_error(
    error_id: int,
    payload: ResolveErrorRequest,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin_or_hr)
):
    """Resolve or Ignore Pre-Payroll Error with mandatory audit trail (Screen 11)."""
    err = db.query(PayrollError).filter(PayrollError.id == error_id).first()
    if not err:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Error record not found")

    err.status = payload.status
    err.resolved_by = admin.email
    err.resolved_at = datetime.now()
    err.resolution_notes = payload.reason

    action_name = "IGNORE_PAYROLL_ERROR" if payload.status == "IGNORED" else "RESOLVE_PAYROLL_ERROR"
    audit_entry = AuditLog(
        user_id=admin.id,
        user_name=admin.email,
        role=admin.role,
        action=action_name,
        target_entity="PayrollError",
        target_id=str(err.id),
        new_values=f"Status -> {payload.status}; Notes: {payload.reason}",
        reason=payload.reason
    )
    db.add(audit_entry)
    db.commit()
    return {"status": payload.status, "message": f"Error resolved as {payload.status}"}


@router.post("/errors/{error_id}/ignore")
def ignore_payroll_validation_error(
    error_id: int,
    payload: ResolveErrorRequest,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin_or_hr)
):
    """Ignore Pre-Payroll Error with mandatory audit trail (Screen 11)."""
    payload.status = "IGNORED"
    return resolve_payroll_validation_error(error_id=error_id, payload=payload, db=db, admin=admin)


@router.post("/{period_id}/confirm")
def confirm_and_lock_payroll(
    period_id: int,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin_or_hr)
):
    """
    Lock & Confirm Payroll Period (Screen 11).
    Generates Payslips & Bank Payment Schedules for statutory and banking processing.
    """
    period = db.query(PayrollPeriod).filter(PayrollPeriod.id == period_id).first()
    if not period:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Payroll period not found")

    if period.status != "CALCULATED":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Cannot confirm period with status '{period.status}'. Must be CALCULATED first."
        )

    # Ensure no unresolved high/critical errors remain
    unresolved_errors = db.query(PayrollError).filter(
        PayrollError.payroll_period_id == period.id,
        PayrollError.status.in_(["UNRESOLVED", "OPEN"]),
        PayrollError.severity.in_(["CRITICAL", "HIGH"])
    ).count()

    if unresolved_errors > 0:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Cannot confirm payroll: {unresolved_errors} critical/high unresolved errors remain."
        )

    records = db.query(PayrollRecord).filter(PayrollRecord.payroll_period_id == period.id).all()

    # Generate Payslips
    for rec in records:
        existing_slip = db.query(Payslip).filter(
            Payslip.payroll_record_id == rec.id
        ).first()

        if not existing_slip:
            slip_no = f"PAY-{period.year}{period.month:02d}-{rec.guard_id:04d}"
            payslip = Payslip(
                payroll_record_id=rec.id,
                payroll_period_id=period.id,
                guard_id=rec.guard_id,
                payslip_number=slip_no
            )
            db.add(payslip)

    period.status = "CONFIRMED"
    period.confirmed_at = datetime.now()

    audit_entry = AuditLog(
        user_id=admin.id,
        user_name=admin.email,
        role=admin.role,
        action="CONFIRM_PAYROLL",
        target_entity="PayrollPeriod",
        target_id=str(period.id),
        new_values=f"Confirmed & locked payroll for period '{period.period_name}'",
        reason="Finalized payroll calculation & generated payslips"
    )
    db.add(audit_entry)
    db.commit()

    return {"status": "CONFIRMED", "message": f"Payroll period '{period.period_name}' successfully confirmed and locked."}


@router.get("/template/statutory-nhif")
@router.get("/template/statutory-payroll")
def download_payroll_statutory_template(
    admin: User = Depends(require_admin_or_hr)
):
    """Download official blank Statutory Payroll Template (.xlsx) matching User Reference Image 1."""
    excel_bytes = generate_statutory_payroll_template_excel([], period_name="Template")
    filename = "Payroll_Template_Statutory.xlsx"
    return Response(
        content=excel_bytes,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f"attachment; filename={filename}"}
    )


@router.get("/{period_id}/export-statutory-template")
def export_payroll_statutory_template(
    period_id: int,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin_or_hr)
):
    """Export populated official Statutory NHIF/SHIF Payroll Template (.xlsx) matching User Reference Image 1."""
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
        action="EXPORT_PAYROLL_STATUTORY_TEMPLATE",
        target_entity="PayrollPeriod",
        target_id=str(period.id),
        new_values=f"Exported {len(records_data)} statutory payroll records for '{period.period_name}'",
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


def apply_guard_advances_to_existing_payroll(
    db: Session,
    period_id: int,
    guard_ids: Optional[List[int]] = None,
) -> dict:
    """
    Immediately recalculate and apply approved guard salary advances onto existing
    PayrollRecord rows for an open payroll period without requiring a manual Run Payroll click.
    """
    period = db.query(PayrollPeriod).filter(PayrollPeriod.id == period_id).first()
    if not period or period.status in ["CONFIRMED", "CLOSED"]:
        return {"updated_records": 0, "period_name": period.period_name if period else None}

    rec_query = db.query(PayrollRecord).filter(PayrollRecord.payroll_period_id == period.id)
    if guard_ids:
        rec_query = rec_query.filter(PayrollRecord.guard_id.in_(guard_ids))
    records = rec_query.all()
    if not records:
        return {"updated_records": 0, "period_name": period.period_name}

    updated = 0
    now_dt = datetime.now()
    for rec in records:
        cutoff = rec.calculation_cutoff_date or period.end_date
        advances = db.query(SalaryAdvance).filter(
            SalaryAdvance.advance_type == "GUARD",
            SalaryAdvance.guard_id == rec.guard_id,
            SalaryAdvance.status.in_(["APPROVED", "PENDING", "DEDUCTED"]),
            or_(
                SalaryAdvance.payroll_period_id == period.id,
                and_(
                    SalaryAdvance.payroll_period_id.is_(None),
                    SalaryAdvance.disbursement_date >= period.start_date,
                    SalaryAdvance.disbursement_date <= cutoff,
                ),
            ),
        ).all()

        total_adv = sum(float(a.amount or 0.0) for a in advances)
        statutory_deds = (
            float(rec.nssf_deduction or 0.0)
            + float(rec.shif_deduction or 0.0)
            + float(rec.housing_levy_deduction or 0.0)
            + float(rec.paye_deduction or 0.0)
        )
        net_before_advance = max(
            0.0,
            float(rec.gross_pay or 0.0)
            - (statutory_deds + float(rec.unpaid_leave_deduction or 0.0) + float(rec.off_day_deduction or 0.0)),
        )
        advance_ded = min(round(total_adv, 2), net_before_advance)

        dmg_rows = db.query(AssetDamageDeduction).filter(
            AssetDamageDeduction.guard_id == rec.guard_id,
            AssetDamageDeduction.payroll_period_id == period.id,
            AssetDamageDeduction.status == "DEDUCTED",
        ).all()
        total_dmg = sum(float(d.deduction_amount or 0.0) for d in dmg_rows) if dmg_rows else float(rec.damage_deduction or 0.0)
        net_before_dmg = max(0.0, net_before_advance - advance_ded)
        dmg_ded = min(round(total_dmg, 2), net_before_dmg)

        other_ded = float(rec.other_deductions or 0.0)
        total_ded = round(
            statutory_deds
            + float(rec.unpaid_leave_deduction or 0.0)
            + float(rec.off_day_deduction or 0.0)
            + advance_ded
            + dmg_ded
            + other_ded,
            2,
        )
        net_pay = round(max(0.0, float(rec.gross_pay or 0.0) - total_ded), 2)

        rec.salary_advance_deduction = advance_ded
        rec.damage_deduction = dmg_ded
        rec.total_deductions = total_ded
        rec.net_pay = net_pay
        rec.accrued_payable = net_pay

        for adv in advances:
            adv.status = "DEDUCTED"
            adv.payroll_period_id = period.id
            if not adv.deducted_at:
                adv.deducted_at = now_dt

        updated += 1

    db.flush()
    return {"updated_records": updated, "period_name": period.period_name}
