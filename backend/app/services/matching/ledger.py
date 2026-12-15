"""Durable attempt-ledger bridge for one claimed match run.

Facts are keyed by (task_id, run_token), so settlement and summary work through
whichever attempt service was created last; steps only label the rows. Booking
runs in its own short transactions, bounded and shielded, so a failure leaves
``received_unbooked`` rows for reconciliation without resending any HTTP.
"""

from __future__ import annotations

import asyncio
import logging
from uuid import UUID

from sqlalchemy.ext.asyncio import AsyncSession

from app.services.ai_request_attempts import (
    NO_ADMISSION,
    AttemptContext,
    AttemptService,
    DurableRequestObserver,
)
from app.services.matching.snapshot import _authorize_matching_snapshot

logger = logging.getLogger(__name__)

USAGE_LEDGER_TIMEOUT_SECONDS = 5


def _log_ledger_outcome(booking: asyncio.Task) -> None:
    if not booking.cancelled() and booking.exception():
        logger.error(
            "Usage ledger booking failed after decoupling: %s",
            booking.exception(),
            exc_info=booking.exception(),
        )


class _DurableMatchingLedger:
    """Attempt services created for one claimed match run.

    Facts are keyed by (task_id, run_token), so settlement and summary work
    through whichever service was created last; steps only label the rows.
    """

    def __init__(self) -> None:
        self.services: list[AttemptService] = []

    @property
    def installed(self) -> bool:
        return bool(self.services)

    @property
    def active_service(self) -> AttemptService:
        return self.services[-1]


def _matching_observer_factory(
    session_factory,
    task_id: UUID,
    owner_id: UUID,
    run_token: UUID,
    frozen_snapshot: dict,
    ledger: _DurableMatchingLedger,
):
    """Server-side binding of task/owner/run_token/provider/model per step.

    The authorize callback re-checks, fresh before every physical send, that
    the owner is an active student, the frozen material versions still belong
    to them unchanged, and the task's fixed job/materials/consent fields were
    not replaced. Routing authorization is never treated as permanent.
    """

    async def authorize_attempt(attempt_session: AsyncSession) -> None:
        await _authorize_matching_snapshot(
            attempt_session, task_id, owner_id, run_token, frozen_snapshot,
        )

    def factory(provider, step):
        service = AttemptService(
            session_factory,
            AttemptContext(task_id, owner_id, run_token, step, provider.name, provider.model),
            authorize=authorize_attempt,
            # Matching runs on the attempt/usage ledger alone: the shared-budget
            # admission gate is not part of this product flow (it previously
            # blocked before any physical send). The opt-out is declared with the
            # sentinel rather than a bare None so it is counted and logged.
            budget=NO_ADMISSION,
        )
        ledger.services.append(service)
        return DurableRequestObserver(service)

    return factory


async def _settle_durable_receipts(ledger: _DurableMatchingLedger) -> int:
    """Book trustworthy durable receipts in their own short transactions.

    Bounded and shielded like the verification chain: the write never shares
    the business finish/report transaction, and a failure leaves
    received_unbooked rows for reconciliation without resending any HTTP.
    """

    async def bounded_booking() -> int:
        return await asyncio.wait_for(
            ledger.active_service.reconcile(), timeout=USAGE_LEDGER_TIMEOUT_SECONDS
        )

    booking = asyncio.create_task(bounded_booking())
    booking.add_done_callback(_log_ledger_outcome)
    return await asyncio.shield(booking)
