"""P0 matching actions are proven by what code does, not by what it is called.

Every sample below is newly written for this suite; none imports or relies on
the frozen reference fixtures or their function names. Cases cover real
implementations, empty implementations, unrelated functions, equivalent
rewrites, hit order and boundary conditions.
"""

import hashlib
from uuid import UUID

from app.tools.code_analyzer import ProjectFileSnapshot, find_evidence
from app.tools.matcher import RequirementInput, match_candidate
from app.tools.python_conditions import assess_python


def evidence_for(title, source, filename="service.py", skill="Python"):
    files = [ProjectFileSnapshot(filename, source)]
    matches = assess_python(skill, title, files, find_evidence(files, skill, title))
    lines = source.splitlines()
    for item in matches or []:
        expected = "\n".join(lines[item.line_start - 1 : item.line_end]).strip()[:240]
        assert item.snippet == expected
        assert item.content_hash == hashlib.sha256(source.encode()).hexdigest()
    return matches


def verdict_of(title, source, skill="Python"):
    item = match_candidate(
        [RequirementInput(UUID(int=6), title, skill, 1)],
        [],
        [ProjectFileSnapshot("service.py", source)],
    ).items[0]
    return item


SUM_TITLE = "汇总已付订单的金额合计"
DIM_TITLE = "按门店汇总已付订单金额"
BOUNDS_TITLE = "检测超出上下界的温度异常读数，返回异常传感器编号"
STOCK_TITLE = "筛选库存低于阈值的商品编号"
CREATE_TITLE = "POST /orders 创建订单接口"

PAID_SUM = """\
def paid_total(orders):
    total = 0
    for order in orders:
        if order["status"] != "paid":
            continue
        cents = order["amount_cents"]
        if cents < 0:
            raise ValueError("invalid amount")
        total += cents
    return total
"""

PAID_SUM_KEYED = """\
def paid_total(orders):
    totals = {}
    for order in orders:
        if not order["is_paid"]:
            continue
        totals[order["store"]] += order["amount"]
    return totals
"""

GREETING = """\
def greet(name):
    return "hello " + name
"""

STOCK_LOOP = """\
def low_stock_items(items, threshold):
    found = []
    for sku, qty in items:
        if qty < threshold:
            found.append(sku)
    return found
"""

STOCK_COMP = """\
def low_stock_items(items, threshold):
    return [sku for sku, qty in items if qty < threshold]
"""

BOUNDS_LOOP = """\
def anomaly_sensors(samples, low, high):
    result = []
    for sensor_id, reading in samples:
        if reading < low or reading > high:
            result.append(sensor_id)
    return result
"""

BOUNDS_SKIP = """\
def anomaly_sensors(samples, low, high):
    result = []
    for sensor_id, reading in samples:
        if low <= reading <= high:
            continue
        result.append(sensor_id)
    return result
"""

SCRATCH_CREATE = """\
from fastapi import FastAPI
api = FastAPI()

@api.post("/orders")
def create(payload):
    item = {}
    item["name"] = payload.name
    return item
"""

STORED_CREATE = """\
from fastapi import FastAPI
api = FastAPI()
store = []

@api.post("/orders")
def create(payload):
    store.append(payload)
    return {"saved": True}
"""

SCRATCH_APPEND = """\
from fastapi import FastAPI
api = FastAPI()

@api.post("/orders")
def create(payload):
    saved = []
    saved.append(payload)
    return {"saved": True}
"""


def test_single_paid_total_is_supported_and_never_grouped():
    matches = evidence_for(SUM_TITLE, PAID_SUM)
    assert [m.strength for m in matches] == ["high"]
    assert "单一合计" in matches[0].explanation
    assert "尚未确认" not in matches[0].explanation
    assert verdict_of(SUM_TITLE, PAID_SUM).verdict == "supported"
    # The same scalar total under a per-dimension title stays partial, not grouped.
    scalar = evidence_for(DIM_TITLE, PAID_SUM)[0]
    assert scalar.strength == "medium" and "尚未确认分组字段" in scalar.explanation


def test_grouped_dimension_requires_keyed_accumulator():
    assert [m.strength for m in evidence_for(DIM_TITLE, PAID_SUM_KEYED)] == ["high"]
    # A keyed bucket is not one single total either.
    assert [m.strength for m in evidence_for(SUM_TITLE, PAID_SUM_KEYED)] == ["medium"]


def test_total_equivalent_spellings_keep_full_support():
    plus = PAID_SUM.replace("total += cents", "total = total + cents")
    assert [m.strength for m in evidence_for(SUM_TITLE, plus)] == ["high"]
    flag = PAID_SUM.replace('if order["status"] != "paid":', 'if not order["is_paid"]:')
    assert [m.strength for m in evidence_for(SUM_TITLE, flag)] == ["high"]
    # A non-amount field or a dropped paid filter loses the full level only.
    wrong_field = PAID_SUM.replace("amount_cents", "quantity")
    assert [m.strength for m in evidence_for(SUM_TITLE, wrong_field)] == ["medium"]
    dropped = "\n".join(
        line for line in PAID_SUM.splitlines()
        if '"status"' not in line and line.strip() != "continue"
    )
    assert [m.strength for m in evidence_for(SUM_TITLE, dropped)] == ["medium"]


def test_sum_gaps_on_empty_or_unrelated_implementations():
    assert evidence_for(SUM_TITLE, "def paid_total(orders):\n    return 0") == []
    assert evidence_for(SUM_TITLE, "def paid_total(orders):\n    total = 0\n    return total") == []
    assert evidence_for(SUM_TITLE, GREETING) == []


def test_inventory_loop_and_comprehension_are_equivalent():
    loop = evidence_for(STOCK_TITLE, STOCK_LOOP)
    comp = evidence_for(STOCK_TITLE, STOCK_COMP)
    assert [m.strength for m in loop] == ["high"]
    assert [m.strength for m in comp] == ["high"]
    assert loop[0].explanation == comp[0].explanation
    dict_loop = (
        STOCK_LOOP
        .replace("for sku, qty in items:", "for item in items:")
        .replace("if qty < threshold:", 'if item["stock"] < threshold:')
        .replace("found.append(sku)", 'found.append(item["sku"])')
    )
    assert [m.strength for m in evidence_for(STOCK_TITLE, dict_loop)] == ["high"]


def test_inventory_boundaries_stay_partial():
    inclusive = STOCK_LOOP.replace("qty < threshold", "qty <= threshold")
    assert [m.strength for m in evidence_for(STOCK_TITLE, inclusive)] == ["medium"]
    numbered = evidence_for("筛选库存低于 5 的商品编号", STOCK_LOOP)
    assert numbered[0].strength == "medium" and "尚未确认库存阈值" in numbered[0].explanation
    exact = STOCK_LOOP.replace("qty < threshold", "qty < 5")
    assert [m.strength for m in evidence_for("筛选库存低于 5 的商品编号", exact)] == ["high"]
    wrong = STOCK_LOOP.replace("found.append(sku)", "found.append(qty)")
    assert [m.strength for m in evidence_for(STOCK_TITLE, wrong)] == ["medium"]
    ordered = STOCK_LOOP.replace("return found", "return sorted(found)")
    sort_title = "筛选库存低于阈值的商品编号，按库存从大到小"
    assert [m.strength for m in evidence_for(sort_title, ordered)] == ["medium"]


def test_inventory_rejects_unrelated_or_predicate_free_code():
    assert evidence_for(
        STOCK_TITLE, 'def greet(name):\n    return [ch for ch in name if ch.strip()]'
    ) == []
    assert evidence_for(STOCK_TITLE, "def low_stock_items(items, threshold):\n    return []") == []
    unconditional = STOCK_LOOP.replace("if qty < threshold:", "if True:")
    assert evidence_for(STOCK_TITLE, unconditional)[0].strength != "high"


def test_temperature_bounds_accept_both_ends_and_equivalents():
    loop = evidence_for(BOUNDS_TITLE, BOUNDS_LOOP)
    assert [m.strength for m in loop] == ["high"]
    assert (loop[0].line_start, loop[0].line_end) == (3, 6)
    comp = evidence_for(
        BOUNDS_TITLE,
        'def anomaly_sensors(samples, low, high):\n    return [sid for sid, r in samples '
        'if r < low or r > high]',
    )
    assert [m.strength for m in comp] == ["high"]
    assert comp[0].explanation == loop[0].explanation
    assert [m.strength for m in evidence_for(BOUNDS_TITLE, BOUNDS_SKIP)] == ["high"]


def test_temperature_bounds_reject_boundary_and_one_sided_checks():
    inclusive = BOUNDS_LOOP.replace(
        "reading < low or reading > high", "reading <= low or reading >= high"
    )
    assert [m.strength for m in evidence_for(BOUNDS_TITLE, inclusive)] == ["medium"]
    one_side = BOUNDS_LOOP.replace("if reading < low or reading > high:", "if reading > high:")
    assert [m.strength for m in evidence_for(BOUNDS_TITLE, one_side)] == ["medium"]


def test_numeric_bounds_in_title_need_matching_constants():
    title = "检测低于 -5 或超过 25 的温度异常读数"
    constants = BOUNDS_LOOP.replace(
        "reading < low or reading > high", "reading < -5 or reading > 25"
    )
    assert [m.strength for m in evidence_for(title, constants)] == ["high"]
    # Bounds kept as parameters cannot prove the numbers stated in the title.
    assert [m.strength for m in evidence_for(title, BOUNDS_LOOP)] == ["medium"]


def test_bounds_detection_and_unit_conversion_stay_distinct():
    celsius = "将摄氏温度换算为华氏温度"
    converter = "def to_f(c):\n    return c * 9 / 5 + 32"
    # A bound collector proves no conversion, and a formula proves no bounds check.
    assert evidence_for(celsius, BOUNDS_LOOP) == []
    assert evidence_for(BOUNDS_TITLE, converter) == []
    assert [m.strength for m in evidence_for(celsius, converter)] == ["high"]


def test_bounds_detection_ignores_greetings_in_any_order():
    assert evidence_for(BOUNDS_TITLE, GREETING) == []
    for source in (GREETING + "\n\n" + BOUNDS_LOOP, BOUNDS_LOOP + "\n\n" + GREETING):
        matches = evidence_for(BOUNDS_TITLE, source)
        assert [m.strength for m in matches] == ["high"]
        loop_line = source.splitlines().index("    for sensor_id, reading in samples:") + 1
        assert matches[0].line_start == loop_line


def test_evidence_hits_the_structural_sum_regardless_of_order():
    for source in (GREETING + "\n\n" + PAID_SUM, PAID_SUM + "\n\n" + GREETING):
        matches = evidence_for(SUM_TITLE, source)
        assert [m.strength for m in matches] == ["high"]
        def_line = source.splitlines().index("def paid_total(orders):") + 1
        assert matches[0].line_start == def_line


def test_matcher_verdicts_use_structural_proof_only():
    supported = verdict_of(SUM_TITLE, PAID_SUM)
    assert supported.verdict == "supported" and supported.evidence.strength == "high"
    assert verdict_of(BOUNDS_TITLE, BOUNDS_LOOP).verdict == "supported"
    # An unrelated greeting never supports the bounds requirement end to end.
    greeting = verdict_of(BOUNDS_TITLE, GREETING)
    assert greeting.verdict == "gap" and greeting.evidence is None
    assert verdict_of(DIM_TITLE, PAID_SUM).verdict == "partial"


def test_locally_built_records_are_not_judged_saved():
    scratch = evidence_for(CREATE_TITLE, SCRATCH_CREATE, skill="FastAPI")
    assert scratch and scratch[0].strength == "medium"
    assert "保存请求数据" in scratch[0].explanation
    stored = evidence_for(CREATE_TITLE, STORED_CREATE, skill="FastAPI")
    assert [m.strength for m in stored] == ["high"]
    appended = evidence_for(CREATE_TITLE, SCRATCH_APPEND, skill="FastAPI")
    assert appended and appended[0].strength == "medium"
    assert "保存请求数据" in appended[0].explanation


def test_payment_guard_must_precede_the_increment():
    guard = '        if order["status"] != "paid":\n            continue\n'
    late = PAID_SUM.replace(guard, "").replace("    return total", guard + "    return total")
    assert verdict_of(SUM_TITLE, late).verdict == "partial"


def test_strict_and_inclusive_filters_in_both_operand_orders():
    for label, wanted, rejected in (
        ("不低于", ">=", "<"), ("不小于", ">=", ">"),
        ("不高于", "<=", ">"), ("小于等于", "<=", "<"), ("大于等于", ">=", ">"),
    ):
        title = STOCK_TITLE.replace("低于", label)
        right = STOCK_LOOP.replace("qty <", f"qty {wanted}")
        assert verdict_of(title, right).verdict == "supported"
        wrong = STOCK_LOOP.replace("qty <", f"qty {rejected}")
        assert verdict_of(title, wrong).verdict == "partial"
    title = "筛选库存高于 8 的商品编号"
    mirrored = STOCK_COMP.replace("qty < threshold", "8 < qty")
    assert verdict_of(title, mirrored).verdict == "supported"
    assert verdict_of(title, mirrored.replace("8 <", "8 <=")).verdict == "partial"
    flipped = STOCK_COMP.replace("qty < threshold", "threshold > qty")
    assert verdict_of(STOCK_TITLE, flipped).verdict == "supported"


def test_false_interval_and_reordered_results_are_not_full_evidence():
    impossible = BOUNDS_LOOP.replace(" or ", " and ")
    assert verdict_of(BOUNDS_TITLE, impossible).verdict == "partial"
    inverted = BOUNDS_LOOP.replace("reading < low or reading > high", "low <= reading <= high")
    assert verdict_of(BOUNDS_TITLE, inverted).verdict == "partial"
    ordered = "按原顺序" + STOCK_TITLE
    sorted_result = STOCK_LOOP.replace("return found", "return sorted(found)")
    assert verdict_of(ordered, STOCK_LOOP).verdict == "supported"
    assert verdict_of(ordered, sorted_result).verdict == "partial"


def test_implementation_does_not_prove_a_run_record_was_submitted():
    for title, source, extra in (
        (SUM_TITLE, PAID_SUM, "并保存输入输出记录"),
        (STOCK_TITLE, STOCK_LOOP, "并提供边界测试结果"),
        (BOUNDS_TITLE, BOUNDS_LOOP, "并保留边界值测试和异常处理记录"),
    ):
        assert verdict_of(title, source).verdict == "supported"
        item = verdict_of(title + extra, source)
        assert item.verdict == "partial"
        assert "运行或测试记录" in item.evidence.explanation
