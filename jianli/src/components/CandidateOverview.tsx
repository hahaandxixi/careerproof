import type { CSSProperties, MouseEventHandler, ReactNode, Ref } from "react";
import { displayMaterialTitle, identityLabel } from "@/lib/demo-display-identity.js";
import type { ApplicationView } from "@/lib/api/client";
import { comparableRadarAxes } from "@/lib/application-comparison";
import { APPLICATION_STATUS_LABELS, VERDICT_LABELS } from "@/lib/verdict-display.js";
import {
  otherEvidenceBuckets, primaryEvidenceBuckets, type ApplicationEvidenceCounts,
  type EvidenceBucket, type EvidenceCandidate, type EvidenceCountRow,
} from "@/lib/application-evidence-counts";
import IdentityName from "./IdentityName";
import { frozenReport } from "./ApplicationFixedReport";
import styles from "./CandidateOverview.module.css";

const bucketLabels: Record<EvidenceBucket, string> = {
  supported: "有证据支持",
  claimed: "仅简历声明",
  gap: "材料待补充",
  unsupported: "规则暂未支持",
  unrecorded: "未记录判断",
  rejected: "本人已驳回",
  corrected: "本人标记修正",
};

const overviewLabels = {
  supported: bucketLabels.supported,
  claimed: bucketLabels.claimed,
  partial: "部分支持",
  missing: "证据不足",
  gap: bucketLabels.gap,
  unsupported: "未评估",
  unrecorded: "待核实",
};

export type EvidenceDrawer = { key: string; bucket: EvidenceBucket };
export type ScreeningSelection = Pick<EvidenceCandidate, "id" | "reportId"> & { key: string };

// Only compare complete, matching snapshots. Counts alone group partial and gap
// together and cannot establish that the two submissions used the same rules.
function differingRequirements(rows: EvidenceCountRow[], people: Map<string, EvidenceCandidate>, page: ApplicationView[]) {
  const differences = new Map<string, string>();
  const groups: ApplicationView[][] = [];
  for (const application of page) {
    const person = people.get(application.id);
    if (!person || person.status === "withdrawn" || application.status === "withdrawn" ||
      person.reportId !== application.reportId || person.candidateId !== application.candidateId) continue;
    const group = groups.find(items => comparableRadarAxes(items[0], application));
    if (group) group.push(application);
    else groups.push([application]);
  }
  for (const group of groups) {
    if (group.length < 2) continue;
    for (const row of rows) {
      const statuses = new Set<string>();
      for (const application of group) {
        const axis = application.dimensions.find(item => item.requirementId === row.requirementId);
        const verdict = axis?.verdict === "verified" ? "supported" : axis?.verdict;
        if (verdict !== "supported" && verdict !== "claimed_only" && verdict !== "partial" && verdict !== "gap") continue;
        const bucket = verdict === "claimed_only" ? "claimed" : verdict === "partial" ? "gap" : verdict;
        if (row.buckets[bucket].includes(application.id)) statuses.add(verdict);
      }
      if (statuses.size > 1) {
        // The two judgments share a single count and bar. Make the reason for
        // the difference visible even when the row appears to have one color.
        const split = statuses.has("partial") && statuses.has("gap");
        if (split || !differences.has(row.key)) {
          differences.set(row.key, split ? "有差异 · 部分支持与证据不足" : "有差异");
        }
      }
    }
  }
  return differences;
}

// Counts group partial and missing evidence together. Only a matching
// submission's own dimension can distinguish them. Review flags take priority.
function screeningBrief(bucket: EvidenceBucket, verdict?: string) {
  const label = bucketLabels[bucket];
  switch (bucket) {
    case "supported": return { label, reason: "报告记录了相关证据，是否覆盖整项要求仍需核对。", question: "中途遇到异常时，你怎么确认后续步骤还能正常完成？" };
    case "claimed": return { label, reason: "简历提到了这项经历，项目材料还缺少对应证据。", question: "能用一个实际例子，讲讲你当时是怎么做的吗？" };
    case "gap":
      if (verdict === "partial") return { label: overviewLabels.partial, reason: "现有材料只支持这项要求的一部分。", question: "材料里还没展示的部分，你会怎样验证结果？" };
      if (verdict === "gap") return { label: overviewLabels.missing, reason: "投递材料中的信息不足以确认这项要求。", question: "能提供一份作品或运行记录，说明这一步是怎么完成的吗？" };
      return { label, reason: "需要补充材料才能核对这项要求。", question: "还有哪些材料可以说明你的做法？" };
    case "unsupported": return { label: "未评估", reason: "报告规则暂不支持这项要求，需要人工核对。", question: "如果现场演示，你会怎样让别人核对结果？" };
    case "rejected": return { label, reason: "候选人已驳回这项判断，需核对原报告。", question: "报告里哪一点与你的实际经历不符？" };
    case "corrected": return { label, reason: "候选人已标记修正，需核对原报告。", question: "你想修正报告里的哪一点？" };
    case "unrecorded":
      if (verdict === "not_evaluated") return { label: "尚未评估", reason: "投递报告尚未评估这项要求，需人工核对。", question: "能用一次实际经历说明你的做法吗？" };
      return {
        label: verdict && !Object.hasOwn(VERDICT_LABELS, verdict) ? "待核实" : label,
        reason: "投递报告中没有可确认的本项判断。", question: "能用一次实际经历说明你的做法吗？",
      };
  }
}

export function SingleReadingSwitch({ technical = false, busy, onScreen, onVerify }: {
  technical?: boolean; busy: boolean; onScreen: MouseEventHandler<HTMLButtonElement>; onVerify(): void;
}) {
  return <fieldset className="pair-reading-switch" aria-label="单人核验阶段">
    <button type="button" aria-pressed={!technical} disabled={busy} onClick={onScreen}>HR 初筛</button>
    <button type="button" aria-pressed={technical} disabled={busy} onClick={onVerify}>技术核验</button>
  </fieldset>;
}

function EvidenceRoster({ title, label, candidates, compareIds, busy, closeRef, onClose, onToggleCandidate, onOpenCandidate }: {
  title: string;
  label: string;
  candidates: EvidenceCandidate[];
  compareIds: string[];
  busy: boolean;
  closeRef: Ref<HTMLButtonElement>;
  onClose(): void;
  onToggleCandidate(id: string): void;
  onOpenCandidate(candidate: EvidenceCandidate): void;
}) {
  return <section id="enterprise-evidence-roster" className={styles.roster} aria-labelledby="enterprise-evidence-roster-title"
    onKeyDown={event => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      onClose();
    }}>
    <header className={styles.rosterHeader}>
      <div>
        <h3 id="enterprise-evidence-roster-title">{title}</h3>
        <p>{label} · {candidates.length} 人</p>
      </div>
      <button type="button" ref={closeRef} className="btn-quiet" onClick={onClose}>关闭名单</button>
    </header>
    <ul>{candidates.map(candidate => {
      const checked = compareIds.includes(candidate.id);
      return <li key={candidate.id} id={`application-${candidate.id}`}>
        <div className={styles.rosterName}><button type="button" className={styles.candidate} data-overview-report={candidate.id}
          disabled={busy} title="打开固定报告" onClick={() => onOpenCandidate(candidate)}>
          <IdentityName name={candidate.candidateName} identityId={candidate.candidateId} />
        </button><span>{APPLICATION_STATUS_LABELS[candidate.status]}</span></div>
        <label><input type="checkbox" checked={checked} data-overview-choice={candidate.id}
          aria-label={`加入对照：${identityLabel(candidate.candidateName, candidate.candidateId)}`}
          disabled={busy || (!checked && compareIds.length >= 4)} onChange={() => onToggleCandidate(candidate.id)} />加入对照</label>
      </li>;
    })}</ul>
  </section>;
}

export default function CandidateOverview({ evidence, drawer, busy, filterActive, filters, shortlist, empty, headingRef,
  application, countsFailed, awaitingCounts, pageCandidates, pagination, opened, screening, onScreeningChange,
  closeRef, compareIds, onOpenBucket, onClose, onToggleCandidate, onOpenCandidate,
}: {
  evidence?: ApplicationEvidenceCounts;
  application?: ApplicationView;
  opened?: ApplicationView | null;
  screening?: ScreeningSelection;
  onScreeningChange(selection: ScreeningSelection): void;
  countsFailed?: boolean;
  awaitingCounts?: boolean;
  pageCandidates?: ApplicationView[];
  pagination?: ReactNode;
  drawer: EvidenceDrawer | null;
  busy: boolean;
  filterActive: boolean;
  filters: ReactNode;
  shortlist: ReactNode;
  empty: ReactNode;
  headingRef: Ref<HTMLHeadingElement>;
  closeRef: Ref<HTMLButtonElement>;
  compareIds: string[];
  onOpenBucket(selection: EvidenceDrawer): void;
  onClose(): void;
  onToggleCandidate(id: string): void;
  onOpenCandidate(candidate: EvidenceCandidate, requirementId: string, trigger?: "action" | "requirement"): void;
}) {
  const rows = evidence?.requirements ?? [];
  const people = new Map(evidence?.people.map(candidate => [candidate.id, candidate]));
  const current = rows.filter(row => row.basis === "current");
  const historical = rows.filter(row => row.basis !== "current");
  const selectedRow = rows.find(row => row.key === drawer?.key);
  const selectedIds = drawer?.key === "unplaced" ? evidence?.unplaced : drawer && selectedRow?.buckets[drawer.bucket];
  const open = Boolean(drawer && selectedIds?.length);
  const main = [...current, ...historical];
  const scaleMaximum = evidence?.people.length ?? 0;
  const candidate = evidence ? (scaleMaximum === 1 ? evidence.people[0] : undefined) : application;
  const single = candidate && candidate.status !== "withdrawn" && !empty ? candidate : undefined;
  const matches = (item: ApplicationView) => single && item.id === single.id && item.reportId === single.reportId &&
    item.candidateId === single.candidateId && item.status !== "withdrawn";
  const summary = application && matches(application) ? application : pageCandidates?.find(matches);
  const report = opened && matches(opened) ? frozenReport(opened) : undefined;
  const project = report?.materials?.find(material => material.kind === "project" && material.materialRole !== "reference");
  const reply = single?.status === "replied" ? summary?.replyText : null;
  const judgments = single ? main.flatMap(row => {
    const bucket = [...primaryEvidenceBuckets, ...otherEvidenceBuckets].find(key => row.buckets[key].includes(single.id));
    if (!bucket) return [];
    const verdict = summary?.dimensions.find(item => item.requirementId === row.requirementId)?.verdict;
    let group: keyof typeof overviewLabels = bucket === "rejected" || bucket === "corrected" ? "unrecorded" : bucket;
    if (bucket === "unrecorded" && verdict === "not_evaluated") group = "unsupported";
    if (bucket === "gap" && verdict === "partial") group = "partial";
    if (bucket === "gap" && verdict === "gap") group = "missing";
    return [{ row, bucket, group, ...screeningBrief(bucket, verdict) }];
  }) : [];
  const distribution = Object.entries(overviewLabels).flatMap(([group, label]) => {
    const total = judgments.filter(item => item.group === group).length;
    return total ? [{ group, label, total }] : [];
  });
  const active = (screening && screening.id === single?.id && screening.reportId === single.reportId
    ? judgments.find(item => item.row.key === screening.key) : undefined) ?? judgments[0];
  const requirementId = active?.row.requirementId ?? "";
  function verify() {
    if (single) onOpenCandidate(single, requirementId, active ? "requirement" : "action");
  }
  const many = !empty && scaleMaximum > 1;
  const different = many && pageCandidates?.length === scaleMaximum
    ? differingRequirements(current, people, pageCandidates) : new Map<string, string>();
  const ranked = main.map((row, index) => ({ row, index, differs: different.has(row.key) }))
    .sort((a, b) => Number(b.differs) - Number(a.differs));
  const checked = !!single && compareIds.includes(single.id);
  const progress = countsFailed ? "暂时无法读取逐项判断，请刷新授权投递后重试。" : awaitingCounts ? "正在读取逐项判断…" : "";

  function bucketOpen(row: EvidenceCountRow, bucket: EvidenceBucket) {
    return open && drawer?.key === row.key && drawer.bucket === bucket;
  }

  function toggleBucket(row: EvidenceCountRow, bucket: EvidenceBucket) {
    if (bucketOpen(row, bucket)) onClose();
    else onOpenBucket({ key: row.key, bucket });
  }

  function count(row: EvidenceCountRow, bucket: EvidenceBucket) {
    const number = row.buckets[bucket].length;
    const expanded = bucketOpen(row, bucket);
    const name = `${row.title} · ${bucketLabels[bucket]} ${number} 人`;
    const content = <><i className={styles.key} aria-hidden="true" /><strong>{number}</strong></>;
    return number ? <button key={bucket} type="button" className={styles.count} data-bucket={bucket}
      data-evidence-row={row.key} data-evidence-bucket={bucket} aria-label={name}
      aria-expanded={expanded} aria-controls={expanded ? "enterprise-evidence-roster" : undefined}
      onClick={() => toggleBucket(row, bucket)}>{content}</button>
      : <span key={bucket} className={styles.zero} data-bucket={bucket} role="img" aria-label={name}>{content}</span>;
  }

  function roster(title: string, label: string, requirementId: string) {
    if (!open || !selectedIds) return null;
    return <EvidenceRoster title={title} label={label}
      candidates={selectedIds.flatMap(id => people.get(id) ?? [])} compareIds={compareIds} busy={busy}
      closeRef={closeRef} onClose={onClose} onToggleCandidate={onToggleCandidate}
      onOpenCandidate={candidate => onOpenCandidate(candidate, requirementId)} />;
  }

  return <section className={styles.overview} aria-labelledby="enterprise-overview-title" aria-busy={busy}
    data-overview-state={single ? "single" : many ? "many" : empty ? "empty" : "list"}>
    <div className={styles.toolbar}>
      <header className={styles.header}>
        <h2 id="enterprise-overview-title" ref={headingRef} tabIndex={-1} className={single ? "sr-only" : undefined}>
          {single ? "岗位要求与证据" : many ? "证据人数" : "候选人总览"}
        </h2>
        {single && <SingleReadingSwitch busy={busy} onVerify={verify}
          onScreen={event => event.currentTarget.closest("section")?.querySelector<HTMLButtonElement>(
            '[data-overview-requirement][aria-pressed="true"], [data-overview-action]')?.focus()} />}
        {many && <ul className={styles.legend} aria-label="证据状态图例">
          {primaryEvidenceBuckets.map(bucket => <li key={bucket} data-bucket={bucket}>
            <i className={styles.key} aria-hidden="true" />{bucketLabels[bucket]}
          </li>)}
        </ul>}
        {many && <span className={styles.hint}>{different.size > 0 && <strong>已按差异排序 · </strong>}点击人数查看名单</span>}
      </header>
      <details className={styles.filters}>
        <summary>筛选投递{filterActive && <span className={styles.filterState}>已筛选</span>}</summary>
        {filters}
      </details>
    </div>
    {shortlist && <div className={styles.shortlist}>{shortlist}</div>}
    {single && <div className={styles.single}>
      <aside className={styles.profile} id={`application-${single.id}`}>
        <div className={styles.identity}>
          <p>候选人</p>
          <button type="button" data-overview-report={single.id} title="打开固定报告"
            aria-label={`${identityLabel(single.candidateName, single.candidateId)} · 打开固定报告`}
            disabled={busy} onClick={verify}>
            <IdentityName name={single.candidateName} identityId={single.candidateId} />
          </button>
          {summary?.createdAt && <p><time dateTime={summary.createdAt}>{new Date(summary.createdAt).toLocaleString("zh-CN", {
            year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
          })}</time> 投递</p>}
          <p>{APPLICATION_STATUS_LABELS[single.status]}{single.status !== "replied" && " · 企业未回复"}</p>
          {project ? <p>{displayMaterialTitle(project.title, project.id)}{project.versionNumber > 0 && <> · 第 {project.versionNumber} 版</>}</p>
            : !report && <p>材料版本见固定报告</p>}
        </div>
        {active && <div className={styles.question} aria-live="polite">
          <h3>面试时可以问 · {String(judgments.indexOf(active) + 1).padStart(2, "0")}</h3><p>{active.question}</p>
        </div>}
        {reply && <details className={styles.reply}>
          <summary>最近回复<span>{reply}</span></summary><p>{reply}</p>
        </details>}
        <label className={styles.choice}><input type="checkbox" checked={checked} data-overview-choice={single.id}
          aria-label={`加入对照：${identityLabel(single.candidateName, single.candidateId)}`}
          disabled={busy || (!checked && compareIds.length >= 4)} onChange={() => onToggleCandidate(single.id)} />加入对照</label>
      </aside>
      <div className={styles.reading}>
        <div className={styles.readingHead}>
          <h3>逐项核对</h3>
          <p>投递时的报告判断{judgments.length > 0 && <> · {judgments.length} 项</>}</p>
        </div>
        {!progress && judgments.length > 1 && <div className={styles.summary}>
          <ul className={styles.legend} aria-label="岗位要求分布">
            {distribution.map(({ group, label, total }) => <li key={group} data-bucket={group}>
              <i className={styles.key} aria-hidden="true" />{label} <strong>{total}</strong>
            </li>)}
          </ul>
          <div className={styles.distribution} aria-hidden="true">
            {distribution.map(({ group, total }) => <span key={group} data-bucket={group} style={{ flexGrow: total }} />)}
          </div>
        </div>}
        {progress && <p role="status">{progress}</p>}
        {!progress && !judgments.length && <p>未记录逐项判断，可打开固定报告核对。</p>}
        <ol className={styles.judgments}>{judgments.map(({ row, bucket, label }, index) => <li key={row.key}>
          <button type="button" data-bucket={bucket} data-overview-requirement={row.requirementId}
            aria-pressed={row.key === active?.row.key} aria-controls="screening-reason"
            disabled={busy} onClick={() => onScreeningChange({ id: single.id, reportId: single.reportId, key: row.key })}>
            <span className={styles.index}>{String(index + 1).padStart(2, "0")}</span>
            <span>{row.title}{row.basis !== "current" && <small>{row.basis === "historical" ? "历史要求" : "依据未确认"}</small>}</span>
            <span className={styles.verdict}>{label}</span>
          </button>
        </li>)}</ol>
        <div className={styles.reason}>
          <p id="screening-reason" aria-live="polite">{active?.reason}</p>
          <button type="button" data-overview-action={single.id} disabled={busy} onClick={verify}>
            {active ? "核对授权报告" : "打开固定报告"}<span aria-hidden="true"> →</span>
          </button>
        </div>
        {single.status === "submitted" && !report && <p className={styles.viewNote}>打开固定报告会记录企业查看。</p>}
      </div>
    </div>}
    {!empty && !single && progress && <div className={styles.pending}>
      <p role="status">{progress}</p>
      {pagination}
      <ul>{pageCandidates?.map(person => <li key={person.id}>
        <button type="button" className={styles.candidate} data-overview-report={person.id} disabled={busy}
          title="打开固定报告" onClick={() => onOpenCandidate(person, "")}>
          <IdentityName name={person.candidateName} identityId={person.candidateId} />
        </button>
        <span>{APPLICATION_STATUS_LABELS[person.status]}</span>
      </li>)}</ul>
    </div>}
    {many && (main.length > 0 || !!evidence?.unplaced.length) && <div className={styles.sheet} data-open={open}
      style={{ "--sheet-rows": main.length + (historical.length ? 1 : 0) + (evidence?.unplaced.length ? 1 : 0) } as CSSProperties}>
      {ranked.map(({ row, index, differs }) => {
        const otherCount = otherEvidenceBuckets.reduce((sum, bucket) => sum + row.buckets[bucket].length, 0);
        const remaining = scaleMaximum - primaryEvidenceBuckets.reduce((sum, bucket) => sum + row.buckets[bucket].length, 0);
        return <div key={row.key} className={styles.entry}>
          {historical.length > 0 && index === current.length && <h3 className={styles.historical}>其他冻结要求</h3>}
          <div className={styles.statistics} data-differs={differs}>
            <div className={styles.requirement}>
              <span className={styles.index}>{String(index + 1).padStart(2, "0")}</span>
              <h3>{row.title}</h3>
              {differs && <span className={styles.difference}>{different.get(row.key)}</span>}
              {row.basis !== "current" && <span className={styles.basis}>{row.basis === "historical" ? "历史要求" : "依据未确认"}</span>}
            </div>
            <div className={styles.numbers} role="group" aria-label={row.title}>
              {primaryEvidenceBuckets.map(bucket => count(row, bucket))}
            </div>
            <div className={styles.distribution} data-evidence-distribution={row.key} data-scale-maximum={scaleMaximum}>
              {primaryEvidenceBuckets.filter(bucket => row.buckets[bucket].length > 0).map(bucket =>
                <button key={bucket} type="button" tabIndex={-1} className={styles.segment} data-bucket={bucket}
                  style={{ flexGrow: row.buckets[bucket].length }}
                  aria-label={`${row.title} · 展开${bucketLabels[bucket]}名单`}
                  aria-expanded={bucketOpen(row, bucket)} onClick={() => toggleBucket(row, bucket)} />)}
              {remaining > 0 && <span className={styles.remainder} aria-hidden="true" style={{ flexGrow: remaining }} />}
            </div>
            {otherCount > 0 && <div className={styles.other}>
              {otherEvidenceBuckets.filter(bucket => row.buckets[bucket].length > 0).map(bucket => <button type="button"
                key={bucket} data-evidence-row={row.key} data-evidence-bucket={bucket}
                aria-expanded={open && drawer?.key === row.key && drawer.bucket === bucket}
                onClick={() => drawer?.key === row.key && drawer.bucket === bucket ? onClose() : onOpenBucket({ key: row.key, bucket })}>
                {bucketLabels[bucket]} {row.buckets[bucket].length} 人
              </button>)}
            </div>}
          </div>
          {drawer?.key === row.key && roster(row.title, bucketLabels[drawer.bucket], row.requirementId)}
        </div>;
      })}
      {!!evidence?.unplaced.length && <div className={styles.entry}>
        <div className={styles.other}><button type="button" data-evidence-row="unplaced" data-evidence-bucket="unrecorded"
          aria-expanded={open && drawer?.key === "unplaced"}
          onClick={() => drawer?.key === "unplaced" ? onClose() : onOpenBucket({ key: "unplaced", bucket: "unrecorded" })}>
          未记录逐项判断 {evidence.unplaced.length} 人
        </button></div>
        {drawer?.key === "unplaced" && roster("未记录逐项判断", "授权投递", "")}
      </div>}
    </div>}
    {empty}
  </section>;
}
