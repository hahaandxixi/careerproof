"use client";

import { evidenceWorkspace } from "@/lib/evidence-workspace";
import { displayMaterialTitle } from "@/lib/demo-display-identity.js";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, errorMessage, type MaterialVersion } from "@/lib/api/client";
import type { MatchReport, ReportItem } from "@/lib/api/domain";
import AccessGate, { ErrorNotice } from "./AccessGate";
import { createReportReviewSession, initialReportReviewState } from "@/lib/report-review-session";
import { useAuth } from "./AuthProvider";
import ReportPaperHeader from "./ReportPaperHeader";
import { readReportComparisonReturn, reportBackLink, reportReturnOrigin } from "@/lib/report-navigation";
import ReportComparisonPanel from "./ReportComparisonPanel";
import McpAccessPanel from "./McpAccessPanel";
import { matchedReport } from "@/lib/matching-funnel";
import ReportAgentEvidence from "./ReportAgentEvidence";
import ReportEvidenceTimeline from "./ReportEvidenceTimeline";
import { ReportAuthorization, useReportDelivery } from "./ApplicationSubmit";
import ReportSupplementUpload from "./ReportSupplementUpload";
import ReportEvidenceWorkspace from "./ReportEvidenceWorkspace";
import ReportRequirementReading from "./ReportRequirementReading";
import ReportRequirementHeatmap from "./ReportRequirementHeatmap";
import EvidenceLink from "./EvidenceLink";
import { COMPLETE_REQUIREMENT_LIST, bonusRequirementIds, filterForRequirement, initialWorkspaceFilter, workspaceRequirements, type WorkspaceFilter } from "@/lib/report-workspace";
import ReportSections from "./ReportSections";
import ProjectFileReader from "./ProjectFileReader";
import { RequirementSupplementTarget } from "./RequirementSupplement";
import { materialReportContext, readWorkspaceFilter } from "@/lib/material-report-link";
import ReportCareerAdvice from "./ReportCareerAdvice";
import styles from "./ReportDetail.module.css";

import { initialReportRequirement, reportAnchorId, reportEntryRequirement, reportMaterialTarget } from "@/lib/report-reader";


const REVIEW_LABELS: Record<string, string> = { pending: "待核对", accepted: "已采纳", rejected: "已驳回", corrected: "已修正" };
const REPORT_SECTION_HASHES = new Set(["#report-matching", "#report-materials", "#report-supplement", "#report-sharing", "#application-submit", "#report-material-versions", "#report-comparison"]);

type PinnedMaterial = MatchReport["materials"][number];

/** The job's own required flags, read only for a long requirement list.
    Unknown or unreadable flags keep the authored order; weight never sorts. */
function useBonusRequirementIds(report?: MatchReport | null) {
  const jobId = report?.jobId;
  const needed = (report?.items.length ?? 0) > COMPLETE_REQUIREMENT_LIST;
  const [ids, setIds] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    if (!needed || !jobId) return;
    let active = true;
    api.getJob(jobId).then(job => { if (active) setIds(bonusRequirementIds(job)); }, () => { /* Keep the authored order. */ });
    return () => { active = false; };
  }, [jobId, needed]);
  return needed ? ids : undefined;
}

function ReportMaterialLedger({ materials }: { materials: PinnedMaterial[] }) {
  const [libraryVersions, setLibraryVersions] = useState<{ kind: string; versions: MaterialVersion[] }[]>([]);
  const hasProjects = materials.some(material => material.kind === "project");
  const hasResumes = materials.some(material => material.kind === "resume");

  useEffect(() => {
    let active = true;
    // Both collections are optional context. Only an exact pinned id proves
    // that the versions in a library row belong to the same material.
    const load = async () => {
      const [projects, resumes] = await Promise.allSettled([
        hasProjects ? api.listProjects() : [],
        hasResumes ? api.listResumes() : [],
      ]);
      if (!active) return;
      setLibraryVersions([
        ...(projects.status === "fulfilled" ? projects.value.map(({ versions }) => ({ kind: "project", versions })) : []),
        ...(resumes.status === "fulfilled" ? resumes.value.map(({ versions }) => ({ kind: "resume", versions })) : []),
      ]);
    };
    void load();
    return () => { active = false; };
  }, [hasProjects, hasResumes]);

  return <section id="report-material-versions" className="report-rail-card report-material-ledger" aria-labelledby="report-material-versions-heading">
    <header className="report-rail-header">
      <h2 id="report-material-versions-heading">报告引用的材料</h2>
      {materials.length > 0 && <span className="report-pinned-badge">固定版本</span>}
    </header>
    {materials.length > 0 ? <ul>{[...materials].sort((a, b) => Number(b.kind === "project") - Number(a.kind === "project")).map(material => {
      const record = libraryVersions.find(entry => entry.kind === material.kind && entry.versions.some(version => version.id === material.id));
      const latest = record?.versions.reduce((previous, version) => version.versionNumber > previous.versionNumber ? version : previous);
      const newVersion = latest && latest.versionNumber > material.versionNumber;
      const type = material.kind === "project" ? "项目源码" : material.kind === "resume" ? "简历" : "材料";
      const title = displayMaterialTitle(material.title, material.id);
      return <li key={`${material.kind}-${material.id}`}>
        <span className="report-ledger-title">
          <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.2"><path d="M4 2h5l3 3v9H4zM9 2v3h3M6 8h4m-4 3h4" /></svg>
          <span>
            <span className="report-ledger-type">{type} <span className="report-ledger-version">第 {material.versionNumber} 版</span></span>
            {title !== type && <span>{title}</span>}
            {material.materialRole === "reference" && <span>{title !== type && " · "}第三方参考</span>}
          </span>
        </span>
        {newVersion ? <span data-newer>材料库已有第 {latest.versionNumber} 版</span> : latest?.id === material.id && <span>已同步</span>}
      </li>;
    })}</ul> : <p className="report-radar-scale">这份报告没有记录固定材料版本。</p>}
  </section>;
}
type ReportProps = {
  id: string;
  renderSelectedAction?: (report: MatchReport, requirementId: string) => React.ReactNode;
};

/** Use only the current filter's saved findings for the suggested next step. */
export function ReportBrief({ report, selectedRequirementId, student = false, onSelect, filter = "all" }: {
  filter?: WorkspaceFilter;
  report: MatchReport;
  selectedRequirementId?: string | null;
  student?: boolean;
  onSelect?: (id: string) => void;
}) {
  if (!report.items.length) return <p role="status">还没有保存逐项岗位要求，请核对处理记录。<Link className="ml-2 text-brand-ink underline" href={report.jobId ? `/jobs/${encodeURIComponent(report.jobId)}` : "/jobs"}>返回岗位</Link></p>;
  const { supported, gaps, other } = evidenceWorkspace(workspaceRequirements(report.items, filter));
  const clues = gaps.filter(item => item.evidenceList?.some(source => source.provenance !== "reference"));
  const highlights = (supported.length ? supported : clues).slice(0, 2);
  const missing = gaps.filter(item => !clues.includes(item));
  const focus = missing[0] ?? gaps[0] ?? other[0];
  const shortName = (item: ReportItem) => item.skill || item.requirementTitle || "岗位要求";
  const select = (id: string) => (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (!onSelect || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onSelect(id);
  };
  if (student) {
    const target = focus ?? supported[0];
    if (!target) return null;
    return <p>
      {focus && supported.length > 0 && `${shortName(supported[0])} 已有依据，`}
      <a href={`#requirement-${target.requirementId}`} data-report-next="" onClick={select(target.requirementId)}>
        {gaps.length ? `查看 ${shortName(target)} 缺口` : `核对 ${shortName(target)} 依据`} →
      </a>
    </p>;
  }
  return <section className={styles.brief} aria-label="岗位匹配简报">
    <div>
      <h2>{supported.length ? `材料优势 · ${supported.length} 项` : "可核对的线索"}</h2>
      {highlights.length ? <p>{highlights.map((item, i) => <span key={item.requirementId}>
        {i > 0 && "、"}<a href={`#requirement-${item.requirementId}`} title={item.requirementTitle}
          data-brief-link={supported.length ? "strength" : "clue"}
          aria-current={selectedRequirementId === item.requirementId || undefined}
          onClick={select(item.requirementId)}>{shortName(item)}</a>
      </span>)}{!supported.length && " 片段待核实"}</p> : <p>暂未定位到直接依据</p>}
    </div>
    <div>
      <h2>材料缺口 · {gaps.length} 项</h2>
      <p>{gaps.length ? (missing.length ? missing : gaps).slice(0, 2).map(shortName).join("、") +
        (missing.length ? " 缺少项目佐证" : " 需要核对") : "暂无待补材料"}
        {other.length > 0 && ` · ${other.length} 项需复核`}</p>
    </div>
    <div>
      <h2>下一步</h2>
      {focus ? <a className={styles.briefNextLink} href={`#requirement-${focus.requirementId}`}
        data-report-next="" onClick={select(focus.requirementId)}>核对 {shortName(focus)} 依据 →</a>
        : <p>核对材料引用位置</p>}
    </div>
  </section>;
}

export default function ReportDetail({ id, renderSelectedAction }: ReportProps) {
  const { user } = useAuth();
  return <AccessGate><ReportWorkspace key={`${user?.id}:${user?.role}:${id}`} id={id} renderSelectedAction={renderSelectedAction}/></AccessGate>;
}
function ReportWorkspace({ id, renderSelectedAction }: ReportProps) {
  const { user } = useAuth();
  const params = useSearchParams();
  const compareBase = params.get("compareBase") || "";
  const linkedRequirement = params.get("requirement");
  const linkedFilter = params.get("filter");
  const origin = reportReturnOrigin(params.get("from"));
  const back = reportBackLink(origin);
  const [state, setState] = useState(initialReportReviewState);
  const [reviewNotes, setReviewNotes] = useState<Record<string, string>>({});
  const [reportFilter, setReportFilter] = useState<WorkspaceFilter>();
  const [narrowReading, setNarrowReading] = useState(false);
  const [activeRequirementId, setActiveRequirementId] = useState<string | null | undefined>(undefined);
  const [readingAnchor, setReadingAnchor] = useState<string | null>(null);
  const [highlight, setHighlight] = useState<string | null>(null);
  const [openSourceRequirementId, setOpenSourceRequirementId] = useState<string | null>(null);
  const student = user?.role === "student";
  const delivery = useReportDelivery(student ? state.report?.jobId : undefined);
  const comparisonDisclosure = useRef<HTMLDetailsElement>(null);
  const [hasComparison, setHasComparison] = useState(false);
  useLayoutEffect(() => {
    const report = state.report;
    const section = comparisonDisclosure.current;
    if (!section || !report || user?.role !== "student") return;
    if (compareBase || window.location.hash === "#report-comparison" || readReportComparisonReturn({
      ownerId: user.id, candidateId: report.candidateId, jobId: report.jobId, reportId: report.id,
    })) section.open = true;
  }, [compareBase, state.report, user?.id, user?.role]);
  const readingLocation = useRef<string | null>(null);
  const changeSourceExpanded = useCallback((requirementId: string, expanded: boolean) => {
    setOpenSourceRequirementId(previous => expanded ? requirementId : previous === requirementId ? null : previous);
  }, []);
  const session = useMemo(() => createReportReviewSession(id, {
    get: api.getReport, review: api.reviewEvidence, errorMessage,
  }, setState), [id]);
  useEffect(() => { session.activate(); void session.load(); return () => session.dispose(); }, [session]);
  useEffect(() => {
    if (!student) return;
    const media = window.matchMedia("(max-width: 639px)");
    const sync = () => setNarrowReading(media.matches);
    sync();
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, [student]);
  useEffect(() => {
    if (!state.report) return;
    const report = state.report;
    const items = report.items;
    const initial = student ? null : initialReportRequirement(items);
    const sync = (event?: Event) => {
      // App Router also publishes our own pushState to useSearchParams.
      if (student && !event && readingLocation.current === window.location.href) return;
      const previous = readingLocation.current ? new URL(readingLocation.current) : null;
      readingLocation.current = window.location.href;
      const { hash, search } = window.location;
      if (student) setReadingAnchor(reportAnchorId(hash));
      if (student && previous?.search === search &&
        (REPORT_SECTION_HASHES.has(hash) || hash.startsWith("#report-materials/") ||
          (!hash && (REPORT_SECTION_HASHES.has(previous.hash) || previous.hash.startsWith("#report-materials/") ||
            (event?.type === "hashchange" && !previous.hash))))) return;
      const locationParams = new URLSearchParams(window.location.search);
      const savedFilter = readWorkspaceFilter(locationParams.get("filter"));
      const selectedSource = student && hash.startsWith("#report-materials/")
        ? reportMaterialTarget(report, reportAnchorId(hash) ?? "") : null;
      const fromLocation = selectedSource?.requirementId ?? reportEntryRequirement(items, hash, search);
      if (fromLocation) {
        setActiveRequirementId(fromLocation);
        setOpenSourceRequirementId(previous => previous === fromLocation ? previous : null);
        // A direct link can open a requirement outside the saved filter.
        const filter = savedFilter ?? (student || items.length <= COMPLETE_REQUIREMENT_LIST ? "all" : initialWorkspaceFilter(items));
        setReportFilter(student ? filter : filterForRequirement(items, filter, fromLocation));
        return;
      }
      if (student) {
        setReportFilter(savedFilter ?? undefined);
        if (event?.type !== "hashchange" || !window.location.hash || locationParams.has("requirement")) {
          setActiveRequirementId(null);
          setOpenSourceRequirementId(null);
        }
        return;
      }
      if (savedFilter) {
        setReportFilter(savedFilter);
        const visible = workspaceRequirements(items, savedFilter);
        setActiveRequirementId(previous => !window.location.hash && locationParams.get("requirement") === ""
          ? null : visible.find(item => item.requirementId === previous)?.requirementId ?? visible[0]?.requirementId ?? null);
        return;
      }
      if (!window.location.hash) {
        setActiveRequirementId(initial);
        setReportFilter(undefined);
        return;
      }
      // Section and unknown legacy anchors do not invent a second selection.
      // A zero-result filter has already cleared the shared selection explicitly.
      setActiveRequirementId(previous => previous === undefined ? initial : previous);
    };
    sync();
    window.addEventListener("hashchange", sync);
    window.addEventListener("popstate", sync);
    return () => { window.removeEventListener("hashchange", sync); window.removeEventListener("popstate", sync); };
  }, [state.report, student, linkedRequirement, linkedFilter]);
  const bonusIds = useBonusRequirementIds(state.report);
  const { report, error, reviewing, issues, needsSync } = state;
  useEffect(() => {
    if (student && report?.id === id) matchedReport(id, report.jobId, report.materials.map(item => item.id));
  }, [student, report, id]);
  if (error) return <div className="space-y-3"><ErrorNotice message={error} retry={() => void session.load()} /><Link className="btn-secondary" href={back.href}>返回{back.label}</Link></div>;
  if (!report) return <p role="status" className="py-12 text-center text-slate-500">正在加载报告…</p>;
  const projectMaterials = report.materials.filter(material => material.kind === "project");
  const canReview = student && report.items.some(item => item.evidenceId);
  const { gaps } = evidenceWorkspace(report.items);
  const supplementItems = report.items.filter(item => gaps.includes(item));
  const supplementTarget = supplementItems.find(item => readingAnchor === `supplement-${item.requirementId}`);
  const referenceCount = report.items.reduce((count, item) => count + item.evidenceList.filter(evidence => evidence.provenance === "reference").length, 0);
  const radarRequirementId = activeRequirementId === undefined
    ? student ? null : initialReportRequirement(report.items)
    : activeRequirementId;
  const filter = reportFilter ?? (student || report.items.length <= COMPLETE_REQUIREMENT_LIST ? "all" : initialWorkspaceFilter(report.items));
  const materialContext = materialReportContext(report.id, undefined, undefined, filter, origin);
  const updateReadingSelection = (next: WorkspaceFilter, requirementId: string | null, mode: "pushState" | "replaceState" = "pushState") => {
    setReportFilter(next);
    setReadingAnchor(null);
    setActiveRequirementId(requirementId);
    setOpenSourceRequirementId(previous => previous === requirementId ? previous : null);
    const url = new URL(window.location.href);
    url.searchParams.set("filter", next);
    url.searchParams.set("requirement", requirementId ?? "");
    url.hash = "";
    readingLocation.current = url.href;
    if (url.href !== window.location.href) window.history[mode](window.history.state, "", url);
  };
  const changeFilter = (next: WorkspaceFilter) => {
    setHighlight(null);
    const matches = workspaceRequirements(report.items, next);
    const selection = matches.find(item => item.requirementId === radarRequirementId) ?? (student ? undefined : matches[0]);
    updateReadingSelection(next, selection?.requirementId ?? null);
  };
  const chooseRequirement = (id: string | null) => {
    updateReadingSelection(!student && id ? filterForRequirement(report.items, filter, id) : filter, id);
  };
  const chooseOverviewRequirement = (id: string) => {
    chooseRequirement(id);
    setOpenSourceRequirementId(null);
  };
  const review = (requirementId: string, status: "pending" | "accepted" | "rejected" | "corrected") =>
    session.review(requirementId, status, reviewNotes[requirementId] ?? report.items.find(item => item.requirementId === requirementId)?.reviewerNote ?? undefined);
  const studentOverview = student ? <ReportRequirementHeatmap items={report.items} filter={filter}
    selectedRequirementId={radarRequirementId} onRequirementChange={id => {
      if (workspaceRequirements(report.items, filter).some(item => item.requirementId === id)) chooseOverviewRequirement(id);
    }}
    highlight={highlight} onHighlight={setHighlight} /> : null;
  const brief = <ReportBrief report={report} selectedRequirementId={radarRequirementId} student={student} filter={filter} onSelect={chooseOverviewRequirement} />;
  const comparison = user?.role === "student" ? <details ref={comparisonDisclosure} hidden={!hasComparison && !compareBase && readingAnchor !== "report-comparison"} className="report-comparison-disclosure">
    <summary>报告版本对比</summary>
    <div id="report-comparison" className="scroll-mt-24"><ReportComparisonPanel report={report} onAvailabilityChange={setHasComparison} ownerId={user.id} initialBaseId={compareBase} origin={origin} revision={JSON.stringify(report.items.map(item => [item.confirmationStatus, item.confirmedAt, item.reviewerNote]))} /></div>
  </details> : null;
  const audit = (
    <details className={`${styles.auditDrawer} report-audit-drawer`} id="report-audit">
      <summary className={styles.auditSummary}>
        <strong>核验记录</strong>
      </summary>
      <div className={styles.auditBody}>
        {canReview && <section className={styles.auditReviews} aria-label="按岗位要求核对证据">
          {report.items.map((item, index) => item.evidenceId && <details key={item.requirementId}>
            <summary id={`judgement-${item.requirementId}`} className="scroll-mt-24">
              要求 {String(index + 1).padStart(2, "0")} · {item.requirementTitle || item.skill}
              <span> · {REVIEW_LABELS[item.confirmationStatus ?? "pending"]}</span>
            </summary>
            <textarea aria-label={`${item.requirementTitle}的证据意见`} className="mt-3 min-h-20 w-full rounded-lg border border-slate-200 bg-white p-3 text-sm"
              maxLength={1000} placeholder="可选：记录采纳、驳回或修正原因"
              value={reviewNotes[item.requirementId] ?? item.reviewerNote ?? ""}
              onChange={event => setReviewNotes(notes => ({ ...notes, [item.requirementId]: event.target.value }))} />
            <div className="mt-3 flex flex-wrap gap-2">
              <button className="btn-secondary" disabled={reviewing !== null || needsSync} onClick={() => review(item.requirementId, "accepted")}>采纳证据</button>
              <button className="btn-secondary" disabled={reviewing !== null || needsSync} onClick={() => review(item.requirementId, "rejected")}>驳回证据</button>
              <button className="btn-secondary" disabled={reviewing !== null || needsSync} onClick={() => review(item.requirementId, "corrected")}>标记已修正</button>
              {item.confirmationStatus !== "pending" && <button className="btn-quiet" disabled={reviewing !== null || needsSync}
                onClick={() => review(item.requirementId, "pending")}>恢复待核对</button>}
            </div>
            <p className="mt-2 text-xs leading-6 text-slate-600">驳回或标记修正：将更新当前报告的证据展示，已投递快照不变。</p>
            {reviewing === item.requirementId && <p role="status" className="mt-2 text-sm text-slate-600">正在同步核对记录…</p>}
            {issues[item.requirementId] && <div role="alert" className="mt-3 space-y-2 text-sm text-rose-800">
              <p>{issues[item.requirementId].message}</p>
              {issues[item.requirementId].readRequired && <button type="button" className="btn-secondary" disabled={reviewing !== null}
                onClick={() => void session.refresh(item.requirementId)}>重新读取核对记录</button>}
            </div>}
            {item.confirmedAt && <p className="mt-2 text-xs text-slate-500">核对时间：{new Date(item.confirmedAt).toLocaleString("zh-CN")}</p>}
          </details>)}
        </section>}
        {!student && <ReportEvidenceTimeline report={report} showRetrievalChip={false} />}
      </div>
    </details>
  );
  return <div className={`review-workspace report-recording-layout report-desk layout-closeout applicant-report-workspace min-w-0 ${studentOverview ? styles.workspace : ""}`}>
    <ReportSections header={<ReportPaperHeader report={report} backHref={back.href} backLabel={back.label} compact={narrowReading} student={student} shared={!!delivery.record} />} sections={[
      { id: "report-matching", label: "岗位对照", content: <>
    {referenceCount > 0 && <aside className="report-overview-notice rounded-xl border border-sky-200 bg-sky-50 p-4 text-sm leading-7 text-sky-950">含 {referenceCount} 条第三方参考，仅供技术参考，不计入个人评级。</aside>}
    {!student && brief}
    <ReportEvidenceWorkspace key={`requirements-${report.id}`} report={report} overview={studentOverview} selectedRequirementId={radarRequirementId} onRequirementChange={chooseRequirement} filter={filter} onFilterChange={changeFilter}
      bonusIds={bonusIds}
      comparison={student ? { report, anchor: readingAnchor, highlight, onHighlight: setHighlight, advice: brief } : undefined} openSourceRequirementId={openSourceRequirementId} onSourceExpandedChange={changeSourceExpanded}>{report.items.map(item => {
      const hasSupplement = student && supplementItems.includes(item);
      return <article id={`requirement-${item.requirementId}`} key={item.requirementId} className={`requirement-reading-panel workspace-sheet scroll-mt-24 ${item.evidenceList.length ? "requirement-has-sources" : ""}`}>
      <ReportRequirementReading report={report} item={item} canOpenMaterial={user?.role === "student"} narrowReading={narrowReading} filter={filter} origin={origin}
        onMaterialOpen={() => updateReadingSelection(filter, item.requirementId, "replaceState")} />
      {student && radarRequirementId === item.requirementId && renderSelectedAction?.(report, item.requirementId)}
      {hasSupplement && <EvidenceLink className="report-evidence-link report-supplement-link" targetId={`supplement-${item.requirementId}`}>补充{item.skill || "项目"}证明 →</EvidenceLink>}
      {(!student || !item.evidenceId) && <div id={`judgement-${item.requirementId}`} />}
    </article>;
    })}</ReportEvidenceWorkspace>

    {student ? <div className="job-comparison-note">
      <span>依据本次材料生成 · 材料不足不代表你不会</span>
      {comparison}
      <details className={styles.materialTool}>
        <summary>查看 {report.materials.length} 份材料</summary>
        <ReportMaterialLedger materials={report.materials} />
      </details>
      <details className={styles.moreTools}>
        <summary>更多</summary>
        <div className={styles.auditBody}>
          {audit}
          <McpAccessPanel key={id} reportId={id} />
        </div>
      </details>
    </div> : audit}
    <ReportAgentEvidence report={report} canGrow={user?.role === "student"} />
    {!!report.visualClaims?.length && <details className="panel report-visual-claims"><summary className="cursor-pointer font-semibold">报告生成时的视觉记录 <span className="font-normal text-slate-600">· 仅供核对，不计入评级</span></summary><div className="mt-3 space-y-3">{report.visualClaims.map(visual => <div key={visual.id} className="rounded-lg bg-slate-50 p-3 text-sm leading-6"><p>{visual.reviewStatus === "accepted" ? "本人已采纳描述" : visual.reviewStatus === "rejected" ? "本人已驳回描述" : "待本人核对"}</p>{visual.observations?.observations.map((item, index) => <p key={index}>{item.description} · 待核验：{item.needs_verification}</p>)}{user?.role === "student" && <Link className="text-brand-ink underline" href={`/materials/project/${visual.projectVersionId}?${materialContext}`}>查看原图与当前核对状态 →</Link>}</div>)}</div></details>}
      </> },
      { id: "report-materials", label: "材料来源", defer: true, renderSource: student ? anchor => {
        const target = reportMaterialTarget(report, anchor);
        if (!target) return <p role="status">无法定位这条引用，请在材料来源中核对固定版本。</p>;
        const { material, fileId, lineStart, lineEnd } = target;
        return <ul><li className="panel space-y-2">
          <h3 className="text-lg font-semibold">{displayMaterialTitle(material.title, material.id)} · 第 {material.versionNumber} 版</h3>
          {target.reference && <p>第三方参考 · 不证明本人实践</p>}
          <ProjectFileReader key={anchor} id={material.id} inReport initialFileId={fileId} initialLineStart={lineStart} initialLineEnd={lineEnd} />
        </li></ul>;
      } : undefined, content: <>
        <h2 className="section-title">固定项目版本</h2>
        {projectMaterials.length > 0 ? <ul className="space-y-4">{projectMaterials.map(material => <li key={material.id} className="panel space-y-2">
          <h3 className="text-lg font-semibold">{displayMaterialTitle(material.title, material.id)} · 第 {material.versionNumber} 版</h3>
          {material.materialRole === "reference" && <p>第三方参考 · 不证明本人实践</p>}
          {user?.role === "student" && <ProjectFileReader id={material.id} inReport />}
        </li>)}</ul> : <p className="reading-copy">这份报告没有记录固定项目版本。</p>}
      </> },
      ...(user?.role === "student" ? [
        { id: "report-supplement", label: "补充项目证明", content: <>
          <h2 className="section-title">补充项目证明 · {supplementItems.length} 项</h2>
          {supplementItems.length > 0 && <ReportSupplementUpload key={report.id} report={report} items={supplementItems} target={supplementTarget} userId={user.id} />}
          <ReportCareerAdvice report={report} planId={params.get("careerPlan") ?? undefined} jobId={params.get("careerJob") ?? report.jobId} />
          {report.items.filter(item => !supplementItems.includes(item)).map(item =>
            <span key={item.requirementId} id={`growth-${item.requirementId}`} className="block scroll-mt-24" />)}
          {supplementItems.length === 0 ? <div className="panel space-y-3"><p className="text-sm leading-6 text-slate-700">当前没有需要补充的材料。</p><Link className="btn inline-flex min-h-11 items-center" href="#report-sharing">{delivery.record ? "查看授权" : "前往投递授权"}</Link></div> : <>
            {supplementItems.slice(0, 3).map(item => <RequirementSupplementTarget key={item.requirementId} report={report} item={item} targeted={item === supplementTarget} />)}
            {supplementItems.length > 3 && <details>
              <summary className="disclosure">其余 {supplementItems.length - 3} 项指南</summary>
              {supplementItems.slice(3).map(item => <RequirementSupplementTarget key={item.requirementId} report={report} item={item} targeted={item === supplementTarget} />)}
            </details>}
          </>}
        </> },
        { id: "report-sharing", label: delivery.record ? "查看授权" : "投递授权", defer: true, content: (active: boolean) => <ReportAuthorization active={active} delivery={delivery} key={`${report.id}:${report.reviewRevision}`} report={report} blocked={reviewing !== null || needsSync} onRefresh={() => void session.load()} /> },
      ] : []),
    ]} />
  </div>;
}
