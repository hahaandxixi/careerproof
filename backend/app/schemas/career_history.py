from datetime import datetime
from uuid import UUID

from app.schemas.analysis import CareerPlanResult, ReportMaterial
from app.schemas.common import APIModel


class PreviousLearningPlan(APIModel):
    plan_id: UUID
    saved_at: datetime
    materials: list[ReportMaterial]
    job_title: str
    next_task: str
    steps: list[str]


class CareerPlanWithHistory(CareerPlanResult):
    """Read-only context, never included in a saved planning snapshot."""

    previous_learning_plan: PreviousLearningPlan


CareerPlanView = CareerPlanWithHistory | CareerPlanResult
