"""In-process wake-up bus for task status changes.

Long-lived SSE streams used to poll the database once per second. Producers now
publish a wake-up for a task id, and the stream re-reads the database only when
something may have changed (with a slow fallback poll kept by the caller).

Design constraints:

* Subscribers are scoped per running event loop, so a pytest event loop never
  observes queues registered by an earlier loop and nothing leaks across tests.
* ``publish_task_event`` never blocks, never awaits and never raises; it is
  called from request handlers and task workers on the hot path.
* Wake-ups are hints only. A missed hint can only delay an update until the
  caller's fallback poll, never lose it, because subscribers re-read the
  database instead of trusting the signal payload.

Event sequence and replay
-------------------------
Every frame a stream emits is also recorded in a bounded per-task ring buffer
with a monotonic ``seq``. A reconnecting client sends ``Last-Event-ID: <seq>``
and the stream replays the frames it missed from that buffer instead of
starting blind. The database remains the only source of truth: the buffer holds
just the last ``REPLAY_BUFFER_SIZE`` frames, so a client that fell further
behind (or reconnects after a process restart) simply gets a fresh state frame.
"""

from __future__ import annotations

import asyncio
from collections import OrderedDict, deque
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from uuid import UUID
from weakref import WeakKeyDictionary

_Subscription = asyncio.Queue[None]
_Registry = dict[UUID, set[_Subscription]]

# Values deliberately never reference their key loop (queues are created by the
# subscriber and released on exit), so a dead loop can always be collected.
_subscribers: WeakKeyDictionary[asyncio.AbstractEventLoop, _Registry] = WeakKeyDictionary()

# How many recent frames one task keeps for ``Last-Event-ID`` replay, and how
# many tasks keep a buffer at all. Both bounds are deliberately small: this is a
# reconnect optimisation, not a durable log.
REPLAY_BUFFER_SIZE = 32
MAX_TRACKED_TASKS = 512


@dataclass(frozen=True, slots=True)
class TaskEventFrame:
    """One emitted SSE frame, kept so a reconnect can replay it verbatim."""

    seq: int
    event: str
    payload: dict


_sequences: dict[UUID, int] = {}
_buffers: OrderedDict[UUID, deque[TaskEventFrame]] = OrderedDict()


def _prune_closed_loops() -> None:
    """Drop registries of loops that will never publish or subscribe again."""
    for loop in [loop for loop in _subscribers if loop.is_closed()]:
        _subscribers.pop(loop, None)


def _buffer_for(task_id: UUID) -> deque[TaskEventFrame]:
    buffer = _buffers.get(task_id)
    if buffer is None:
        buffer = deque(maxlen=REPLAY_BUFFER_SIZE)
        _buffers[task_id] = buffer
        while len(_buffers) > MAX_TRACKED_TASKS:
            evicted, _ = _buffers.popitem(last=False)
            _sequences.pop(evicted, None)
    else:
        # Least-recently-used ordering keeps active tasks tracked.
        _buffers.move_to_end(task_id)
    return buffer


def publish_task_event(task_id: UUID) -> None:
    """Wake every stream subscribed to ``task_id`` on the current event loop.

    A queue holds ``maxsize=1``: repeated signals before the stream wakes are
    collapsed instead of accumulating, and a full queue means "already awake".
    Callers outside a running loop (sync helpers, worker threads) are ignored.
    """
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return
    registry = _subscribers.get(loop)
    if not registry:
        return
    for queue in tuple(registry.get(task_id, ())):
        try:
            queue.put_nowait(None)
        except asyncio.QueueFull:
            continue


def record_task_event(task_id: UUID, event: str, payload: dict) -> int:
    """Append one frame to the task's replay buffer and return its sequence.

    Sequences are monotonic per task for the lifetime of this process. The
    payload is stored as given (before the caller adds ``eventSeq``) so a replay
    can rebuild the exact same wire frame for the same sequence number.
    """
    seq = _sequences.get(task_id, 0) + 1
    _sequences[task_id] = seq
    _buffer_for(task_id).append(TaskEventFrame(seq=seq, event=event, payload=dict(payload)))
    return seq


def last_task_event_seq(task_id: UUID) -> int:
    """Highest sequence recorded for ``task_id`` in this process (0 if none)."""
    return _sequences.get(task_id, 0)


def replay_task_events(task_id: UUID, *, after: int) -> list[TaskEventFrame]:
    """Frames recorded for ``task_id`` with ``seq > after``, oldest first.

    An empty list means "nothing buffered": either no stream has emitted yet or
    the process restarted, so the caller should emit the current state instead.
    """
    buffer = _buffers.get(task_id)
    if not buffer:
        return []
    return [frame for frame in buffer if frame.seq > after]


def reset_task_event_replay_state() -> None:
    """Testing hook: forget every buffered frame and sequence number."""
    _sequences.clear()
    _buffers.clear()


@asynccontextmanager
async def subscribe_task_events(task_id: UUID) -> AsyncIterator[asyncio.Queue[None]]:
    """Yield a wake-up queue for ``task_id`` and remove it on every exit path."""
    loop = asyncio.get_running_loop()
    queue: _Subscription = asyncio.Queue(maxsize=1)
    registry = _subscribers.get(loop)
    if registry is None:
        _prune_closed_loops()
        registry = {}
        _subscribers[loop] = registry
    subscriptions = registry.setdefault(task_id, set())
    subscriptions.add(queue)
    try:
        yield queue
    finally:
        subscriptions.discard(queue)
        if not subscriptions:
            registry.pop(task_id, None)
        if not registry:
            _subscribers.pop(loop, None)


def subscriber_count() -> int:
    """Testing hook: number of live subscriptions on the current event loop."""
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        registries = list(_subscribers.values())
    else:
        registries = [_subscribers.get(loop, {})]
    return sum(len(subscriptions) for registry in registries for subscriptions in registry.values())
