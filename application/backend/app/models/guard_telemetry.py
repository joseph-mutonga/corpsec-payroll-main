from sqlalchemy import Column, DateTime, ForeignKey, Integer, String, Text
from sqlalchemy.orm import relationship

from application.backend.app.core.database import Base
from application.backend.app.core.timezone import now_eat


class ClientErrorReport(Base):
    """Lightweight client-side telemetry capturing sync failures, GPS capture errors, and JS exceptions."""

    __tablename__ = "client_error_reports"

    id = Column(Integer, primary_key=True, index=True)
    guard_id = Column(Integer, ForeignKey("guards.id", ondelete="SET NULL"), nullable=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="SET NULL"), nullable=True, index=True)
    error_type = Column(String(64), nullable=False, index=True)  # sync_failure | capture_error | unhandled_exception | unhandled_rejection
    severity = Column(String(16), default="ERROR", nullable=False, index=True)
    message = Column(Text, nullable=False)
    stack = Column(Text, nullable=True)
    context_json = Column(Text, nullable=True)
    device_info_json = Column(Text, nullable=True)
    page_url = Column(String(500), nullable=True)
    occurred_at = Column(DateTime, default=now_eat, nullable=False, index=True)
    created_at = Column(DateTime, default=now_eat, nullable=False, index=True)

    guard = relationship("Guard", foreign_keys=[guard_id])
    user = relationship("User", foreign_keys=[user_id])
