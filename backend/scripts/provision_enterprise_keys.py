"""Issue missing login keys after the local 0032 upgrade. Never print the keys."""

import argparse
import asyncio
import json
import os
from pathlib import Path

from sqlalchemy import select
from sqlalchemy.engine import make_url

from app.core.config import settings
from app.core.database import async_session_factory, engine
from app.models.enums import UserRole
from app.models.identity import Enterprise, EnterpriseDepartment, EnterpriseLoginKey, User
from app.models.identity import EnterpriseMembership as Member
from app.services.identity_keys import issue_key


async def provision(session, output: Path) -> int:
    accounts = (await session.scalars(select(User).where(
        User.role == UserRole.ENTERPRISE, User.is_active,
    ).order_by(User.id).with_for_update())).all()
    records = []
    for user in accounts:
        rows = (await session.execute(
            select(Member, Enterprise.name, EnterpriseDepartment.name)
            .join(Enterprise, Enterprise.id == Member.enterprise_id)
            .outerjoin(EnterpriseDepartment, EnterpriseDepartment.id == Member.department_id)
            .where(Member.user_id == user.id)
        )).all()
        existing = set(await session.scalars(select(EnterpriseLoginKey.membership_id).where(
            EnterpriseLoginKey.user_id == user.id,
        )))
        # Deactivated employees must rejoin with a new code, never a bootstrap key.
        for member, company, department in rows or [(None, None, None)]:
            member_id = member.id if member else None
            if (member and not member.is_active) or member_id in existing:
                continue
            if member and None in existing:
                raise RuntimeError("Unbound key on a member account. Inspect before provisioning.")
            _, key = issue_key(session, user.id, member_id)
            records.append({
                "email": user.email, "company": company, "department": department,
                "enterpriseId": str(member.enterprise_id) if member else None,
                "role": member.role.value if member else None, "identityKey": key,
            })
    if not records:
        return 0
    await session.flush()
    # Write exactly once, before committing. A failed export must not lock out the user.
    with open(output, "x", encoding="utf-8", opener=lambda p, f: os.open(p, f, 0o600)) as f:
        json.dump(records, f, ensure_ascii=False, indent=2)
        f.flush()
        os.fsync(f.fileno())
    await session.commit()
    return len(records)


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    destination = args.output.resolve()
    root = Path(__file__).resolve().parents[2]
    url = make_url(settings.database_url)
    if url.host not in {"127.0.0.1", "localhost", "::1"} or settings.app_env == "production":
        parser.error("Local development database required.")
    if destination.is_relative_to(root) or destination.suffix != ".json":
        parser.error("Select a private .json file outside the source repository.")
    try:
        async with async_session_factory() as session:
            count = await provision(session, destination)
            print(f"Issued {count} missing enterprise identity keys.")
    finally:
        await engine.dispose()


if __name__ == "__main__":
    asyncio.run(main())
