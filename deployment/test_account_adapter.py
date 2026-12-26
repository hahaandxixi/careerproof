"""Run the installed adapter tests without reading account files or using a live site."""
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4
import json
import os
import subprocess
import sys


def main():
    root = Path(__file__).resolve().parents[1]
    backend = root / "backend"
    test = "app/tests/test_review_access.py"
    if not (backend / test).is_file():
        raise SystemExit("请先在单独的源码副本中应用 deployment/review-access.patch。")
    with TemporaryDirectory() as temp:
        keys = ("reviewer", "hr", "applicant", "comparison_user", "application",
                "comparison", "meeting", "resume")
        config = {
            "job": str(uuid4()),
            "groups": [{key: str(uuid4()) for key in keys} for _ in range(3)],
        }
        manifest = Path(temp) / "scope.json"
        manifest.write_text(json.dumps(config), encoding="utf-8")
        env = dict(os.environ, JIEPIN_REVIEW_POLICY_FILE=str(manifest), AI_EXTERNAL_ENABLED="false",
                   APP_ENV="test", DATABASE_URL="sqlite+aiosqlite:///:memory:",
                   PYTHONDONTWRITEBYTECODE="1")
        return subprocess.run(
            [sys.executable, "-m", "pytest", "-q", "-p", "no:cacheprovider",
             "--basetemp=" + str(Path(temp) / "temps"), test],
            env=env, cwd=backend,
        ).returncode


if __name__ == "__main__":
    sys.exit(main())