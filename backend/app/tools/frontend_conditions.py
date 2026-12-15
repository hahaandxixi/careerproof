"""Trace a few explicit UI contracts in one component without running JavaScript."""

from __future__ import annotations

import re
from dataclasses import dataclass

from app.tools.code_analyzer import _analysis_text
from app.tools.code_units import _mask
from app.tools.condition_evidence import anchor

_NAME = r"[a-zA-Z_$][\w$]*"
_FUNCTION = re.compile(
    rf"\b(?:async\s+)?function\s+({_NAME})\s*\(([^()]*)\)\s*\{{|"
    rf"\b(?:const|let)\s+({_NAME})\s*=\s*(?:async\s*)?\(([^()]*)\)\s*=>\s*(\{{)?"
)
_DEAD = re.compile(r"\b(?:if|while)\s*\(\s*(?:false|0|null)\s*\)|\bfalse\s*&&")


@dataclass(frozen=True)
class _Function:
    name: str
    args: str
    start: int
    end: int


def _pairs(mask):
    """Use the existing source-unit mask so quotes and comments cannot supply code."""
    ends, stack = {}, []
    for i, char in enumerate(mask):
        if char in "([{":
            stack.append(i)
        elif char in ")]}":
            if not stack:
                return {}
            start = stack.pop()
            if mask[start] != {")": "(", "]": "[", "}": "{"}[char]:
                return {}
            ends[start] = i
    return {} if stack else ends


def _functions(mask, ends, start, stop):
    """Only named declarations at the current lexical level can be wired up."""
    i = start
    while i < stop:
        if i in ends:
            i = ends[i] + 1
            continue
        if match := _FUNCTION.match(mask, i, stop):
            body = match.end()
            if match[1] or match[5]:
                end = ends.get(body - 1)
                if end is None or end > stop:
                    return
            else:
                end = body
                while end < stop and mask[end] not in ";\n":
                    end = ends.get(end, end) + 1
            yield _Function(match[1] or match[3], match[2] or match[4] or "", body, end)
            i = end + 1
        else:
            i += 1


def _proof(file, skill, source, offsets, found, missing):
    lines = sorted({source.count("\n", 0, offset) + 1 for offset in offsets})
    spans = []
    actual = file.content.splitlines()
    for line in lines:
        if spans:
            first = spans[-1][0]
            if line - first < 4 and len("\n".join(actual[first - 1:line]).strip()) <= 240:
                spans[-1] = first, line
                continue
        spans.append((line, line))
    text = "源码中找到" + "、".join(found) + "。"
    if missing:
        text += "尚未确认" + "、".join(missing) + "。"
    kind = "vue_sfc" if skill == "Vue" else "react_component"
    return [
        anchor(file, skill, kind, first, last, "medium" if missing else "high", text)
        for first, last in spans
    ]


def _favorite_call(source, mask, ends, handler, bindings):
    body = mask[handler.start:handler.end]
    # No nested callbacks, conditional dispatch or code after a return.
    request = re.match(r"\s*(?:return\s*)?(?:await\s+)?(fetch|axios\.post)\s*\(", body)
    if not request:
        return None
    start = handler.start + request.end() - 1
    end = ends.get(start)
    if not end or end > handler.end:
        return None
    args = source[start + 1:end].strip()
    url = re.match(r"""(["'\x60])([^"'\x60]+)\1(?:\s*\+\s*([\w$.]+))?\s*(?:,|$)""", args)
    if not url or not re.search(
        r"/(?:favou?rites?|bookmarks?|collections?|wishlist|stars?)(?:[/?.#]|$)", url[2], re.I
    ):
        return None
    options = args[url.end():].strip()
    if request[1] == "fetch":
        if not re.fullmatch(r"\{[\s\S]*}", options):
            return None
        opts = _mask(options, "javascript")
        method = list(re.finditer(r"\bmethod\s*:", opts))
        if len(method) != 1 or "..." in opts:
            return None
        pairs = _pairs(opts)
        if not pairs or any(a and a < method[0].start() < b for a, b in pairs.items()):
            return None
        if not re.match(
            r"""\s*["']POST["']\s*[,}]""", options[method[0].end():], re.I
        ):
            return None
    refs = [url[3]] if url[3] else []
    if url[1] == "\x60":
        refs += re.findall(r"\$\{\s*([\w$.]+)\s*}", url[2])
    body_mask = _mask(options, "javascript")
    refs += re.findall(r"(?:\bid|product_?id|item_?id)\s*:\s*([\w$.]+)", body_mask, re.I)
    if not any(ref in bindings for ref in refs):
        return None
    return start


def _vue(file, source, title):
    template = re.search(r"<template\b[^>]*>([\s\S]*?)</template\s*>", source)
    if not template:
        return []
    click = re.search(
        r"""<button\b(?P<attrs>[^>]*?(?:@click|v-on:click)(?:\.\w+)*\s*=\s*"""
        r"""(?P<q>["'])(?P<expr>[^"']+)(?P=q)[^>]*)>""",
        template[1],
    )
    if not click:
        return []
    button = template.start(1) + click.start()
    missing = ["点击后为对应商品发起收藏 POST 请求"]
    partial = _proof(file, "Vue", source, [button], ["按钮点击绑定"], missing)
    binding = re.fullmatch(rf"\s*({_NAME})(?:\(\s*([\w$.]*)\s*\))?\s*", click["expr"])
    script = re.search(r"<script\b[^>]*\bsetup\b[^>]*>([\s\S]*?)</script\s*>", source)
    inactive = re.search(r"\bdisabled\b|v-if\s*=\s*['\"]false", click["attrs"])
    if not binding or not script or inactive:
        return partial
    start, stop = script.span(1)
    mask = " " * start + _mask(script[1], "javascript")
    ends = _pairs(mask)
    if not ends or re.search(r"\b(?:const|let|var|function)\s+fetch\b", mask):
        return partial
    props = re.search(rf"\bconst\s+({_NAME})\s*=\s*defineProps\s*\(\s*\{{([^}}]+)}}", mask)
    if not props:
        return partial
    ids = re.findall(r"\b(id|product_?id|item_?id)\s*:", props[2], re.I)
    bindings = {f"{props[1]}.{key}" for key in ids}
    handlers = [h for h in _functions(mask, ends, start, stop) if h.name == binding[1]]
    if len(handlers) != 1:
        return partial
    handler = handlers[0]
    if props[1] in [arg.strip() for arg in handler.args.split(",")]:
        return partial
    if binding[2] in bindings | set(ids) and re.fullmatch(_NAME, handler.args.strip()):
        bindings.add(handler.args.strip())
    if not (call := _favorite_call(source, mask, ends, handler, bindings)):
        return partial
    extra = ["收藏后的反馈或异常处理"] if re.search("失败|提示|取消|重试|刷新|防重", title) else []
    return _proof(
        file, "Vue", source, [button, props.start(), call],
        ["按钮点击绑定", "商品编号", "收藏 POST 请求"], extra,
    )


def _react(file, source, title):
    mask = _mask(source, "javascript")
    ends = _pairs(mask)
    if not ends or re.search(r"\b(?:const|let|var|function)\s+fetch\b", mask):
        return []
    best = []
    for component in _functions(mask, ends, 0, len(mask)):
        if not component.name[0].isupper():
            continue
        body = mask[component.start:component.end]
        states = dict(re.findall(
            rf"\[\s*({_NAME})\s*,\s*({_NAME})\s*]\s*=\s*(?:React\.)?useState(?:<[^>]+>)?\(",
            body,
        ))
        functions = list(_functions(mask, ends, component.start, component.end))
        for loader in functions:
            code = mask[loader.start:loader.end]
            fetch = re.search(rf"\b(?:const|let)\s+({_NAME})\s*=\s*await\s+fetch\s*\(", code)
            if not fetch or _DEAD.search(code) or re.search(
                r"\b(?:return|throw|function)\b|=>", code[:fetch.start()]
            ):
                continue
            start = loader.start + fetch.end()
            path = re.match(r"""\s*(['"\x60])([^'"\x60]+)\1\s*\)""", source[start:])
            if not path:
                continue
            if re.search("商品|产品", title) and not re.search(
                r"/(?:products?|items?|goods)(?:[/?]|$)", path[2], re.I
            ):
                continue
            reply = re.escape(fetch[1])
            data = re.search(rf"({_NAME})\s*\(\s*await\s+{reply}\.json\(\s*\)\s*\)", code)
            handler = re.search(r"\bcatch\s*(?:\([^)]*\))?\s*\{", code)
            if not data or not handler or not fetch.end() < data.start() < handler.start():
                continue
            tried = re.search(r"\btry\s*\{", code[:fetch.start()])
            if not tried:
                continue
            end = ends.get(loader.start + tried.end() - 1)
            if not end or not loader.start + data.start() < end < loader.start + handler.start():
                continue
            items = next((s for s, setter in states.items() if setter == data[1]), None)
            if not items:
                continue
            items = re.escape(items)
            fail_start = loader.start + handler.end()
            failed = mask[fail_start:ends[fail_start - 1]]
            errors = [
                re.escape(s) for s, setter in states.items()
                if re.match(rf"\s*{re.escape(setter)}\s*\(\s*true\s*\)", failed)
                and re.search(rf"\b{re.escape(setter)}\s*\(\s*false\s*\)", code[:handler.start()])
            ]
            name = re.escape(loader.name)
            view = mask[loader.end + 1:component.end]
            # A sibling function's view and click binding cannot belong to this component.
            if any(f.start > loader.end for f in functions):
                continue
            effect = re.search(
                rf"\buseEffect\s*\(\s*\(\s*\)\s*=>\s*(?:\{{\s*)?{name}\s*\(\s*\)"
                r"\s*;?\s*}?\s*,\s*\[\s*]\s*\)", view,
            )
            retry = next((
                m for e in errors if (m := re.search(
                    rf"\bif\s*\(\s*{e}\s*\)\s*(?:\{{\s*)?return\s*\(?\s*<button\b"
                    rf"(?![^>]*\bdisabled\b)[^>]*?\bonClick\s*=\s*\{{\s*"
                    rf"(?:{name}|\(\)\s*=>\s*{name}\(\s*\))\s*}}",
                    view,
                ))
            ), None)
            empty = re.search(
                rf"\bif\s*\(\s*(?:!\s*{items}\.length|{items}\.length\s*===?\s*0)"
                r"\s*\)\s*(?:\{\s*)?return\s*\(?\s*<\w+\b", view,
            )
            mapped = re.search(
                rf"\breturn\s*\(?\s*(?:<\w+[^>]*>\s*\{{\s*)?{items}\.map\s*\(", view,
            )
            initial = bool(
                effect and not _DEAD.search(view)
                and not re.search(r"\breturn\b", view[:effect.start()])
                and not re.search(r"\breturn\b", mask[component.start:loader.start])
            )
            facts = {
                "商品列表请求" if "商品" in title else "列表请求": True,
                "首次加载": initial,
                "渲染请求结果": mapped,
                "空列表展示": empty and mapped and empty.start() < mapped.start(),
                "请求失败后重试同一加载函数": retry and mapped and retry.start() < mapped.start()
                and re.search(
                    rf"\bif\s*\(\s*!\s*{reply}\.ok\s*\)\s*\{{?\s*throw\b", code,
                ),
            }
            if re.search("分页|筛选|排序|搜索|缓存|自动重试", title):
                facts["额外的列表处理要求"] = False
            offsets = [start] + [
                loader.end + 1 + m.start() for m in (effect, retry, empty, mapped) if m
            ]
            missing = [k for k, v in facts.items() if not v]
            found = [k for k, v in facts.items() if v]
            proof = _proof(file, "React", source, offsets, found, missing)
            if not missing:
                return proof
            if len(proof) > len(best):
                best = proof
    return best


def assess_frontend(skill, title, files):
    if skill == "Vue":
        if not ("收藏" in title and re.search("按钮|点击|接口", title)):
            return None
        check, extensions = _vue, (".vue",)
    else:
        if not all(re.search(p, title) for p in ("加载|获取列表", "重试", "空状态|空列表|无数据")):
            return None
        check, extensions = _react, (".jsx", ".tsx")
    best = []
    for file in files:
        if not file.path.lower().endswith(extensions):
            continue
        evidence = check(file, _analysis_text(file), title)
        if evidence and evidence[0].strength == "high":
            return evidence
        if len(evidence) > len(best):
            best = evidence
    return best
