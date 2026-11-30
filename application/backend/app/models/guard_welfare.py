import datetime
from sqlalchemy import Column, Integer, String, Text, Date, DateTime, ForeignKey
from sqlalchemy.orm import relationship, backref
from application.backend.app.core.database import Base


class GuardWelfareCase(Base):
    """Operational tracking for guard welfare, complaints, disciplinary reviews, and commendations (non-financial)."""
    __tablename__ = "guard_welfare_cases"

    id = Column(Integer, primary_key=True, index=True)
    guard_id = Column(Integer, ForeignKey("guards.id", ondelete="CASCADE"), nullable=False, index=True)
    category = Column(String(50), nullable=False, index=True)  # WELFARE, COMPLAINT, DISCIPLINARY, COMMENDATION, TRAINING
    title = Column(String(255), nullable=False)
    description = Column(Text, nullable=False)
    severity = Column(String(30), default="MEDIUM", nullable=False)  # LOW, MEDIUM, HIGH, CRITICAL
    status = Column(String(40), default="OPEN", nullable=False, index=True)  # OPEN, UNDER_REVIEW, RESOLVED, CLOSED
    action_taken = Column(Text, nullable=True)
    incident_date = Column(Date, nullable=True)

    reported_by_id = Column(Integer, ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    assigned_to_id = Column(Integer, ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    resolved_at = Column(DateTime, nullable=True)

    created_at = Column(DateTime, default=datetime.datetime.now, nullable=False)
    updated_at = Column(DateTime, default=datetime.datetime.now, onupdate=datetime.datetime.now, nullable=False)

    guard = relationship(
        "Guard",
        foreign_keys=[guard_id],
        backref=backref("welfare_cases", cascade="all, delete-orphan", passive_deletes=True)
    )
    reported_by = relationship("User", foreign_keys=[reported_by_id])
    assigned_to = relationship("User", foreign_keys=[assigned_to_id])
