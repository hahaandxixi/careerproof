"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import AccessGate from "@/components/AccessGate";
import { useAuth } from "@/components/AuthProvider";
import { ApiError, bindApiSession, errorMessage, request } from "@/lib/api/client";
import styles from "./Funnel.module.css";

type RangeDays = 1 | 7 | 30;

const RANGE_OPTIONS: RangeDays[] = [1, 7, 30];
const REFRESH_INTERVAL_MS = 15_000;
const REQUEST_TIMEOUT_MS = 20_000;

const ROW_KEYS = [
  "start",
  "authenticated",
  "submitted",
  "pending",
  "parsed",
  "upload_failed",
  "parse_failed",
  "matched",
  "empty",
  "match_failed",
  "job_open",
  "report_ready",
  "applied",
] as const;

type FunnelKey = (typeof ROW_KEYS)[number];
type FunnelRow = Record<FunnelKey, number>;
type FunnelSummary = {
  days: number;
  overall: FunnelRow;
  resume: FunnelRow;
  project: FunnelRow;
};

const MAIN_STEPS: { key: FunnelKey; label: string }[] = [
  { key: "start", label: "首次点上传" },
  { key: "authenticated", label: "已登录" },
  { key: "submitted", label: "已提交上传" },
  { key: "parsed", label: "解析完成" },
  { key: "matched", label: "看到匹配岗位（非空）" },
  { key: "job_open", label: "打开岗位" },
  { key: "report_ready", label: "报告就绪" },
  { key: "applied", label: "发起投递" },
];

const FAILURE_KEYS: { key: FunnelKey; label: string }[] = [
  { key: "pending", label: "处理中或未收到结果" },
  { key: "upload_failed", label: "上传失败" },
  { key: "parse_failed", label: "解析失败" },
  { key: "match_failed", label: "匹配失败" },
  { key: "empty", label: "匹配结果为空" },
];

const KIND_STEPS: { key: FunnelKey; label: string }[] = [
  { key: "submitted", label: "已提交" },
  { key: "parsed", label: "解析完成" },
  { key: "matched", label: "看到匹配岗位（非空）" },
  { key: "job_open", label: "打开岗位" },
  { key: "report_ready", label: "报告就绪" },
  { key: "applied", label: "发起投递" },
];

const DATA_ERROR = "匹配漏斗数据格式异常，请稍后重试。";

function readCount(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(DATA_ERROR);
  }
  return value;
}

function parseRow(value: unknown): FunnelRow {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(DATA_ERROR);
  }
  const record = value as Record<string, unknown>;
  const row = {} as FunnelRow;
  for (const key of ROW_KEYS) row[key] = readCount(record[key]);
  return row;
}

function parseSummary(value: unknown): FunnelSummary {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(DATA_ERROR);
  }
  const record = value as Record<string, unknown>;
  const days = readCount(record.days);
  if (days <= 0) throw new Error(DATA_ERROR);
  return {
    days,
    overall: parseRow(record.overall),
    resume: parseRow(record.resume),
    project: parseRow(record.project),
  };
}

function formatRate(numerator: number, denominator: number): string {
  if (
    !Number.isFinite(numerator) ||
    !Number.isFinite(denominator) ||
    numerator < 0 ||
    denominator <= 0
  ) {
    return "—";
  }
  const percent = (numerator / denominator) * 100;
  if (!Number.isFinite(percent)) return "—";
  return `${Number(percent.toFixed(1))}%`;
}

function summaryPath(days: number): string {
  return `/matching-funnel/summary?days=${encodeURIComponent(String(days))}`;
}

async function loadSummary(days: number, accountId: string, signal: AbortSignal): Promise<FunnelSummary> {
  const binding = bindApiSession(accountId, "admin");
  const payload = await request<unknown>(summaryPath(days), { cache: "no-store", signal }, true, "json", binding);
  binding.assertCurrent();
  return parseSummary(payload);
}

function isAuthLoss(reason: unknown): boolean {
  return reason instanceof ApiError && (reason.status === 401 || reason.status === 403 || reason.status === 409);
}

function requestSignal(controller: AbortController): AbortSignal {
  if (
    typeof AbortSignal !== "undefined" &&
    typeof AbortSignal.timeout === "function" &&
    typeof AbortSignal.any === "function"
  ) {
    return AbortSignal.any([controller.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
  }
  return controller.signal;
}

function formatClock(timestamp: number): string {
  if (!Number.isFinite(timestamp)) return "";
  return new Date(timestamp).toLocaleTimeString("zh-CN", {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function KindCard({ title, row }: { title: string; row: FunnelRow }) {
  return (
    <article className={styles.kindCard}>
      <div className={styles.kindHead}>
        <h3 className={styles.kindTitle}>{title}</h3>
        <p className={styles.kindRate}>
          <span>提交后看到匹配岗位</span>
          <strong>{formatRate(row.matched, row.submitted)}</strong>
          <span className={styles.kindFraction}>{`${row.matched} / ${row.submitted}`}</span>
        </p>
      </div>
      <dl className={styles.kindSteps}>
        {KIND_STEPS.map(step => (
          <div key={step.key} className={styles.kindStep}>
            <dt>{step.label}</dt>
            <dd>{row[step.key]}</dd>
          </div>
        ))}
      </dl>
      <dl className={styles.kindFailures} aria-label={`${title}失败与空结果`}>
        {FAILURE_KEYS.map(item => (
          <div key={item.key} className={styles.kindFailure}>
            <dt>{item.label}</dt>
            <dd>{row[item.key]}</dd>
          </div>
        ))}
      </dl>
    </article>
  );
}

function FunnelView({ summary }: { summary: FunnelSummary }) {
  const { overall, resume, project } = summary;

  return (
    <>
      <section className={styles.primaryCard} aria-labelledby="primary-funnel-heading">
        <div className={styles.primaryCopy}>
          <p className={styles.kicker}>核心转化</p>
          <h2 id="primary-funnel-heading" className={styles.primaryTitle}>
            首次点上传 → 看到匹配岗位
          </h2>
          <p className={styles.primaryDetail}>已匹配（非空结果）÷ 开始尝试</p>
        </div>
        <div className={styles.primaryMetric}>
          <span className={styles.primaryRate}>{formatRate(overall.matched, overall.start)}</span>
          <span className={styles.primaryFraction}>{`${overall.matched} / ${overall.start}`}</span>
        </div>
        <p className={styles.primaryFootnote}>
          只计看到非空匹配岗位的尝试。空结果和匹配失败单独列出。
        </p>
      </section>

      <section className={styles.section} aria-labelledby="overall-heading">
        <div className={styles.sectionHead}>
          <h2 id="overall-heading" className={styles.sectionTitle}>
            总体步骤
          </h2>
          <p className={styles.sectionNote}>
            按尝试次数统计，同一次尝试的每一步只计一次。
          </p>
        </div>
        <div className={styles.tableWrap}>
          <table className={styles.table} aria-label="总体步骤计数与转化">
            <thead>
              <tr>
                <th scope="col">步骤</th>
                <th scope="col">次数</th>
                <th scope="col">较上一步</th>
                <th scope="col">相对开始</th>
              </tr>
            </thead>
            <tbody>
              {MAIN_STEPS.map((step, index) => {
                const count = overall[step.key];
                const previous = index === 0 ? null : overall[MAIN_STEPS[index - 1].key];
                return (
                  <tr key={step.key} data-primary={step.key === "matched" ? "true" : undefined}>
                    <th scope="row">{step.label}</th>
                    <td>{count}</td>
                    <td>{previous === null ? "—" : formatRate(count, previous)}</td>
                    <td>{index === 0 ? "—" : formatRate(count, overall.start)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className={styles.failurePanel}>
          <h3 className={styles.failureTitle}>处理进度、失败与空结果（分别计数）</h3>
          <p className={styles.sectionNote}>断网或仍在解析时，暂不计为失败。断网后直接关闭页面可能漏报。重试后，同一次尝试可能同时记录失败和成功。</p>
          <dl className={styles.failureList}>
            {FAILURE_KEYS.map(item => (
              <div key={item.key} className={styles.failureItem}>
                <dt>{item.label}</dt>
                <dd>{overall[item.key]}</dd>
              </div>
            ))}
          </dl>
        </div>
      </section>

      <section className={styles.section} aria-labelledby="kind-heading">
        <div className={styles.sectionHead}>
          <h2 id="kind-heading" className={styles.sectionTitle}>
            按材料类型
          </h2>
          <p className={styles.sectionNote}>
            类型在提交时确定。提交前离开的人无法归入某一类，以下从“已提交”开始统计。
          </p>
        </div>
        <div className={styles.kindGrid}>
          <KindCard title="简历" row={resume} />
          <KindCard title="项目" row={project} />
        </div>
      </section>
    </>
  );
}

function MatchingDashboard() {
  const { user } = useAuth();
  const accountId = user?.id ?? "";
  const isAdmin = user?.role === "admin" && Boolean(accountId);

  const [days, setDays] = useState<RangeDays>(7);
  const [summary, setSummary] = useState<FunnelSummary | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);

  const activeRef = useRef<AbortController | null>(null);
  const sequenceRef = useRef(0);

  const load = useCallback(async (range: RangeDays, manual = false) => {
    if (!isAdmin) {
      activeRef.current?.abort();
      activeRef.current = null;
      sequenceRef.current += 1;
      setSummary(null);
      setUpdatedAt(null);
      setError("");
      setBusy(false);
      return;
    }

    if (activeRef.current) {
      if (!manual) return;
      activeRef.current.abort();
      activeRef.current = null;
    }

    const controller = new AbortController();
    const sequence = ++sequenceRef.current;
    activeRef.current = controller;
    setBusy(true);
    setError("");

    try {
      const next = await loadSummary(range, accountId, requestSignal(controller));
      if (controller.signal.aborted || sequence !== sequenceRef.current) return;
      setSummary(next);
      setUpdatedAt(Date.now());
    } catch (reason) {
      if (controller.signal.aborted || sequence !== sequenceRef.current) return;
      if (isAuthLoss(reason)) {
        setSummary(null);
        setUpdatedAt(null);
        setError(
          reason instanceof ApiError && reason.status === 403
            ? "当前账号没有查看匹配漏斗的权限。"
            : "登录状态已失效或账号已变化，请重新登录。",
        );
      } else {
        setError(errorMessage(reason));
      }
    } finally {
      if (activeRef.current === controller) {
        activeRef.current = null;
        setBusy(false);
      }
    }
  }, [accountId, isAdmin]);

  useEffect(() => {
    if (!isAdmin) {
      activeRef.current?.abort();
      activeRef.current = null;
      sequenceRef.current += 1;
      setSummary(null);
      setUpdatedAt(null);
      setError("");
      setBusy(false);
      return;
    }

    setSummary(null);
    setUpdatedAt(null);
    setError("");
    void load(days);

    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void load(days);
    }, REFRESH_INTERVAL_MS);
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") void load(days);
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      activeRef.current?.abort();
      activeRef.current = null;
      sequenceRef.current += 1;
    };
  }, [days, isAdmin, load]);

  useEffect(() => {
    const clear = () => {
      activeRef.current?.abort();
      activeRef.current = null;
      sequenceRef.current += 1;
      setSummary(null);
      setUpdatedAt(null);
      setBusy(false);
      setError("登录状态已失效或账号已变化，请重新登录。");
    };
    window.addEventListener("careerproof:session-expired", clear);
    return () => window.removeEventListener("careerproof:session-expired", clear);
  }, []);

  const changeRange = (next: RangeDays) => {
    if (next === days) return;
    activeRef.current?.abort();
    activeRef.current = null;
    sequenceRef.current += 1;
    setDays(next);
    setSummary(null);
    setUpdatedAt(null);
    setError("");
    setBusy(true);
  };

  if (!isAdmin) return null;

  return (
    <div className={styles.dashboard}>
      <header className={styles.header}>
        <div className={styles.heading}>
          <p className={styles.eyebrow}>管理端 · 匹配漏斗</p>
          <h1 className={styles.title}>匹配流程概览</h1>
          <p className={styles.lede}>
            查看每次匿名流程尝试的步骤计数与转化；按每次尝试计数，不是独立访客（UV）。
          </p>
        </div>
        <div className={styles.controls}>
          <div className={styles.range} role="group" aria-label="统计范围">
            {RANGE_OPTIONS.map(option => (
              <button
                key={option}
                type="button"
                className={styles.rangeButton}
                aria-pressed={days === option}
                onClick={() => changeRange(option)}
              >
                {`近 ${option} 天`}
              </button>
            ))}
          </div>
          <button
            type="button"
            className={styles.refreshButton}
            onClick={() => void load(days, true)}
          >
            {busy ? "刷新中…" : "立即刷新"}
          </button>
        </div>
      </header>

      {(summary || busy) ? (
        <div className={styles.statusRow} role="status" aria-live="polite">
          {summary ? (
            <span>
              {`统计范围：近 ${summary.days} 天${updatedAt !== null ? ` · 更新于 ${formatClock(updatedAt)}` : ""}`}
            </span>
          ) : busy ? (
            <span>正在读取匹配漏斗…</span>
          ) : null}
          {summary && busy ? <span>正在刷新…</span> : null}
        </div>
      ) : null}

      {error ? (
        <div role="alert" className={styles.alert}>
          <span>{error}</span>
          {summary ? <span className={styles.alertNote}>当前仍显示上次成功读取的数据。</span> : null}
          <button
            type="button"
            className={styles.alertRetry}
            onClick={() => void load(days, true)}
          >
            重新读取
          </button>
        </div>
      ) : null}

      {summary ? (
        <FunnelView summary={summary} />
      ) : !busy && !error ? (
        <div className={styles.empty}>当前范围暂无可展示的数据。</div>
      ) : null}
    </div>
  );
}

export default function AdminMatchingPage() {
  return (
    <AccessGate roles={["admin"]}>
      <MatchingDashboard />
    </AccessGate>
  );
}
