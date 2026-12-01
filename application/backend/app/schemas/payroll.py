from datetime import date, datetime
from typing import Optional, List
from pydantic import BaseModel, Field, ConfigDict


class PayrollPeriodCreate(BaseModel):
    year: int = Field(..., json_schema_extra={"example": 2026})
    month: int = Field(..., ge=1, le=12, json_schema_extra={"example": 8})
    period_name: str = Field(..., json_schema_extra={"example": "August 2026"})
    start_date: date
    end_date: date


class PayrollPeriodEnsureRequest(BaseModel):
    year: int = Field(..., ge=2020, le=2100)
    month: int = Field(..., ge=1, le=12)


class PayrollPeriodResponse(BaseModel):
    id: int
    year: int
    month: int
    period_name: str
    start_date: date
    end_date: date
    status: str  # DRAFT, CALCULATED, CONFIRMED, CLOSED
    calculated_at: Optional[datetime] = None
    confirmed_at: Optional[datetime] = None
    closed_at: Optional[datetime] = None
    closed_by: Optional[str] = None
    created_at: datetime

    model_config = ConfigDict(from_attributes=True)


class PayrollRecordResponse(BaseModel):
    id: int
    payroll_period_id: int
    guard_id: int
    employee_number: str
    guard_name: str
    days_worked: int
    regular_hours: float
    overtime_hours: float
    basic_pay: float
    overtime_pay: float
    allowances: float
    gross_pay: float
    nssf_deduction: float
    shif_deduction: float
    housing_levy_deduction: float
    paye_deduction: float
    other_deductions: Optional[float] = 0.0
    unpaid_leave_deduction: Optional[float] = 0.0
    off_day_deduction: Optional[float] = 0.0
    salary_advance_deduction: Optional[float] = 0.0
    damage_deduction: Optional[float] = 0.0
    reliever_earnings: Optional[float] = 0.0
    total_deductions: float
    net_pay: float
    off_days_taken: Optional[int] = 0
    off_days_remaining: Optional[int] = 4
    total_payable_days: Optional[int] = 0
    accrued_payable: Optional[float] = 0.0
    calculation_cutoff_date: Optional[date] = None
    billing_period: Optional[str] = None
    is_on_hold: Optional[bool] = False
    hold_reason: Optional[str] = None
    held_by: Optional[str] = None
    held_at: Optional[datetime] = None
    released_by: Optional[str] = None
    released_at: Optional[datetime] = None
    release_notes: Optional[str] = None
    employer_nssf_deduction: Optional[float] = 0.0
    employer_housing_levy_deduction: Optional[float] = 0.0
    total_employer_statutory: Optional[float] = 0.0
    paye_breakdown: Optional[dict] = None

    model_config = ConfigDict(from_attributes=True)


class PayrollErrorResponse(BaseModel):
    id: int
    payroll_period_id: int
    guard_id: Optional[int] = None
    employee_number: Optional[str] = None
    guard_name: Optional[str] = None
    error_code: str
    error_message: str
    severity: str
    status: str
    resolution_notes: Optional[str] = None

    model_config = ConfigDict(from_attributes=True)


class PayrollCalculationSummary(BaseModel):
    period_id: int
    period_name: str
    total_employees: int
    total_gross_payroll: float
    total_net_payroll: float
    total_nssf: float
    total_shif: float
    total_housing_levy: float
    total_paye: float
    total_employer_nssf: Optional[float] = 0.0
    total_employer_housing_levy: Optional[float] = 0.0
    total_employer_statutory: Optional[float] = 0.0
    total_salary_advances: Optional[float] = 0.0
    total_damage_deductions: Optional[float] = 0.0
    error_count: int
    status: str = "CALCULATED"
    billing_period: Optional[str] = None
    is_month_to_date: Optional[bool] = False
    cutoff_date: Optional[str] = None


class ResolveErrorRequest(BaseModel):
    status: str = "IGNORED" # FIXED, IGNORED
    reason: str


class HoldSalaryRequest(BaseModel):
    reason: str = Field(..., description="Reason for holding this employee's salary")
    notes: Optional[str] = None


class ReleaseHoldRequest(BaseModel):
    resolution_notes: Optional[str] = Field(None, description="Notes on how the issue was resolved")


class UpdateScheduleSalaryRequest(BaseModel):
    net_pay: float = Field(..., ge=0.0, description="Updated net salary payable for this disbursement period (KES)")
    reason: str = Field(..., min_length=2, description="Reason for modifying the salary in Payment Schedules")
    update_guard_basic_salary: Optional[bool] = Field(
        False,
        description="If true, also updates the guard's permanent basic_salary profile"
    )
    guard_basic_salary: Optional[float] = Field(
        None,
        ge=0.0,
        description="Optional permanent monthly basic salary override when update_guard_basic_salary is true"
    )
