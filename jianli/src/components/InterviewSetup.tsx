"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { MatchReport, ReportItem } from "@/lib/api/domain";
import { displayJobTitle } from "@/lib/demo-display-identity.js";
import { effectiveReportStatus } from "@/lib/evidence-workspace";
import { reportVersionHref } from "@/lib/report-navigation";
import { workspaceStatusLabel } from "@/lib/report-workspace";
import { compactSourceLabel, sourceRelativePath } from "@/lib/source-label";
import { skillEvidence } from "@/lib/skill-evidence";
import PracticeEntry from "./PracticeEntry";
import styles from "./InterviewHub.module.css";

type PickProps = { selected?: ReportItem; onPick: (id: string) => void };
const number = (index: number) => String(index + 1).padStart(2, "0");

function tone(item: ReportItem) {
  const status = effectiveReportStatus(item);
  return status === "partial" ? "gap" : status;
}

function point(angle: number, radius: number) {
  const radians = angle * Math.PI / 180;
  return [100 + Math.sin(radians) * radius, 100 - Math.cos(radians) * radius];
}

function arc(index: number, total: number, radius: number) {
  const span = 360 / total;
  const gap = Math.min(1.7, span * 0.075);
  const start = point(index * span + gap, radius);
  const end = point((index + 1) * span - gap, radius);
  return `M${start.join(" ")} A${radius} ${radius} 0 ${total === 1 ? 1 : 0} 1 ${end.join(" ")}`;
}

function move(event: KeyboardEvent, index: number, items: ReportItem[], onPick: PickProps["onPick"]) {
  const direction = ["ArrowRight", "ArrowDown"].includes(event.key) ? 1 : ["ArrowLeft", "ArrowUp"].includes(event.key) ? -1 : 0;
  if (!direction) return;
  event.preventDefault();
  const next = (index + direction + items.length) % items.length;
  onPick(items[next].requirementId);
  const target = event.currentTarget.parentElement?.children[next] as HTMLElement | SVGElement | undefined;
  target?.focus({ preventScroll: true });
  target?.scrollIntoView({ block: "nearest" });
}

function RequirementRing({ items, selected, onPick }: PickProps & { items: ReportItem[] }) {
  const labels = new Map<string, { kind: string; count: number }>();
  for (const item of items) {
    const name = workspaceStatusLabel(item);
    labels.set(name, { kind: tone(item), count: (labels.get(name)?.count ?? 0) + 1 });
  }
  const supported = items.filter(item => tone(item) === "supported").length;
  const order = ["supported", "claimed_only", "gap", "unsupported", "not_evaluated", "unknown", "corrected", "rejected"];
  const legend = [...labels].sort((a, b) => order.indexOf(a[1].kind) - order.indexOf(b[1].kind));
  const [hover, setHover] = useState<ReportItem | null>(null);
  return <div className={styles.distribution}>
    <div className={styles.ring}>
      <svg viewBox="0 0 200 200" role="group" aria-label="环图选择岗位要求">
        {items.map((item, index) => {
          const [x, y] = point((index + 0.5) * 360 / items.length, 74);
          const active = selected?.requirementId === item.requirementId;
          const label = `第 ${number(index)} 项，${item.requirementTitle}，${workspaceStatusLabel(item)}`;
          return <g key={item.requirementId} role="button" className={styles.slice} data-tone={tone(item)}
            aria-label={label} aria-pressed={active} tabIndex={0}
            onMouseEnter={() => setHover(item)} onMouseLeave={() => setHover(null)}
            onFocus={() => setHover(item)} onBlur={() => setHover(null)}
            onClick={() => onPick(item.requirementId)}
            onKeyDown={event => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                onPick(item.requirementId);
              } else move(event, index, items, onPick);
            }}>
            <title>{label}</title>
            <path d={arc(index, items.length, 74)} strokeWidth="27" fill="none" stroke="var(--segment)" />
            <path className={styles.mark} d={arc(index, items.length, 95)} strokeWidth="3" fill="none" />
            {items.length <= 14 && <text x={x} y={y} dy=".36em" textAnchor="middle">{number(index)}</text>}
          </g>;
        })}
      </svg>
      <div className={styles.center}>
        <strong>{supported} <small>/ {items.length}</small></strong>
        <span>有证据支持</span>
      </div>
    </div>
    <div className={styles.legend}>
      <h3>岗位要求分布</h3>
      {legend.map(([name, { kind, count }]) => <div key={name} data-tone={kind}>
        <i aria-hidden="true" />{name}<b>{count} 项</b>
      </div>)}
      <p>{hover ? `第 ${number(items.indexOf(hover))} 项 · ${hover.skill || workspaceStatusLabel(hover)}` : "点环图选择岗位要求"}</p>
    </div>
  </div>;
}

function SourceSummary({ report, item, origin, page }: { report: MatchReport; item: ReportItem; origin?: string; page: number }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { rows, sourceCount, first, unavailable } = skillEvidence({ ...report, key: item.requirementId, reportId: report.id, item });
  const sourceNumber = origin ? Number(new URLSearchParams(origin.split("?")[1]).get("source")) : 0;
  const chosen = sourceNumber ? rows.find(row => row.citations.some(c => c.index + 1 === sourceNumber)) : first;
  const material = chosen && compactSourceLabel(chosen.source, report.materials).material;
  const status = workspaceStatusLabel(item);
  const reportId = encodeURIComponent(report.id);
  const requirement = `requirement-${encodeURIComponent(item.requirementId)}`;
  const rememberSource = (ordinal: number) => {
    const practiceSourceReturn = {
      ownerId: report.candidateId, jobId: report.jobId, reportId: report.id,
      requirementId: item.requirementId, page, ordinal,
    };
    window.history.replaceState({ ...window.history.state, practiceSourceReturn }, "");
  };
  useEffect(() => {
    const { practiceSourceReturn: saved, ...state } = window.history.state ?? {};
    if (!saved) return;
    window.history.replaceState(state, "");
    if (saved.ownerId !== report.candidateId || saved.jobId !== report.jobId || saved.reportId !== report.id ||
        saved.requirementId !== item.requirementId || !Number.isSafeInteger(saved.ordinal)) return;
    const panel = dialog.current;
    const link = panel?.querySelector<HTMLAnchorElement>(`[data-practice-source="${saved.ordinal}"]`);
    if (!panel || !link) return;
    if (!panel.open) panel.showModal();
    link.focus({ preventScroll: true });
    link.scrollIntoView({ block: "nearest" });
  }, [report.candidateId, report.jobId, report.id, item.requirementId]);
  return <div className={styles.sources}>
    <div className={styles.between}>
      <span>原报告 · {status}</span>
      <button type="button" aria-haspopup="dialog" onClick={() => dialog.current?.showModal()}>查看依据 ↗</button>
    </div>
    {material && <p>{chosen.reference && "参考材料 · "}{material}</p>}
    <dialog className={styles.history} aria-labelledby="practice-report-label" ref={dialog}>
      <div className={styles.dialogHead}><h2 id="practice-report-label">原报告依据</h2>
        <button type="button" className="btn-ghost" onClick={() => dialog.current?.close()}>关闭</button>
      </div>
      <p>{displayJobTitle(report.jobTitle, report.jobId)} · {new Date(report.createdAt).toLocaleString("zh-CN")}</p>
      <h3>{item.requirementTitle}</h3>
      <p>{status}{sourceCount > 0 && ` · ${sourceCount} 条引用 · ${rows.length} 段可读材料`}</p>
      {[...unavailable].map(([reason, count]) => <p key={reason}>{count} 条{reason}，请核对原报告。</p>)}
      {rows.length > 0 && <ul>{rows.map(row => {
        const { source, citations, reference } = row;
        const ids = [...new Set(citations.map(c => c.source.citationId).filter(Boolean))];
        return <li key={citations[0].index}>
          <strong>{compactSourceLabel(source, report.materials).material}</strong>
          {sourceNumber > 0 && chosen === row && " · 技能页选中"}
          {reference && " · 参考材料，不计评级"}
          <p>{sourceRelativePath(source)} · 第 {source.lineStart}–{source.lineEnd} 行{ids.length > 0 && " · " + ids.join("、")}
            {citations.length > 1 && ` · ${citations.length} 次引用`}{row.partial && " · 局部"}</p>
          <div className="flex flex-wrap gap-x-4">
            {citations.map(({ index, materialTarget, source: saved, label }) => <Link key={index}
              className="action-link py-1" data-practice-source={index + 1} data-source-id={saved.sourceId}
              href={reportVersionHref(reportId, origin, "#" + materialTarget)}
              onNavigate={() => rememberSource(index + 1)}>
              {label} · 引用 {index + 1} <span aria-hidden="true">↗</span>
            </Link>)}
          </div>
        </li>;
      })}</ul>}
      {!sourceCount && <p>本项没有可定位的材料引用。</p>}
      <Link href={`/reports/${reportId}#${requirement}`}
        className="btn-secondary">前往原报告核对要求 ↗</Link>
    </dialog>
  </div>;
}

export default function InterviewSetup({ report, selected, onPick, children, skillOrigin, page }: PickProps & {
  report: MatchReport | null; children: ReactNode; skillOrigin?: string; page: number;
}) {
  const items = report?.items ?? [];
  const choices = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const list = choices.current;
    const row = list?.querySelector<HTMLButtonElement>('[aria-pressed="true"]');
    if (!list || !row) return;
    const bounds = list.getBoundingClientRect();
    const rect = row.getBoundingClientRect();
    if (rect.top < bounds.top || rect.height > bounds.height) list.scrollTop += rect.top - bounds.top;
    else if (rect.bottom > bounds.bottom) list.scrollTop += rect.bottom - bounds.bottom;
  }, [selected]);
  const job = report && displayJobTitle(report.jobTitle, report.jobId);
  return <div className={styles.sheet}>
    <section className={styles.setup} aria-label="选择岗位和要求">
      {children}
      {!!items.length && <><h2>选择一项要求</h2>
        <div ref={choices} role="group" aria-label="选择岗位要求" className={styles.choices}>
          {items.map((item, index) => <button className={styles.pick} key={item.requirementId} type="button"
            aria-pressed={selected?.requirementId === item.requirementId}
            onClick={() => onPick(item.requirementId)}
            onKeyDown={event => move(event, index, items, onPick)}>
            <b>{number(index)}</b><span><strong>{item.requirementTitle}</strong><small>{item.skill}</small></span>
            <i aria-hidden="true" />
          </button>)}
        </div>
      </>}
    </section>
    <aside className={styles.studio} aria-label="练习准备">
      <div className={styles.between}><h2>练习准备</h2><span>文字作答</span></div>
      {report && items.length > 0 && <RequirementRing key={report.id} items={items} selected={selected} onPick={onPick} />}
      {report && !!items.length && <>
        <div className={styles.preview} aria-live="polite">
          <span>{selected ? selected.skill : "选择练习内容"}</span>
          <h3>{selected?.requirementTitle ?? "想先练哪一项？"}</h3>
          <p>{selected ? `${job} · ${new Date(report.createdAt).toLocaleString("zh-CN")}` : "在列表或环图上选择一项岗位要求。"}</p>
        </div>
        {selected && <SourceSummary key={selected.requirementId} report={report} item={selected} origin={skillOrigin} page={page} />}
        <div className={styles.action}>
          <PracticeEntry key={report.id + ":" + selected?.requirementId} reportId={report.id}
            requirementId={selected?.requirementId ?? ""} quick skillOrigin={skillOrigin} />
          <p>进入练习后确认发送范围，再生成问题。</p>
        </div>
      </>}
    </aside>
  </div>;
}
