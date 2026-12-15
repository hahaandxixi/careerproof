"""Expose the real API to the desktop regression runner over stdio."""

import asyncio
import json
import os
import sys
from base64 import b64decode, b64encode
from pathlib import Path

import httpx
from sqlalchemy import event


async def serve(directory: Path) -> None:
    # The browser runner owns a fresh directory. Point workers there before
    # importing app settings so the test never connects to a developer database.
    os.environ.update(
        APP_ENV="test",
        DEBUG="false",
        DATABASE_URL=f"sqlite+aiosqlite:///{(directory / 'desktop.db').as_posix()}",
        STORAGE_BASE_DIR=str(directory / "materials"),
        AI_EXTERNAL_ENABLED="false",
        AI_PROVIDER="mock",
        DEEPSEEK_API_KEY="",
        SEMANTIC_RETRIEVAL_ENABLED="false",
        ENABLE_DISPATCHER="true",
        JWT_SECRET="synthetic-desktop-regression-only-signing-secret",
        FRONTEND_ORIGINS='["http://127.0.0.1:3199"]',
    )

    from app.core.database import Base, engine
    from app.main import app

    @event.listens_for(engine.sync_engine, "connect")
    def configure_sqlite(connection, _record):
        connection.create_function(
            "num_nonnulls", -1, lambda *args: sum(value is not None for value in args)
        )
        cursor = connection.cursor()
        cursor.execute("PRAGMA foreign_keys=ON")
        cursor.close()

    async with engine.begin() as connection:
        await connection.run_sync(
            lambda sync: Base.metadata.create_all(
                sync, tables=[table for table in Base.metadata.sorted_tables
                              if table.name != "knowledge_chunks"],
            )
        )

    def send(message):
        print(json.dumps(message), flush=True)

    async def reply(request):
        try:
            # Distinct clients keep Cookie headers scoped to their browser context.
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1:3199"
            ) as client:
                response = await client.request(
                    request["method"], request["path"], headers=request["headers"],
                    content=b64decode(request["body"]),
                )
            send({
                "id": request["id"], "status": response.status_code,
                "headers": response.headers.multi_items(),
                "body": b64encode(response.content).decode("ascii"),
            })
        except Exception as error:
            print(f"Desktop API bridge failed: {type(error).__name__}", file=sys.stderr)
            send({"id": request["id"], "status": 500, "headers": [], "body": ""})

    try:
        async with app.router.lifespan_context(app), asyncio.TaskGroup() as tasks:
            send({"ready": True})
            while line := await asyncio.to_thread(sys.stdin.readline):
                tasks.create_task(reply(json.loads(line)))
    finally:
        await engine.dispose()


if __name__ == "__main__":
    asyncio.run(serve(Path(sys.argv[1]).resolve(strict=True)))
