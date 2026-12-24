"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, clearReadCache, errorMessage } from "@/lib/api/client";
import { displayJobTitle, displayMaterialTitle } from "@/lib/demo-display-identity.js";
import {
  buildSkillPanorama, compareJobSkills, createSkillPanoramaSession, filterSkillContexts, groupContextsByJob, initialPanoramaState,
  PANORAMA_CATEGORIES, PANORAMA_FILTERS, PANORAMA_FILTER_LABELS, PANORAMA_PAGE_SIZE, PANORAMA_STATUSES,
  PANORAMA_STATUS_LABELS, panoramaStatus, selectionForFilter, skillDisplayName, skillIdentity, skillJobCount, skillRecordMeasure,
  hasAssessedRecord, skillMaterialRows, type PanoramaFilter, type PanoramaSkill, type PanoramaState, type SkillContext,
} from "@/lib/skill-panorama";
import { applicantRequirementLabel } from "@/lib/report-workspace";
import { needsSkillReview, skillEvidence, skillExcerptLinks, type SkillExcerpt } from "@/lib/skill-evidence";
import { compactSourceLabel, sourceRelativePath } from "@/lib/source-label";
import { plainRequirementTitle } from "@/lib/applicant-brief";
import { reportVersionHref, skillEvidenceReturnHref } from "@/lib/report-navigation";
import AccessGate from "./AccessGate";
import EvidenceSnippet from "./EvidenceSnippet";
import SourceIdentity from "./SourceIdentity";
import SkillPanoramaTable from "./SkillPanoramaTable";
import SkillRecordScope from "./SkillRecordScope";
import { useAuth } from "./AuthProvider";
import styles from "./SkillPanorama.module.css";

const shortStatusLabels = {
  supported: "有依据",
  claimed_only: "简历写过",
  gap: "还需说明",
  unsupported: "未识别",
  unknown: "暂无判断",
};

// The report's back link opens a new skills page. Keep only the last position
// in this tab and consume it once for the exact report, skill and filter.
let skillReturnPosition: { ownerId: string; href: string; y: number } | undefined;

function rememberPosition(ownerId: string, href: string | null) {
  if (!href) return;
  skillReturnPosition = { ownerId, href, y: window.scrollY };
  window.history.replaceState(window.history.state, "", href);
}

function skillOrigin(context: SkillContext, filter: PanoramaFilter, pages: number, action: string) {
  return skillEvidenceReturnHref(new URLSearchParams({ report: context.reportId, requirement: context.item.requirementId,
    skill: skillDisplayName(context.item.skill || "").toLowerCase(), filter, pages: String(pages), action }));
}

export default function SkillPanorama() {
  const { user, status } = useAuth();
  // Back can restore a cached route with a different skills query.
  const origin = skillEvidenceReturnHref(useSearchParams());
  return <AccessGate roles={["student"]}>{status === "authenticated" && user?.role === "student" &&
    <SkillPanoramaWorkspace key={`${user.id}:${user.role}:${origin ?? ""}`} ownerId={user.id} restore={origin} />}</AccessGate>;
}

export function SkillPanoramaWorkspace({ ownerId, restore }: { ownerId: string; restore?: string | null }) {
  const search = new URLSearchParams(restore?.split("?")[1]);
  const [state, setState] = useState<PanoramaState>(initialPanoramaState);
  const reportId = restore && search.get("report");
  const comparisonOrigin = search.get("action") === "map" ? restore : null;
  const restoredKey = reportId && !comparisonOrigin ? JSON.stringify([reportId, search.get("requirement")]) : undefined;
  const restorePages = restore ? Math.max(1, Math.min(Number(search.get("pages")) || 1, 25)) : 1;
  const restoredFilter = PANORAMA_FILTERS.find(filter => filter === search.get("filter")) ?? "all";
  const [selected, setSelected] = useState<string | null>(() => restore && !comparisonOrigin ? skillIdentity(search.get("skill") ?? "").key : null);
  const [filter, setFilter] = useState<PanoramaFilter>(() => restore && !comparisonOrigin ? restoredFilter : "all");
  const [restoredPages, setRestoredPages] = useState(1);
  const [resumePages] = useState(() => skillReturnPosition?.ownerId === ownerId && skillReturnPosition.href === restore);
  const restoringPages = Boolean(reportId && state.hasMore && !state.listError && restoredPages < restorePages
    && (resumePages || comparisonOrigin || !state.summaries.some(report => report.id === reportId)));
  const selectedByUser = useRef(false);
  const session = useMemo(() => createSkillPanoramaSession(ownerId, { listReports: api.listReports, getReport: api.getReport, errorMessage }, setState), [ownerId]);
  useEffect(() => {
    session.activate(); void session.loadMore();
    return () => session.dispose();
  }, [session]);
  useEffect(() => {
    if (!restoringPages || state.busy || state.total === null) return;
    setRestoredPages(count => count + 1);
    void session.loadMore();
  }, [restoringPages, session, state]);
  useEffect(() => {
    if (selected !== null) { selectedByUser.current = true; return; }
    if (selectedByUser.current || !state.reports.length) return;
    const first = buildSkillPanorama(state.reports).skills.find(skill =>
      hasAssessedRecord(skill) && filterSkillContexts(skill.contexts, filter).length > 0);
    if (first) { selectedByUser.current = true; setSelected(first.key); }
  }, [state.reports, selected, filter]);
  // Switching the status filter must not leave a hidden skill selected with an
  // empty rail. Keep the current skill when it still matches, otherwise move to
  // the first skill that has a matching saved record.
  const chooseFilter = (next: PanoramaFilter) => {
    setFilter(next);
    if (selected === null) return;
    setSelected(selectionForFilter(buildSkillPanorama(state.reports), selected, next));
  };
  const refresh = () => {
    clearReadCache("/match-reports");
    setSelected(null);
    selectedByUser.current = false;
    void session.refresh();
  };
  return <SkillPanoramaView comparisonOrigin={comparisonOrigin} restoredInTable={search.get("action") === "table"}
    state={state} selected={selected} filter={filter} restoredKey={restoredKey} restoredInOverview={search.get("action") === "overview"}
    restoredSource={Number(search.get("source"))} restoringPages={restoringPages} onFilterChange={chooseFilter}
    onSelect={value => { selectedByUser.current = true; setSelected(value); }}
    loadMore={() => void session.loadMore()} refresh={refresh} retryFailed={() => void session.retryFailed()} />;
}

function sourceRange({ source }: SkillExcerpt) {
  return source.lineStart === source.lineEnd ? `第 ${source.lineStart} 行` : `第 ${source.lineStart}–${source.lineEnd} 行`;
}

function SelectedContext({ context, origin, report, restoredSource, requirementScore }: {
  context: SkillContext; origin: string | null; report: PanoramaState["reports"][number]; restoredSource?: number;
  requirementScore?: number | null;
}) {
  const { item } = context;
  const { first, rows, material, sourceCount, notices, unavailable } = skillEvidence(context);
  const pendingReview = needsSkillReview(context);
  const referenceOnly = rows.length > 0 && rows.every(row => row.reference);
  const reportLink = (anchor: string, ordinal?: number) => {
    const from = origin && ordinal ? `${origin}&source=${ordinal}` : origin;
    return { href: reportVersionHref(encodeURIComponent(context.reportId), from, "#" + encodeURIComponent(anchor)),
      onNavigate: () => rememberPosition(report.candidateId, from) };
  };
  return <section className={styles.contextSource} aria-label="当前记录的引用与材料">
    <p className={styles.sourceScope}>{displayJobTitle(context.jobTitle, context.jobId)} · {new Date(context.createdAt).toLocaleString("zh-CN")}{context.isLatestForJob === true && " · 该岗位最新报告"}</p>
    {item.skill && skillIdentity(item.skill).name !== skillDisplayName(item.skill) &&
      <p className={styles.originalSkill}>原报告技能名 · {item.skill}</p>}
    <div className={styles.contextMeta}>
      <h3 className={styles.selectedRequirement}>{plainRequirementTitle(item.requirementTitle)}</h3>
      {pendingReview ? <small>本项支持度　待核对</small> : <>
        {requirementScore !== undefined && <small>本项支持度　{formatSupport(requirementScore)}</small>}
        <span data-status={panoramaStatus(item.verdict)}>原报告 · {applicantRequirementLabel({ ...item, confirmationStatus: null }, false)}</span>
      </>}
      {item.confirmationStatus && item.confirmationStatus !== "pending" && <strong className={styles.reviewMark}>本人核对：{{ accepted: "已采纳", rejected: "已驳回，需复核", corrected: "已标记修正，需复核" }[item.confirmationStatus]}</strong>}
    </div>
    {panoramaStatus(item.verdict) === "unknown" && <p className={styles.date}>原始状态：{item.verdict || "未提供"}</p>}
    {context.materials.length > 0 && <details className={styles.materials}>
      <summary>{material ? compactSourceLabel(first.source, context.materials).material : "固定材料"}</summary>
      <p>{context.materials.map(material => `${displayMaterialTitle(material.title, material.id)} v${material.versionNumber}${material.materialRole === "reference" ? "（参考）" : ""}`).join(" · ")}</p>
    </details>}
    {item.verdict === "claimed_only" && item.claimText?.trim() && <p>简历原文　{item.claimText}</p>}
    {sourceCount ? <div className={styles.contextEvidence}>
      <div className={styles.sourceCount}><h4>引用原文</h4><span>{sourceCount} 条记录 · {rows.length} 段{unavailable.size > 0 && "可读"}原文</span></div>
      {referenceOnly && <p className={styles.contextNoSource}>以下原文均为第三方参考，不计评级。</p>}
      {[...unavailable].map(([label, count]) => <p key={label} className={styles.contextNoSource}>{count} 条{label}，请核对原报告。</p>)}
      {rows.map(row => {
        const { source, citations } = row;
        const expanded = restoredSource ? citations.some(entry => entry.index + 1 === restoredSource) : row === first;
        return <details key={citations[0].index} className={styles.excerpt} open={expanded}>
          <summary aria-describedby={row.partial ? "skill-evidence-limits" : undefined}>
            <span className={styles.sourceLabel}>
              <strong>{material ? sourceRelativePath(source) : <SourceIdentity source={source} materials={context.materials} />}</strong>
              <span>{sourceRange(row)}</span>
              {row.partial && <span>局部</span>}
              {row.reference && !referenceOnly && <span className={styles.contextNoSource}>第三方参考，不计评级</span>}
              {citations.length > 1 && <span className={styles.citationCount}>{citations.length} 次引用</span>}
            </span>
          </summary>
          {(source.truncatedLines ?? 0) > 0 && <p className={styles.contextNoSource}>已省略 {source.truncatedLines} 行。</p>}
          <EvidenceSnippet evidence={source} materials={context.materials} showContextNote={false} theme="dark" />
          <div className={styles.sourceLinks}>
            {skillExcerptLinks(row, item, report.items).map(({ anchor, ambiguous, entries }) => {
              const { source: saved, index } = entries[0];
              return <div key={index} className={styles.linkGroup}>
                <Link className={styles.sourceLink} data-skill-sources={entries.map(entry => entry.index + 1).join(" ")}
                  data-source-id={entries.length === 1 ? saved.sourceId : undefined} {...reportLink(anchor, index + 1)}>
                  {ambiguous ? "引用编号重复，查看原报告要求" : `原报告引用 ${entries.map(entry => entry.index + 1).join("、")}`}
                  {saved.citationId && ` · ${saved.citationId}`} <span aria-hidden="true">↗</span>
                </Link>
                {entries.length > 1 && entries.map(entry => entry.source.sourceId &&
                  <span key={entry.index} data-source-id={entry.source.sourceId}>来源尾号 {entry.source.sourceId.slice(-6)}</span>)}
              </div>;
            })}
          </div>
        </details>;
      })}
      {notices.size > 0 && <div id="skill-evidence-limits" className={styles.sourceNotices}>
        {[...notices].map(note => <p key={note}>{note}</p>)}
      </div>}
    </div> : <p className={styles.contextNoSource}>{item.verdict === "unsupported" ? "系统还没识别出来，可以对照岗位要求看看你提交的材料。" : item.verdict === "claimed_only" ? "简历里提到了这项技能。可以写写你在项目里是怎么用的。" : item.verdict === "gap" ? "还没找到对应的材料，可以补充一个具体例子。" : "还没找到这项要求对应的原文。"}</p>}
    <Link className={styles.reportLink} {...reportLink(`requirement-${item.requirementId}`)}>回到报告看这项要求 <span aria-hidden="true">↗</span></Link>
  </section>;
}

type JobLabel = Pick<SkillContext, "jobId" | "jobTitle">;
function jobLabels(jobs: JobLabel[]) {
  const names = new Map<string, string[]>();
  for (const job of jobs) {
    const name = displayJobTitle(job.jobTitle, job.jobId);
    const ids = names.get(name) ?? [];
    ids.push(job.jobId);
    names.set(name, ids);
  }
  const labels = new Map<string, string>();
  for (const [name, ids] of names) {
    ids.sort().forEach((id, i) => labels.set(id, ids.length > 1 ? name + " · " + (i + 1) : name));
  }
  return labels;
}

function JobSkillComparison({ jobs, skills, unclassified, origin, pages }: {
  origin?: string | null; pages: number; jobs: PanoramaState["reports"]; skills: PanoramaSkill[]; unclassified: SkillContext[];
}) {
  const [pair, setPair] = useState<string[]>([]);
  const [expanded, setExpanded] = useState(!!origin);
  const restoredLink = useRef<HTMLAnchorElement>(null);
  const focused = useRef(false);
  useEffect(() => {
    if (!restoredLink.current || focused.current) return;
    focused.current = true;
    restoredLink.current.focus({ preventScroll: true });
    restoredLink.current.scrollIntoView({ block: "center", behavior: "instant" });
  }, [origin, jobs]);
  if (jobs.length < 2) return null;
  const restore = new URLSearchParams(origin?.split("?")[1]);
  const saved = (side: string) => jobs.find(job => job.id === restore.get(side))?.jobId;
  const labels = jobLabels(jobs);
  const left = labels.has(pair[0]) ? pair[0] : saved("left") ?? jobs[0].jobId;
  const other = labels.has(pair[1]) ? pair[1] : saved("right");
  const right = other && other !== left ? other : jobs.find(job => job.jobId !== left)?.jobId ?? "";
  const { shared, onlyA, onlyB } = compareJobSkills(skills, left, right);
  const missing = unclassified.filter(context => context.currentForOverview && [left, right].includes(context.jobId)).length;
  const rows = [...shared, ...onlyA, ...onlyB];
  const requirements = rows.reduce((count, row) => count + row.a.length + row.b.length, missing);
  const linkTo = (context: SkillContext) => {
    const from = skillEvidenceReturnHref(new URLSearchParams({ action: "map", left: jobs.find(job => job.jobId === left)!.id,
      right: jobs.find(job => job.jobId === right)!.id, report: context.reportId,
      requirement: context.item.requirementId, pages: String(pages) }));
    return { href: reportVersionHref(encodeURIComponent(context.reportId), from,
      "#requirement-" + encodeURIComponent(context.item.requirementId)),
      onNavigate: () => { if (from) window.history.replaceState(window.history.state, "", from); } };
  };
  const selectJob = (side: "A" | "B", value: string) => (
    <label>岗位 {side}
      <select value={value} onChange={event => {
        const next = event.target.value;
        setPair(side === "A" ? [next, next === right ? left : right] : [next === left ? right : left, next]);
      }}>
        {Array.from(labels, ([id, label]) => <option value={id} key={id}>{label}</option>)}
      </select>
    </label>
  );
  const cell = (side: string, contexts: SkillContext[], name: string) => (
    <div className={styles.compareCell}>
      <strong>{labels.get(side)}</strong>
      <div>{contexts.length ? contexts.map(context => {
        const { key, item } = context;
        const restored = context.reportId === restore.get("report") && item.requirementId === restore.get("requirement");
        return <div key={key} className={styles.compareRequirement}>
          <Link {...linkTo(context)} ref={restored ? restoredLink : undefined} aria-current={restored ? "location" : undefined}>
            {plainRequirementTitle(item.requirementTitle)} <span aria-hidden="true">↗</span>
          </Link>
          <small data-verdict={panoramaStatus(item.verdict)}>{applicantRequirementLabel(item)}
            {item.skill !== name && " · 原名 " + item.skill}
          </small>
        </div>;
      }) : <span className={styles.notListed}>本份报告未列出</span>}</div>
    </div>
  );
  const section = (title: string, rows: typeof shared) => rows.length > 0 &&
    <section className={styles.compareSection}>
      <h3><span>{title} · {rows.length} 项</span><span>{labels.get(left)}</span><span>{labels.get(right)}</span></h3>
      {rows.map(({ skill, a, b }) => <div key={skill.key} className={styles.compareRow}>
        <h4>{skill.name}</h4>
        {cell(left, a, skill.name)}
        {cell(right, b, skill.name)}
      </div>)}
    </section>;
  return <details className={styles.comparison} open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>岗位技能对照{expanded && <span>{rows.length} 项技能 · {requirements} 条岗位要求</span>}</summary>
    {expanded && <>
      {jobs.length > 2 && <div className={styles.jobPickers}>{selectJob("A", left)}{selectJob("B", right)}</div>}
      <div aria-live="polite">
        {!shared.length && <p>两份报告未发现共同标注的技能。</p>}
        {missing > 0 && <p>{missing} 条要求未标注技能，未参与对照。</p>}
        {section("共同技能", shared)}
        {section("独有技能", [...onlyA, ...onlyB])}
      </div>
    </>}
  </details>;
}

function SkillContextRecords({ reports, contexts, skillKey, filter, restoredKey, restoredSource, pages, fromOverview, tableRow, supplementLink }: {
  reports: PanoramaState["reports"]; contexts: SkillContext[]; skillKey: string; filter: PanoramaFilter; restoredKey?: string;
  restoredSource?: number; pages: number; fromOverview: boolean; tableRow?: ReturnType<typeof skillMaterialRows>["rows"][number];
  supplementLink(context: SkillContext): { href: string; onNavigate(): void };
}) {
  const [choices, setChoices] = useState<Record<string, string>>({});
  const groups = groupContextsByJob(contexts);
  const picked = contexts.find(context => context.key === (choices[skillKey] ?? restoredKey));
  const active = picked ?? tableRow?.contexts[0] ?? groups[0]?.contexts[0];
  if (!active) return <p className={styles.contextNoSource}>这个分类下还没有记录。</p>;
  const history = groups.find(group => group.jobId === active.jobId)!.contexts.filter(context => context.key !== active.key);
  const labels = jobLabels([...new Map((tableRow?.jobs ?? reports).map(job => [job.jobId, job])).values()]);
  const choose = (key: string) => setChoices(previous => ({ ...previous, [skillKey]: key }));
  const origin = skillOrigin(active, filter, pages, tableRow ? "table" : fromOverview ? "overview" : "");
  return <>
    {tableRow?.pending.length === 1 && active.key === tableRow.pending[0].key &&
      <Link className={styles.reportLink} {...supplementLink(active)}>补充 {tableRow.skill.name} 材料 ↗</Link>}
    {tableRow && tableRow.pending.length > 1 && <div className={styles.supplementChoices}>
      <h3>选择要补充的要求</h3>
      {tableRow.pending.map(context => <Link key={context.key} {...supplementLink(context)}
        aria-current={context.key === active.key ? "location" : undefined}>
        <span>{labels.get(context.jobId)} · {plainRequirementTitle(context.item.requirementTitle)}</span><strong>去补充 ↗</strong>
      </Link>)}
    </div>}
    {groups.length > 1 && <div className={styles.drawerJobs} aria-label="按岗位查看记录">
      {groups.map(group => <button key={group.jobId} type="button" className="btn-secondary btn-compact"
        aria-pressed={active.jobId === group.jobId} onClick={() => choose(group.contexts[0].key)}>
        {labels.get(group.jobId)}
        {tableRow && <small> · {formatSupport(tableRow.jobs.find(job => job.jobId === group.jobId)?.score)}</small>}
      </button>)}
    </div>}
    {history.length > 0 && <details key={active.jobId} className={styles.history}>
      <summary>同岗位其他记录（{history.length}）</summary>
      <ul>{history.map(context => <li key={context.key}>
        <button type="button" className={styles.recordButton} aria-pressed={active.key === context.key}
          onClick={() => choose(context.key)}>
          {context.reportId === active.reportId ? "同份报告" : new Date(context.createdAt).toLocaleString("zh-CN")} · {plainRequirementTitle(context.item.requirementTitle)}
          {context.isLatestForJob === true && " · 该岗位最新报告"}
        </button>
      </li>)}</ul>
    </details>}
    <SelectedContext key={active.key} context={active} origin={origin} report={reports.find(report => report.id === active.reportId)!}
      requirementScore={tableRow ? tableRow.requirementScores.get(active.key) ?? null : undefined}
      restoredSource={active.key === restoredKey && !choices[skillKey] ? restoredSource : undefined} />
  </>;
}

function formatSupport(value: number | null | undefined) {
  return value == null ? "未记录" : Number(value.toFixed(1)) + "%";
}

function revealEvidenceAction(action: HTMLElement) {
  const bounds = action.getBoundingClientRect();
  const headerBottom = document.querySelector(".site-header")?.getBoundingClientRect().bottom ?? 0;
  if (bounds.top < headerBottom) window.scrollBy(0, bounds.top - headerBottom - 4);
  else if (bounds.bottom > window.innerHeight) window.scrollBy(0, bounds.bottom - window.innerHeight + 4);
}

function reportLoadStatus({ total, busy, listError }: PanoramaState, loaded: number, listChanged: boolean) {
  if (total === null) return listError ? null : "正在读取报告…";
  if (listChanged) return `已统计 ${loaded} 份报告`;
  if (total === 0) return null;
  return <details className={styles.loadDetails}>
    <summary>已统计 {loaded} / {total} 份报告{busy && " · 正在读取…"}</summary>
    <p>{loaded < total ? `还有 ${total - loaded} 份未计入。加载更多后，统计会随之更新。` : "统计包含已加载的历史报告。上方表格只看每个岗位的最新报告。"}</p>
  </details>;
}

export function SkillPanoramaView({ comparisonOrigin, state, selected, filter = "all", restoredKey, restoredSource, restoringPages = false, restoredInOverview = false, restoredInTable = false, onSelect, onFilterChange, loadMore, refresh, retryFailed }: {
  comparisonOrigin?: string | null; state: PanoramaState; selected: string | null; filter?: PanoramaFilter; restoredKey?: string; restoredSource?: number; restoringPages?: boolean; restoredInOverview?: boolean; restoredInTable?: boolean;
  onSelect(key: string | null): void; onFilterChange?(filter: PanoramaFilter): void; loadMore(): void; refresh?(): void; retryFailed(): void;
}) {
  const reports = state.summaries.flatMap(summary => state.reports.filter(report => report.id === summary.id));
  const landscape = buildSkillPanorama(reports);
  const skill = landscape.skills.find(value => value.key === selected);
  const unverified = new Set(landscape.skills.flatMap(skill => skill.contexts
    .filter(context => context.currentForOverview && needsSkillReview(context)).map(context => context.key)));
  const summary = skillMaterialRows(landscape, unverified);
  const pages = Math.ceil(state.summaries.length / PANORAMA_PAGE_SIZE);
  const labels = jobLabels(landscape.currentReports);
  const [readingTable, setReadingTable] = useState(restoredInTable);
  const tableRow = readingTable ? summary.rows.find(row => row.skill.key === selected) : undefined;
  const contexts = tableRow?.contexts ?? filterSkillContexts(selected === "" ? landscape.unclassified : skill?.contexts ?? [], filter);
  const supplementLink = (context: SkillContext) => {
    const origin = skillOrigin(context, filter, pages, "table");
    return { href: reportVersionHref(encodeURIComponent(context.reportId), origin,
      "#supplement-" + encodeURIComponent(context.item.requirementId)),
      onNavigate: () => rememberPosition(reports[0].candidateId, origin) };
  };
  const dialog = useRef<HTMLDialogElement>(null);
  const [returnSource, setReturnSource] = useState(restoredSource);
  const reopened = useRef(false);
  const returnY = useRef<number | undefined>(undefined);
  const restoredContext = contexts.find(context => context.key === restoredKey);
  const restoredOwner = reports.find(report => report.id === restoredContext?.reportId)?.candidateId;
  useEffect(() => {
    if (!restoredOwner || restoringPages || state.busy || reopened.current || !dialog.current || dialog.current.open) return;
    reopened.current = true;
    if (skillReturnPosition?.ownerId === restoredOwner && skillReturnPosition.href === skillEvidenceReturnHref(new URLSearchParams(location.search))) {
      returnY.current = skillReturnPosition.y;
    }
    skillReturnPosition = undefined;
    dialog.current.showModal();
    if (returnSource) {
      const link = dialog.current.querySelector<HTMLAnchorElement>(`[data-skill-sources~="${returnSource}"]`);
      link?.focus({ preventScroll: true });
      link?.scrollIntoView({ block: "center", behavior: "instant" });
    }
  }, [restoredOwner, restoringPages, state.busy, returnSource]);
  const openEvidence = (key: string, fromTable = false) => {
    reopened.current = true;
    setReadingTable(fromTable);
    setReturnSource(undefined);
    onSelect(key);
    if (dialog.current && !dialog.current.open) {
      dialog.current.showModal();
    }
  };
  const restoreFocus = () => {
    setReturnSource(undefined);
    const href = skillEvidenceReturnHref(new URLSearchParams(location.search));
    if (href) window.history.replaceState(window.history.state, "", "/skills");
    const action = document.getElementById((readingTable ? "skill-table-" : "skill-evidence-") + encodeURIComponent(selected ?? ""));
    if (!action) return;
    if (returnY.current !== undefined) {
      window.scrollTo({ top: returnY.current, behavior: "instant" });
      returnY.current = undefined;
    }
    action.focus({ preventScroll: true });
    revealEvidenceAction(action);
  };
  const failed = Object.keys(state.failures).length;
  const listChanged = !state.hasMore && state.total !== null && state.summaries.length !== state.total && !state.blocked;
  const empty = !state.busy && !state.listError && state.total === 0 && !listChanged;
  const loadStatus = reportLoadStatus(state, reports.length, listChanged);
  const canLoadMore = state.hasMore && state.total !== null && !state.listError && !state.blocked;
  // A skill stays visible when any saved record matches; its row keeps every
  // original status, so the same skill can match more than one filter.
  const assessed = landscape.skills.filter(hasAssessedRecord);
  const visibleSkills = assessed.filter(value => filterSkillContexts(value.contexts, filter).length > 0);
  const selectedSkill = visibleSkills.find(value => value.key === selected);
  const unclassifiedMatched = filterSkillContexts(landscape.unclassified, filter).length;
  const groups = PANORAMA_CATEGORIES
    .map(category => ({ category, skills: visibleSkills.filter(value => value.category === category) }))
    .filter(group => group.skills.length > 0);
  const filterCount = (value: PanoramaFilter) => filterSkillContexts(
    [...assessed.flatMap(entry => entry.contexts), ...landscape.unclassified], value).length;
  const otherStatuses = PANORAMA_STATUSES.filter(status => !PANORAMA_FILTERS.some(value => value === status)
    && landscape.counts[status] > 0);
  const complete = !state.busy && !state.hasMore && !listChanged && !state.listError && reports.length === state.total;
  const progress = loadStatus && <div className={styles.loadbar} role="status" aria-live="polite">
      {loadStatus}
      {canLoadMore && <button type="button" className="btn-secondary btn-compact" disabled={state.busy} onClick={loadMore}>再加载最多 {PANORAMA_PAGE_SIZE} 份报告</button>}
      {listChanged && <div>
        <p>列表有更新。已读记录与当前总数不同，可从第一页重新读取。</p>
        {refresh && <button className="btn-secondary btn-compact" disabled={state.busy} onClick={refresh}>重新读取报告列表</button>}
      </div>}
    </div>;
  return <div className={styles.panorama}>
    <header className={styles.heading}>
      <div className={styles.titleBlock}>
        <h1>技能全景</h1>
        {!!labels.size && <p>目标岗位　{[...labels.values()].join(" · ")}</p>}
      </div>
      <Link href="/reports" className="btn-secondary">我的报告</Link>
    </header>
    {!complete && progress}
    {state.listError && <div role="alert" className={styles.error}><p>报告列表读取失败：{state.listError}</p>{!state.blocked && <button className="btn-secondary" disabled={state.busy} onClick={loadMore}>重试列表读取</button>}</div>}
    {failed > 0 && <details className={styles.failures}><summary>{failed} 份报告详情暂不可用，已读取内容仍保留</summary><ul>{state.summaries.filter(report => state.failures[report.id]).map(report => <li key={report.id}>{displayJobTitle(report.jobTitle, report.jobId)} · {new Date(report.createdAt).toLocaleString("zh-CN")}：{state.failures[report.id]}</li>)}</ul>
      <button className="btn-secondary" disabled={state.busy} onClick={retryFailed}>仅重试失败详情</button></details>}
    {empty ? <section className={styles.empty}><p className={styles.eyebrow}>从第一份报告开始</p><h2>还没有已保存报告</h2><p>选个岗位，用已有材料生成报告，就能在这里看到报告里提到的技能。</p><Link href="/jobs" className="btn">选择岗位</Link></section> : !!reports.length && <section className={styles.sheet}>
    {!!landscape.currentReports.length && <SkillPanoramaTable summary={summary} labels={labels}
      onEvidence={key => openEvidence(key, true)} supplementLink={supplementLink} />}
    <JobSkillComparison jobs={landscape.currentReports} skills={landscape.skills} unclassified={landscape.unclassified}
      origin={comparisonOrigin} pages={pages} />
    <details className={styles.statistics} open={!!restoredKey && !restoredInTable || filter !== "all" || !landscape.currentReports.length}>
      <summary>按原报告筛选{complete && <span>{reports.length} 份报告{reports.length > landscape.currentReports.length && " · 含历史记录"}</span>}</summary>
      <div className={styles.layout}>
      <section className={styles.canvas} aria-label="技能记录统计" aria-busy={state.busy}>
        <div className={styles.statusToolbar}>
          <div className={styles.filters} role="group" aria-label="按原报告状态筛选">
            {PANORAMA_FILTERS.map(value => <button key={value} type="button" aria-pressed={filter === value}
              onClick={() => onFilterChange?.(value)}>
              {value !== "all" && <i className={styles.statusDot} data-status={value} aria-hidden="true" />}
              {value === "gap" ? "待完善" : PANORAMA_FILTER_LABELS[value]} <span>{filterCount(value)} 条</span>
            </button>)}
          </div>
          {filter === "claimed_only" && landscape.counts.claimed_only > 0 && (
            <p className={styles.filterHint} role="status">简历里提到了这些技能。可以举个例子，说说你在哪个项目里用过、做了什么。</p>
          )}
          {otherStatuses.length > 0 && <ul className={styles.statusKeys} aria-label="原报告状态图例">
            {otherStatuses.map(status => <li key={status}><i className={styles.statusDot} data-status={status} aria-hidden="true" />{PANORAMA_STATUS_LABELS[status]}</li>)}
          </ul>}
        </div>
        <SkillRecordScope skill={selectedSkill} />
      </section>
      <section className={styles.records} aria-label="按技能分组的报告记录">
        {groups.map(group => {
          return <section className={styles.group} key={group.category} aria-label={group.category}>
            <div className={styles.groupHeading}><h3>{group.category}</h3></div>
            <div className={styles.skills}>{group.skills.map(value => {
              const measure = skillRecordMeasure(value);
              const id = "skill-evidence-" + encodeURIComponent(value.key);
              const aliases = [...new Set(value.contexts.map(({ item }) => skillDisplayName(item.skill))
                .filter(name => name.toLowerCase() !== value.name.toLowerCase()))];
              const jobs = skillJobCount(value.contexts);
              const presentStatuses = PANORAMA_STATUSES.filter(status => value.counts[status] > 0);
              return <button key={value.key} type="button" className={styles.record} data-selected={selected === value.key || undefined}
                  id={id} aria-haspopup="dialog" aria-controls="skill-evidence-drawer" aria-label={`查看依据：${value.name}`}
                  aria-describedby={`counts-${id} scope-${id}`} onClick={() => openEvidence(value.key)}>
                  <span className={styles.identity}>
                    <span className={styles.skillName}>{value.name}</span>
                    {aliases.length > 0 && <span className={styles.originalSkill}>也称 {aliases.join("、")}</span>}
                    {value.jobMeasure.jobs !== jobs && <span className={styles.skillScope}>{value.jobMeasure.jobs ? `当前涉及 ${value.jobMeasure.jobs} 个岗位` : "仅历史报告"}</span>}
                  </span>
                  <span id={"counts-" + id} className={styles.statusCounts} role="img" aria-label={presentStatuses.map(status => `${PANORAMA_STATUS_LABELS[status]} ${value.counts[status]}/${measure.total} 条`).join(" · ")}>
                    {presentStatuses.map(status => <span key={status} aria-hidden="true">
                      <i className={styles.metricDot} data-status={status} /><strong>{value.counts[status]}</strong> {shortStatusLabels[status]}
                    </span>)}
                  </span>
                  <span id={"scope-" + id} className={styles.skillFooter}>
                    <span>{measure.total} 项要求 · {jobs} 个岗位</span>
                    {measure.review > 0 && <span className={styles.reviewMark}>需复核 {measure.review} 条</span>}
                  </span>
                  <span className={styles.read} aria-hidden="true">查看依据 →</span>
              </button>;
            })}</div>
          </section>;
        })}
        {!!unclassifiedMatched && <button type="button" className={styles.unclassified} id="skill-evidence-"
          aria-haspopup="dialog" aria-controls="skill-evidence-drawer" data-selected={selected === "" || undefined} onClick={() => openEvidence("")}>
          <span>未标注技能的要求 <strong>{unclassifiedMatched}</strong></span><span className={styles.read}>查看依据 →</span>
        </button>}
        {!landscape.contextCount && !state.busy && <p className={styles.noRecords}>这几份报告里还没有技能或岗位要求。</p>}
        {!!landscape.contextCount && !visibleSkills.length && !unclassifiedMatched && <p className={styles.noRecords}>
          {filter === "all" ? <>已读取报告中暂无已核对技能。<Link href="/reports" className="btn-secondary btn-compact">查看原报告</Link></>
            : <>暂时没有符合条件的要求。<button type="button" className="btn-secondary btn-compact" onClick={() => onFilterChange?.("all")}>清除筛选</button></>}
        </p>}
      </section>
    </div></details>
      <dialog ref={dialog} id="skill-evidence-drawer" className={`job-workspace-drawer ${styles.evidenceDrawer}`}
        aria-labelledby="skill-evidence-title" onClose={restoreFocus}
        onClick={event => { if (event.target === event.currentTarget) dialog.current?.close(); }}>
        <div className="job-workspace-drawer-inner">
          <header className="job-workspace-drawer-heading">
            <h2 id="skill-evidence-title" className="section-title">{selected === "" ? "未标注技能的要求" : skill?.name} · 材料依据</h2>
            <button type="button" className="btn-secondary" onClick={() => dialog.current?.close()}>关闭</button>
          </header>
          <SkillContextRecords reports={reports} contexts={contexts} skillKey={selected ?? ""} filter={filter} restoredKey={restoredKey} restoredSource={returnSource}
            fromOverview={restoredInOverview && !!restoredContext} pages={pages} tableRow={tableRow} supplementLink={supplementLink} />
        </div>
      </dialog>
    </section>}
  </div>;
}
