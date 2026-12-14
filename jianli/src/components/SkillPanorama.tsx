"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, clearReadCache, errorMessage } from "@/lib/api/client";
import { displayJobTitle, displayMaterialTitle } from "@/lib/demo-display-identity.js";
import {
  buildSkillPanorama, countContexts, createSkillPanoramaSession, filterSkillContexts, groupContextsByJob, initialPanoramaState,
  panoramaReader, PANORAMA_FILTERS, PANORAMA_FILTER_LABELS, PANORAMA_PAGE_SIZE, PANORAMA_STATUSES,
  PANORAMA_STATUS_LABELS, panoramaStatus, selectionForFilter, skillJobCount, skillRecordMeasure,
  type PanoramaFilter, type PanoramaState, type SkillContext, type PanoramaSkill,
} from "@/lib/skill-panorama";
import { skillEvidence, type SkillExcerpt } from "@/lib/skill-evidence";
import { compactSourceLabel, sourceRelativePath } from "@/lib/source-label";
import { reportVersionHref, skillEvidenceReturnHref } from "@/lib/report-navigation";
import AccessGate from "./AccessGate";
import { practiceHref } from "@/lib/practice-bridge";
import SourceIdentity from "./SourceIdentity";
import SkillOverviewRadar from "./SkillOverviewRadar";
import { useAuth } from "./AuthProvider";
import styles from "./SkillPanorama.module.css";

// The report's back link opens a new skills page. Keep only the last position
// in this tab and consume it once for the exact report, skill and filter.
let skillReturnPosition: { ownerId: string; href: string; y: number; chart: Chart; target: ReturnTo } | undefined;
type Chart = "radar" | "bars";
type ReturnTo = "practice" | "drawer";
type LoadDetail = (context: SkillContext) => void;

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
  const restoredKey = reportId ? JSON.stringify([reportId, search.get("requirement")]) : undefined;
  const restorePages = restore ? Math.max(1, Math.min(Number(search.get("pages")) || 1, 25)) : 1;
  const restoredFilter = PANORAMA_FILTERS.find(filter => filter === search.get("filter")) ?? "all";
  const [selected, setSelected] = useState<string | null>(() => restore ? search.get("skill") : null);
  const [filter, setFilter] = useState<PanoramaFilter>(() => restore ? restoredFilter : "all");
  const [restoredPages, setRestoredPages] = useState(1);
  const [resumePages] = useState(() => skillReturnPosition?.ownerId === ownerId && skillReturnPosition.href === restore);
  const restoringPages = Boolean(reportId && state.hasMore && !state.listError && restoredPages < restorePages
    && (resumePages || !state.summaries.some(report => report.id === reportId)));
  const selectedByUser = useRef(false);
  const session = useMemo(() => createSkillPanoramaSession(ownerId, { ...panoramaReader(api), errorMessage }, setState), [ownerId]);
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
      skillRecordMeasure(skill).ratio !== null && filterSkillContexts(skill.contexts, filter).length > 0);
    if (first) { selectedByUser.current = true; setSelected(first.key); }
  }, [state.reports, selected, filter]);
  // Switching the status filter must not leave a hidden skill selected with an
  // empty rail. Keep the current skill when it still matches, otherwise move to
  // the first skill that has a matching saved record.
  const chooseFilter = (next: PanoramaFilter) => {
    setFilter(next);
    const landscape = buildSkillPanorama(state.reports);
    const first = landscape.skills.find(value => skillRecordMeasure(value).ratio !== null);
    setSelected(selectionForFilter(landscape, selected ?? first?.key ?? null, next));
  };
  const refresh = () => {
    clearReadCache("/match-reports");
    setSelected(null);
    selectedByUser.current = false;
    void session.refresh();
  };
  return <SkillPanoramaView state={state} selected={selected} filter={filter} restoredKey={restoredKey} restoredInOverview={search.get("action") === "overview"}
    restoredSource={Number(search.get("source"))} restoringPages={restoringPages} onFilterChange={chooseFilter}
    onSelect={value => { selectedByUser.current = true; setSelected(value); }}
    onLoadReport={context => void session.loadReport(context)} loadMore={() => void session.loadMore()} refresh={refresh} retryFailed={() => void session.retryFailed()} />;
}

function sourceRange({ source }: SkillExcerpt) {
  return source.lineStart === source.lineEnd ? `第 ${source.lineStart} 行` : `第 ${source.lineStart}–${source.lineEnd} 行`;
}

function SelectedContext({ context, origin, report, restoredSource, chart, onSource }: { chart: Chart; onSource(source: number): void; context: SkillContext; origin: string | null; report: PanoramaState["reports"][number]; restoredSource?: number }) {
  const { item } = context;
  const { first, rows, material, sourceCount, notices, unavailable } = skillEvidence(context);
  const referenceOnly = rows.length > 0 && rows.every(row => row.reference);
  const rememberPosition = (href: string | null) => {
    if (!href) return;
    skillReturnPosition = { ownerId: report.candidateId, href, y: window.scrollY, chart, target: "drawer" };
    // Give browser Back the same target as the report's return link. Preserve Next's route tree.
    window.history.replaceState(window.history.state, "", href);
  };
  const reportLink = (target = `requirement-${encodeURIComponent(item.requirementId)}`, ordinal?: number) => {
    const from = origin && ordinal ? `${origin}&source=${ordinal}` : origin;
    return { href: reportVersionHref(encodeURIComponent(context.reportId), from, "#" + target),
      onNavigate: () => rememberPosition(from) };
  };
  return <section className={styles.contextSource} aria-label="当前记录的引用与材料">
    <p className={styles.sourceScope}>{displayJobTitle(context.jobTitle, context.jobId)} · {new Date(context.createdAt).toLocaleString("zh-CN")}{context.isLatestForJob === true && " · 该岗位最新报告"}</p>
    <div className={styles.contextMeta}>
      <h3 className={styles.selectedRequirement}>{item.requirementTitle}</h3>
      <span data-status={panoramaStatus(item.verdict)}>原报告 · {PANORAMA_STATUS_LABELS[panoramaStatus(item.verdict)]}</span>
      {item.confirmationStatus && item.confirmationStatus !== "pending" && <strong className={styles.reviewMark}>本人核对：{{ accepted: "已采纳", rejected: "已驳回，需复核", corrected: "已标记修正，需复核" }[item.confirmationStatus]}</strong>}
    </div>
    {panoramaStatus(item.verdict) === "unknown" && <p className={styles.date}>原始状态：{item.verdict || "未提供"}</p>}
    {context.materials.length > 0 && <details className={styles.materials}>
      <summary>{material ? compactSourceLabel(first.source, context.materials).material : "固定材料"}</summary>
      <p>{context.materials.map(material => `${displayMaterialTitle(material.title, material.id)} v${material.versionNumber}${material.materialRole === "reference" ? "（参考）" : ""}`).join(" · ")}</p>
    </details>}
    {sourceCount ? <div className={styles.contextEvidence}>
      <div className={styles.sourceCount}><h4>来源位置</h4><span>{sourceCount} 条引用 · {rows.length} 段{unavailable.size > 0 && "可读"}材料</span></div>
      {referenceOnly && <p className={styles.contextNoSource}>以下材料均为第三方参考，不计评级。</p>}
      {[...unavailable].map(([label, count]) => <p key={label} className={styles.contextNoSource}>{count} 条{label}，请核对原报告。</p>)}
      {rows.map(row => {
        const { source, citations } = row;
        const expanded = restoredSource ? citations.some(entry => entry.index + 1 === restoredSource) : row === first;
        return <details key={citations[0].index} className={styles.excerpt} open={expanded} onToggle={event => { if (event.currentTarget.open && !expanded) onSource(citations[0].index + 1); }}>
          <summary aria-describedby={row.partial ? "skill-evidence-limits" : undefined}>
            <span className={styles.sourceLabel}>
              <strong>{material ? sourceRelativePath(source) : <SourceIdentity source={source} materials={context.materials} />}</strong>
              <span>{sourceRange(row)}</span>
              {row.partial && <span>局部</span>}
              {row.reference && !referenceOnly && <span className={styles.contextNoSource}>第三方参考，不计评级</span>}
              {citations.length > 1 && <span className={styles.citationCount}>{citations.length} 次引用</span>}
            </span>
          </summary>
          {(source.truncatedLines ?? 0) > 0 && <p className={styles.contextNoSource}>原报告已省略 {source.truncatedLines} 行。</p>}

          <div className={styles.sourceLinks}>
            {citations.map(({ source: saved, index, materialTarget, label }) => <div key={index} className={styles.linkGroup}>
              <Link className={styles.sourceLink} data-skill-sources={String(index + 1)}
                data-source-id={saved.sourceId} {...reportLink(materialTarget, index + 1)}>
                {label} · 引用 {index + 1}
                {saved.citationId && ` · ${saved.citationId}`} <span aria-hidden="true">↗</span>
              </Link>
              {citations.length > 1 && saved.sourceId && <span>来源尾号 {saved.sourceId.slice(-6)}</span>}
            </div>)}
          </div>
        </details>;
      })}
      {notices.size > 0 && <div id="skill-evidence-limits" className={styles.sourceNotices}>
        <p>部分引用只保留了局部信息，请核对原报告中的材料范围。</p>
      </div>}
    </div> : <p className={styles.contextNoSource}>{item.verdict === "unsupported" ? "此项暂未评估，请核对岗位要求与材料。" : item.verdict === "claimed_only" ? "暂无此项要求的可定位引用，目前仅见简历声明。" : item.verdict === "gap" ? "暂无此项要求的可定位引用，材料待补充。" : "暂无此项要求的可定位引用。"}</p>}
    <Link className={styles.reportLink} {...reportLink()}>核对原报告这项要求 <span aria-hidden="true">↗</span></Link>
  </section>;
}

function revealEvidenceAction(action: HTMLElement) {
  const bounds = action.getBoundingClientRect();
  const headerBottom = document.querySelector(".site-header")?.getBoundingClientRect().bottom ?? 0;
  if (bounds.top < headerBottom) window.scrollBy(0, bounds.top - headerBottom - 4);
  else if (bounds.bottom > window.innerHeight) window.scrollBy(0, bounds.bottom - window.innerHeight + 4);
}

function focusEvidenceAction(action: HTMLElement) {
  action.focus({ preventScroll: true });
  revealEvidenceAction(action);
}

function reportLoadStatus({ total, busy, listError }: PanoramaState, loaded: number, listChanged: boolean) {
  if (total === null) return listError ? null : "正在读取报告…";
  if (listChanged) return `已统计 ${loaded} 份报告`;
  if (total === 0) return null;
  return <details className={styles.loadDetails}>
    <summary>已统计 {loaded} / {total} 份报告{busy && " · 正在读取…"}</summary>
    <p>{loaded < total ? `还有 ${total - loaded} 份未计入。加载后，要求记录数和占比都可能变化。` : "按已加载的报告统计，同一报告内的同一要求只计一次。"}</p>
  </details>;
}


function plainConclusion(context: SkillContext) {
  const { item } = context;
  if (item.confirmationStatus === "corrected" || item.confirmationStatus === "rejected") {
    return "你已对这项判断提出异议。请先核对该版本的要求和材料，图表仍保留原报告判断。";
  }
  switch (panoramaStatus(item.verdict)) {
    case "supported":
      return "原报告找到了支持这项要求的材料。面试时可以结合具体做法和验证结果，说明自己负责的部分。";
    case "claimed_only":
      return "简历提到了这项技能。可以再补一份项目实例，说明你用它解决了什么问题。";
    case "gap":
      return item.verdict === "partial" ? "已有部分材料，尚未覆盖完整要求。可以补充缺少的步骤和验证结果。"
        : "这份报告中的材料还不足以支持该要求。可以补充实际操作过程、结果或测试记录。";
    case "unsupported": return "这项要求暂未纳入规则评估。可以围绕岗位要求准备实例，核对原报告后再判断。";
    case "unknown": return "这份记录没有可确认的评估结果，请核对原报告。";
  }
}

function SavedDistribution({ skill }: { skill: PanoramaSkill }) {
  const measure = skillRecordMeasure(skill);
  const statuses = PANORAMA_STATUSES.filter(status => skill.counts[status]);
  const label = statuses.map(status => `${PANORAMA_STATUS_LABELS[status]} ${skill.counts[status]}/${measure.total} 条`).join(" · ");
  return <section className={styles.supportBox} aria-label="本技能已读取记录的材料分布">
    <div className={styles.supportHead}>材料支持比例
      <strong>{measure.ratio === null ? "未评估" : <>{Math.round(measure.ratio * 100)}<small>%</small></>}</strong>
    </div>
    <div className={styles.strip} role="img" aria-label={label}>
      {statuses.map(status => <span key={status} data-status={status}
        style={{ width: `${skill.counts[status] / measure.total * 100}%` }} />)}
      {measure.total <= 32 && <div className={styles.ticks}>{Array.from({ length: measure.total }, (_, i) => <i key={i} />)}</div>}
    </div>
    <div className={styles.statusCounts}>{statuses.map(status =>
      <span key={status}><i className={styles.metricDot} data-status={status} />{PANORAMA_STATUS_LABELS[status]} <strong>{skill.counts[status]}</strong> 条</span>)}
      {measure.review > 0 && <span className={styles.reviewMark}>需复核 {measure.review} 条</span>}
    </div>
  </section>;
}

const recordTime = (context: SkillContext) => new Date(context.createdAt).toLocaleString("zh-CN", { hour12: false });

function materialNames(context: SkillContext) {
  return context.materials.map(material => `${displayMaterialTitle(material.title, material.id)} · 第 ${material.versionNumber} 版${material.materialRole === "reference" ? "（参考）" : ""}`);
}
export function SkillPanoramaView({ state, selected, filter = "all", restoredKey, restoredSource, restoringPages = false, restoredInOverview = false, onLoadReport, onSelect, onFilterChange, loadMore, refresh, retryFailed }: {
  state: PanoramaState; selected: string | null; filter?: PanoramaFilter; restoredKey?: string; restoredSource?: number; restoringPages?: boolean; restoredInOverview?: boolean; onLoadReport?: LoadDetail;
  onSelect(key: string | null): void; onFilterChange?(filter: PanoramaFilter): void; loadMore(): void; refresh?(): void; retryFailed(): void;
}) {
  const reports = state.reports;
  const landscape = useMemo(() => buildSkillPanorama(reports), [reports]);
  const assessed = landscape.skills.filter(value => skillRecordMeasure(value).ratio !== null);
  const visibleSkills = assessed.filter(value => filterSkillContexts(value.contexts, filter).length > 0);
  const skill = selected === null ? visibleSkills[0] : visibleSkills.find(value => value.key === selected);
  const skillKey = skill?.key ?? "";
  const unclassifiedMatched = filterSkillContexts(landscape.unclassified, filter).length;
  const contexts = filterSkillContexts(selected === "" ? landscape.unclassified : skill?.contexts ?? [], filter);
  const groups = groupContextsByJob(contexts);
  const records = groups.flatMap(group => group.contexts);
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [returnPending, setReturnPending] = useState(Boolean(restoredKey));
  const exact = records.find(context => context.key === (choices[skillKey] ?? restoredKey));
  const missingReturn = returnPending && !exact;
  const record = missingReturn ? undefined : exact ?? records[0];
  const report = record && reports.find(row => row.id === record.reportId);
  const index = record ? records.indexOf(record) : -1;
  const [chart, setChart] = useState<Chart>("radar");
  const [sourcePick, setSourcePick] = useState<{ key: string; index: number }>();
  const sourceNumber = sourcePick?.key === record?.key ? sourcePick?.index : record?.key === restoredKey ? restoredSource : undefined;
  const evidence = record?.item.evidenceList !== undefined ? skillEvidence(record) : null;
  const picked = sourceNumber ? evidence?.rows.find(row => row.citations.some(entry => entry.index + 1 === sourceNumber)) : evidence?.first;
  const dialog = useRef<HTMLDialogElement>(null);
  const picker = useRef<HTMLDialogElement>(null);
  const reopened = useRef(false);
  const pendingDrawer = useRef<string | null>(null);
  const returnY = useRef<number | undefined>(undefined);
  const origin = record && skillEvidenceReturnHref(new URLSearchParams({ report: record.reportId, requirement: record.item.requirementId,
    skill: skillKey, filter, pages: String(Math.ceil(state.summaries.length / PANORAMA_PAGE_SIZE)), action: restoredInOverview ? "overview" : "" }));
  const from = origin && sourceNumber && picked ? `${origin}&source=${sourceNumber}` : origin;
  const practice = record && from ? practiceHref({ reportId: record.reportId, jobId: record.jobId, requirementId: record.item.requirementId, from }) : null;
  const restored = report && record.key === restoredKey && report.candidateId;
  const loading = !!record && state.loadingReportId === record.reportId;
  const failure = record && state.failures[record.reportId];
  const requiresDetail = record?.item.evidenceList === undefined && !!onLoadReport;
  const setRecord = (context: SkillContext) => {
    setReturnPending(false);
    reopened.current = true;
    pendingDrawer.current = null;
    setChoices(previous => ({ ...previous, [skillKey]: context.key }));
    setSourcePick(undefined);
  };
  const select = (key: string) => {
    setReturnPending(false);
    reopened.current = true;
    pendingDrawer.current = null;
    onSelect(key);
  };
  const openEvidence = () => {
    if (!record) return;
    reopened.current = true;
    if (requiresDetail) {
      pendingDrawer.current = record.key;
      onLoadReport?.(record);
    } else dialog.current?.showModal();
  };
  useEffect(() => {
    if (!dialog.current || !record || !report || state.busy || restoringPages || loading || dialog.current.open) return;
    const autoOpen = pendingDrawer.current === record.key;
    if (autoOpen) {
      pendingDrawer.current = null;
      if (!requiresDetail && !failure) dialog.current.showModal();
      return;
    }
    if (reopened.current || !restored) return;
    const href = skillEvidenceReturnHref(new URLSearchParams(location.search));
    const saved = skillReturnPosition?.ownerId === restored && skillReturnPosition.href === href ? skillReturnPosition : null;
    if (saved) setChart(saved.chart);
    if (requiresDetail && !failure && (saved?.target !== "practice" || restoredSource)) {
      onLoadReport?.(record);
      return;
    }
    reopened.current = true;
    skillReturnPosition = undefined;
    if (saved?.target === "practice" || failure) {
      if (saved) window.scrollTo({ top: saved.y, behavior: "instant" });
      const action = document.getElementById(saved?.target === "practice" ? "skill-practice" : `skill-evidence-${encodeURIComponent(skillKey)}`);
      if (action) focusEvidenceAction(action);
      return;
    }
    returnY.current = saved?.y;
    dialog.current.showModal();
    if (restoredSource) {
      const link = dialog.current.querySelector<HTMLAnchorElement>(`[data-skill-sources~="${restoredSource}"]`);
      link?.focus({ preventScroll: true });
      link?.scrollIntoView({ block: "center", behavior: "instant" });
    }
  }, [restored, restoringPages, state.busy, record, report, loading, failure, onLoadReport, requiresDetail, restoredSource, skillKey]);
  const restoreFocus = () => {
    if (skillEvidenceReturnHref(new URLSearchParams(location.search))) window.history.replaceState(window.history.state, "", "/skills");
    const action = document.getElementById(`skill-evidence-${encodeURIComponent(skillKey)}`);
    if (!action) return;
    if (returnY.current !== undefined) {
      window.scrollTo({ top: returnY.current, behavior: "instant" });
      returnY.current = undefined;
    }
    focusEvidenceAction(action);
  };
  const failed = Object.keys(state.failures).length;
  const listChanged = !state.hasMore && state.total !== null && state.summaries.length !== state.total && !state.blocked;
  const empty = !state.busy && !state.listError && state.total === 0 && !listChanged;
  const loadStatus = reportLoadStatus(state, reports.length, listChanged);
  const canLoadMore = state.hasMore && state.total !== null && !state.listError && !state.blocked;
  const included = [...assessed.flatMap(entry => entry.contexts), ...landscape.unclassified];
  // Skills without a single evaluated record cannot have a bar or a radar
  // ratio. Keep their requirements visible in the report count, never at 0%.
  const outsideChart = landscape.contextCount - included.length;
  const totals = countContexts(included);
  const otherStatuses = PANORAMA_STATUSES.filter(status => !PANORAMA_FILTERS.some(value => value === status)
    && totals[status] > 0);
  const compactChart = visibleSkills.length < 3;
  const inlineRecords = compactChart && records.length > 1 && !!record;
  const choicesByJob = record && records.length > 1 && groups.map(group => {
    const title = displayJobTitle(group.jobTitle, group.jobId);
    const peers = groups.filter(row => displayJobTitle(row.jobTitle, row.jobId) === title);
    const sameTitle = inlineRecords && group.contexts.every(entry =>
      entry.item.requirementTitle === group.contexts[0].item.requirementTitle);
    return <section key={group.jobId} className={styles.recordGroup}>
      <h3>{title}{peers.length > 1 && ` · 岗位 ${peers.indexOf(group) + 1}`}</h3>
      {group.contexts.map(entry => <button key={entry.key} type="button" className={styles.recordButton}
        aria-pressed={entry.key === record.key} onClick={() => { setRecord(entry); picker.current?.close(); }}>
        <span><strong>{recordTime(entry)}</strong>{entry.isLatestForJob === true && " · 该岗位最新报告"}
          {!sameTitle && <small>{entry.item.requirementTitle}</small>}</span>
        {inlineRecords && filter !== "all"
          ? <span>{entry.key === record.key ? "当前记录" : null}</span>
          : <span>{PANORAMA_STATUS_LABELS[panoramaStatus(entry.item.verdict)]}</span>}
      </button>)}
    </section>;
  });
  return <div className={styles.panorama}>
    <header className={styles.heading}>
      <h1>技能全景</h1>
    {loadStatus && <div className={styles.loadbar} role="status" aria-live="polite">
      {loadStatus}
      {outsideChart > 0 && <span>另有 {outsideChart} 条未评估，未入图</span>}
      {canLoadMore && <button type="button" className="btn-secondary btn-compact" disabled={state.busy} onClick={loadMore}>再加载最多 {PANORAMA_PAGE_SIZE} 份报告</button>}
      {listChanged && <div>
        <p>列表有更新。已读记录与当前总数不同，可从第一页重新读取。</p>
        {refresh && <button className="btn-secondary btn-compact" disabled={state.busy} onClick={refresh}>重新读取报告列表</button>}
      </div>}
    </div>}
    </header>
    {state.listError && <div role="alert" className={styles.error}><p>报告列表读取失败：{state.listError}</p>{!state.blocked && <button className="btn-secondary" disabled={state.busy} onClick={loadMore}>重试列表读取</button>}</div>}
    {failed > 0 && <details className={styles.failures}><summary>{failed} 份报告详情暂不可用，已读取内容仍保留</summary><ul>{state.summaries.filter(report => state.failures[report.id]).map(report => <li key={report.id}>{displayJobTitle(report.jobTitle, report.jobId)} · {new Date(report.createdAt).toLocaleString("zh-CN")}：{state.failures[report.id]}</li>)}</ul>
      <button className="btn-secondary" disabled={state.busy} onClick={retryFailed}>仅重试失败详情</button></details>}
    {empty ? <section className={styles.empty}><p className={styles.eyebrow}>从第一份报告开始</p><h2>还没有已保存报告</h2><p>选择岗位，用已有材料生成报告后，这里会整理报告中明确记录的技能。</p><Link href="/jobs" className="btn">选择岗位</Link></section> : !!reports.length && <>
      <div className={styles.statusToolbar}>
        <div className={styles.filters} role="group" aria-label="按原报告状态筛选">
          {PANORAMA_FILTERS.map(value => <button key={value} type="button" aria-pressed={filter === value}
            onClick={() => { setReturnPending(false); pendingDrawer.current = null; reopened.current = true; onFilterChange?.(value); }}>
            {value !== "all" && <i className={styles.statusDot} data-status={value} aria-hidden="true" />}
            {PANORAMA_FILTER_LABELS[value]} <span>{value === "all" ? included.length : totals[value]}</span>
          </button>)}
          {otherStatuses.length > 0 && <ul className={styles.statusKeys} aria-label="原报告状态图例">
            {otherStatuses.map(status => <li key={status}><i className={styles.statusDot} data-status={status} aria-hidden="true" />{PANORAMA_STATUS_LABELS[status]} <strong>{totals[status]}</strong></li>)}
          </ul>}
          {!!unclassifiedMatched && <button type="button" className={styles.unclassified}
            aria-pressed={selected === ""} onClick={() => select("")}>其中 <strong>{unclassifiedMatched}</strong> 条未标注技能<span aria-hidden="true">›</span></button>}
        </div>
        {!!visibleSkills.length && <div role="group" className={styles.chartSwitch} aria-label="切换图表">
          <button type="button" aria-pressed={compactChart || chart === "bars"} onClick={() => setChart("bars")}>条形图</button>
          <button type="button" disabled={compactChart} title={compactChart ? "至少需要 3 项技能" : undefined}
            aria-pressed={!compactChart && chart === "radar"} onClick={() => setChart("radar")}>雷达图</button>
        </div>}
      </div>
      {!landscape.contextCount && !state.busy && <p className={styles.noRecords}>已读取报告中暂无技能或要求记录。</p>}
      {!!landscape.contextCount && !visibleSkills.length && !unclassifiedMatched && <p className={styles.noRecords}>
        {filter === "all" ? <>已读取报告中暂无已评估技能。<Link href="/reports" className="btn-secondary btn-compact">查看原报告</Link></>
          : <>当前筛选没有匹配的要求记录。<button type="button" className="btn-secondary btn-compact" onClick={() => onFilterChange?.("all")}>清除筛选</button></>}
      </p>}
      {(visibleSkills.length > 0 || unclassifiedMatched > 0) && <div className={styles.layout}>
        <section className={styles.canvas} aria-label="技能记录统计" aria-busy={state.busy}>
          {!!visibleSkills.length && <SkillOverviewRadar skills={visibleSkills} selected={skill?.key ?? null}
            onSelect={select} chart={chart} />}
          {inlineRecords && <section className={styles.inlineRecords} aria-label="选择记录">
            <h2>选择记录 <span>{filter !== "all" ? "符合筛选 " : ""}{records.length} 条</span></h2>
            <div>{choicesByJob}</div>
          </section>}
        </section>
        <section className={styles.reading} aria-label="技能材料与依据">
          {missingReturn ? <div className={styles.noRecords} role="status">
            {restoringPages || state.busy ? "正在查找原报告中的要求…" : <>
              <p>未在已读取的报告中找到原记录，请重新选择。</p>
              {records[0] && <button type="button" className="btn-secondary" onClick={() => setRecord(records[0])}>
                查看 {recordTime(records[0])} 的记录
              </button>}
            </>}
          </div> : !record || !report ? <p className={styles.noRecords}>当前筛选下没有可查看的记录。</p> : <>
            <div className={styles.readingHead}>
              <div><h2 className={styles.skillName}>{skill?.name || "未标注技能的要求"}</h2>
                {skill && <span>{skill.category}</span>}
                <p className={styles.skillFooter}>{(skill?.contexts ?? contexts).length} 条要求记录 · {skillJobCount(skill?.contexts ?? contexts)} 个岗位</p>
              </div>
              {records.length > 1 && !inlineRecords && <button type="button" className={styles.pickButton} aria-haspopup="dialog"
                onClick={() => picker.current?.showModal()}>选择记录 <span aria-hidden="true">⌄</span></button>}
            </div>
            {skill && <SavedDistribution skill={skill} />}
            <div className={styles.jobBar}>
              <div><strong>{displayJobTitle(record.jobTitle, record.jobId)}</strong> <time dateTime={record.createdAt}>{recordTime(record)}</time></div>
              {records.length > 1 && <div className={styles.pager}>
                <button type="button" aria-label="上一条记录" disabled={index <= 0} onClick={() => setRecord(records[index - 1])}>‹</button>
                <span>记录 {index + 1} / {records.length}</span>
                <button type="button" aria-label="下一条记录" disabled={index === records.length - 1} onClick={() => setRecord(records[index + 1])}>›</button>
              </div>}
            </div>
            <div aria-live="polite" className={styles.conclusion}>
              <div className={styles.contextMeta}>
                <h3 className={styles.selectedRequirement}>{record.item.requirementTitle}</h3>
                <span data-status={panoramaStatus(record.item.verdict)}>{PANORAMA_STATUS_LABELS[panoramaStatus(record.item.verdict)]}</span>
              </div>
              <p>{plainConclusion(record)}</p>
            </div>
            <div className={styles.materialBar}>
              <div>{picked ? <>{compactSourceLabel(picked.source, record.materials).material}{picked.reference && " · 参考材料，不计评级"}{picked.partial && " · 局部"}</> :
                record.materials.length ? <>{materialNames(record).slice(0, 2).join("、")}{record.materials.length > 2 && ` 等 ${record.materials.length} 份`}</> :
                  "原报告未列出材料"}</div>
              {evidence && evidence.sourceCount > 0 && <span>{evidence.sourceCount} 条引用 · {evidence.rows.length} 段材料</span>}
            </div>
            <div className={styles.sourceBar}>
              <span>{picked ? `${sourceRelativePath(picked.source)} · ${sourceRange(picked)}` : record.isLatestForJob && "该岗位最新报告"}</span>
              <button type="button" className={styles.cardEvidence} aria-haspopup="dialog" aria-controls="skill-evidence-drawer"
                id={`skill-evidence-${encodeURIComponent(skillKey)}`} aria-label={`${requiresDetail ? "查看材料依据" : "查看依据"}：${skill?.name ?? "未标注技能的要求"}`}
                disabled={loading} onClick={openEvidence}>{loading ? "正在读取…" : failure ? "重试读取依据" : requiresDetail ? "查看材料依据" : "核对报告来源"} <span aria-hidden="true">→</span></button>
            </div>
            {failure && <div role="alert" className={styles.contextNoSource}>
              {failure}
              {refresh && <button type="button" className="btn-secondary btn-compact" disabled={state.busy} onClick={refresh}>重新读取报告列表</button>}
            </div>}
            <footer className={styles.action}>
              <span>用这份报告练习如何讲清实现。</span>
              {practice && from && <Link prefetch={false} id="skill-practice" className="btn" href={practice}
                onNavigate={() => {
                  skillReturnPosition = { ownerId: report.candidateId, href: from, y: window.scrollY, chart, target: "practice" };
                  window.history.replaceState(window.history.state, "", from);
                }}>练习这项要求 <span aria-hidden="true">→</span></Link>}
            </footer>
            <dialog ref={dialog} id="skill-evidence-drawer" className={`job-workspace-drawer ${styles.evidenceDrawer}`}
              aria-labelledby="skill-evidence-title" onClose={restoreFocus}
              onClick={event => { if (event.target === event.currentTarget) dialog.current?.close(); }}>
              <div className="job-workspace-drawer-inner">
                <header className="job-workspace-drawer-heading">
                  <h2 id="skill-evidence-title" className="section-title">{skill?.name ?? "未标注技能的要求"} · 材料依据</h2>
                  <button type="button" className="btn-secondary" onClick={() => dialog.current?.close()}>关闭</button>
                </header>
                {!requiresDetail && <SelectedContext key={record.key} context={record} origin={origin ?? null} report={report}
                  restoredSource={sourceNumber} chart={chart} onSource={index => setSourcePick({ key: record.key, index })} />}
              </div>
            </dialog>
            {records.length > 1 && !inlineRecords && <dialog ref={picker} aria-labelledby="skill-picker-title" className={styles.picker}
              onClick={event => { if (event.target === event.currentTarget) picker.current?.close(); }}>
              <div><header><h2 id="skill-picker-title">选择记录</h2><button type="button" className="btn-secondary btn-compact" onClick={() => picker.current?.close()}>关闭</button></header>
                {choicesByJob}
              </div>
            </dialog>}
          </>}
        </section>
      </div>}
    </>}
  </div>;
}
