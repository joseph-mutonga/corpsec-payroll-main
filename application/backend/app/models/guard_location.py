from sqlalchemy import Boolean, Column, DateTime, Float, ForeignKey, Integer, String
from sqlalchemy.orm import relationship

from application.backend.app.core.database import Base
from application.backend.app.core.timezone import now_eat


class GuardLocationLog(Base):
    """Stores periodic (30-minute) satellite GPS location pings from guards, including offline-queued uploads."""

    __tablename__ = "guard_location_logs"

    id = Column(Integer, primary_key=True, index=True)
    guard_id = Column(Integer, ForeignKey("guards.id", ondelete="CASCADE"), nullable=False, index=True)
    attendance_id = Column(Integer, ForeignKey("attendance.id", ondelete="SET NULL"), nullable=True, index=True)

    latitude = Column(Float, nullable=False)
    longitude = Column(Float, nullable=False)
    accuracy = Column(Float, nullable=True)

    site_id = Column(Integer, ForeignKey("sites.id", ondelete="SET NULL"), nullable=True, index=True)
    distance_meters = Column(Float, nullable=True)
    geofence_status = Column(String(32), default="WITHIN_SITE", nullable=False, index=True)  # WITHIN_SITE, OUT_OF_SITE, NO_SITE_COORDS
    audit_status = Column(String(32), default="AUTO_OK", nullable=False, index=True)  # AUTO_OK, PENDING_REVIEW, APPROVED, FLAGGED
    audit_notes = Column(String(500), nullable=True)
    reviewed_by_user_id = Column(Integer, ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    reviewed_at = Column(DateTime, nullable=True)

    recorded_at = Column(DateTime, nullable=False, index=True)
    synced_at = Column(DateTime, default=now_eat, nullable=False)
    offline_queued = Column(Boolean, default=False, nullable=False)
    source = Column(String(32), default="AUTO_30MIN", nullable=False)

    guard = relationship("Guard", foreign_keys=[guard_id])
    attendance = relationship("Attendance", foreign_keys=[attendance_id])
    site = relationship("Site", foreign_keys=[site_id])
