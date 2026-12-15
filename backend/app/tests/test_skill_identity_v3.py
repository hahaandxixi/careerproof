from uuid import uuid4

import pytest

from app.tools.code_analyzer import ProjectFileSnapshot, canonical_skill, find_evidence
from app.tools.matcher import RequirementInput, match_candidate
from app.tools.resume_parser import parse_resume


@pytest.mark.parametrize(("alias", "name"), [
    (" Ｓｐｒｉｎｇ　Ｂｏｏｔ ", "Spring Boot"), ("SpringBoot", "Spring Boot"),
    ("React.js", "React"), ("VueJS", "Vue"), ("NodeJS", "Node.js"),
    ("postgres", "PostgreSQL"), ("TS", "TypeScript"), ("py.test", "pytest"),
    ("RESTful API", "REST API"), ("ＣＩ ／ ＣＤ", "CI/CD"),
    ("数据库表设计", "数据库设计"), ("Database Design", "数据库设计"),
    ("运营规划", "运营策划"),
])
def test_exact_spelling_uses_existing_detector(alias, name):
    assert canonical_skill(alias) == canonical_skill(name) == name


@pytest.mark.parametrize("unscored", [
    "React Native", "Vue 3", "SQL / Python", "JS", "K8s",
    "数据库优化", "运营", "活动运营",
])
def test_unrelated_or_unassessed_skills_do_not_get_a_detector(unscored):
    assert canonical_skill(unscored) is None


def test_design_and_operations_do_not_borrow_other_skills_in_either_direction():
    claimed = {claim.skill for claim in parse_resume("负责数据库设计与运营策划。")}
    assert claimed == {"数据库设计", "运营策划"}
    assert not {
        claim.skill for claim in parse_resume("会 SQL 和活动策划。")
    } & {"数据库设计", "运营策划"}
    requirements = [
        RequirementInput(uuid4(), name, name, 1)
        for name in ("数据库设计", "运营策划", "SQL", "活动策划")
    ]
    result = match_candidate(
        requirements, parse_resume("会 SQL 和活动策划。"),
        [ProjectFileSnapshot("query.sql", "SELECT id FROM orders;")],
    )
    design, operations, query, event = result.items
    for item in (design, operations):
        assert item.verdict == "gap"
        assert not item.claimed and item.evidence is None
        assert item.rule_base_score == 0.0 and item.final_score == 0.0
    assert query.evidence and query.claimed
    assert event.verdict == "claimed_only"
    assert result.overall_score == pytest.approx(
        sum(item.final_score * item.weight for item in result.items)
        / sum(item.weight for item in result.items)
    )
    assert result.overall_score == pytest.approx(
        (query.final_score + event.final_score) / 4
    )


def test_two_requirements_keep_ids_verdicts_and_original_labels():
    requirements = [
        RequirementInput(uuid4(), "使用 Vue 组件", "Vue.js", 1),
        RequirementInput(uuid4(), "优化 Vue 性能", "Vue", 3),
    ]
    result = match_candidate(requirements, parse_resume("使用 Vue。"), [
        ProjectFileSnapshot("Page.vue", "<template><main>Page</main></template>"),
    ])
    assert [(item.requirement_id, item.skill) for item in result.items] == [
        (r.id, r.skill) for r in requirements
    ]
    assert all(item.claimed for item in result.items)
    assert [item.verdict for item in result.items] == ["supported", "partial"]


DB_SCHEMA = """\
CREATE TABLE users (
    id BIGINT PRIMARY KEY,
    email VARCHAR(120) NOT NULL UNIQUE
);

CREATE TABLE orders (
    id BIGINT PRIMARY KEY,
    user_id BIGINT NOT NULL,
    CONSTRAINT fk_orders_user FOREIGN KEY (user_id) REFERENCES users(id)
);
"""

OPS_PLAN = """\
# 新用户激活运营策划

目标人群：注册后 7 天内未完成首单的年轻上班族用户。
运营动作：通过新客礼包推送、客服一对一回访和优惠券提醒促成首单。
渠道节奏：每周二、周四在 App 弹窗与微信公众号推送，连续执行 4 周。
效果指标：统计首单转化率、7 日留存率和优惠券核销率，按周复盘。
"""

EVENT_PLAN = """\
# 校园活动策划方案

活动目的：提升品牌在校园内的曝光度和学生参与感。
目标受众：在校大学生及社团成员。
预算费用：总计 5000 元，用于物料制作和现场奖品。
时间安排：5 月 1 日至 5 月 7 日，在食堂门口连续摆摊宣传。
执行计划：安排十名志愿者轮流值守，现场扫码登记并发放纪念品。
"""

GENERIC_COPY = """\
# 品牌文案

在每一个清晨，让一杯温暖的咖啡陪你开启新的旅程。
我们相信热爱与自由，也相信每一次微小的坚持都有回响。
用真诚的文字记录生活中的闪光瞬间，为年轻的你加油。
把平凡的日子过成诗，把心中的远方装进此刻的杯子里。
写给每一位不甘平庸、勇敢追梦的朋友，愿你始终被温柔以待。
"""


def test_database_design_requires_table_structure_with_keys_or_relations():
    schema = ProjectFileSnapshot("schema.sql", DB_SCHEMA)
    evidence = find_evidence([schema], "数据库设计")
    assert len(evidence) == 2
    assert all(item.skill == "数据库设计" and item.strength == "high" for item in evidence)
    assert evidence[0].line_start == 1
    assert "CREATE TABLE users" in evidence[0].snippet
    assert evidence[1].line_start == 6
    assert "FOREIGN KEY" in evidence[1].snippet

    relation_only = ProjectFileSnapshot(
        "orders.sql",
        "CREATE TABLE orders (\n    id BIGINT,\n    user_id BIGINT REFERENCES users(id)\n);\n",
    )
    assert find_evidence([relation_only], "数据库设计")

    orm_model = ProjectFileSnapshot(
        "models.py",
        'class User(Base):\n    __tablename__ = "users"\n'
        "    id = Column(Integer, primary_key=True)\n",
    )
    assert find_evidence([orm_model], "数据库设计")

    rejected = [
        ProjectFileSnapshot("query.sql", "SELECT id FROM orders;"),
        ProjectFileSnapshot(
            "select_join.sql",
            "SELECT u.id FROM users u JOIN orders o ON o.user_id = u.id;",
        ),
        ProjectFileSnapshot(
            "plain_table.sql",
            "CREATE TABLE notes (\n    id BIGINT,\n    title TEXT\n);\n",
        ),
        ProjectFileSnapshot(
            "field_only.sql",
            "ALTER TABLE notes ADD COLUMN tag VARCHAR(64);\n",
        ),
        ProjectFileSnapshot(
            "literal_only.sql",
            "CREATE TABLE notes (\n    note TEXT DEFAULT 'PRIMARY KEY'\n);\n",
        ),
        ProjectFileSnapshot(
            "resume.md",
            "个人简历：本人负责数据库表结构设计与主键外键设计。" + "补充说明" * 40,
        ),
    ]
    for file in rejected:
        assert find_evidence([file], "数据库设计") == []


def test_operations_planning_requires_audience_action_channel_rhythm_and_metrics():
    plan = ProjectFileSnapshot("ops.md", OPS_PLAN)
    evidence = find_evidence([plan], "运营策划")
    assert len(evidence) == 4
    assert all(item.skill == "运营策划" and item.strength == "medium" for item in evidence)
    assert [item.line_start for item in evidence] == [3, 4, 5, 6]

    event = ProjectFileSnapshot("event.md", EVENT_PLAN)
    assert find_evidence([event], "运营策划") == []
    assert find_evidence([ProjectFileSnapshot("copy.md", GENERIC_COPY)], "运营策划") == []

    missing_metrics = ProjectFileSnapshot(
        "ops_partial.md",
        "\n".join(line for line in OPS_PLAN.splitlines() if "指标" not in line)
        + "\n该方案只安排了触达动作与渠道节奏，没有给出任何效果衡量口径。\n",
    )
    assert find_evidence([missing_metrics], "运营策划") == []

    stuffed = ProjectFileSnapshot(
        "stuffed.md",
        "目标人群运营动作渠道节奏效果指标全部写在同一个长句里，"
        "用于凑够文档字数与行长度但没有分别说明任何具体的人群、行动、渠道、节奏或指标内容。" * 2,
    )
    assert find_evidence([stuffed], "运营策划") == []
    assert find_evidence(
        [ProjectFileSnapshot("resume.md", OPS_PLAN.replace("# 新用户激活运营策划", "# 个人简历"))],
        "运营策划",
    ) == []


def test_resume_claims_are_not_design_or_operations_evidence():
    claims = parse_resume("未参与过数据库设计，也没有运营策划经验。")
    assert not {claim.skill for claim in claims} & {"数据库设计", "运营策划"}
    assert not {
        claim.skill for claim in parse_resume("未做过数据库表设计，运营策划方面没有经验。")
    } & {"数据库设计", "运营策划"}
    assert {
        claim.skill for claim in parse_resume("负责数据库表设计和运营规划。")
    } == {"数据库设计", "运营策划"}

    result = match_candidate(
        [
            RequirementInput(uuid4(), "数据库设计", "数据库设计", 1),
            RequirementInput(uuid4(), "运营策划", "运营策划", 2),
        ],
        parse_resume("负责数据库设计与运营策划。"),
        [ProjectFileSnapshot("query.sql", "SELECT id FROM orders;")],
    )
    for item in result.items:
        assert item.claimed
        assert not item.evidence
        assert item.verdict == "claimed_only"

    event_result = match_candidate(
        [RequirementInput(uuid4(), "运营策划", "运营策划", 1)],
        parse_resume("负责运营策划。"),
        [ProjectFileSnapshot("event.md", EVENT_PLAN)],
    )
    event_item = event_result.items[0]
    assert event_item.claimed and not event_item.evidence
    assert event_item.verdict == "claimed_only"


def test_design_and_operations_positive_matches_and_keep_requirements_in_order():
    requirements = [
        RequirementInput(uuid4(), "设计 users 表主键", "数据库设计", 1),
        RequirementInput(uuid4(), "设计 orders 表外键关联", "数据库设计", 3),
        RequirementInput(uuid4(), "运营策划目标人群与指标", "运营策划", 2),
        RequirementInput(uuid4(), "创建数据库表", "SQL", 4),
    ]
    result = match_candidate(
        requirements,
        parse_resume("负责数据库设计、运营策划，会 SQL。"),
        [
            ProjectFileSnapshot("schema.sql", DB_SCHEMA),
            ProjectFileSnapshot("ops.md", OPS_PLAN),
        ],
    )
    assert [(item.requirement_id, item.skill) for item in result.items] == [
        (requirement.id, requirement.skill) for requirement in requirements
    ]
    design_main, design_relation, operations, query = result.items
    assert design_main.verdict == "supported"
    assert design_relation.evidence is not None
    assert operations.verdict == "supported"
    assert query.evidence


def test_database_design_does_not_use_select_or_event_plan_as_substitute():
    requirements = [
        RequirementInput(uuid4(), "数据库设计", "数据库设计", 1),
        RequirementInput(uuid4(), "运营策划", "运营策划", 2),
    ]
    result = match_candidate(
        requirements,
        parse_resume("负责数据库设计与运营策划。"),
        [
            ProjectFileSnapshot("query.sql", "SELECT id FROM orders;"),
            ProjectFileSnapshot("event.md", EVENT_PLAN),
        ],
    )
    for item in result.items:
        assert not item.evidence
        assert item.verdict == "claimed_only"


def test_database_design_target_table_name_is_not_interchangeable():
    orders_only = ProjectFileSnapshot(
        "orders.sql",
        "CREATE TABLE orders (\n    id BIGINT PRIMARY KEY\n);\n",
    )
    mismatch = match_candidate(
        [RequirementInput(uuid4(), "设计 users 表主键", "数据库设计", 1)],
        parse_resume("负责数据库设计。"),
        [orders_only],
    ).items[0]
    assert mismatch.verdict == "partial"
    assert mismatch.evidence is not None and mismatch.evidence.strength == "medium"
    assert "orders" in mismatch.evidence.snippet and "users" in mismatch.explanation
    assert mismatch.final_score == 40.0

    schema = ProjectFileSnapshot("schema.sql", DB_SCHEMA)
    matched = match_candidate(
        [
            RequirementInput(uuid4(), "设计 users 表主键", "数据库设计", 1),
            RequirementInput(uuid4(), "设计 `ORDERS` 表外键关联", "数据库设计", 1),
        ],
        parse_resume("负责数据库设计。"),
        [schema],
    )
    users, orders = matched.items
    assert users.verdict == "supported"
    assert users.evidence.line_start == 1
    assert "CREATE TABLE users" in users.evidence.snippet
    assert orders.verdict == "supported"
    assert orders.evidence.line_start == 6
    assert "CREATE TABLE orders" in orders.evidence.snippet
    assert "FOREIGN KEY" in orders.evidence.snippet

    negated_target = match_candidate(
        [RequirementInput(uuid4(), "设计 users 表主键，不含 orders 表", "数据库设计", 1)],
        parse_resume("负责数据库设计。"),
        [orders_only],
    ).items[0]
    assert negated_target.verdict == "partial"
    assert "users" in negated_target.explanation

    placeholder_target = match_candidate(
        [RequirementInput(uuid4(), "设计 xxx 表主键", "数据库设计", 1)],
        parse_resume("负责数据库设计。"),
        [orders_only],
    ).items[0]
    assert placeholder_target.verdict == "partial"
    assert "占位" in placeholder_target.explanation


def test_operations_plan_rejects_negated_and_placeholder_labels_but_accepts_concrete_content():
    negated_plan = """\
目标人群：没有明确人群，也未区分核心用户、潜在用户与高价值用户。
运营动作：没有具体动作，未安排拉新、促活、召回或转化引导动作。
渠道：没有渠道安排，未确定任何触达渠道、触点或投放平台。
节奏：没有执行节奏，未规划阶段排期、执行频次或时间节点。
效果指标：没有任何指标，未设定转化率、留存率或复购率目标值。
"""
    assert len(negated_plan) >= 120
    assert all(len(line) >= 12 for line in negated_plan.splitlines())
    negated = ProjectFileSnapshot("negated.md", negated_plan)
    assert find_evidence([negated], "运营策划") == []
    negative_item = match_candidate(
        [RequirementInput(uuid4(), "运营策划目标人群与指标", "运营策划", 1)],
        parse_resume("会 SQL。"),
        [negated],
    ).items[0]
    assert negative_item.verdict == "gap"
    assert negative_item.evidence is None and negative_item.final_score == 0.0

    placeholder = ProjectFileSnapshot(
        "placeholder.md",
        OPS_PLAN.replace(
            "目标人群：注册后 7 天内未完成首单的年轻上班族用户。",
            "目标人群：待补充，后续再补充具体人群画像与核心人群。",
        ),
    )
    assert find_evidence([placeholder], "运营策划") == []

    positive = ProjectFileSnapshot("ops.md", OPS_PLAN)
    assert len(find_evidence([positive], "运营策划")) == 4
    positive_item = match_candidate(
        [RequirementInput(uuid4(), "运营策划目标人群与指标", "运营策划", 1)],
        parse_resume("负责运营策划。"),
        [positive],
    ).items[0]
    assert positive_item.verdict == "supported"
    assert positive_item.evidence is not None and positive_item.claimed


def test_resume_placeholders_and_missing_experience_are_not_claims():
    for text in (
        "数据库设计：待补充；运营策划：待定。",
        "未提供数据库设计经历，也没有运营策划经验。",
        "运营策划：占位；数据库设计：暂无。",
    ):
        assert not {
            claim.skill for claim in parse_resume(text)
        } & {"数据库设计", "运营策划"}


def test_operations_without_any_commitment_cannot_support_a_requirement():
    content = """目标人群：无目标用户定位或用户画像及重点人群分析。
运营动作：无运营动作安排或拉新促活及用户召回方案。
渠道：无投放渠道配置或社群触达和推送渠道配置。
节奏：无执行节奏安排或分阶段执行周期及每周排期。
效果指标：无效果指标设定或转化率和留存率的记录方法。
"""
    assert len(content) >= 120
    source = ProjectFileSnapshot("operations.md", content)
    assert find_evidence([source], "运营策划") == []
    outcome = match_candidate(
        [RequirementInput(uuid4(), "运营策划目标人群与指标", "运营策划", 1)],
        [],
        [source],
    ).items[0]
    assert outcome.verdict == "gap"
    assert outcome.evidence is None and outcome.final_score == 0.0
