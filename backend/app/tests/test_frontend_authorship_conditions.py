"""Static UI evidence, self-report and cited third-party material stay distinct."""

import hashlib
from uuid import UUID

import pytest

from app.tools.matcher import ProjectFileSnapshot, RequirementInput, match_candidate

TASKS = {
    "Git": ("通过变更说明交代本人修改范围与接口联调过程。", "changes.md"),
    "Vue": ("使用 Vue 实现商品收藏按钮，点击后调用收藏接口。", "Card.vue"),
    "React": ("使用 React 加载商品列表，显示空状态，支持失败重试。", "Catalog.jsx"),
}


def inspect(skill, source, *, title=None, reference=False):
    default, path = TASKS[skill]
    files = [ProjectFileSnapshot(path, source)]
    item = match_candidate(
        [RequirementInput(UUID(int=1), title or default, skill, 1)],
        [],
        [] if reference else files,
        reference_files=files if reference else [],
    ).items[0]
    if item.evidence:
        for e in item.evidence_list:
            if e.evidence_type not in {"vue_sfc", "react_component", "change_note"}:
                continue
            lines = source.splitlines()[e.line_start - 1:e.line_end]
            assert e.snippet == "\n".join(lines).strip()[:240]
            assert e.content_hash == hashlib.sha256(source.encode()).hexdigest()
    return item


NOTE = "本人修改了导航页分页功能。与后端联调核对返回页码成功。"


def test_self_report_is_not_proof_of_authorship():
    item = inspect("Git", "标题\n\n" + NOTE)
    assert item.verdict == "supported"
    assert "自述" in item.explanation and "仍需核实" in item.explanation
    assert item.evidence.line_start == 3
    title = TASKS["Git"][0] + "证明本人贡献。"
    assert inspect("Git", NOTE, title=title).verdict == "partial"
    assert inspect("Git", NOTE.replace("后端", "同事")).verdict == "supported"
    assert inspect("Git", NOTE.replace("与后端联调", "计划与后端联调")).verdict == "partial"


@pytest.mark.parametrize(
    "other",
    [
        "以下为其他成员的原文，与我无关。\n“" + NOTE + "”",
        "同事写道：\n" + NOTE,
        NOTE.replace("本人", "同事"),
        NOTE.replace("本人", "我们"),
        "“" + NOTE + "”",
        "「" + NOTE + "」",
        "> " + NOTE,
        "\x60\x60\x60text\n" + NOTE + "\n\x60\x60\x60",
        "<!-- " + NOTE + " -->",
        NOTE.replace("本人", "本人尚未"),
    ],
)
def test_no_credit_for_other_people_or_plans(other):
    item = inspect("Git", other)
    assert item.verdict == "gap" and item.evidence is None and item.rule_base_score == 0


SFC = """<template><button @click="record">收藏</button></template>
<script setup>
const entry = defineProps({productId: Number})
function record(){return fetch('/favorites/' + entry.productId, {method: 'POST'})}
</script>"""


def test_callable_post_and_product_identifier_are_bound_to_click():
    assert inspect("Vue", SFC).verdict == "supported"
    changed = SFC.replace("function record(){return", "const record = async () => {await")
    changed = changed.replace("@click", "v-on:click.prevent").replace("record\"", "record()\"")
    assert inspect("Vue", changed).verdict == "supported"
    literal = SFC.replace(
        "'/favorites/' + entry.productId", "\x60/api/bookmarks/\x24{entry.productId}\x60"
    )
    assert inspect("Vue", literal).verdict == "supported"
    generic = inspect("Vue", SFC, title="具备 Vue 组件开发实践")
    assert generic.verdict == "supported"


@pytest.mark.parametrize(
    ("before", "after"),
    [
        ('@click="record"', '@click="star=true"'),
        ("function record", "function unused"),
        ("function record", "// function record"),
        ("return fetch", "return; fetch"),
        ("return fetch", "if (false) fetch"),
        ("return fetch", "const helper = () => fetch"),
        ("entry.productId", "42"),
        ("entry.productId", "different.productId"),
        ("'POST'", "'DELETE'"),
        ("method: 'POST'", "headers: {method: 'POST'}"),
        ("method: 'POST'", "method: 'POST', method: 'GET'"),
        ("/favorites/", "/audit/"),
        ("@click", "disabled @click"),
        ("<button", "<!-- <button"),
    ],
)
def test_decoy_handlers_and_disconnected_requests(before, after):
    changed = SFC.replace(before, after)
    if "<!--" in changed:
        changed = changed.replace("</button>", "</button> -->")
    assert inspect("Vue", changed).verdict != "supported"


CATALOG = """import {useEffect, useState} from "react"
export function Catalog(){
 const [rows, assign]=useState(null), [failed, report]=useState(false)
 async function refresh(){
   report(false)
   try {
     const response=await fetch('/api/products')
     if (!response.ok) throw Error()
     assign(await response.json())
   } catch {report(true)}
 }
 useEffect(()=>{refresh()},[])
 if(failed) return <button onClick={refresh}>再试一次</button>
 if(!rows) return <p>加载中</p>
 if(!rows.length) return <p>暂无数据</p>
 return rows.map(row=><p key={row.id}>{row.name}</p>)
}"""


def test_loading_and_retry_use_the_same_loader_and_display_the_result():
    assert inspect("React", CATALOG).verdict == "supported"
    callback = CATALOG.replace("onClick={refresh}", "onClick={() => refresh()}")
    callback = callback.replace("!rows.length", "rows.length === 0")
    assert inspect("React", callback).verdict == "supported"
    assert inspect("React", "export function List(){return <p>暂无商品</p>}").verdict == "gap"


@pytest.mark.parametrize(
    ("before", "after"),
    [
        ("onClick={refresh}", "onClick={refresh()}"),
        ("onClick={refresh}", "onClick={reset}"),
        ("onClick={refresh}", "disabled onClick={refresh}"),
        ("if(failed)", "if(otherError)"),
        ("if(failed)", "// if(failed)"),
        ("report(true)", "report(false)"),
        ("if (!response.ok)", "if (response.ok)"),
        ("!rows.length", "!others.length"),
        ("rows.map", "other.map"),
        ("useEffect(()=>{refresh()}", "useEffect(()=>{unrelated()}"),
        ("useEffect(()=>", "return null; useEffect(()=>"),
        ("assign(await response.json())", "assign([])"),
        ("const response=", "return; const response="),
        ("/api/products", "/api/events"),
    ],
)
def test_comments_dead_code_wrong_state_and_unrelated_calls(before, after):
    assert inspect("React", CATALOG.replace(before, after)).verdict != "supported"


@pytest.mark.parametrize(("skill", "source"), [("Git", NOTE), ("React", CATALOG), ("Vue", SFC)])
def test_reference_material_is_never_credited(skill, source):
    item = inspect(skill, source, reference=True)
    assert item.evidence is None and item.rule_base_score == 0
