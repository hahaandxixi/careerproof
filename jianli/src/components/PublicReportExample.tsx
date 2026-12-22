"use client";

import Link from "next/link";
import { useId, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { authEntry } from "@/lib/auth-return";
import {
  PUBLIC_REPORT_JOB,
  PUBLIC_REPORT_REQUIREMENTS,
  PUBLIC_REPORT_WORK,
  reportLineRange,
  type PublicReportEvidence,
  type PublicReportRequirement,
} from "@/lib/public-report-example";
import { VERDICT_LABELS } from "@/lib/verdict-display.js";
import { tokenizeCodeLine } from "./EvidenceSnippet";
import styles from "./PublicReportExample.module.css";

function CodeText({ text }: { text: string }) {
  return <>{tokenizeCodeLine(text).map((piece, index) =>
    <span key={index} data-token={piece.kind || undefined}>{piece.text}</span>)}</>;
}

function EvidencePreview({ evidence }: { evidence: PublicReportEvidence }) {
  return <div className={styles.evidence}>
    <div className={styles.evidenceHeading}>
      <p className={styles.detailLabel}>作品原文定位</p>
      <p className={styles.location}><code>{evidence.filePath}</code><span aria-hidden="true"> · </span><span>{reportLineRange(evidence)}</span></p>
    </div>
    <figure className={styles.codeFrame}>
      <ol className={styles.codeLines} aria-label={`${evidence.filePath} 第 ${evidence.lineStart} 至 ${evidence.lineEnd} 行`}>
        {evidence.lines.map(line => <li key={line.line} data-line-active={line.highlight === true ? "true" : undefined}>
          <span className="sr-only">{line.highlight ? "命中：" : ""}第 {line.line} 行：</span>
          <span className={styles.lineNumber} aria-hidden="true">{line.line}</span>
          <code className={styles.lineCode}><CodeText text={line.text} /></code>
        </li>)}
      </ol>
      <figcaption className={styles.evidenceSummary}>{evidence.summary}</figcaption>
    </figure>
  </div>;
}

function RequirementPanel({ item, tabId, panelId, hidden }: { item: PublicReportRequirement; tabId: string; panelId: string; hidden: boolean }) {
  return <section role="tabpanel" id={panelId} aria-labelledby={tabId} hidden={hidden} className={styles.panel} tabIndex={0}>
    <header className={styles.panelHead}>
      <p className={styles.detailLabel}>岗位要求</p>
      <h2 className={styles.requirementText}>{item.requirement}</h2>
    </header>
    {item.evidence ? <EvidencePreview evidence={item.evidence} /> : item.suggestion ? <div className={styles.gapBlock}>
      <p className={styles.detailLabel}>建议补充什么</p>
      <p className={styles.gapLead}>{item.suggestion.intro}</p>
      <ul className={styles.gapList}>{item.suggestion.actions.map(action => <li key={action}>{action}</li>)}</ul>
    </div> : null}
  </section>;
}

export default function PublicReportExample({ initialRequirementId, fromHome = false, onChange }: {
  initialRequirementId?: string;
  fromHome?: boolean;
  onChange?: (requirementId: string) => void;
}) {
  const id = useId();
  const firstId = PUBLIC_REPORT_REQUIREMENTS[0].id;
  const [selectedId, setSelectedId] = useState(initialRequirementId && PUBLIC_REPORT_REQUIREMENTS.some(item => item.id === initialRequirementId) ? initialRequirementId : firstId);
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);

  function choose(nextId: string) {
    setSelectedId(nextId);
    onChange?.(nextId);
  }

  function onTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const step = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1
      : event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : 0;
    if (!step && event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    const count = PUBLIC_REPORT_REQUIREMENTS.length;
    const next = event.key === "Home" ? 0 : event.key === "End" ? count - 1 : (index + step + count) % count;
    choose(PUBLIC_REPORT_REQUIREMENTS[next].id);
    tabs.current[next]?.focus();
  }

  function onHome(event: MouseEvent<HTMLAnchorElement>) {
    if (!fromHome) return;
    event.preventDefault();
    history.back();
  }

  return <div className={`${styles.page} demo-heatmap-page`} data-public-report-example="true">
    <header className={styles.top}>
      <div className={styles.heading}>
        <Link href="/" className={styles.back} onClick={onHome}>← 返回首页</Link>
        <div className={styles.titleRow}>
          <h1 className={`page-title ${styles.title}`}>完整报告示例 · {PUBLIC_REPORT_JOB}</h1>
          <span className={styles.badge}>公开样例</span>
        </div>
        <p className={styles.subtitle}>用 1 份「{PUBLIC_REPORT_WORK}」示例作品，逐条核对 4 条岗位要求。</p>
      </div>
      <div className={styles.actions}>
        <Link className={`btn ${styles.cta}`} href={authEntry("/login", "/portfolio?match=1")}>上传我的材料，生成我的报告 <span aria-hidden="true">→</span></Link>
        <Link className={styles.library} href="/demo">去示例材料库</Link>
      </div>
    </header>

    <div className={styles.report}>
      <section className={styles.rail} aria-labelledby={`${id}-rail-title`}>
        <div className={styles.railHead}>
          <h2 id={`${id}-rail-title`}>岗位要求</h2>
          <span>4 条 · 点击切换</span>
        </div>
        <div role="tablist" aria-label="岗位要求清单" aria-orientation="vertical" className={styles.tablist}>
          {PUBLIC_REPORT_REQUIREMENTS.map((item, index) => {
            const isSelected = item.id === selectedId;
            return <button key={item.id} id={`${id}-tab-${item.id}`} ref={node => { tabs.current[index] = node; }}
              type="button" role="tab" aria-selected={isSelected} aria-controls={`${id}-panel-${item.id}`}
              tabIndex={isSelected ? 0 : -1} onClick={() => choose(item.id)} onKeyDown={event => onTabKeyDown(event, index)}
              data-selected={isSelected ? "true" : undefined} className={styles.requirement}>
              <span className={styles.order} aria-hidden="true">{item.order}</span>
              <span className={styles.tabBody}>
                <span className={styles.tabTitle}>{item.title}</span>
                <span className={styles.verdict} data-verdict={item.verdict}>{VERDICT_LABELS[item.verdict]}</span>
              </span>
            </button>;
          })}
        </div>
      </section>
      <div className={styles.detail}>
        {PUBLIC_REPORT_REQUIREMENTS.map(item => <RequirementPanel key={item.id} item={item}
          tabId={`${id}-tab-${item.id}`} panelId={`${id}-panel-${item.id}`} hidden={item.id !== selectedId} />)}
      </div>
    </div>

    <footer className={styles.foot}>
      <nav aria-label="更多公开示例" className={styles.footNav}>
        <Link href="/demo/enterprise-scenario">我是企业/HR，想看多人对比示例 →</Link>
        <Link href="/demo/lab">想了解检索召回与防幻觉机制？查看底层技术实验台 →</Link>
      </nav>
      <p className={styles.note}>固定公开样例，不读取你的材料。</p>
    </footer>
  </div>;
}
