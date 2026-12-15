"""Offline evidence checks. None of these source samples are executed."""

import hashlib
from uuid import UUID

import pytest

from app.tools.matcher import ProjectFileSnapshot, RequirementInput, match_candidate


def assess(title, source, skill="Python"):
    item = match_candidate(
        [RequirementInput(UUID(int=8), title, skill, 1)],
        [],
        [ProjectFileSnapshot("service.py", source)],
    ).items[0]
    for evidence in item.evidence_list:
        if evidence.evidence_type in {"python_code", "fastapi_route"}:
            lines = source.splitlines()[evidence.line_start - 1 : evidence.line_end]
            assert evidence.snippet == "\n".join(lines).strip()[:240]
            assert evidence.content_hash == hashlib.sha256(source.encode()).hexdigest()
    return item


POSITIVE = "用 Python 校验金额必须为正数，非正金额抛出 ValueError。"


@pytest.mark.parametrize(
    ("condition", "full"),
    [
        ("amount <= 0", True),
        ("0 >= amount", True),
        ("not amount > 0", True),
        ("not (0 < amount)", True),
        ("amount == 0 or amount < 0", True),
        ("amount < 0", False),
        ("not amount >= 0", False),
        ("amount <= 0 and amount != -7", False),
        ("amount <= 0 or True", False),
        ("count <= 0", False),
    ],
)
def test_nonpositive_guards(condition, full):
    source = f"def pay(amount, count):\n    if {condition}: raise ValueError()\n    return amount"
    assert (assess(POSITIVE, source).verdict == "supported") is full


@pytest.mark.parametrize(
    "before", ["return amount", "amount = 0", "amount = abs(amount)", "if count: return count"]
)
def test_reachable_unchanged_input(before):
    source = f"def pay(amount, count):\n    {before}\n    if amount <= 0: raise ValueError"
    assert assess(POSITIVE, source).verdict != "supported"


CELSIUS = "使用 Python 将温度从摄氏度换算为华氏度。"


@pytest.mark.parametrize(
    ("expr", "verdict"),
    [
        ("c * 9 / 5 + 32", "supported"),
        ("32 + 1.8 * c", "supported"),
        ("(9*c + 160)/5", "supported"),
        ("c * 9 / 5", "partial"),
        ("c - 273.15", "partial"),
        ("c * (9/5) - 32", "partial"),
        ("32", "gap"),
        ("transform(c)", "gap"),
        ("c * c + 32", "gap"),
        ("c / 0", "gap"),
    ],
)
def test_returned_conversion_must_prove_both_coefficients(expr, verdict):
    source = f"def convert(c):\n    return {expr}\n    return c * 1.8 + 32"
    item = assess(CELSIUS, source)
    assert item.verdict == verdict
    if item.evidence:
        assert item.evidence.line_start == 2 and expr in item.evidence.snippet


def test_formula_follows_assignments_and_direction():
    source = "def convert(f):\n    net = f - 32\n    return 5 * net / 9"
    assert assess("将华氏温度转换成摄氏温度", source).verdict == "supported"
    assert assess(CELSIUS, source).verdict == "partial"
    assert assess(CELSIUS, "def price(n): return n * 2").verdict == "gap"


@pytest.mark.parametrize(
    ("body", "full"),
    [
        ("PlainTextResponse('alive', status_code=200)", True),
        ("PlainTextResponse(content='alive')", True),
        ("PlainTextResponse('dead', status_code=200)", False),
        ("PlainTextResponse('alive', 403)", False),
        ("PlainTextResponse('alive', media_type='text/html')", False),
        ("PlainTextResponse('alive', headers={'Content-Type':'text/html'})", False),
        ("PlainTextResponse(value)", False),
        ("'alive'", False),
    ],
)
def test_plain_text_response(body, full):
    source = f"""from fastapi import FastAPI
from fastapi.responses import PlainTextResponse
api = FastAPI()
@api.get('/monitor')
def check():
    return {body}
"""
    title = "实现 GET /monitor，返回状态码 200 和纯文本 alive。"
    item = assess(title, source, "FastAPI")
    assert (item.verdict == "supported") is full
    assert any(e.line_start == 6 for e in item.evidence_list)
    quoted = title.replace("alive", "“alive”")
    assert (assess(quoted, source, "FastAPI").verdict == "supported") is full


def test_response_class_uses_exact_returned_text_and_all_paths():
    source = """from fastapi import FastAPI
from fastapi.responses import PlainTextResponse
api = FastAPI()
@api.get('/ready', response_class=PlainTextResponse)
def ready():
    message = 'All set'
    return message
"""
    title = "GET /ready 返回纯文本“ All set”"
    assert assess(title, source, "FastAPI").verdict == "partial"
    title = title.replace(" All", "All")
    assert assess(title, source, "FastAPI").verdict == "supported"
    other = source.replace("return message", "if offline: return 'bad'\n    return message")
    assert assess(title, other, "FastAPI").verdict == "partial"


TASK = "解析订单数据并校验字段，"
ROWS = """import csv
def parse_orders(stream, rejected):
    accepted = []
    for row in csv.DictReader(stream):
        if not row['id']:
            rejected.append(row)
            continue
        try:
            value = float(row['amount'])
        except ValueError:
            rejected.append(row)
            continue
        if value < 0:
            rejected.append(row)
            continue
        accepted.append(row)
    return accepted
"""


@pytest.mark.parametrize(
    ("requirement", "list_suffices"),
    [
        ("隔离无效记录", True),
        ("将无效记录单独归档后继续处理下一行", True),
        ("把坏行写入错误表，其余订单继续入库", False),
        ("将不合规数据送到拒收队列并继续处理", False),
        ("另存无效行且继续处理", True),
        ("无效行分流到错误表", False),
        ("把错误行放入单独文件，后续记录仍需处理", False),
        ("把校验失败的行单独保存", True),
        ("将异常行转入隔离队列，其余照常处理", False),
    ],
)
def test_isolation_is_required_for_each_failure_path(requirement, list_suffices):
    title = TASK + requirement
    assert (assess(title, ROWS).verdict == "supported") is list_suffices
    for position in (0, 1, 2):
        parts = ROWS.split("rejected.append(row)")
        writes = ["rejected.append(row)"] * 3
        writes[position] = "raise ValueError()"
        broken = parts[0] + "".join(w + p for w, p in zip(writes, parts[1:], strict=True))
        assert assess(title, broken).verdict == "partial"


def test_target_and_later_records_must_be_visible():
    sink = "rejected.append(row)"
    table = ROWS.replace("stream, rejected", "stream, conn").replace(
        sink, "conn.execute('INSERT INTO bad VALUES (:id, :amount)', row)"
    )
    title = TASK + "把坏行写入错误表，其余订单继续入库"
    assert assess(title, table).verdict == "partial"
    stored = table.replace(
        "accepted.append(row)", "conn.execute('INSERT INTO valid VALUES (:id, :amount)', row)"
    )
    assert assess(title, stored).verdict == "supported"
    assert assess(title, stored.replace("INTO bad", "INTO valid")).verdict == "partial"
    queue = ROWS.replace(sink, "rejected.put(row)")
    title = TASK + "将异常订单写入队列并继续处理"
    assert assess(title, queue).verdict == "supported"
    for broken in (
        queue.replace("put(row)", "put('error')"),
        queue.replace("continue", "break"),
        queue.replace("accepted.append(row)", "pass"),
    ):
        assert assess(title, broken).verdict == "partial"
    file_src = ROWS.replace(
        "accepted = []",
        "out = open('bad.csv', 'w')\n    bad = csv.DictWriter(out, ['id','amount'])\n"
        "    accepted = []",
    ).replace(sink, "bad.writerow(row)")
    title = TASK + "把无效行放入单独文件并继续处理"
    assert assess(title, file_src).verdict == "supported"
    assert assess(title, file_src.replace("'w'", "'r'")).verdict == "partial"


def test_cleaning_preserves_first_seen_order_and_skips_empty_tokens():
    title = "把输入的标签清除两端空格，去掉空字符串，按原顺序去重"
    source = """def labels(names):
    clean = []
    for name in names:
        tag = name.strip()
        if not tag or tag in clean:
            continue
        clean.append(tag)
    return clean
"""
    assert assess(title, source).verdict == "supported"
    for bad in (
        source.replace("or tag in clean", ""),
        source.replace(" or ", " and "),
        source.replace("append(tag)", "append(name)"),
        source.replace("return clean", "return names"),
    ):
        assert assess(title, bad).verdict != "supported"
    assert assess(title, "def other(s): return s.lower()").verdict == "gap"


def test_json_syntax_error_uses_index_and_continues_the_same_loop():
    title = "逐行解析 JSON，收集合法结果，失败时另存从 7 开始的行号，继续处理，返回两份结果。"
    source = """import json
def read_events(feed):
    valid = []
    rejected = []
    for n, raw in enumerate(feed, start=7):
        try:
            event = json.loads(raw)
        except ValueError:
            rejected.append(n)
            continue
        valid.append(event)
    return valid, rejected
"""
    assert assess(title, source).verdict == "supported"
    for old, new in [
        ("continue", "break"),
        ("start=7", "start=6"),
        ("ValueError", "KeyError"),
        ("append(n)", "append(raw)"),
        ("append(event)", "append(raw)"),
        ("return valid, rejected", "return valid"),
    ]:
        assert assess(title, source.replace(old, new)).verdict != "supported"


def test_group_minimum_is_computed_on_nonnegative_values_only():
    title = "按传感器求非负读数的最小值，忽略负数，保留为零的结果。"
    source = """def minimum(samples):
    lows = {}
    for channel, sample in samples:
        if 0 <= sample:
            lows[channel] = min(lows.get(channel, sample), sample)
    return lows
"""
    assert assess(title, source).verdict == "supported"
    for old, new in [
        ("0 <=", "0 <"),
        ("min(", "max("),
        ("get(channel", "get(sample"),
        ("lows[channel]", "lows[sample]"),
        ("channel, sample)", "channel, 0)"),
    ]:
        assert assess(title, source.replace(old, new)).verdict != "supported"


def test_csv_projection_links_requested_columns_integer_threshold_and_strictness():
    title = "从 CSV 读取 code 和 level 两列，按原顺序返回整数等级不超过 37 的编号。"
    source = """import csv
def allowed(stream):
    return [entry['code'] for entry in csv.DictReader(stream) if 37 >= int(entry['level'])]
"""
    assert assess(title, source).verdict == "supported"
    for old, new in [
        (">=", ">"),
        ("37", "41"),
        ("'level'", "'cost'"),
        ("'code'", "'label'"),
        ("int(", "str("),
        ("DictReader(stream)", "DictReader(other)"),
    ]:
        assert assess(title, source.replace(old, new)).verdict != "supported"


SERVER = """from fastapi import FastAPI, HTTPException
api = FastAPI()
"""


def test_query_field_uses_the_named_integer_and_factor_and_success_status():
    title = "POST /labels 接收整数查询参数 count，返回 count 的四倍到 cost 字段，成功状态为 202"
    source = SERVER + """@api.post('/labels', status_code=202)
def total(count: int):
    return {'cost': 4 * count}
"""
    assert assess(title, source, "FastAPI").verdict == "supported"
    for old, new in [
        ("4 * count", "4 + count"),
        ("4 * count", "2 * count"),
        ("'cost'", "'price'"),
        ("int", "str"),
        ("202", "201"),
    ]:
        assert assess(title, source.replace(old, new), "FastAPI").verdict == "partial"


def test_delete_and_missing_guard_must_refer_to_same_collection_field_and_key():
    title = "DELETE /codes/{code}，删除已有编号并返回 erased 字段，未找到时返回 404。"
    source = SERVER + """records = {'ABC'}
@api.delete('/codes/{code}')
def erase(code: str):
    if code not in records:
        raise HTTPException(404)
    records.discard(code)
    return {'erased': code}
"""
    assert assess(title, source, "FastAPI").verdict == "supported"
    for old, new in [
        ("not in records", "not in elsewhere"),
        ("discard", "add"),
        ("discard(code)", "discard('other')"),
        ("'erased': code", "'erased': 1"),
        ("404", "400"),
    ]:
        assert assess(title, source.replace(old, new), "FastAPI").verdict == "partial"


@pytest.mark.parametrize(
    "guard", ["not -3 <= units <= 18", "units < -3 or units > 18", "not 18 >= units >= -3"]
)
def test_rejection_on_outside_interval_and_success_body(guard):
    title = (
        "GET /cost 整数查询参数 units 范围 -3 到 18，越界返回 400，"
        "返回 fee 字段，值为数量乘 12。"
    )
    source = SERVER + f"""@api.get('/cost')
def compute(units: int):
    if {guard}:
        raise HTTPException(status_code=400)
    return {{'fee': units * 12}}
"""
    assert assess(title, source, "FastAPI").verdict == "supported"
    for old, new in [("-3", "-2"), ("18", "17"), ("* 12", "* 3"), ("400", "422")]:
        assert assess(title, source.replace(old, new), "FastAPI").verdict == "partial"
