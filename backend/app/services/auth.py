from __future__ import annotations

import time
from dataclasses import dataclass, field
from datetime import UTC, datetime
from uuid import UUID

from sqlalchemy import delete
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.exceptions import AppError
from app.core.security import (
    create_token,
    decode_token,
    hash_password_async,
    session_version_matches,
    token_digest,
    verify_password_async,
)
from app.models.enums import UserRole
from app.models.identity import RefreshToken, StudentProfile, User
from app.models.login_limit import LoginLimit
from app.repositories.users import UserRepository
from app.schemas.auth import LoginRequest, RegisterRequest, RejoinRequest
from app.services.identity_keys import authenticate_key, issue_key, session_identity


@dataclass(frozen=True, slots=True)
class IssuedTokens:
    user: User
    access_token: str
    refresh_token: str
    identity_key: str | None = field(default=None, repr=False)


class RegistrationLimit:
    """Per-source registration guard executed before the password is hashed.

    The shared ``login_limits`` table only accepts the ``source``/``pair``
    scopes, and spending the login source budget here would deny unrelated
    logins from the same address (or vice versa), so this guard owns its own
    fixed window instead of writing to that budget.

    The window lives in the process: it exists to bound the expensive Argon2
    work a single client can trigger, not to be an account-level authority.
    Each app instance gets its own window so tests and restarts start clean.
    """

    __slots__ = ("_action", "_limit", "_max_sources", "_window", "_windows")

    def __init__(
        self, limit: int, window_seconds: int, *, max_sources: int = 4096, action: str = "注册",
    ) -> None:
        self._action = action
        self._limit = max(1, limit)
        self._window = max(1, window_seconds)
        self._max_sources = max(1, max_sources)
        self._windows: dict[str, tuple[int, int]] = {}

    def admit(self, source: str, *, now: int | None = None) -> None:
        """Count one attempt for ``source``; raise 429 once the window is spent."""
        current = int(time.time()) if now is None else now
        if len(self._windows) > self._max_sources:
            # Bounded memory: drop windows that already expired.
            self._windows = {
                key: window for key, window in self._windows.items()
                if window[0] + self._window > current
            }
        started, attempts = self._windows.get(source, (current, 0))
        if current - started >= self._window:
            started, attempts = current, 0
        if attempts >= self._limit:
            retry = max(1, started + self._window - current)
            raise AppError(
                f"{self._action}请求过于频繁，请在{retry}秒后重试",
                code=4293,
                status_code=429,
                headers={"Retry-After": str(retry)},
            )
        self._windows[source] = (started, attempts + 1)


class AuthService:
    def __init__(self, session: AsyncSession) -> None:
        self.session = session
        self.users = UserRepository(session)

    async def register(self, request: RegisterRequest) -> IssuedTokens:
        if request.role is UserRole.ADMIN:
            raise AppError("不能通过公开接口注册管理员", code=4031, status_code=403)
        if await self.users.get_by_email(str(request.email)):
            raise AppError("邮箱已被注册", code=4090, status_code=409)
        user = User(
            email=str(request.email).lower(),
            password_hash=await hash_password_async(request.password),
            display_name=request.display_name,
            role=request.role,
        )
        self.users.add(user)
        await self.session.flush()
        if user.role is UserRole.STUDENT:
            self.session.add(StudentProfile(user_id=user.id))
        identity_id, key = (issue_key(self.session, user.id)
                            if user.role is UserRole.ENTERPRISE else (None, None))
        tokens = await self._issue_tokens(user, identity_id, key)
        await self.session.commit()
        return tokens

    async def verify_account(self, request: LoginRequest | RejoinRequest) -> User:
        user = await self.users.get_by_email(str(request.email))
        if not user:
            raise AppError("账号、密码或企业身份密钥不正确", code=4012, status_code=401)
        password_digest = user.password_hash
        if not await verify_password_async(request.password, password_digest):
            raise AppError("账号、密码或企业身份密钥不正确", code=4012, status_code=401)

        # A password recovery may have committed while Argon2 was running.
        user = await self.users.lock_for_session_change(user.id)
        if not user or user.password_hash != password_digest:
            raise AppError("账号、密码或企业身份密钥不正确", code=4012, status_code=401)
        if not user.is_active:
            raise AppError("账号已停用", code=4032, status_code=403)
        return user

    async def login(self, request: LoginRequest, *,
                    admitted_pair_key: str | None = None) -> IssuedTokens:
        user = await self.verify_account(request)
        identity_id = await authenticate_key(self.session, user, request.identity_key)
        if admitted_pair_key is not None:
            await self.session.execute(delete(LoginLimit).where(
                LoginLimit.key_hash == admitted_pair_key, LoginLimit.scope == "pair",
            ))
        tokens = await self._issue_tokens(user, identity_id)
        await self.session.commit()
        return tokens

    async def refresh(self, encoded_refresh_token: str) -> IssuedTokens:
        payload = decode_token(encoded_refresh_token, "refresh")
        try:
            subject = UUID(payload["sub"])
            digest = token_digest(payload["jti"])
        except (KeyError, TypeError, ValueError, AttributeError) as exc:
            raise AppError("刷新凭证内容无效", code=4013, status_code=401) from exc
        # Session issuance and recovery serialize on the same account row.
        user = await self.users.lock_for_session_change(subject)
        if user and not session_version_matches(payload, user.version):
            raise AppError("刷新凭证已失效", code=4013, status_code=401)
        user_id = await self.users.consume_active_refresh_token(digest)
        if user_id is None:
            stored = await self.users.get_refresh_token(digest)
            if stored and stored.revoked_at:
                revoked_at = stored.revoked_at
                if revoked_at.tzinfo is None:
                    revoked_at = revoked_at.replace(tzinfo=UTC)
                if 0 <= (datetime.now(UTC) - revoked_at).total_seconds() <= 10:
                    # Still rejected: this does not reissue a consumed token.
                    # A delayed peer response may be updating the shared cookie.
                    raise AppError(
                        "会话可能正在其他窗口刷新，请稍后重试", code=4015, status_code=401
                    )
            raise AppError("刷新凭证已失效", code=4013, status_code=401)
        if not user or user.id != user_id or not user.is_active:
            raise AppError("账号不存在或已停用", code=4014, status_code=401)
        identity = await session_identity(self.session, user, payload)
        tokens = await self._issue_tokens(user, identity.id if identity else None)
        await self.session.commit()
        return tokens

    async def revoke(self, encoded_refresh_token: str | None) -> None:
        if not encoded_refresh_token:
            return
        try:
            payload = decode_token(encoded_refresh_token, "refresh")
        except AppError:
            return
        stored = await self.users.get_active_refresh_token(token_digest(payload["jti"]))
        if stored:
            stored.revoked_at = datetime.now(UTC)
            await self.session.commit()

    async def _issue_tokens(
        self, user: User, identity_id: UUID | None = None, issued_key: str | None = None,
    ) -> IssuedTokens:
        access_token, _access_jti, _access_expires = create_token(
            user.id, user.role.value, "access", session_version=user.version,
            identity_id=identity_id,
        )
        refresh_token, refresh_jti, refresh_expires = create_token(
            user.id, user.role.value, "refresh", session_version=user.version,
            identity_id=identity_id,
        )
        self.users.add_refresh_token(
            RefreshToken(
                user_id=user.id,
                jti_hash=token_digest(refresh_jti),
                expires_at=refresh_expires,
            )
        )
        return IssuedTokens(user, access_token, refresh_token, issued_key)


def access_cookie_max_age() -> int:
    return settings.access_token_minutes * 60


def refresh_cookie_max_age() -> int:
    return settings.refresh_token_days * 24 * 60 * 60

