"use client";

import PublicDemoEntryLink from "./PublicDemoEntryLink";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { HEATMAP_DEMO, DEMO_LABELS } from "@/lib/heatmap-demo";

const SCENARIOS = ["岗位匹配", "补证建议", "版本对比"];
const requirements = HEATMAP_DEMO[0].dimensions;

type PreviewMode = "lexical" | "hybrid";
type PreviewSource = {
  badge?: string;
  verdictLabel: string;
  summary: string;
  filePath: string;
  targetRange: string;
  lines: readonly { line: number; text: string; highlight?: boolean }[];
};
type PreviewProps = {
  dimensions?: readonly ({ id: string; verdict: string } & Record<PreviewMode, PreviewSource>)[];
  deploymentDrill?: { interceptedClaim: string; verifiedNote: string; citationChip: string };
};

export default function HomeScenarioPreview({ dimensions = [], deploymentDrill }: PreviewProps = {}) {
  const [active, setActive] = useState(0);
  const [mode, setMode] = useState<PreviewMode>("hybrid");
  const [requirementId, setRequirementId] = useState(requirements[0].requirementId);
  const [guardDrill, setGuardDrill] = useState(false);
  const id = useId();
  const tabTrack = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const track = tabTrack.current;
    const selected = track?.querySelector<HTMLButtonElement>('[aria-selected="true"]');
    if (!track || !selected) return;
    const syncIndicator = () => {
      track.style.setProperty("--home-tab-x", `${selected.offsetLeft}px`);
      track.style.setProperty("--home-tab-y", `${selected.offsetTop + selected.offsetHeight - 2}px`);
      track.style.setProperty("--home-tab-width", `${selected.offsetWidth}px`);
      track.dataset.indicatorReady = "";
    };
    syncIndicator();
    const observer = new ResizeObserver(syncIndicator);
    observer.observe(track);
    track.querySelectorAll('[role="tab"]').forEach(tab => observer.observe(tab));
    return () => observer.disconnect();
  }, [active]);
  const gap = requirements.find(item => item.verdict === "gap");
  const partialOrGap = dimensions.find(item => item.verdict !== "supported");
  const source = dimensions.find(item => item.id === requirementId)?.[mode];
  const showGuard = Boolean(guardDrill && deploymentDrill);
  const sourceId = `${id}-source`;
  const guardId = `${id}-guard`;
  const panels = [
    <div key="matching" className="min-w-0">
      <div className="home-lab-tools">
        <div role="group" aria-label="检索方式" className="lab-rag-switch">
          <button type="button" aria-pressed={mode === "lexical"} onClick={() => setMode("lexical")}>词法基线</button>
          <button type="button" aria-pressed={mode === "hybrid"} onClick={() => setMode("hybrid")}>混合语义 RAG</button>
        </div>
        <div role="group" aria-label="引用守卫">
          <button type="button" className="home-lab-guard-toggle" aria-pressed={showGuard} aria-controls={source && deploymentDrill ? guardId : undefined}
            onClick={() => setGuardDrill(value => !value)}>守卫 Diff 演练</button>
        </div>
      </div>
      <dl className="home-lab-requirements">
        {requirements.map(item => {
          const dimension = dimensions.find(entry => entry.id === item.requirementId);
          const selected = requirementId === item.requirementId;
          const select = () => setRequirementId(item.requirementId);
          return <div key={item.requirementId} className="lab-dimension-row" data-selected={selected}>
            <dt>
              <button type="button" className="lab-dimension-btn" aria-pressed={selected} aria-controls={source ? sourceId : undefined} onClick={select}>
                {item.title}
              </button>
            </dt>
            <dd className="lab-verdict" data-verdict={mode === "lexical" ? "lexical" : dimension?.verdict ?? item.verdict}>
              {dimension?.[mode].verdictLabel ?? DEMO_LABELS[item.verdict]}
            </dd>
          </div>;
        })}
      </dl>
      <div className="home-lab-stage">
        {source && <div id={sourceId} className="lab-code-pane" role="region" aria-label="脱敏源码对照">
          <div className="lab-code-heading" aria-live="polite"><code>{source.filePath}</code><span>{source.targetRange}</span></div>
          <ol className="lab-code-lines">
            {source.lines.map(({ line, text, highlight }, index) => <li key={index} value={line}
              className={highlight ? "home-code-line is-focus" : "home-code-line"} data-line-active={highlight === true}>
              <span className="sr-only">{highlight ? `命中，第 ${line} 行：` : `第 ${line} 行：`}</span>
              <span className="lab-line-number" aria-hidden="true">{line}</span><code>{text}</code>
            </li>)}
          </ol>
          <p className="lab-code-badge">{source.badge ? `${source.badge} · 公开样例代码定位` : "公开样例代码定位"}</p>
        </div>}
        {source && <div className="home-lab-note-slot">
          <p className="home-lab-summary" aria-live="polite" data-visible={!showGuard}>{source.summary}</p>
          {deploymentDrill && <div id={guardId} className="lab-guard-diff" aria-hidden={!showGuard} data-visible={showGuard}>
            <div data-guard-tone="warn"><strong>守卫拦截 · 静态推断上线</strong><p>{deploymentDrill.interceptedClaim}</p></div>
            <div data-guard-tone="ok"><strong>已核验</strong><p>{deploymentDrill.verifiedNote}</p><code>{deploymentDrill.citationChip}</code></div>
          </div>}
        </div>}
      </div>
    </div>,

    <div key="follow-up" className="space-y-2 py-2 text-sm leading-6 text-slate-700">
      <p className="font-semibold">
        当前缺口 · {partialOrGap
          ? `${requirements.find(r => r.requirementId === partialOrGap.id)?.title ?? gap?.title}（${partialOrGap.hybrid.verdictLabel}，尚缺边界用例）`
          : gap?.title}
      </p>
      <ol className="list-decimal space-y-1 pl-5">
        <li>检查当前项目版本是否已有测试和运行记录。</li>
        <li>补齐缺失的用例，保留能定位到具体版本的执行记录。</li>
        <li>上传新版，选择该版本重新分析。</li>
      </ol>
    </div>,
    <div key="versions" className="space-y-2 py-2 text-sm leading-6 text-slate-700">
      <dl className="divide-y divide-slate-200">
        <div className="grid grid-cols-[4rem_1fr] gap-2 py-2"><dt className="font-semibold">V1</dt><dd>项目实现，缺少测试运行记录。</dd></div>
        <div className="grid grid-cols-[4rem_1fr] gap-2 py-2"><dt className="font-semibold">V2</dt><dd>补充测试与执行记录，待核对新增引用。</dd></div>
      </dl>
      <p className="text-slate-600">对比的是材料证据变化。旧报告和原投递保留原版本。</p>
    </div>,
  ];

  return <section aria-labelledby={`${id}-title`} className="home-sample">
    <div className="flex flex-wrap items-center justify-between gap-x-4">
      <h2 id={`${id}-title`} className="section-title">Python 后端 · 岗位证据</h2>
      <PublicDemoEntryLink id="home-scenario-compare" className="scenario-comparison-entry">查看完整对照 →</PublicDemoEntryLink>
    </div>
    <div ref={tabTrack} role="tablist" aria-label="切换功能场景" className="relative flex flex-wrap gap-x-5 border-b border-slate-200">
      <span className="home-sample-tab-indicator" aria-hidden="true" />
      {SCENARIOS.map((label, index) => <button key={label} type="button" role="tab" id={`${id}-tab-${index}`} aria-selected={active === index} aria-controls={`${id}-panel-${index}`} tabIndex={active === index ? 0 : -1}
        className={`min-h-11 border-b-2 px-1 text-sm ${active === index ? "border-brand-primary font-semibold text-brand-ink" : "border-transparent text-slate-600 hover:text-brand-ink"}`}
        onClick={() => setActive(index)} onKeyDown={event => {
          const count = SCENARIOS.length;
          const next = event.key === "ArrowRight" ? (index + 1) % count : event.key === "ArrowLeft" ? (index + count - 1) % count : event.key === "Home" ? 0 : event.key === "End" ? count - 1 : null;
          if (next !== null) { event.preventDefault(); setActive(next); document.getElementById(`${id}-tab-${next}`)?.focus(); }
        }}>{label}</button>)}
    </div>
    <div className="grid min-w-0">
      {panels.map((panel, index) => <div key={SCENARIOS[index]} role="tabpanel" className="col-start-1 row-start-1 min-w-0" id={`${id}-panel-${index}`} aria-labelledby={`${id}-tab-${index}`} aria-hidden={active !== index} inert={active !== index} tabIndex={active === index ? 0 : -1}>{panel}</div>)}
    </div>
  </section>;
}

