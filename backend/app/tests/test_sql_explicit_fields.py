"""Direct SQL proofs from stated names, bounds, join premises and tie breakers."""

import pytest

from app.tools.code_analyzer import ProjectFileSnapshot
from app.tools.sql_conditions import assess_sql


def supported(title, query):
    hits = assess_sql(title, [ProjectFileSnapshot("report.sql", query)], [])
    return bool(hits and hits[0].strength == "high")


@pytest.mark.parametrize("field", ["state", "phase_code", "checkpoint"])
def test_explicit_state_code_and_measure_are_both_required(field):
    title = "从 lab_readings 按台架 bench 分组，求已完成记录（state='OK'）的电量 wh 总和"
    sql = "SELECT bench, SUM(r.wh) AS total FROM lab_readings r WHERE r.state='OK' GROUP BY bench"
    title, sql = title.replace("state", field), sql.replace("state", field)
    assert supported(title, sql)
    for old, new in [
        ("r.wh", "r.charge"),
        ("r.wh", "other.wh"),
        (field, "note"),
        ("'OK'", "'ok'"),
        ("'OK'", "'completed'"),
        ("lab_readings", "readings_copy"),
        ("GROUP BY bench", "GROUP BY bench, sensor"),
    ]:
        assert not supported(title, sql.replace(old, new))


@pytest.mark.parametrize(
    "interval,lo,hi",
    [("[1,9)", ">=", "<"), ("(1,9]", ">", "<="), ("[1,9]", ">=", "<="), ("(1,9)", ">", "<")],
)
def test_mathematical_bounds_and_exact_distinct_projection(interval, lo, hi):
    title = f"查询 scores 中得分 points 在区间 {interval} 的队伍 team，结果去重。"
    sql = f"SELECT DISTINCT s.team FROM scores s WHERE s.points {lo} 1 AND s.points {hi} 9"
    assert supported(title, sql)
    for old, new in [
        ("DISTINCT ", ""),
        ("s.team", "s.name AS team"),
        ("s.team", "s.team, s.name"),
        ("scores", "score_archive"),
        ("s.points", "s.cost"),
        ("s.points", "p.points"),
        (" 9", " 10"),
        (f"{lo} 1", "> 1" if lo == ">=" else ">= 1"),
        (f"{hi} 9", "< 9" if hi == "<=" else "<= 9"),
    ]:
        assert not supported(title, sql.replace(old, new))


def test_conflicting_interval_notation_requires_review():
    title = "查询 loads 中电流 amps 在左闭右开区间 [1,9] 的实验 code，结果去重"
    sql = "SELECT DISTINCT code FROM loads WHERE amps BETWEEN 1 AND 9"
    assert not supported(title, sql)


def test_explicit_nonnull_premise_is_specific_to_the_named_child_and_column():
    title = (
        "查询每个车间 shopfloor 的编号 sid 和工位 station 的总数，"
        "station.floor_id 关联 shopfloor.sid，无工位也要返回零，station.tag 非空。"
    )
    sql = (
        "SELECT f.sid, COUNT(s.tag) FROM shopfloor f "
        "LEFT JOIN station s ON f.sid = s.floor_id GROUP BY f.sid"
    )
    assert supported(title, sql)
    assert not supported(title.replace("station.tag 非空", "station.code 非空"), sql)
    assert not supported(title.replace("station.tag 非空", ""), sql)
    for old, new in [
        ("s.tag", "*"),
        ("s.tag", "f.sid"),
        ("s.tag", "s.label"),
        ("station", "other_station"),
        ("s.floor_id", "s.sid"),
        ("f.sid", "f.name"),
        ("LEFT JOIN", "INNER JOIN"),
        ("GROUP BY f.sid", "GROUP BY f.sid,s.tag"),
    ]:
        assert not supported(title, sql.replace(old, new))


def test_requested_limit_and_tie_order_require_a_matching_field_and_nonnull_premise():
    title = "从 probes 表查询频率 hz 最低的十二条记录的编号 pid，频率相同按 pid 降序，hz 非空。"
    sql = "SELECT p.pid FROM probes p ORDER BY p.hz, p.pid DESC LIMIT 12"
    assert supported(title, sql)
    assert not supported(title.replace("hz 非空", ""), sql)
    for old, new in [
        ("SELECT p.pid", "SELECT p.other AS pid"),
        ("SELECT p.pid", "SELECT p.pid AS hz"),
        ("probes", "other"),
        ("p.hz", "p.hz DESC"),
        ("p.hz", "p.rate"),
        ("p.hz", "ghost.hz"),
        (", p.pid DESC", ""),
        ("DESC", "ASC"),
        ("12", "13"),
        ("12", "12 OFFSET 1"),
    ]:
        assert not supported(title, sql.replace(old, new))
