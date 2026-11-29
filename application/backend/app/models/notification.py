from sqlalchemy import Boolean, Column, DateTime, ForeignKey, Integer, String, Text
from sqlalchemy.orm import relationship

from application.backend.app.core.database import Base
from application.backend.app.core.timezone import now_eat


class SystemNotification(Base):
    """Persistent operational notifications for Supervisors, HR, and Admin (e.g. missed clock-out auto-logout)."""

    __tablename__ = "system_notifications"

    id = Column(Integer, primary_key=True, index=True)
    notification_type = Column(String(64), nullable=False, index=True)
    title = Column(String(255), nullable=False)
    message = Column(Text, nullable=False)

    guard_id = Column(Integer, ForeignKey("guards.id", ondelete="SET NULL"), nullable=True, index=True)
    attendance_id = Column(Integer, ForeignKey("attendance.id", ondelete="SET NULL"), nullable=True, index=True)
    site_id = Column(Integer, ForeignKey("sites.id", ondelete="SET NULL"), nullable=True)
    supervisor_id = Column(Integer, ForeignKey("users.id", ondelete="SET NULL"), nullable=True, index=True)

    target_roles = Column(String(120), default="ADMIN,HR,SUPERVISOR", nullable=False)
    is_read = Column(Boolean, default=False, nullable=False, index=True)
    read_by_user_id = Column(Integer, ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    read_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=now_eat, nullable=False, index=True)

    guard = relationship("Guard", foreign_keys=[guard_id])
    attendance = relationship("Attendance", foreign_keys=[attendance_id])
    site = relationship("Site", foreign_keys=[site_id])
