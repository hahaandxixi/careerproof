"use client";

import Link from "next/link";
import { experienceJobCopy, demoJobAlias, displayJobTitle, jobScenario } from "@/lib/demo-display-identity.js";
import { useEffect, useMemo, useState, type ComponentProps } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { api, clearReadCache, errorMessage } from "@/lib/api/client";
import { watchJobReturns } from "@/lib/job-visible-refresh";
import { CATEGORY_LABELS, EMPLOYMENT_LABELS, type JobSummary, type Page } from "@/lib/api/domain";
import { CAREER_DIRECTIONS, CAREER_LANGUAGES, EMPTY_DISCOVERY, discoveryDetailHref, discoveryHref, discoveryRecommendationHref, discoveryReturnScroll, directionLabel, readDiscoveryQuery, type DiscoveryQuery } from "@/lib/job-discovery";
import CareerDirectionIcon from "./CareerDirectionIcon";
import { ErrorNotice } from "./AccessGate";
import { useAuth } from "./AuthProvider";

// The detail page's return link carries the list filters and scroll, but no job ID.
// Keep the ID in this tab for that link and on the list history entry for Back.
type JobReturn = { id: string; list: string; scrollY: number };
let detailReturn: JobReturn | undefined;

export default function JobDiscovery({ compact = false, preview = false }: { compact?: boolean; preview?: boolean }) {
  const { user, status } = useAuth();
  const router = useRouter();
  const search = useSearchParams();
  const query = useMemo(() => {
    const value = readDiscoveryQuery(new URLSearchParams(search.toString()));
    return compact ? { ...value, page: 1 } : value;
  }, [search, compact]);
  const [draft, setDraft] = useState({ q: query.q, city: query.city });
  const [data, setData] = useState<Page<JobSummary> | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [customCity, setCustomCity] = useState(false);
  const [seenCities, setSeenCities] = useState<string[]>([]);
  const cities = [...new Set([query.city, ...seenCities].filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, "zh-CN"));
  useEffect(() => { setDraft({ q: query.q, city: query.city }); }, [query.q, query.city]);
  useEffect(() => {
    let current = true;
    // Keep the previous result surface mounted while only its query changes.
    setBusy(true); setError("");
    api.listJobs({ ...query, pageSize: compact ? 3 : 12 }).then(value => {
      if (!current) return;
      setData(value);
      setSeenCities(previous => [...new Set([...previous, ...value.items.map(job => job.city).filter(Boolean)])]);
      if (!compact && value.page !== query.page && discoveryReturnScroll(window.location.hash) === null) {
        window.history.replaceState(null, "", discoveryHref({ ...query, page: value.page }));
      }
    }).catch(reason => { if (current) setError(errorMessage(reason)); })
      .finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, [query, compact, revision]);
  useEffect(() => {
    if (busy || !data || error) return;
    const position = discoveryReturnScroll(window.location.hash);
    const href = discoveryHref({ ...query, page: data.page });
    let target: JobReturn | undefined;
    if (!compact) {
      const { discoveryJob, ...state } = window.history.state ?? {};
      if (discoveryJob?.list === href) {
        // Another trip from this same list entry must not replay the job return.
        target = discoveryJob;
        window.history.replaceState(state, "");
      } else if (detailReturn?.scrollY === (position ?? 0)) {
        target = detailReturn;
      }
      detailReturn = undefined;
    }
    if (position !== null) {
      window.history.replaceState(null, "", compact ? href.replace(/^\/jobs/, "/") : href);
      window.scrollTo(0, position);
    }
    if (target?.list !== href || document.activeElement !== document.body) return;
    const row = document.getElementById(`discovery-job-${target.id}`);
    if (!row) return;
    if (position === null) window.scrollTo(0, target.scrollY);
    row.focus({ preventScroll: true });
  }, [busy, compact, data, error, query]);
  // Session resolution can mount the preview after the browser has tried the fragment.
  useEffect(() => {
    if (!preview || window.location.hash !== "#technical-jobs" || window.scrollY !== 0) return;
    window.document.getElementById("technical-jobs")?.scrollIntoView({ block: "start" });
  }, [preview]);
  useEffect(() => watchJobReturns(() => {
    clearReadCache("/jobs");
    setRevision(value => value + 1);
  }), []);
  const direction = CAREER_DIRECTIONS.find(item => item.id === query.direction);
  function choose(patch: Partial<DiscoveryQuery>, useDraft = true) {
    const next = { ...query, ...(useDraft && { q: draft.q.trim().slice(0, 200), city: draft.city.trim().slice(0, 100) }), page: 1, ...patch };
    const href = discoveryHref(next);
    // Next 15 synchronizes native History updates with useSearchParams. This is
    // a same-page client filter, not a server navigation or a new scroll target.
    window.history.pushState(null, "", compact ? href.replace(/^\/jobs/, "/") : href);
  }
  const reset = () => { setCustomCity(false); setDraft({ q: "", city: "" }); choose({ ...EMPTY_DISCOVERY }); };
  const moreHref = discoveryHref({ ...query, page: 1 });
  if (preview) return <section className="home-job-preview" aria-labelledby="technical-jobs-title" id="technical-jobs">
    <h2 id="technical-jobs-title">岗位发现</h2>
    {busy && !data && <p role="status">正在读取岗位…</p>}
    {error && <ErrorNotice message={error} retry={() => setRevision(value => value + 1)} />}
    {!error && data && <ul>{data.items.map(job => {
      const title = displayJobTitle(job.title, job.id);
      return <li key={job.id}><Link href={discoveryDetailHref(job.id, query, 0, compact)} onNavigate={event => {
        if (!window.scrollY) return;
        event.preventDefault();
        router.push(discoveryDetailHref(job.id, query, window.scrollY, compact));
      }}>{title}<span aria-hidden="true">→</span></Link></li>;
    })}</ul>}
    {!error && data?.items.length === 0 && <p>暂时没有符合条件的岗位。</p>}
    <Link href={moreHref} className="action-link">查看全部岗位 <span aria-hidden="true">→</span></Link>
  </section>;
  const Heading = compact ? "h2" : "h1";
  return <section aria-labelledby="technical-jobs-title" className="job-workspace job-discovery min-w-0 scroll-mt-24" data-compact={compact} id="technical-jobs">
    <div className="job-discovery-header flex flex-wrap items-center justify-between gap-2"><div>
      <Heading id="technical-jobs-title" className={compact ? "section-title" : "page-title"}>{compact ? "探索技术岗位" : "发现技术岗位"}</Heading>
    </div>{compact ? <Link className="btn-ghost" href={moreHref}>查看全部岗位 →</Link> : status === "authenticated" && user?.role === "student" ?
      <Link className="btn-ghost job-recommendation-link shrink-0" href={discoveryRecommendationHref(query)} onNavigate={event => {
        if (window.scrollY <= 0) return;
        event.preventDefault();
        router.push(discoveryRecommendationHref(query, window.scrollY));
      }}>按我的材料推荐岗位 →</Link> : null}</div>
    <div className="job-discovery-tools">
      <form id="job-discovery-search" role="search" aria-label="岗位搜索" className="job-discovery-search flex min-w-0 items-center gap-2" onSubmit={event => { event.preventDefault(); choose({}); setCustomCity(false); }}>
        <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" className="ml-2 h-5 w-5 shrink-0 text-brand-primary"><circle cx="8.5" cy="8.5" r="5.5"/><path d="m13 13 4 4"/></svg>
        <label htmlFor="job-discovery-keyword" className="sr-only">关键词</label>
        <input id="job-discovery-keyword" type="search" className="job-discovery-keyword min-h-12 min-w-0 flex-1 bg-transparent px-1 text-base text-slate-900 outline-none placeholder:text-sm placeholder:text-slate-600" value={draft.q} maxLength={200} placeholder="搜索岗位名称或技术关键词" onChange={event => setDraft({ ...draft, q: event.target.value })}/>
        <button type="submit" className="btn min-h-12 shrink-0 whitespace-nowrap px-4 sm:px-7">搜索岗位</button>
      </form>
      <div className="job-discovery-filters grid min-w-0 grid-cols-2 items-start gap-2 sm:grid-cols-[repeat(3,minmax(0,1fr))_auto]">
        <div className="grid min-w-0 gap-2">
          <label className="job-filter-label form-label min-w-0">城市<select aria-label="城市" form="job-discovery-search" className="job-filter-control" value={customCity ? "__custom_city__" : query.city} onChange={event => {
            const city = event.target.value;
            setCustomCity(city === "__custom_city__");
            if (city !== "__custom_city__") choose({ city });
          }}><option value="">全部城市</option>{cities.map(city => <option key={city}>{city}</option>)}<option value="__custom_city__">输入其他城市…</option></select></label>
          {customCity && <input form="job-discovery-search" className="job-filter-control" aria-label="其他城市" value={draft.city} maxLength={100} placeholder="输入城市后搜索" onChange={event => setDraft({ ...draft, city: event.target.value })}/>}
        </div>
        <label className="job-filter-label form-label min-w-0">工作类型<select aria-label="工作类型" form="job-discovery-search" className="job-filter-control" value={query.employmentType} onChange={event => choose({ employmentType: event.target.value })}><option value="">全部类型</option>{Object.entries(EMPLOYMENT_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
        <label className="job-filter-label form-label min-w-0">技术语言<select aria-label="技术语言" form="job-discovery-search" className="job-filter-control" value={query.language} onChange={event => choose({ language: event.target.value })}><option value="">不限语言</option>{CAREER_LANGUAGES.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
        <button type="button" className="btn-ghost whitespace-nowrap" onClick={reset}>重置筛选</button>
      </div>
      {!!query.category && <p className="mt-3 text-xs text-slate-500">旧分类条件：{CATEGORY_LABELS[query.category]} <button type="button" className="btn-ghost ml-2" onClick={() => choose({ category: "" })}>清除此条件</button></p>}
    </div>
    <div className="job-discovery-body">
      <nav aria-label="技术职业方向" className="job-direction-rail career-directions lg:flex-col lg:self-start">
        <button type="button" aria-pressed={!query.direction} onClick={() => choose({ direction: "", specialty: "", category: "" })} className={`career-direction lg:min-h-11 lg:rounded-lg lg:py-2 ${!query.direction ? "career-direction-active" : ""}`}><span className="flex h-6 w-6 items-center justify-center rounded-md border border-current text-sm" aria-hidden="true">⊞</span><span>全部岗位</span></button>
        {CAREER_DIRECTIONS.map(item => <button key={item.id} type="button" aria-pressed={query.direction === item.id} onClick={() => choose({ direction: item.id, specialty: "", category: "" })} className={`career-direction lg:min-h-11 lg:rounded-lg lg:py-2 ${query.direction === item.id ? "career-direction-active" : ""}`}><CareerDirectionIcon direction={item.id}/><span>{item.label}</span></button>)}
      </nav>
      <div className="job-results min-w-0" aria-busy={busy}>
        {direction && <div className="scrollbar-quiet flex gap-2 overflow-x-auto pb-1" role="group" aria-label={`${direction.label}的具体岗位`}>
            <button className={`career-specialty ${!query.specialty ? "career-specialty-active" : ""}`} type="button" aria-pressed={!query.specialty} onClick={() => choose({ specialty: "" })}>全部{direction.label}</button>
            {direction.specialties.map(item => <button key={item.id} type="button" className={`career-specialty ${query.specialty === item.id ? "career-specialty-active" : ""}`} aria-pressed={query.specialty === item.id} onClick={() => choose({ specialty: item.id })}>{item.label}</button>)}
          </div>}
        <div aria-live="polite" className="job-results-meta page-meta">
          <p>{busy ? data ? "正在更新筛选，暂时保留上一组结果…" : "正在查找岗位…" : error ? "岗位暂时无法读取" : data ? `共 ${data.total} 个符合条件的岗位` : ""}</p>
        </div>
        {error && <ErrorNotice message={error} retry={() => setRevision(value => value + 1)}/>}
        {busy && !data && <div aria-label="岗位加载占位" className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">{[0, 1, 2].map(i => <div key={i} className="h-44 rounded-2xl border border-slate-200 bg-white p-4"><div className="h-4 w-2/3 rounded bg-slate-100"/><div className="mt-4 h-3 w-1/2 rounded bg-slate-100"/><div className="mt-7 h-8 rounded bg-slate-50"/></div>)}</div>}
        {!error && data?.items.length === 0 && <div className="rounded-2xl border border-dashed border-slate-300 bg-white px-4 py-10 text-center"><h2 className="font-semibold">{busy ? "上一组筛选暂无岗位" : "暂时没有符合条件的岗位"}</h2><button type="button" disabled={busy} onClick={reset} className="btn-ghost mt-4">查看全部岗位</button></div>}
        {!error && !!data?.items.length && <div className="workspace-list">{data.items.map(job => <DiscoveryJobCard key={job.id} job={job} compact={compact}
          href={busy ? null : discoveryDetailHref(job.id, query, 0, compact)} onNavigate={event => {
            if (!compact) {
              detailReturn = { id: job.id, list: discoveryHref(query), scrollY: Math.round(window.scrollY) };
              window.history.replaceState({ ...window.history.state, discoveryJob: detailReturn }, "");
            }
            if (window.scrollY <= 0) return;
            event.preventDefault();
            router.push(discoveryDetailHref(job.id, query, window.scrollY, compact));
          }}/>)}</div>}
        {!compact && !error && data && data.total > data.pageSize && <nav aria-label="岗位分页" className="flex flex-wrap items-center justify-center gap-3 pt-2 text-sm"><button type="button" className="btn-secondary min-h-11" disabled={busy || data.page <= 1} onClick={() => choose({ page: data.page - 1 }, false)}>上一页</button><span>第 {data.page} / {Math.ceil(data.total / data.pageSize)} 页</span><button type="button" className="btn-secondary min-h-11" disabled={busy || data.page * data.pageSize >= data.total} onClick={() => choose({ page: data.page + 1 }, false)}>下一页</button></nav>}
      </div>
    </div>
  </section>;
}

export function DiscoveryJobCard({ job, compact = false, href = `/jobs/${job.id}`, onNavigate }: {
  job: JobSummary; compact?: boolean; href?: string | null; onNavigate?: ComponentProps<typeof Link>["onNavigate"];
}) {
  const Heading = compact ? "h3" : "h2";
  const alias = demoJobAlias(job.id);
  const copy = experienceJobCopy(job);
  const title = displayJobTitle(job.title, job.id);
  const content = <>
    <div className="min-w-0">
      <Heading>{compact && href ? <Link className="break-words hover:text-brand-ink hover:underline" href={href} onNavigate={onNavigate}>{title}</Link> : <span className="break-words">{title}</span>}</Heading>
      {jobScenario(job.title, job.id) && <span className="status-chip job-scenario">项目场景 · {jobScenario(job.title, job.id)}</span>}
      <p className="workspace-meta mt-1 break-words">{copy.companyName} · {job.city || "城市未填写"} · {EMPLOYMENT_LABELS[job.employmentType] ?? job.employmentType}</p>
      {(alias?.description ?? copy.description) && <p className="mt-1 line-clamp-2 break-words text-sm leading-6 text-slate-700">{alias?.description ?? copy.description}</p>}
    </div>
    <div className="min-w-0">
      <p className="discovery-job-direction">{directionLabel(job.careerDirection) ?? (`${CATEGORY_LABELS[job.category] ?? "其他方向"} · 未细分`)}</p>
      {!!job.technicalTags?.length && <ul aria-label="岗位要求中已列出的技术" className="discovery-job-skills">{job.technicalTags.slice(0, 4).map(tag => <li key={tag} data-skill={tag}>{tag}</li>)}</ul>}
    </div>
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 md:justify-end">
      <span className="workspace-meta tabular-nums">{job.requirementCount} 项要求{job.isDemo && " · 体验岗位"}{job.staffingStatus && job.staffingStatus !== "ready" && " · 暂不可投递"}</span>
      {compact && (href ? <Link className="action-link whitespace-nowrap" href={href} onNavigate={onNavigate}>查看要求 →</Link> : <span aria-disabled="true" className="action-link whitespace-nowrap opacity-60">查看要求 →</span>)}
      {!compact && <span aria-hidden="true" className="whitespace-nowrap text-sm font-medium text-brand-primary opacity-0 transition-opacity duration-150 group-hover/job:opacity-100 group-focus-visible/job:opacity-100 motion-reduce:transition-none">查看详情</span>}
    </div>
  </>;
  if (compact) return <article className="workspace-row discovery-job-row">{content}</article>;
  if (!href) return <div aria-disabled="true" className="workspace-row discovery-job-row pointer-events-none">{content}</div>;
  return <Link className="workspace-row discovery-job-row group/job" id={`discovery-job-${job.id}`}
    href={href} onNavigate={onNavigate} aria-label={`${title}，${copy.companyName}，查看详情`}>{content}</Link>;
}

