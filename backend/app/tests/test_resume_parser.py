from app.tools.resume_parser import parse_resume


def test_demo_resume_recognizes_backend_stack_without_confusing_generic_api() -> None:
    claims = parse_resume(
        "使用 Python 和 FastAPI 开发接口，使用 PostgreSQL 保存数据，并用 pytest 编写测试。"
    )
    by_skill = {claim.skill: claim.claim_text for claim in claims}

    assert {"Python", "FastAPI", "PostgreSQL", "pytest"} <= by_skill.keys()
    assert "FastAPI" in by_skill["FastAPI"]
    assert "PostgreSQL" in by_skill["PostgreSQL"]


def test_resume_parser_ignores_negated_skill_claims() -> None:
    claims = {claim.skill for claim in parse_resume("暂无 Redis 经历，也没有使用过 MySQL。")}
    assert "Redis" not in claims
    assert "MySQL" not in claims


def test_generic_sql_and_postgresql_do_not_become_mysql_claims() -> None:
    claims = {claim.skill for claim in parse_resume("学习过 SQL 和 PostgreSQL 查询。")}
    assert {"SQL", "PostgreSQL"} <= claims
    assert "MySQL" not in claims
    assert "MySQL" in {claim.skill for claim in parse_resume("学习过 MySQL 查询。")}


def test_fullwidth_alias_keeps_original_text_and_negation() -> None:
    sentence = "用ＰｏｓｔｇｒｅＳ处理统计，也用过Ｎｏｄｅ．ｊｓ。"
    parsed = parse_resume("简历。" + sentence + "未使用ＭｙＳＱＬ。")
    claims = {c.skill: c.claim_text for c in parsed}
    assert claims["PostgreSQL"] == claims["Node.js"] == sentence
    assert "MySQL" not in claims and "SQL" not in claims
    assert not parse_resume("未使用ＰｏｓｔｇｒｅＳ。")
    assert not parse_resume("使用ＭｙＰｏｓｔｇｒｅＳｘ。")
