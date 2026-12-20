"""Explicitly prepare local demo accounts and curated fictional scenarios."""

import asyncio
import hashlib
import json
import os
from pathlib import Path
from uuid import UUID

import httpx
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine

from app.core.config import settings
from evals.demo_credentials import get_demo_credentials_pair
from scripts.import_market_scenarios import seed_scenarios, validate_local_url

BASE = "http://127.0.0.1:8000/api/v1"


def data(response):
    response.raise_for_status()
    return response.json()["data"]


async def seed_jobs(owner_id):
    validate_local_url(settings.database_url)
    engine = create_async_engine(settings.database_url, hide_parameters=True)
    try:
        async with AsyncSession(engine, expire_on_commit=False) as session:
            return await seed_scenarios(session, owner_id)
    finally:
        await engine.dispose()


def example_identity(email: str, registration: dict | None) -> str:
    """Keep the generated example key out of the checkout and console."""
    home = Path(os.environ.get("LOCALAPPDATA", Path.home())) / "CareerProof" / "Examples"
    filename = hashlib.sha256(email.lower().encode()).hexdigest() + ".key"
    path = home / filename
    if registration is not None:
        secret = registration["identityKey"]
        home.mkdir(parents=True, exist_ok=True, mode=0o700)
        with open(path, "x", encoding="utf-8", opener=lambda p, f: os.open(p, f, 0o600)) as output:
            output.write(secret)
        print(f"Save the enterprise example identity key privately: {path}")
        return secret
    if secret := os.getenv("DEMO_ENTERPRISE_IDENTITY_KEY", "").strip():
        return secret
    if not path.is_file():
        raise RuntimeError("Supply the existing example owner's DEMO_ENTERPRISE_IDENTITY_KEY.")
    return path.read_text(encoding="utf-8").strip()


def seed():
    if settings.app_env != "development":
        raise RuntimeError("Demo seed is restricted to development")
    accounts = get_demo_credentials_pair()
    for role, name in (("student", "林知远"), ("enterprise", "云栈科技")):
        with httpx.Client(base_url=BASE, timeout=30, trust_env=False) as client:
            credentials = accounts[role]
            registered = client.post(
                "/auth/register", json={**credentials, "displayName": name, "role": role}
            )
            registration = data(registered) if registered.status_code != 409 else None
            if role == "enterprise":
                credentials = {
                    **credentials,
                    "identityKey": example_identity(credentials["email"], registration),
                }
            login = client.post("/auth/login", json=credentials)
            if login.status_code == 401:
                raise RuntimeError(
                    "Demo login failed; changing local credentials does not reset an existing "
                    "account password. Restore the original local credentials, or explicitly "
                    "configure two new demo email addresses. Existing accounts are left unchanged."
                )
            user = data(login)["user"]
            if user["role"] != role:
                raise RuntimeError("Existing demo account has a different role; left unchanged")
            print(f"Verified login: {credentials['email']} ({role})")
            if role == "enterprise":
                result = asyncio.run(seed_jobs(UUID(user["id"])))
                print(json.dumps({"curatedJobs": result}, ensure_ascii=False))
            data(client.post("/auth/logout"))


if __name__ == "__main__":
    seed()
