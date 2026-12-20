from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from typing import Any, Literal
from uuid import UUID, uuid4

import jwt
from pwdlib import PasswordHash

from app.core.config import settings
from app.core.exceptions import AppError

password_hash = PasswordHash.recommended()


def hash_password(password: str) -> str:
    return password_hash.hash(password)


def verify_password(password: str, password_digest: str) -> bool:
    return password_hash.verify(password, password_digest)


async def hash_password_async(password: str) -> str:
    """Hash off the event loop; Argon2 costs 50-150ms of pure CPU per call."""
    return await asyncio.to_thread(hash_password, password)


async def verify_password_async(password: str, password_digest: str) -> bool:
    """Verify off the event loop so concurrent requests keep being served."""
    return await asyncio.to_thread(verify_password, password, password_digest)


def token_digest(token: str) -> str:
    return sha256(token.encode("utf-8")).hexdigest()


def create_token(
    subject: UUID,
    role: str,
    token_type: Literal["access", "refresh"],
    *,
    session_version: int = 1,
    identity_id: UUID | None = None,
) -> tuple[str, str, datetime]:
    now = datetime.now(UTC)
    expires = now + (
        timedelta(minutes=settings.access_token_minutes)
        if token_type == "access"
        else timedelta(days=settings.refresh_token_days)
    )
    jti = str(uuid4())
    payload: dict[str, Any] = {
        "sub": str(subject),
        "role": role,
        "type": token_type,
        "session_version": session_version,
        "jti": jti,
        "iat": now,
        "exp": expires,
    }
    if identity_id is not None:
        payload["identity_id"] = str(identity_id)
    encoded = jwt.encode(payload, settings.jwt_secret, algorithm=settings.jwt_algorithm)
    return encoded, jti, expires


def session_version_matches(payload: dict[str, Any], user_version: int) -> bool:
    # Previously issued tokens belong to the initial account generation.
    return payload.get("session_version", 1) == user_version


def decode_token(
    token: str, expected_type: Literal["access", "refresh", "mcp_readonly"]
) -> dict[str, Any]:
    try:
        payload = jwt.decode(token, settings.jwt_secret, algorithms=[settings.jwt_algorithm])
    except jwt.PyJWTError as exc:
        raise AppError("登录凭证无效或已过期", code=4010, status_code=401) from exc
    if payload.get("type") != expected_type:
        raise AppError("登录凭证类型错误", code=4011, status_code=401)
    return payload
