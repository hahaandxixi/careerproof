import Link from "next/link";
import { useEffect, useState, type ReactNode, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { ApplicationView } from "@/lib/api/client";
import type { MatchReport, ReportEvidence, ReportItem } from "@/lib/api/domain";
import { sourceRelativePath } from "@/lib/source-label";
import { rankedTickets, reviewTickets } from "@/lib/departments";
import type { TechnicalAxis } from "@/lib/scheduling";
import { displayJobTitle, displayMaterialTitle, identityLabel } from "@/lib/demo-display-identity.js";
import EvidenceSnippet from "./EvidenceSnippet";
import styles from "./TechnicalReview.module.css";

type Props = { application: ApplicationView; report: MatchReport };
type Axes = { axes: TechnicalAxis[]; onChoose: (id: string) => void };
const nameOf = (row: ApplicationView) => identityLabel(row.candidateName, row.candidateId);
const jobOf = (row: ApplicationView) => displayJobTitle(row.jobTitle, row.jobId);
const dayOf = (value: string) => new Date(value).toLocaleDateString("zh-CN", { month: "long", day: "numeric" });

export function reviewQueueOrigin() {
  const origin = typeof window !== "undefined" && new URLSearchParams(window.location?.search).get("queue");
  return origin === "job-mine" || origin === "job-rating" || origin === "rating" || origin === "job-interviews" || origin === "interviews" ? origin : "";
}

export function rankQuery() {
  const value = typeof window === "undefined" ? null : new URLSearchParams(window.location?.search).get("top");
  return value && ["0","3","5","10"].includes(value) ? value : null;
}

type RailPerson = { heading?: string; id: string; name: string; day: string };

export function CandidateRail({ jobId, selected, onSelect }: {
  jobId: string; selected: string; onSelect: (id: string) => void;
}) {
  const origin = reviewQueueOrigin();
  const top = rankQuery();
  const [people, setPeople] = useState<RailPerson[]>([]);
  const [failed, setFailed] = useState(false);
  const [limit, setLimit] = useState(20);
  const [more, setMore] = useState(false);
  useEffect(() => {
    let seq = 0;
    const read = async () => {
      const attempt = ++seq;
      if (document.hidden) { setPeople([]); setMore(false); return; }
      try {
        const tickets = await reviewTickets(jobId);
        if (attempt !== seq || document.hidden) return;
        const rows = tickets.filter(ticket => ticket.state === "mine" && ticket.jobId === jobId);
        const mine = top === null ? rows : rankedTickets(rows, Number(top));
        setMore(mine.length > limit);
        setPeople(mine.slice(0, limit).map((row, index) => ({
          id: row.applicationId, name: row.candidateName?.trim() || `候选人 ${index + 1}`,
          day: dayOf(row.submittedAt),
          heading: top !== null && !Number.isFinite(row.coverage) && (!index || Number.isFinite(mine[index - 1].coverage))
            ? "待人工核对" : undefined,
        })));
        setFailed(false);
      } catch {
        if (attempt === seq) { setPeople([]); setMore(false); setFailed(true); }
      }
    };
    void read();
    const timer = window.setInterval(read, 15000);
    document.addEventListener("visibilitychange", read);
    window.addEventListener("pageshow", read);
    const hide = () => { seq++; setPeople([]); setMore(false); };
    window.addEventListener("pagehide", hide);
    return () => {
      seq++;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", read);
      window.removeEventListener("pageshow", read);
      window.removeEventListener("pagehide", hide);
    };
  }, [jobId, limit, top]);
  return <aside className={styles.rail}>
    <div className={styles.header}><h2>候选人</h2><span>{Number(top) ? `Top ${top}` : "同岗位"}</span></div>
    <nav aria-label="我负责的候选人">
      {people.map(row =>
        <a key={row.id} aria-current={row.id === selected ? "page" : undefined}
          href={`/jobs/${jobId}/applications?applicationId=${row.id}${origin ? `&queue=${origin}` : ""}${top === null ? "" : `&top=${top}`}#application-${row.id}`}
          onClick={event => {
            if (event.button !== 0 || event.ctrlKey || event.shiftKey || event.metaKey || event.altKey) return;
            event.preventDefault();
            if (row.id === selected) return;
            window.history.pushState(null, "", event.currentTarget.href);
            onSelect(row.id);
          }}>
          {row.heading && <small>{row.heading}</small>}
          <div><strong>{row.name}</strong>{row.id === selected && <span>当前</span>}</div>
          <p>{row.day}投递</p>
        </a>)}
      {more && <button type="button" className="action-link" onClick={() => setLimit(n => n + 20)}>查看更多</button>}
    </nav>
    {failed && <p role="status">名单暂时无法读取。</p>}
    {top === null && <Link className="action-link" href="/#mine">全部负责的投递 →</Link>}
  </aside>;
}

export function CandidateProfile({ application, report, state, children }: Props & { state: string; children: ReactNode }) {
  const name = String(nameOf(application) ?? "").trim() || "候选人";
  const projects = report.materials.filter(m => m.kind === "project" && m.materialRole !== "reference");
  const references = report.materials.filter(m => m.materialRole === "reference");
  const resume = report.materials.find(m => m.kind === "resume");
  const count = report.items.filter(row => row.evidenceList?.length || row.evidence).length;
  const materials = [
    resume && "简历 1 份",
    projects.length > 0 && `项目 ${projects.length} 份`,
    references.length > 0 && `参考资料 ${references.length} 份`,
  ].filter(Boolean).join(" · ");
  return <section className={styles.panel} aria-label="个人档案">
    <div className={styles.header}><h2>个人档案</h2>{children}</div>
    <div className={styles.person}>
      <div className={styles.avatar} data-avatar aria-hidden="true">
        <span>{Array.from(name)[0]}</span>
      </div>
      <div className={styles.identity}>
        <h1 className={styles.candidateName} title={name}>{name}</h1>
        <p>{jobOf(application)}</p>
        {state && <span className={styles.badge}>{state}</span>}
      </div>
    </div>
    {projects.length > 0 && <p className={styles.projectNames}>
      {projects.map(m => displayMaterialTitle(m.title, m.id)).join("、")}
    </p>}
    <details className={styles.profileDetails}>
      <summary>{materials || "个人档案"}</summary>
      <dl>
        <div><dt>投递时间</dt><dd>{new Date(application.createdAt).toLocaleDateString("zh-CN")}</dd></div>
        <div><dt>可核对的引用</dt><dd>{count} 项要求</dd></div>
        {resume && <div><dt>简历</dt><dd>{displayMaterialTitle(resume.title, resume.id)}</dd></div>}
      </dl>
    </details>
  </section>;
}

function sourceFileName(filePath: string) {
  return filePath.replaceAll("\\", "/").split("/").filter(Boolean).pop() || filePath;
}

function sourceVersion(source: ReportEvidence, materials: MatchReport["materials"]) {
  const material = materials.find(m => m.id === source.projectVersionId);
  if (!material) return "历史来源 · 版本未记录";
  const kind = material.kind === "resume" ? "简历" : material.materialRole === "reference" ? "参考资料" : "项目";
  return `${kind} · ${displayMaterialTitle(material.title, material.id)} · 第 ${material.versionNumber} 版`;
}

function Radar({ axes, selectedId, onChoose, onHover }: Pick<Axes, "axes"> & {
  onHover?: (id: string) => void; selectedId?: string; onChoose: (id: string) => void;
}) {
  const point = (index: number, radius: number) => {
    const angle = index * Math.PI * 2 / axes.length;
    return [205 + radius * Math.sin(angle), 124 - radius * Math.cos(angle)];
  };
  const ring = (r: number) => axes.map((_, i) => point(i, r).join(",")).join(" ");
  const values = axes.map((axis, i) => axis.base === null ? null : point(i, axis.base * 0.80));
  const activate = (event: ReactKeyboardEvent<SVGGElement>, id: string) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    onChoose(id);
  };
  return <svg className={styles.radar} viewBox="0 0 410 252" role="group" aria-label="岗位画像雷达图，可按岗位要求切换证据">
    {[1, .8, .6, .4, .2].map(r => <polygon key={r} fill="none" stroke="var(--border-hairline)" points={ring(80 * r)} />)}
    {values.every(pt => pt !== null) && <polygon fill="var(--sem-verified-fg)" fillOpacity=".15" stroke="var(--sem-verified-fg)" strokeWidth="2.7"
      points={values.map(pt => pt!.join(",")).join(" ")} />}
    {axes.map((axis, i) => {
      const [x, y] = point(i, 80);
      const [tx, ty] = point(i, 107);
      // The full sector belongs to its nearest axis, including empty space
      // between the plotted value and a diagonal label.
      const start = point(i - 0.5, 98);
      const end = point(i + 0.5, 98);
      const value = values[i];
      const active = axis.requirementId === selectedId;
      const caption = axis.label.replace(/[^\x00-\xff]/g, "xx").length <= 10
        ? axis.label : Array.from(axis.label).slice(0, 4).join("") + "…";
      return <g key={axis.requirementId} className={styles.radarAxis} data-active={active ? "true" : undefined}
        role="button" tabIndex={0} aria-label={`${axis.label} ${axis.base ?? "无材料分"}`} aria-pressed={active}
        onMouseEnter={() => onHover?.(axis.requirementId)} onMouseLeave={() => onHover?.("")}
        onClick={() => onChoose(axis.requirementId)} onKeyDown={event => activate(event, axis.requirementId)}>
        <title>{axis.label} · {axis.title}</title>
        <path d={`M205 124 L${start.join(" ")} A98 98 0 0 1 ${end.join(" ")} Z`} fill="transparent" />
        <line x1="205" y1="124" x2={x} y2={y} stroke="var(--border-hairline)" />
        <rect x={tx - (tx > 215 ? 3 : tx < 195 ? 78 : 39)} y={ty - 14} width={78} height={28} fill="transparent" />
        <text x={tx} y={ty} textAnchor={Math.abs(tx - 205) < 10 ? "middle" : tx > 205 ? "start" : "end"}
          fontSize="18" fontWeight={active ? 700 : 600} dominantBaseline="middle" fill="var(--ink-primary)">{caption}</text>
        {value && values.some(pt => !pt) && <line x1="205" y1="124" x2={value[0]} y2={value[1]} stroke="var(--sem-verified-fg)" strokeWidth="3" />}
        {value && <circle cx={value[0]} cy={value[1]} r="5" fill="var(--sem-verified-fg)" stroke="var(--bg-surface)" strokeWidth="2" />}
        <circle className={styles.radarHit} cx={value?.[0] ?? x} cy={value?.[1] ?? y} r="11" />
      </g>;
    })}
  </svg>;
}

export function JobPortrait({ axes, onChoose, selectedId, onHover, embedded }: Axes & { selectedId?: string; embedded?: boolean; onHover?: (id: string) => void }) {
  const plot = axes.length >= 3 && axes.length <= 8
    && axes.every(a => a.label.replace(/[^\x00-\xff]/g, "xx").length <= 11);
  const selected = axes.find(axis => axis.requirementId === selectedId);
  if (embedded) return axes.length >= 3 && axes.length <= 8
    ? <Radar axes={axes} selectedId={selectedId} onChoose={onChoose} onHover={onHover} /> : null;
  return <section aria-label="岗位画像" className={styles.panel}>
    <div className={styles.header}><h2>岗位画像</h2>
      {!!axes.length && <span>{axes.length} 项岗位要求</span>}
    </div>
    {!axes.length ? <p className={styles.empty}>暂无可核验的岗位要求。</p> : <>
      {plot ? <Radar axes={axes} selectedId={selectedId} onChoose={onChoose} /> :
        <ul className={styles.bars}>
          {axes.map(axis => <li key={axis.requirementId}>
            <button type="button" title={axis.title} aria-pressed={axis.requirementId === selectedId}
              onClick={() => onChoose(axis.requirementId)}>
              <span>{axis.label}</span>
              {axis.base !== null && <meter min={0} max={100} value={axis.base} aria-hidden="true" />}
              <b>{axis.base ?? "—"}</b>
            </button>
          </li>)}
        </ul>}
      <p className={styles.caption}>{plot && selected && `${selected.label} · `}材料参考分 · {plot && selected
        ? selected.base === null ? "无材料分" : `${selected.base} / 100`
        : <>满分 100{axes.some(a => a.base === null) && "　— 表示无材料分"}</>}</p>
    </>}
  </section>;
}

function repoLinks(items: ReportItem[]) {
  const links = new Set<string>();
  for (const item of items) {
    for (const source of item.evidenceList ?? []) {
      for (const ref of source.snippet.matchAll(/https:\/\/github\.com\/([a-z0-9_-]+\/[a-z0-9_.-]+)/gi)) {
        const name = ref[1].replace(/\.git$|\.$/, "");
        if (name && !name.endsWith("/..") && !name.endsWith("/.")) links.add(name);
      }
    }
  }
  return [...links];
}

const reviewPrompts = {
  software: "实现方式和测试结果",
  data_analysis: "数据来源、处理方法和结论",
  operations: "目标、执行过程和复盘",
  other: "本人负责的部分和实际成果",
};

// The selected requirement can be more specific than the frozen job category.
function reviewFocus(axis: TechnicalAxis, category: string) {
  const requirement = `${axis.label} ${axis.title}`;
  if (/Excel|数据透视|数据清洗|统计分析|数据分析|数据可视化/i.test(requirement)) return "data_analysis";
  if (/活动策划|运营策划|内容运营|用户调研|活动复盘/.test(requirement)) return "operations";
  return category === "data_analysis" || category === "operations" || category === "software" ? category : "other";
}

function RequirementProof({ axis, item, references, report, scoring }: {
  axis: TechnicalAxis; item?: ReportItem; references: ReportEvidence[]; report: MatchReport; scoring: boolean;
}) {
  const focus = reviewFocus(axis, report.jobCategory);
  const firstOwn = references.findIndex(source => source.provenance !== "reference");
  const preferred = focus === "software" || !report.jobCategory
    ? references.findIndex(source => source.provenance !== "reference" && !/\.(md|txt|rst)$/i.test(source.filePath))
    : firstOwn;
  const signature = references.map((source, i) => `${i}:${source.projectVersionId ?? ""}:${source.filePath}:${source.lineStart}:${source.lineEnd}`).join("|");
  const identity = `${axis.requirementId}|${signature}`;
  const defaultIndex = preferred >= 0 ? preferred : Math.max(firstOwn, 0);
  const [picked, setPicked] = useState<{ identity: string; index: number } | null>(null);
  const safeIndex = picked?.identity === identity && picked.index >= 0 && picked.index < references.length
    ? picked.index : defaultIndex;
  const active = references[safeIndex];
  return <div className={styles.proof} data-requirement={axis.requirementId}>
    <div className={styles.proofHead}>
      <h3>{axis.title}</h3>
      <span className={styles.proofCount}>待核实　{reviewPrompts[focus]}{references.length > 0 && ` · ${references.length} 处原文`}</span>
    </div>
    {!references.length ? <p className={styles.noSource}>授权材料尚不能确认这项要求。</p> : <>
      {active && <div className={styles.preview}>
        <div className={styles.previewHead} role="status" aria-live="polite">
          <strong>{sourceFileName(active.filePath)}</strong>
          <span>{sourceVersion(active, report.materials)}</span>
          <span>第 {active.lineStart}–{active.lineEnd} 行</span>
          {active.provenance === "reference" && <span className={styles.referenceTag}>参考资料</span>}
        </div>
        {sourceRelativePath(active).includes("/") && <p className={styles.previewPath}>{sourceRelativePath(active)}</p>}
        <EvidenceSnippet key={`${safeIndex}:${active.projectVersionId ?? ""}:${active.filePath}:${active.lineStart}`}
          evidence={active} materials={report.materials} showContextNote={false} theme="dark" />
      </div>}
      {references.length > 1 && <div className={styles.sourceList} role="group" aria-label="关联证据">
        {references.map((source, i) => <button key={`${source.projectVersionId ?? ""}:${source.filePath}:${source.lineStart}:${i}`}
          type="button" className={styles.sourceButton} aria-pressed={i === safeIndex}
          onClick={() => setPicked({ identity, index: i })}>
          <span className={styles.sourceFile}>{sourceFileName(source.filePath)}</span>
          <span className={styles.sourceMeta}>第 {source.lineStart}–{source.lineEnd} 行{source.provenance === "reference" ? " · 参考资料" : ""}</span>
        </button>)}
      </div>}
    </>}
    {!scoring && axis.base !== null && item && <details className={styles.formula}><summary>材料分依据</summary>
      <p>材料支持度 {item.finalScore} ÷ 65 × 100，取整为 {axis.base} 分{item.verdict === "claimed_only" && " · 仅简历声明"}。不计入面试分。</p>
    </details>}
  </div>;
}

export function MaterialEvidence({ axes, onChoose, application, report, chosen, scoring }: Axes & Props & {
  chosen: string; scoring: boolean;
}) {
  const axis = axes.find(a => a.requirementId === chosen) ?? axes[0];
  const item = axis ? report.items.find(r => r.requirementId === axis.requirementId) : undefined;
  const references = item?.evidenceList?.length ? item.evidenceList : item?.evidence ? [item.evidence] : [];
  const links = repoLinks(item ? [item] : []);
  const signature = references.map((source, i) => `${i}:${source.projectVersionId ?? ""}:${source.filePath}:${source.lineStart}:${source.lineEnd}`).join("|");
  return <section className={styles.evidence} id="technical-evidence" tabIndex={-1} aria-label="投递材料与原文引用">
    <div className={styles.header}><h2>岗位要求与证据</h2>
    <details className={styles.materials}>
      <summary>授权范围 · {report.materials.length} 份</summary>
      {report.materials.length ? <ul>{report.materials.map(m => <li key={m.id}>
        {m.kind === "resume" ? "简历" : m.materialRole === "reference" ? "参考资料" : "项目"} · {displayMaterialTitle(m.title, m.id)} · 第 {m.versionNumber} 版
      </li>)}</ul> : <p>本次未授权可查看的材料。</p>}
      <p>{application.canDownloadResume ? "可下载这版简历。" : "未授权下载简历。"}项目只展示本次授权的片段。</p>
    </details></div>
    <div className={axes.length > 1 ? styles.correspondence : undefined}>
    {axes.length > 1 && <div className={styles.tabs} role="group" aria-label="按岗位要求核验">
      {axes.map(a => <button type="button" key={a.requirementId} title={a.title}
        aria-pressed={axis?.requirementId === a.requirementId}
        onClick={() => onChoose(a.requirementId)}>{a.label}</button>)}
    </div>}
    {axis ? <RequirementProof key={`${axis.requirementId}:${signature}`} axis={axis} item={item}
      references={references} report={report} scoring={scoring} /> : <p className={styles.noSource}>暂无岗位要求。</p>}
    </div>
    {!!links.length && <p>片段中提到的仓库　{links.map(name =>
      <a className="action-link" key={name} target="_blank" rel="noreferrer" href={"https://github.com/" + name}>{name} ↗ </a>)}</p>}
    {scoring && !!axes.length && <details className={styles.reference}>
      <summary>材料参考分</summary>
      <p>只反映投递时的材料，不计入面试分。</p>
      {axis && item && axis.base !== null && <p>{axis.label} · {item.finalScore} ÷ 65 × 100，取整为 {axis.base} 分
        {item.verdict === "claimed_only" && " · 仅简历声明"}</p>}
    </details>}
  </section>;
}
