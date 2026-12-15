from collections.abc import AsyncIterator
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.orm import DeclarativeBase

from app.core.config import settings


class Base(DeclarativeBase):
    pass


def _postgres_engine_options(database_url: str) -> dict[str, Any]:
    """Bounded pool + server-side timeouts only where PostgreSQL supports them.

    SQLite test engines keep the driver defaults: passing ``pool_size`` or
    ``server_settings`` to aiosqlite would either be ignored or fail.
    """
    if not database_url.startswith("postgresql"):
        return {}
    return {
        "pool_size": 10,
        "max_overflow": 20,
        "pool_timeout": 15,
        "pool_recycle": 1800,
        # A stalled statement or an idle open transaction must give the
        # connection back instead of pinning the pool for every other request.
        "connect_args": {
            "server_settings": {
                "statement_timeout": "8000",
                "idle_in_transaction_session_timeout": "5000",
            }
        },
    }


engine = create_async_engine(
    settings.database_url,
    echo=settings.debug,
    # Resume contents, password hashes and token metadata must not enter SQL logs.
    hide_parameters=True,
    pool_pre_ping=True,
    **_postgres_engine_options(settings.database_url),
)
async_session_factory = async_sessionmaker(engine, expire_on_commit=False)


async def get_session() -> AsyncIterator[AsyncSession]:
    async with async_session_factory() as session:
        yield session
