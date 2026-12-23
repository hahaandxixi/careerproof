"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { api, errorMessage } from "@/lib/api/client";
import type { MatchReport } from "@/lib/api/domain";
import {
  readReportComparisonReturn,
  writeReportComparisonReturn,
} from "@/lib/report-navigation";
import {
  createReportPairSession,
  type ReportPairState,
  reportPairLabel,
  reportPairOptionLabel,
} from "@/lib/report-pair";
import ReportComparisonView from "./ReportComparisonView";

export default function ReportComparisonPanel({
  report,
  ownerId,
  initialBaseId = "",
  origin = "",
  revision,
  onAvailabilityChange,
}: {
  report: MatchReport;
  ownerId: string;
  initialBaseId?: string;
  origin?: string;
  revision: string;
  onAvailabilityChange?: (available: boolean) => void;
}) {
  const entryReport = useRef(report);
  return (
    <ReportPairPicker
      key={`${report.candidateId}:${report.jobId}:${report.id}:${revision}`}
      report={report}
      ownerId={ownerId}
      restoreOnMount={entryReport.current === report}
      onAvailabilityChange={onAvailabilityChange}
      initialBaseId={initialBaseId}
      origin={origin}
    />
  );
}
function ReportPairPicker({
  report,
  ownerId,
  restoreOnMount,
  onAvailabilityChange,
  initialBaseId,
  origin,
}: {
  report: MatchReport;
  ownerId: string;
  restoreOnMount: boolean;
  onAvailabilityChange?: (available: boolean) => void;
  initialBaseId: string;
  origin: string;
}) {
  const [state, setState] = useState<ReportPairState | null>(null);
  const entry = useMemo(
    () => ({
      ownerId,
      reportId: report.id,
      candidateId: report.candidateId,
      jobId: report.jobId,
    }),
    [ownerId, report.id, report.candidateId, report.jobId],
  );
  const session = useMemo(
    () =>
      createReportPairSession(
        report,
        {
          listReports: api.listReports,
          getReport: api.getReport,
          compareReports: api.compareReports,
          errorMessage,
        },
        setState,
        initialBaseId,
      ),
    [report, initialBaseId],
  );
  useEffect(() => {
    session.activate();
    void session.loadMore(
      restoreOnMount ? readReportComparisonReturn(entry) : undefined,
      restoreOnMount &&
        !!initialBaseId &&
        new URLSearchParams(origin).has("versions") &&
        window.location.hash === "#report-comparison",
    );
    return () => session.dispose();
  }, [entry, restoreOnMount, session, initialBaseId, origin]);
  const clearReturn = () => writeReportComparisonReturn(entry, null);
  const value = state?.value;
  const noComparison =
    state &&
    state.page > 0 &&
    !state.listing &&
    !state.busy &&
    !state.hasMore &&
    !state.error &&
    !state.value &&
    state.reports.length < 2;
  // Do not flash a comparison entry while the first page is still loading.
  // Preserve access to pagination and recovery when the list is incomplete.
  const available =
    !!state &&
    !noComparison &&
    (state.reports.length > 1 || state.page > 0 || !!state.error);
  useEffect(() => {
    onAvailabilityChange?.(available);
  }, [available, onAvailabilityChange]);
  if (!state || noComparison) {
    return (
      <section
        className="report-version-row"
        aria-label="报告版本对比"
        role="status"
        aria-live="polite"
      >
        <strong>版本对比</strong>
        <span>
          {state ? "该岗位暂无其他可比较报告。" : "正在读取同岗位报告…"}
        </span>
      </section>
    );
  }
  return (
    <section className="panel min-w-0 space-y-3">
      <h2 className="text-lg font-semibold">报告版本对比</h2>
      {!noComparison && (
        <div className="report-pair-controls">
          {state &&
            (
              [
                ["baseId", "A 基准报告"],
                ["targetId", "B 对照报告"],
              ] as const
            ).map(([side, label]) => (
              <label className="min-w-0 space-y-1" key={side}>
                <span className="block font-semibold">{label}</span>
                <select
                  className="field w-full"
                  value={state[side]}
                  onChange={(event) => {
                    clearReturn();
                    session.select(side, event.target.value);
                  }}
                >
                  <option value="">请选择报告</option>
                  {state.reports.map((option) => (
                    <option
                      key={option.id}
                      value={option.id}
                      disabled={
                        option.id ===
                        state[side === "baseId" ? "targetId" : "baseId"]
                      }
                      title={reportPairLabel(option, state.reports)}
                    >
                      {reportPairOptionLabel(option, state.reports)}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          <button
            type="button"
            className="btn"
            disabled={
              !state?.baseId ||
              !state.targetId ||
              state.baseId === state.targetId ||
              state.busy ||
              !state.reports.some((option) => option.id === state.baseId)
            }
            onClick={() => {
              clearReturn();
              void session.compare();
            }}
          >
            {state?.busy ? "读取对比…" : "对比所选报告"}
          </button>
        </div>
      )}
      {(value || !state || state.hasMore) && (
        <div className="flex flex-wrap items-center gap-3">
          {value && (
            <span className="text-sm font-medium text-brand-ink" role="status">
              当前结果：A → B
            </span>
          )}
          {(!state || state.hasMore) && (
            <button
              type="button"
              className="btn-quiet btn-compact"
              disabled={state?.listing}
              onClick={() => void session.loadMore()}
            >
              {!state || state.listing ? "读取同岗位报告…" : "加载更多报告"}
            </button>
          )}
        </div>
      )}
      {state?.error && (
        <p role="alert" className="text-sm text-rose-700">
          {state.error}
        </p>
      )}
      {value && (
        <ReportComparisonView
          key={`${value.comparison.baseId}:${value.comparison.targetId}`}
          value={value.comparison}
          base={value.base}
          current={value.current}
          origin={origin}
          returnTo={value.returnTo}
          onChangeSelection={clearReturn}
          onLeave={(selection) =>
            writeReportComparisonReturn(entry, {
              ...selection,
              baseId: value.comparison.baseId,
              targetId: value.comparison.targetId,
            })
          }
        />
      )}
    </section>
  );
}
