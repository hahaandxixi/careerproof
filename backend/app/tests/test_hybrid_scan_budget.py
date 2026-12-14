"""The hybrid lexical scan budget must count physical lines, not hits."""

from app.tools.code_analyzer import ProjectFileSnapshot
from app.tools.hybrid_retrieval import MAX_SCANNED_LINES, retrieve_requirement_candidates

HIT = "def retry_order(order_id):\n    return order_queue.retry(order_id)"


def filler(count: int) -> list[str]:
    return [f"value_{index} = {index}" for index in range(count)]


def test_match_beyond_the_scan_budget_is_not_returned():
    # The only matching line sits one line past the hard budget. A guard that
    # counted accepted rows would still scan and return it.
    lines = [*filler(MAX_SCANNED_LINES), *HIT.splitlines()]
    files = [ProjectFileSnapshot("app/worker.py", "\n".join(lines) + "\n")]

    assert retrieve_requirement_candidates("实现订单重试处理", "retry_order", files) == []


def test_match_inside_the_scan_budget_is_still_returned():
    lines = [*filler(MAX_SCANNED_LINES - 10), *HIT.splitlines()]
    files = [ProjectFileSnapshot("app/worker.py", "\n".join(lines) + "\n")]

    candidates = retrieve_requirement_candidates("实现订单重试处理", "retry_order", files)

    assert candidates
    assert candidates[0].file_path == "app/worker.py"
    assert candidates[0].line_start >= MAX_SCANNED_LINES - 9


def test_budget_is_shared_across_files_in_scan_order():
    first = ProjectFileSnapshot("app/first.py", "\n".join(filler(MAX_SCANNED_LINES)) + "\n")
    second = ProjectFileSnapshot(
        "app/second.py", "\n".join([*HIT.splitlines(), *filler(5)]) + "\n"
    )

    assert retrieve_requirement_candidates(
        "实现订单重试处理", "retry_order", [first, second]
    ) == []
