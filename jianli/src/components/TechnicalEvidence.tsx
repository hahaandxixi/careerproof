import Link from "next/link";
import { useEffect, useState } from "react";
import { api, type ApplicationView } from "@/lib/api/client";
import type { MatchReport, ReportItem } from "@/lib/api/domain";
import { rosterProgress } from "@/lib/interview-rounds";
import type { TechnicalAxis } from "@/lib/scheduling";
import { displayJobTitle, displayMaterialTitle, identityLabel } from "@/lib/demo-display-identity.js";
import EvidenceSnippet from "./EvidenceSnippet";
import styles from "./TechnicalReview.module.css";

type Props = { application: ApplicationView; report: MatchReport };
type Axes = { axes: TechnicalAxis[]; onChoose: (id: string) => void };
const nameOf = (row: ApplicationView) => identityLabel(row.candidateName, row.candidateId);
const jobOf = (row: ApplicationView) => displayJobTitle(row.jobTitle, row.jobId);
const dayOf = (value: string) => new Date(value).toLocaleDateString("zh-CN", { month: "long", day: "numeric" });

function candidateState(row: ApplicationView) {
  if (row.finalResult) return "已结束";
  if (row.appointments?.length) return rosterProgress(row.appointments);
  return row.transferredToHr ? "已转交 HR" : "待核验";
}

export function CandidateRail({ application, state }: Pick<Props, "application"> & { state: string }) {
  const [people, setPeople] = useState<ApplicationView[]>([]);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    const read = () => {
      if (document.hidden) { setPeople([]); return; }
      api.jobApplications(application.jobId, 1, 20).then(page => {
        if (!active || document.hidden) return;
        setPeople(page.items.filter(row => row.id !== application.id && row.canTransfer &&
          row.jobId === application.jobId && row.status !== "withdrawn"));
        setFailed(false);
      }, () => { if (active) { setPeople([]); setFailed(true); } });
    };
    read();
    const interval = window.setInterval(read, 15000);
    document.addEventListener("visibilitychange", read);
    return () => {
      active = false;
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", read);
    };
  }, [application.id, application.jobId]);
  return <aside className={styles.rail}>
    <div className={styles.header}><h2>候选人</h2><span>同岗位</span></div>
    <nav aria-label="我负责的候选人">
      {[application, ...people].map(row =>
        <a key={row.id} aria-current={row.id === application.id ? "page" : undefined}
          href={`/jobs/${row.jobId}/applications?applicationId=${row.id}#application-${row.id}`}>
          <div><strong>{nameOf(row)}</strong><span>{row.id === application.id ? state : candidateState(row)}</span></div>
          <p>{jobOf(row)}</p>
          <p>{dayOf(row.createdAt)}投递 · {row.sharedMaterialIds?.length ?? 0} 份材料</p>
        </a>)}
    </nav>
    {failed && <p role="status">同岗名单暂时无法读取。</p>}
    <Link className="action-link" href="/#mine">全部负责的投递 →</Link>
  </aside>;
}

export function CandidateProfile({ application, report, state }: Props & { state: string }) {
  const name = nameOf(application);
  const files = report.materials.filter(m => m.kind === "project");
  const resume = report.materials.find(m => m.kind === "resume");
  const count = report.items.filter(row => row.evidenceList?.length || row.evidence).length;
  return <section className={styles.panel}>
    <div className={styles.header}>
      <div><h2>个人档案</h2><p>应聘岗位　{jobOf(application)}</p></div>
      <span className={styles.badge}>{state}</span>
    </div>
    <div className={styles.person}>
      <div className={styles.avatar} aria-hidden="true">{Array.from(String(name))[0]}</div>
      <dl>
        <div><dt>姓名</dt><dd>{name}</dd></div>
        <div><dt>投递时间</dt><dd>{new Date(application.createdAt).toLocaleDateString("zh-CN")}</dd></div>
        <div><dt>授权材料</dt><dd>{resume ? "简历 1 份 · " : ""}项目 {files.length} 份</dd></div>
        <div><dt>可核对的引用</dt><dd>{count} 项要求</dd></div>
        {files.length > 0 && <div className={styles.wide}><dt>项目作品</dt>
          <dd>{files.map(m => displayMaterialTitle(m.title, m.id)).join("、")}</dd></div>}
        {resume && <div className={styles.wide}><dt>简历</dt><dd>{displayMaterialTitle(resume.title, resume.id)}</dd></div>}
      </dl>
    </div>
  </section>;
}

function Radar({ axes }: Pick<Axes, "axes">) {
  const point = (index: number, radius: number) => {
    const angle = index * Math.PI * 2 / axes.length;
    return [205 + radius * Math.sin(angle), 124 - radius * Math.cos(angle)];
  };
  const ring = (r: number) => axes.map((_, i) => point(i, r).join(",")).join(" ");
  const values = axes.map((axis, i) => axis.base === null ? null : point(i, axis.base * 0.88));
  return <svg className={styles.radar} viewBox="0 0 410 252" role="img"
    aria-label={axes.map(axis => axis.label + " " + (axis.base ?? "无材料分")).join("，")}>
    {[1, .8, .6, .4, .2].map(r => <polygon key={r} fill="none" stroke="var(--border-hairline)" points={ring(88 * r)} />)}
    {axes.map((axis, i) => {
      const [x, y] = point(i, 88);
      const [tx, ty] = point(i, 107);
      return <g key={axis.requirementId}>
        <line x1="205" y1="124" x2={x} y2={y} stroke="var(--border-hairline)" />
        <text x={tx} y={ty} textAnchor={Math.abs(tx - 205) < 10 ? "middle" : tx > 205 ? "start" : "end"}
          fontSize="14" fontWeight="600" dominantBaseline="middle" fill="var(--ink-primary)">{axis.label}</text>
      </g>;
    })}
    {values.every(pt => pt !== null) && <polygon fill="var(--sem-verified-fg)" fillOpacity=".15" stroke="var(--sem-verified-fg)" strokeWidth="2.7"
      points={values.map(pt => pt!.join(",")).join(" ")} />}
    {values.map((v, i) => v && <g key={i}>
      {values.some(p => !p) && <line x1="205" y1="124" x2={v[0]} y2={v[1]} stroke="var(--sem-verified-fg)" strokeWidth="3" />}
      <circle cx={v[0]} cy={v[1]} r="5" fill="var(--sem-verified-fg)" stroke="var(--bg-surface)" strokeWidth="2" />
    </g>)}
  </svg>;
}

export function JobPortrait({ axes, onChoose, partial, embedded }: Axes & { partial?: boolean; embedded?: boolean }) {
  const plot = axes.length >= 3 && axes.length <= 8 && axes.some(a => a.base !== null)
    && axes.every(a => a.label.replace(/[^\x00-\xff]/g, "xx").length <= 11);
  return <section className={embedded ? styles.chart : styles.panel}>
    {!embedded && <div className={styles.header}><h2>岗位画像</h2><span>{axes.length} 项岗位要求</span></div>}
    {plot && <Radar axes={axes} />}
    <ul className={plot ? styles.scale : styles.bars}>
      {axes.map(axis => <li key={axis.requirementId}><button type="button" title={axis.title} onClick={() => onChoose(axis.requirementId)}>
        {axis.label} {!plot && <meter min={0} max={100} value={axis.base ?? 0} aria-hidden="true" />}
        <b>{axis.base ?? "—"}</b>
      </button></li>)}
    </ul>
    <p className={styles.caption}>{partial ? "只授权了部分材料，不显示材料分。" : "材料参考分 · 满分 100"}{!partial && axes.some(a => a.base === null) && "　— 表示无材料分"}</p>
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

export function MaterialEvidence({ axes, onChoose, application, report, chosen, scoring }: Axes & Props & {
  chosen: string; scoring: boolean;
}) {
  const axis = axes.find(a => a.requirementId === chosen) ?? axes[0];
  const item = report.items.find(r => r.requirementId === axis?.requirementId);
  const references = (item?.evidenceList?.length ? item.evidenceList : item?.evidence ? [item.evidence] : [])
    .filter(source => !application.partialShare || report.materials.some(m => m.kind === "project" && m.id === source.projectVersionId));
  const firstSource = references.findIndex(source => source.provenance !== "reference" && !/\.(md|txt|rst)$/i.test(source.filePath));
  const links = repoLinks(report.items);
  return <section className={styles.evidence} id="technical-evidence" tabIndex={-1} aria-label="投递材料与代码引用">
    <div className={styles.header}><h2>材料与仓库</h2>
      <span>已授权 {report.materials.length} 份</span>
    </div>
    <details className={styles.materials}>
      <summary>查看材料清单与授权范围</summary>
      <ul>{report.materials.map(m => <li key={m.id}>{m.kind === "resume" ? "简历" : "项目"} · {displayMaterialTitle(m.title, m.id)} · 第 {m.versionNumber} 版</li>)}</ul>
      <p>{application.canDownloadResume ? "可下载这版简历。" : "未授权下载简历。"}项目只展示本次授权的片段。</p>
    </details>
    {!!links.length && <p>片段中提到的仓库　{links.map(name =>
      <a className="action-link" key={name} target="_blank" rel="noreferrer" href={"https://github.com/" + name}>{name} ↗ </a>)}</p>}
    {scoring && <details className={styles.reference}>
      <summary>材料参考分</summary>
      <p>只反映投递时的材料，不计入面试分。</p>
      <JobPortrait axes={axes} onChoose={onChoose} partial={application.partialShare} embedded />
      {axis && item && axis.base !== null && <p>{axis.label} · {item.finalScore} ÷ 65 × 100，取整为 {axis.base} 分
        {item.verdict === "claimed_only" && " · 仅简历声明"}</p>}
    </details>}
    <div className={styles.tabs} role="group" aria-label="按岗位要求核验">
      {axes.map(a => <button type="button" key={a.requirementId} aria-pressed={axis === a}
        onClick={() => onChoose(a.requirementId)}>{a.label}</button>)}
    </div>
    {axis && <div key={axis.requirementId} className={styles.proof}>
      <h3>{axis.title}</h3>
      {!scoring && axis.base !== null && item && <details className={styles.formula}><summary>材料分依据</summary>
        <p>材料支持度 {item.finalScore} ÷ 65 × 100，取整为 {axis.base} 分{item.verdict === "claimed_only" && " · 仅简历声明"}。不计入面试分。</p>
      </details>}
      {!references.length ? <p className={styles.noSource}>这项要求没有可查看的项目片段。</p> :
        references.map((source, i) => <details key={i} className={styles.source} open={scoring && i === Math.max(0, firstSource) || undefined}>
          <summary>{source.filePath.replaceAll("\\", "/").split("/").pop()} · 第 {source.lineStart}–{source.lineEnd} 行
            {source.provenance === "reference" && " · 参考资料"}</summary>
          <EvidenceSnippet evidence={source} materials={report.materials} showContextNote={false} theme="dark" />
        </details>)}
    </div>}
  </section>;
}
