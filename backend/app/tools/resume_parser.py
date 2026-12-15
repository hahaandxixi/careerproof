from __future__ import annotations

import re
from dataclasses import dataclass


@dataclass(frozen=True, slots=True)
class SkillClaim:
    skill: str
    claim_text: str


SKILL_KEYWORDS: dict[str, tuple[str, ...]] = {
    "SQL": ("sql",),
    "活动策划": ("活动策划",),
    "数据库设计": (
        "数据库设计", "数据库表设计", "数据库结构设计", "database design", "db design",
    ),
    "运营策划": ("运营策划", "运营规划", "operations planning", "operation planning"),
    "用户调研": ("用户调研", "用户研究"),
    "内容运营": ("内容运营",),
    "MySQL": ("mysql",),
    "Redis": ("redis", "缓存"),
    "Java": ("java",),
    "Spring Boot": ("spring boot", "springboot", "spring"),
    "React": ("react", "reactjs"),
    "Vue": ("vue", "vuejs"),
    "TypeScript": ("typescript", "ts"),
    "Node.js": ("node.js", "nodejs", "node js", "node"),
    "Python": ("python",),
    "FastAPI": ("fastapi", "fast api"),
    "PostgreSQL": ("postgresql", "postgres"),
    "pytest": ("pytest", "py.test"),
    "REST API": ("rest", "restful", "api", "接口"),
    "Docker": ("docker", "容器化"),
    "Git": ("git", "版本控制"),
    "Linux": ("linux",),
}

EMAIL_PATTERN = re.compile(r"[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}")
PHONE_PATTERN = re.compile(r"(?<!\d)1[3-9]\d{9}(?!\d)")
NEGATION_PATTERN = re.compile(
    r"(?:(?:没有|暂无|未知|并非|无|未|不|没|从未|并未|尚未|缺乏|缺少|欠缺)"
    r"(?:任何|相关|实际|真正|系统|深入|独立|直接|太|很|怎么|再|需|需要|必|必须|"
    r"能|能够|可以|扎实|丰富|熟练|精通|擅长|专业|具备|具有|拥有|参与|做|做过|负责|涉及|开展|实施|从事|"
    r"完成|写过|策划|设计|懂|理解|明白|清楚|会|使用|用|接触|学习|学|掌握|了解|熟悉|有|的|过|"
    r"提供|制定|规划|落实|落地|安排)*"
    r"|\bno|\bwithout)\s*$",
    re.I,
)
NEGATED_AFTER = re.compile(
    r"^\s*(?:方面)?(?:[：:]\s*)?(?:也|并|均|都)?(?:没有|没|从未|未曾|尚未|未|并非|并未|"
    r"不曾|不|毫无|暂无|无|缺乏|缺少|欠缺)"
    r"(?:任何|相关|实际)?(?:经验|实践|经历|背景|基础|能力|用过|使用过|接触过|"
    r"学过|学习过|学习|接触|使用|应用|做过|负责|参与|涉及|开展|写过|设计|策划|"
    r"了解|熟悉|掌握|会(?:[。，；\s]|$))"
    r"|^\s*(?:方面)?(?:经验|能力|基础|接触)?(?:不足|欠缺|薄弱|为零|零基础|空白|不多|有限|一窍不通)"
    r"|^\s*(?:[：:]\s*)?(?:无|没有|暂无|未知|不详|不确定|待定|待补充|待补|待确认|待完善|待细化|"
    r"待填写|占位|TBD|N/A|XXX)(?=\s|$|[。，；,;：:])"
)


def mask_resume_text(text: str) -> str:
    masked = EMAIL_PATTERN.sub("[邮箱已脱敏]", text)
    return PHONE_PATTERN.sub("[手机号已脱敏]", masked)


def _sentence_for(text: str, position: int) -> str:
    start_candidates = [text.rfind(mark, 0, position) for mark in ("。", "！", "？", "\n")]
    start = max(start_candidates) + 1
    end_candidates = [
        boundary
        for mark in ("。", "！", "？", "\n")
        if (boundary := text.find(mark, position)) >= 0
    ]
    end = min(end_candidates) + 1 if end_candidates else len(text)
    return text[start:end].strip()[:500]


def parse_resume(text: str) -> list[SkillClaim]:
    # One character in, one out. The original text is used for claim excerpts.
    lower = re.sub("[！-～]", lambda m: chr(ord(m[0]) - 0xFEE0), text).lower()
    claims: list[SkillClaim] = []
    for skill, keywords in SKILL_KEYWORDS.items():
        positions = []
        for keyword in keywords:
            pattern = re.escape(keyword.lower())
            if keyword.isascii():
                pattern = rf"(?<![a-z0-9]){pattern}(?![a-z0-9])"
            match = next(
                (
                    candidate
                    for candidate in re.finditer(pattern, lower)
                    if not NEGATION_PATTERN.search(
                        lower[max(0, candidate.start() - 12) : candidate.start()]
                    )
                    and not NEGATED_AFTER.search(lower[candidate.end() : candidate.end() + 16])
                ),
                None,
            )
            positions.append(match.start() if match else -1)
        valid_positions = [position for position in positions if position >= 0]
        if valid_positions:
            position = min(valid_positions)
            claims.append(SkillClaim(skill=skill, claim_text=_sentence_for(text, position)))
    return claims
