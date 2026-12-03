from sqlalchemy import Column, DateTime, ForeignKey, Index, Integer, String, Text
from sqlalchemy.orm import relationship

from application.backend.app.core.database import Base
from application.backend.app.core.timezone import now_eat


class GuardAccessLink(Base):
    """
    Personal guard portal access link registry bound strictly to a single guard account.
    Stores the SHA-256 lookup hash alongside a server-sealed encrypted token so authorized
    managers can share the guard's permanent personal link without regenerating it.
    """

    __tablename__ = "guard_access_links"

    id = Column(Integer, primary_key=True, index=True)
    guard_id = Column(
        Integer,
        ForeignKey("guards.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    token_hash = Column(String(128), unique=True, nullable=False, index=True)
    token_encrypted = Column(Text, nullable=True)
    status = Column(String(32), default="PENDING_ACTIVATION", nullable=False, index=True)

    created_at = Column(DateTime, default=now_eat, nullable=False)
    expires_at = Column(DateTime, nullable=False, index=True)
    used_at = Column(DateTime, nullable=True)
    revoked_at = Column(DateTime, nullable=True)

    created_by = Column(Integer, ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    revoked_by = Column(Integer, ForeignKey("users.id", ondelete="SET NULL"), nullable=True)

    last_sent_at = Column(DateTime, nullable=True)
    sent_via = Column(String(32), nullable=True)
    access_ip = Column(String(64), nullable=True)
    access_user_agent = Column(String(255), nullable=True)

    guard = relationship("Guard", foreign_keys=[guard_id])
    creator = relationship("User", foreign_keys=[created_by])
    revoker = relationship("User", foreign_keys=[revoked_by])

    __table_args__ = (
        Index("ix_guard_access_links_guard_status", "guard_id", "status"),
    )
