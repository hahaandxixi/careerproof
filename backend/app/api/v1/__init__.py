from fastapi import APIRouter

from app.api.v1 import (
    analysis,
    applications,
    assistant,
    auth,
    enterprises,
    evidence_growth,
    health,
    interview,
    jobs,
    join_codes,
    matching_funnel,
    mcp_tools,
    notifications,
    portfolio,
    project_exploration,
    report_explanation,
    reviews,
    scheduling,
    users,
    visual,
    workspace,
)

router = APIRouter()
router.include_router(health.router)
router.include_router(assistant.router, prefix="/assistant", tags=["assistant"])
router.include_router(auth.router, prefix="/auth", tags=["auth"])
router.include_router(users.router, prefix="/users", tags=["users"])
router.include_router(enterprises.router, prefix="/enterprises", tags=["enterprises"])
router.include_router(join_codes.router, prefix="/enterprises", tags=["enterprises"])
router.include_router(workspace.router, tags=["enterprises"])
router.include_router(reviews.router, tags=["enterprises"])
router.include_router(jobs.router, prefix="/jobs", tags=["jobs"])
router.include_router(portfolio.router, tags=["portfolio"])
router.include_router(project_exploration.router, tags=["analysis"])
router.include_router(analysis.router, tags=["analysis"])
router.include_router(report_explanation.router, tags=["analysis"])
router.include_router(matching_funnel.router, tags=["matching-funnel"])
router.include_router(interview.router, tags=["interview"])
router.include_router(applications.router, tags=["applications"])
router.include_router(scheduling.router, tags=["interview-requests"])
router.include_router(evidence_growth.router, tags=["evidence-growth"])
router.include_router(visual.router, tags=["visual"])

router.include_router(mcp_tools.router)

router.include_router(notifications.router, tags=["notifications"])
