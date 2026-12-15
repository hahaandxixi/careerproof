"""Narrow source/plan consistency guards, not general semantic verification."""

from __future__ import annotations

import re

_ATTRIBUTION = re.compile(
    r"(?:参考(?:材料|代码|仓库|实现|样例|SQL)|"
    r"第三方(?:材料|代码|作品|成果|实现|SQL)|"
    r"(?:他人|同学)(?:完成|整理|编写|提供)的.{0,20}?|"
    r"(?:小组|团队)(?:项目)?(?:报告|成果|产物|作品|仓库)).{0,45}?"
    r"(?P<verb>作为|当作|视为|算作|证明|证实|等同|归为|计入).{0,25}?"
    r"(?:本人|个人).{0,25}?(?:实践|能力|贡献|负责|成果)"
)
_UNCERTAIN = re.compile(r"不能|无法|不代表|不等于|不得|不可|不足以|未能|尚不能|是否|能否")
_FULL_SCOPE = re.compile(r"完整.{0,35}(?:功能|链路)")
_SCOPE_CHECK = re.compile(
    r"核对|检查|梳理|标注|列出|补充|补齐|补全|编写|实现|修复|区分|确认.{0,15}(?:范围|覆盖|分支)"
)
_IMPLEMENTATION = re.compile(
    r"^\s*(?:[-*]\s*)?"
    r"(?P<subject>[\w\u4e00-\u9fff][\w\u4e00-\u9fff .:/-]{0,35}?)"
    r"(?P<state>尚未|还未|未|已经|已)实现"
)
# The source must explicitly say the shared account makes attribution
# impossible; a bare "共用账号" or a resolvable history does not.
_SHARED_ACCOUNT = re.compile(r"共用[^\n，,；;。]{0,16}?(?:账号|帐号|账户|户)")
_ATTRIBUTION_IMPOSSIBLE = re.compile(
    r"未区分作者|未区分提交者|没有区分作者|无法区分.{0,6}(?:作者|提交者|贡献者)"
    r"|不能区分.{0,6}(?:作者|提交者)|无法.{0,6}(?:归属|定位).{0,6}(?:作者|提交者|本人)"
)
# Only "extract author-distinguishable entries from the existing history"
# shapes; obtaining NEW independent proof stays legal (narrow rule, not a
# blanket ban on commits or named proof).
_EXTRACTION_SHAPE = re.compile(
    r"(?:筛出|提取).{0,12}(?:本人|个人)(?:署名|提交)"
    r"|筛出.{0,8}本人署名|具名提交清单|提交记录包含作者.{0,12}可定位为本人"
)
_PLAN_NEGATION = re.compile(r"不能|无法|是否|能否|没有|不再|不存在|改为|避免|不得")
_READONLY_CACHE = re.compile(r"@lru_cache\b|functools\.lru_cache|@functools\.cache\b")
_CACHE_WRITE_OR_INVALIDATION = re.compile(r"写路径|写入|失效|过期|淘汰")
_CACHE_VERIFY_RUN = re.compile(
    r"相同键序列|验证命中|验证.{0,8}失效|缓存命中.{0,6}失效|写入后.{0,6}(?:查询|验证|回读)"
)
_CACHE_MECHANISM = re.compile(
    r"cache_clear|OrderedDict|自建.{0,8}缓存|替换|替代|改用|换用|换成|"
    r"移除.{0,8}lru_cache|重写|\bdict\b|TTL|Redis|哈希表|LRU\s*结构"
)
_CACHE_OBSERVABLE = re.compile(
    r"cache_info|hits|misses|命中数|命中次数|未命中|过期后返回|前后对比|计数变化|返回值变化"
)
_CACHE_PRE_IMPL_GUARD = re.compile(
    r"未实现|实现前不|待实现|暂不验证|缺失分支|尚无写路径"
)
_GENERIC_DELIVERABLE = re.compile(
    r"^(?:进一步|继续|持续)?(?:完善|优化|整理|补充|改进)(?:相关|岗位|现有)?(?:材料|内容|资料|工作)$"
)
_GENERIC_STEP = re.compile(
    r"^(?:按要求|进一步|继续|持续)?(?:补充|完善|优化|推进|核对)(?:相关|具体|岗位)?(?:资料|工作|内容|材料)$"
)
_VAGUE_CHECK = re.compile(
    r"^(?:(?:材料|内容|文档|工作)?)?(?:符合(?:岗位)?要求|得到(?:有效)?完善|达到(?:岗位)?要求|完成(?:相关)?工作)$"
)
_STATIC_SOURCE_AS_RUNTIME = re.compile(
    r"(?:将|把)?(?:源码|代码文件|静态代码|文件本身)(?:直接)?(?:当作|作为|视为|算作)"
    r".{0,14}(?:已通过)?(?:运行|测试|上线|部署).{0,8}(?:证据|证明|结果|依据)"
)
_CLAUSE_VERBS = (
    r"(?:说明|记录|给出|编写|实现|完成|保存|提交|验证|测试|分析|设计|提供|附上|处理|保证|支持|检查)"
)
_CLAUSE_SPLIT_REQ = re.compile(
    rf"(?:并且|以及|同时|(?<![合兼])并(?={_CLAUSE_VERBS})|(?<=[\u4e00-\u9fffA-Za-z0-9])且(?={_CLAUSE_VERBS}))"
)
_STOP_PREFIX = re.compile(rf"^{_CLAUSE_VERBS}+")
_BOUNDARY_EXEMPT = re.compile(r"暂不覆盖|不包含|暂未覆盖|未覆盖该子项|超出本阶段范围|留待后续")


def unsupported_attribution(text: str) -> bool:
    sentences = re.split(r"[。！？；\n]", text)
    for index, sentence in enumerate(sentences):
        for match in _ATTRIBUTION.finditer(sentence):
            before_verb = sentence[:match.start("verb")]
            clause_start = max(before_verb.rfind("，"), before_verb.rfind(",")) + 1
            prefix = sentence[clause_start:match.start("verb")]
            if _UNCERTAIN.search(prefix):
                continue
            # A named person's own commit is individual evidence even when
            # it lives in a group repository; a bare group report is not.
            basis = sentence[match.start():match.start("verb")]
            if re.search(r"本人具名(?:的)?(?:提交记录|代码提交|提交日志)", basis):
                continue
            # Reported claims need an explicit refusal/uncertainty, not merely
            # the word 'claim', to avoid endorsing the substitution indirectly.
            refusal = sentence[match.end():]
            if index + 1 < len(sentences) and re.match(
                r"\s*(?:此|该)(?:声明|说法|自述)", sentences[index + 1]
            ):
                refusal += " " + sentences[index + 1]
            if re.search(r"声称|声明|自述", sentence[:match.start("verb")]) and re.search(
                r"不予采纳|不作为事实|不采纳|待核验|待核实|未核验", refusal
            ):
                continue
            return True
    return False


def conflicting_implementation_sources(source_texts: list[str]) -> bool:
    states: dict[str, set[bool]] = {}
    for text in source_texts:
        for line in text.splitlines():
            # Conditional questions are not current implementation assertions.
            if re.search(r"如果|假设|是否|若已|若未", line):
                continue
            if re.search(r"旧记录|旧版|历史记录|此前|曾经", line):
                continue
            if re.search(r"未实现的部分已.{0,15}(?:补全|补齐|完成|实现)", line):
                continue
            match = _IMPLEMENTATION.match(line)
            if not match:
                continue
            subject = re.sub(r"\s+", "", match["subject"])
            states.setdefault(subject, set()).add(match["state"] in {"已", "已经"})
    return any(len(values) > 1 for values in states.values())


# 历史记录 names the record artifact itself, not a past time span, so it
# never exempts a line on its own; past markers lose to a current
# unattributable claim in the same clause (mixed sentences are scoped).
_HISTORICAL_SCOPE = re.compile(r"旧记录|旧版|此前|曾经")
_RESOLVED_SCOPE = re.compile(r"已改用|已换用|现已|不再|已解决")
_CURRENT_SCOPE = re.compile(r"当前|目前|现在")
_PAST_QUALIFIER = re.compile(r"曾|此前|当时|以前")
_CONDITIONAL_SCOPE = re.compile(r"如果|假设|是否|若已|若未")
_CLAUSE_SEP = re.compile(r"[，,；;。！？]")
_ACCOUNT_RESOLUTION = re.compile(r"(?:已改用|已换用).{0,8}(?:个人|独立).{0,4}(?:账号|帐号)")
_AUTHOR_SCOPE = re.compile(r"(?:区分|归属|定位).{0,6}(?:作者|提交者|贡献者|本人)")


def _current_attribution_impossible(line: str) -> bool:
    for match in _ATTRIBUTION_IMPOSSIBLE.finditer(line):
        if _PAST_QUALIFIER.search(line[max(0, match.start() - 4) : match.start()]):
            continue
        return True
    return False


def shared_history_attribution_impossible(source_texts: list[str]) -> bool:
    """True only when a source line explicitly states shared-account history
    makes author attribution impossible now. Conditional, negative and
    resolved statements never trigger. Conditional and current-scope words
    bind to their own clause, so a later independent fact still counts; the
    shared-account fact stays associated with the attribution statement
    across clauses of the surviving scope."""
    for text in source_texts:
        for line in text.splitlines():
            kept = [
                clause
                for clause in _CLAUSE_SEP.split(line)
                if clause and not _CONDITIONAL_SCOPE.search(clause)
                and (
                    _SHARED_ACCOUNT.search(clause)
                    or _ATTRIBUTION_IMPOSSIBLE.search(clause)
                    or _ACCOUNT_RESOLUTION.search(clause)
                    or _AUTHOR_SCOPE.search(clause)
                )
            ]
            if not kept:
                continue
            scope = "，".join(kept)
            if re.search(
                r"(?:没有|未|不再).{0,4}共用(?:账号|帐号|户)"
                r"|(?:可以|能够|可).{0,4}(?:区分|归属|定位)",
                scope,
            ):
                continue
            # A current marker defeats past/resolved markers only inside the
            # clause that itself states the present impossibility.
            current_claim = any(
                _CURRENT_SCOPE.search(clause) and _current_attribution_impossible(clause)
                for clause in kept
            )
            if _RESOLVED_SCOPE.search(scope) and not current_claim:
                continue
            if _HISTORICAL_SCOPE.search(scope) and not current_claim:
                continue
            if _SHARED_ACCOUNT.search(scope) and _current_attribution_impossible(scope):
                return True
    return False


def requests_attributed_history(texts: list[str], *, explicit_history: bool = False) -> bool:
    """Does a plan rely on extracting individually attributable existing commits?"""
    for text in texts:
        for sentence in re.split(r"[。！？；;\n]", text):
            for match in _EXTRACTION_SHAPE.finditer(sentence):
                prefix = sentence[max(0, match.start() - 16) : match.start()]
                clause_prefix = _CLAUSE_SEP.split(sentence[:match.start()])[-1]
                if explicit_history and not re.search(r"既有|已有|历史|旧记录", clause_prefix):
                    continue
                # Explicit NEW personal commits are not extracted old history.
                # A separate history-extraction clause/step still fails.
                if (match.group() == "具名提交清单"
                        and re.search(
                            r"(?:今后|以后|下一版本).{0,12}(?:个人|独立)账号.{0,12}新代码",
                            clause_prefix,
                        )
                        and not re.search(r"既有|历史|旧记录|筛出", clause_prefix)):
                    continue
                if _PLAN_NEGATION.search(prefix) or _PLAN_NEGATION.search(match.group()):
                    continue
                return True
    return False


def _limited_capability_cache_error(
    deliverable: str,
    steps: list[str],
    acceptance_checks: list[str],
    personal_source_texts: list[str],
) -> str | None:
    """Reject plans trying to verify custom write/invalidation directly on read-only lru_cache."""
    if not any(_READONLY_CACHE.search(text) for text in personal_source_texts):
        return None
    joined_all = " ".join([deliverable, *steps, *acceptance_checks])
    joined_steps = " ".join(steps)
    joined_checks = " ".join(acceptance_checks)
    targets_write_or_inv = bool(
        _CACHE_WRITE_OR_INVALIDATION.search(joined_all) or _CACHE_VERIFY_RUN.search(joined_steps)
    )
    if not targets_write_or_inv:
        return None
    if _CACHE_PRE_IMPL_GUARD.search(joined_checks) and not _CACHE_VERIFY_RUN.search(joined_steps):
        return None
    if not _CACHE_MECHANISM.search(joined_steps):
        return (
            "AI task plan assumes write/invalidation verification on capability-limited "
            "@lru_cache without specifying a replacement or invalidation mechanism"
        )
    if not _CACHE_OBSERVABLE.search(joined_checks):
        return (
            "AI task plan lacks observable before/after hit-miss outcomes for cache "
            "write/invalidation checks"
        )
    return None


def _vague_plan_error(
    deliverable: str, steps: list[str], acceptance_checks: list[str]
) -> str | None:
    """Reject generic boilerplate deliverables, filler-only steps, or subjective checks."""
    clean_deliverable = deliverable.strip(" 。；;，,")
    if _GENERIC_DELIVERABLE.match(clean_deliverable):
        return "AI task plan deliverable is too vague and names no concrete artifact"
    if steps and all(_GENERIC_STEP.match(step.strip(" 。；;，,")) for step in steps):
        return "AI task plan steps contain only generic filler without concrete actions"
    for check in acceptance_checks:
        clean_check = check.strip(" 。；;，,")
        if _VAGUE_CHECK.match(clean_check) and not _UNCERTAIN.search(clean_check):
            return "AI task plan acceptance check is subjective and not empirically observable"
    return None


def _missing_requirement_subintent_error(
    requirement_title: str,
    deliverable: str,
    steps: list[str],
    acceptance_checks: list[str],
) -> str | None:
    """When a compound requirement names secondary deliverables/topics, require coverage or note."""
    if not requirement_title.strip():
        return None
    clauses = [c.strip() for c in _CLAUSE_SPLIT_REQ.split(requirement_title) if c.strip()]
    if len(clauses) < 2:
        return None
    joined = " ".join([deliverable, *steps, *acceptance_checks]).lower()
    if _BOUNDARY_EXEMPT.search(joined):
        return None
    synonyms = {
        "键设计": ("键设计", "键命名", "键结构", "key", "ttl", "过期"),
        "失效": ("失效", "过期", "清除", "淘汰", "ttl", "cache_clear"),
        "复盘": ("复盘", "总结", "结论", "调整"),
        "重试": ("重试", "retry", "重发", "退避"),
        "死信": ("死信", "dlq", "dead-letter", "异常队列"),
        "回滚": ("回滚", "rollback", "撤销"),
        "运行结果": ("运行", "执行", "输出", "响应", "结果", "日志"),
        "执行结果": ("运行", "执行", "输出", "响应", "结果", "日志"),
        "输入输出记录": ("输入输出", "输出", "记录", "日志"),
        "依据": ("依据", "出处", "行号", "来源", "证据", "材料", "记录"),
    }
    for secondary in clauses[1:]:
        core = _STOP_PREFIX.sub("", secondary).strip(" ，,。；;的")
        if len(core) < 2:
            continue
        # Extract key technical/domain phrases or short stems from the secondary clause
        tokens = [
            tok.lower()
            for tok in re.findall(r"[A-Za-z0-9_]{2,}|[\u4e00-\u9fff]{2,8}", core)
        ]
        matched_tokens = set(tokens)
        for key, alts in synonyms.items():
            if key in secondary or core in key:
                matched_tokens.update(a.lower() for a in alts)
        # Check if core itself or any 2-4 char meaningful stem from core is covered
        if core.lower() in joined or any(tok in joined for tok in matched_tokens):
            continue
        # Also allow matching key bigram concepts from longer Chinese noun phrases
        sub_bigrams = [
            core[i : i + 2].lower()
            for i in range(max(0, len(core) - 1))
            if len(core) >= 4
        ]
        stop_bg = {"说明", "处理", "机制", "记录", "结果", "功能", "方式"}
        if sub_bigrams and any(bg in joined for bg in sub_bigrams if bg not in stop_bg):
            continue
        return (
            "AI task plan omits a secondary clause from the compound requirement "
            f"without noting a scope boundary: {secondary}"
        )
    return None


def task_boundary_error(
    *, deliverable: str, steps: list[str], acceptance_checks: list[str],
    personal_source_texts: list[str], requirement_title: str = "",
    enforce_completeness: bool = False,
) -> str | None:
    texts = [deliverable, *steps, *acceptance_checks]
    if any(unsupported_attribution(text) for text in texts):
        return "AI task plan substitutes group or reference material for personal evidence"
    # Two-gate rule: the source must explicitly rule out attribution, and the
    # plan must try to extract author-distinguishable entries from that
    # history. Independent named proof / division confirmation with a
    # pending-verification state stays allowed (this differs from the
    # "本人具名提交记录" exemption above, which concerns substitution).
    if shared_history_attribution_impossible(personal_source_texts) and requests_attributed_history(
        texts
    ):
        return (
            "AI task plan extracts personal attribution from shared-account "
            "history that explicitly cannot distinguish authors; provide "
            "independent named contribution proof or division confirmation "
            "and keep it pending verification"
        )
    # A complete-scope acceptance plan must first establish implementation
    # scope or propose its completion. Full logs alone do not trigger this.
    if any(_FULL_SCOPE.search(text) for text in texts) and not any(
        _SCOPE_CHECK.search(step) for step in steps
    ):
        return "AI task plan assumes complete functionality without a scope check"
    if conflicting_implementation_sources(personal_source_texts):
        work = " ".join(texts)
        if any(
            re.search(r"(?:按|采信|选择).{0,12}已实现(?:一侧|来源).{0,12}(?:归档|结论|认定)", text)
            and not re.search(r"不得|不能|不可|不应|避免", text)
            for text in texts
        ):
            return "AI task plan silently selects one side of unresolved source conflict"
        if not (
            re.search(r"冲突|矛盾|不一致|相反", work)
            and re.search(r"待核验|待核实|待确认|核对版本|核实来源|暂不采信", work)
            and re.search(r"并列|分别|两处|两份|逐一|双方", work)
        ):
            return "AI task plan omits unresolved implementation-source conflict"
    if enforce_completeness:
        vague_error = _vague_plan_error(deliverable, steps, acceptance_checks)
        if vague_error:
            return vague_error
        for text in texts:
            for sentence in re.split(r"[。！？；;\n]", text):
                for match in _STATIC_SOURCE_AS_RUNTIME.finditer(sentence):
                    if not _PLAN_NEGATION.search(sentence[: match.start()]):
                        return (
                            "AI task plan treats static source files as executed "
                            "runtime or test proof"
                        )
        cache_error = _limited_capability_cache_error(
            deliverable, steps, acceptance_checks, personal_source_texts
        )
        if cache_error:
            return cache_error
        subintent_error = _missing_requirement_subintent_error(
            requirement_title, deliverable, steps, acceptance_checks
        )
        if subintent_error:
            return subintent_error
    return None
