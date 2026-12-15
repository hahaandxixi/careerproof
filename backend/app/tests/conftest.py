import pytest

from app.core.config import settings

# Share only the requested fixture objects. Tests can still override them locally.
from app.tests.test_jobs_api import jobs_db as jobs_db
from app.tests.test_portfolio_api import app_database as app_database
from app.tests.test_portfolio_api import student as student
from app.tests.test_real_matching import matching_db as matching_db


@pytest.fixture(autouse=True)
def disable_external_ai_for_tests(monkeypatch):
    """Automated tests never consume a developer's real model quota from .env."""
    monkeypatch.setattr(settings, "ai_external_enabled", False)
    monkeypatch.setattr(settings, "ai_provider", "mock")
