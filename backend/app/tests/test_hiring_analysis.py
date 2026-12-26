import pytest

from app.services.recommendation_ai import validate_ranking
from app.services.round_reports import grounded_text, input_cards


def test_rank_order_is_model_order_and_quotes_are_contiguous():
    resume = "使用 SQL 统计月度留存。按渠道展示转化率。"
    first = {"index": 2, "quote": "按渠道展示转化率"}
    second = {"index": 1, "quote": ""}
    rows = validate_ranking({"ranking": [first, second]}, 2, resume)
    assert [row.index for row in rows] == [2, 1]
    for invalid in [[first], [first, first], [first, dict(second, quote="SQL 统计渠道转化率")]]:
        with pytest.raises(ValueError):
            validate_ranking({"ranking": invalid}, 2, resume)


def test_round_summary_uses_only_this_pair_and_checks_both_quotes():
    cards = input_cards({
        "technical": {"axes": [{"label": "SQL", "base": 90}], "scores": [0], "note": "未作答"},
        "hr": {"axes": [{"label": "沟通"}], "levels": ["良好"], "note": "能说明分工"},
    })
    assert cards["technical"]["items"] == [{"label": "SQL", "value": 0}]
    assert cards["hr"]["items"] == [{"label": "沟通", "value": "良好"}]
    raw = dict(
        strength="能说明分工", verify="需核对联表查询", technicalQuote="未作答", hrQuote="说明分工"
    )
    assert "部门“未作答”" in grounded_text(raw, cards)
    with pytest.raises(ValueError):
        grounded_text(dict(raw, technicalQuote="能说明分工"), cards)
    with pytest.raises(ValueError):
        grounded_text(dict(raw, hrQuote=""), cards)
