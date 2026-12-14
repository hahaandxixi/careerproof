"use client";

import Link from "next/link";
import { type Ref, useEffect, useRef, useState } from "react";
import type {
  MatchReport,
  ReportComparison,
  ReportEvidence,
} from "@/lib/api/domain";
import { navigateEvidenceFragment } from "@/lib/evidence-anchor";
import { evidenceLevelName } from "@/lib/evidence-display";
import { materialReportContext } from "@/lib/material-report-link";
import {
  type ComparisonFilter,
  type ComparisonRow,
  comparisonCounts,
  comparisonRows,
  comparisonSourceKey,
  filterComparisonRows,
  groupComparisonSources,
  sourceRecordKind,
} from "@/lib/report-comparison-display";
import {
  type ReportComparisonReturn,
  type ReportComparisonSelection,
  reportVersionHref,
} from "@/lib/report-navigation";
import {
  compactSourceLabel,
  sourceLocationId,
  sourceRelativePath,
} from "@/lib/source-label";
import { sourceLimit } from "@/lib/source-limits";
import styles from "./ReportComparisonView.module.css";

const FILTERS: [ComparisonFilter, string][] = [
  ["changed", "有变化"],
  ["all", "全部要求"],
  ["evidence", "证据有变化"],
  ["status", "判断状态有变化"],
  ["needs", "仍需补证"],
  ["unchanged", "没有变化"],
];

const DIFF_MARKERS = { add: "+", del: "-", mod: "~" } as const;
type DiffKind = keyof typeof DIFF_MARKERS;

function DiffMarker({ kind }: { kind: DiffKind }) {
  return (
    <span aria-hidden="true" className="cvd-diff-marker">
      {DIFF_MARKERS[kind]}
    </span>
  );
}

function SourceGroup({
  label,
  groups,
  reportId,
  requirementId,
  materials,
  sources,
  origin,
}: {
  label: string;
  groups: ComparisonRow["added"];
  reportId: string;
  requirementId: string;
  materials: MatchReport["materials"];
  sources?: ComparisonRow["old"];
  origin?: string;
}) {
  const locations = (sources?.evidenceList ?? []).map((entry, index) => ({
    entry,
    key: comparisonSourceKey(entry),
    anchor: sourceLocationId(requirementId, entry, index),
  }));
  // A saved citation number can point to different excerpts. Prefer a unique
  // alias (or an indexed rule source) from this side's original requirement.
  const anchors = new Map<string, string | null>();
  for (const { anchor, key } of locations) {
    if (!anchors.has(anchor)) anchors.set(anchor, key);
    else if (anchors.get(anchor) !== key) anchors.set(anchor, null);
  }
  function destination(source: ReportEvidence, key: string) {
    const exact = locations.find(
      (entry) => entry.key === key && anchors.get(entry.anchor) === key,
    );
    if (exact)
      return {
        href: reportVersionHref(reportId, origin, `#${exact.anchor}`),
        title: "在新标签页打开原报告",
      };
    const { projectVersionId, projectFileId, lineStart, lineEnd } = source;
    if (
      !projectVersionId ||
      !projectFileId ||
      !materials.some(
        (m) => m.kind === "project" && m.id === projectVersionId,
      ) ||
      !locations.some((entry) => entry.key === key) ||
      locations.some(
        ({ entry, key: other }) =>
          other !== key &&
          entry.projectVersionId === projectVersionId &&
          entry.projectFileId === projectFileId &&
          entry.lineStart === lineStart &&
          entry.lineEnd === lineEnd,
      )
    )
      return null;
    const params = materialReportContext(
      reportId,
      requirementId,
      undefined,
      undefined,
      origin,
    );
    params.set("fileId", projectFileId);
    params.set("lineStart", String(lineStart));
    params.set("lineEnd", String(lineEnd));
    return {
      href: `/materials/project/${encodeURIComponent(projectVersionId)}?${params}`,
      title: "在新标签页打开原始文件",
    };
  }
  return (
    <section className="min-w-0" aria-label={label}>
      <ul className={styles.files}>
        {groups.map((group) => {
          const { source } = group;
          const key = comparisonSourceKey(source);
          const limit = sourceLimit(
            { materials, evidenceContextVersion: null },
            source,
          );
          if (limit?.readable === false)
            return <li key={key}>{limit.label}</li>;
          const short = compactSourceLabel(source, materials);
          const path = sourceRelativePath(source);
          const link = destination(source, key);
          const label = `${path} · 第 ${source.lineStart}–${source.lineEnd} 行`;
          return (
            <li key={key}>
              {link ? (
                <Link
                  className="cvd-diff-link break-words font-medium underline"
                  href={link.href}
                  target="_blank"
                  rel="noopener"
                  title={link.title}
                >
                  {label}
                </Link>
              ) : (
                <span>{label}（无法准确定位）</span>
              )}
              <p>
                {short.material} · {sourceRecordKind(source)}
              </p>
              {source.provenance === "reference" && (
                <p>第三方参考，不作为个人实践证明。</p>
              )}
              {!source.contextComplete && (
                <p>保存的片段上下文不完整，请到原报告核对。</p>
              )}
              {source.contextNote?.trim() && <p>{source.contextNote}</p>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function rowChanges(row: ComparisonRow): { label: string; kind: DiffKind }[] {
  const changes: { label: string; kind: DiffKind }[] = [];
  if (row.statusChanged) changes.push({ label: "判断变化", kind: "mod" });
  if (row.evidenceChanged) changes.push({ label: "引用变化", kind: "mod" });
  if (
    row.deltas.some((delta) => delta.label === "要求" || delta.label === "权重")
  )
    changes.push({ label: "要求变化", kind: "mod" });
  if (row.deltas.some((delta) => delta.label === "复核状态"))
    changes.push({ label: "复核变化", kind: "mod" });
  if (row.deltas.some((delta) => delta.label === "判断规则"))
    changes.push({ label: "规则变化", kind: "mod" });
  if (row.reviewNoteChanged)
    changes.push({ label: "复核备注更新", kind: "mod" });
  if (row.levelChanged) changes.push({ label: "证据等级变化", kind: "mod" });
  if (row.item.status === "added")
    changes.push({ label: "新增要求", kind: "add" });
  if (row.item.status === "removed")
    changes.push({ label: "移除要求", kind: "del" });
  return changes;
}

function verdicts(row: ComparisonRow) {
  return {
    a: row.old?.verdict === "partial" ? "部分支持" : row.baseStatus,
    b: row.now?.verdict === "partial" ? "部分支持" : row.targetStatus,
  };
}

function StatusFlow({ row }: { row: ComparisonRow }) {
  const { a, b } = verdicts(row);
  return (
    <span className="comparison-status-flow">
      <span
        className="comparison-state"
        data-verdict={row.old?.verdict ?? "absent"}
      >
        {row.old ? a : "无此项"}
      </span>
      <span aria-hidden="true">→</span>
      <span
        className="comparison-state"
        data-verdict={row.now?.verdict ?? "absent"}
      >
        {row.now ? b : "无此项"}
      </span>
    </span>
  );
}

function changeOverview(rows: ComparisonRow[]) {
  const changed = rows.filter((row) => row.changed);
  const added = changed.filter((row) => row.item.status === "added").length;
  const removed = changed.filter((row) => row.item.status === "removed").length;
  const shared = changed.filter((row) => row.old && row.now);
  const judgments = shared.filter((row) => row.statusChanged);
  const references = shared.filter((row) => row.evidenceChanged).length;
  const single = judgments.length === 1 ? judgments[0] : undefined;
  const skill = single?.now?.skill || single?.old?.skill;
  const other = new Set<string>();
  for (const row of shared) {
    if (row.statusChanged || row.evidenceChanged) continue;
    for (const delta of row.deltas) other.add(delta.label);
    if (row.levelChanged) other.add("证据等级");
    if (row.reviewNoteChanged) other.add("复核备注");
  }
  const parts = [
    added && `仅 B 有 ${added} 项要求`,
    removed && `仅 A 有 ${removed} 项要求`,
    shared.length &&
      (single && skill
        ? `${skill} 的判断从「${verdicts(single).a}」变为「${verdicts(single).b}」`
        : judgments.length
          ? `${judgments.length} 项判断有变化`
          : "共同要求的判断未变"),
    references && `${references} 项要求的引用有变化`,
    other.size && `${[...other].join("、")}有变化`,
  ];
  return parts.filter(Boolean).join("，");
}

function judgmentChange(row: ComparisonRow) {
  const { a, b } = verdicts(row);
  if (!row.old) return `仅 B 有这项要求，判断为「${b}」。`;
  if (!row.now) return `仅 A 有这项要求，判断为「${a}」。`;
  if (a === b) return `A 和 B 的判断均为「${a}」。`;
  return `A 的判断为「${a}」，B 为「${b}」。`;
}

function CitationChanges({
  row,
  value,
  origin,
}: {
  row: ComparisonRow;
  value: ReportComparison;
  origin?: string;
}) {
  const groups = [
    {
      key: "added",
      diff: "add",
      label: "新增",
      items: row.added,
      reportId: value.targetId,
      materials: value.targetMaterials,
      sources: row.now,
      side: "B 对照报告",
    },
    {
      key: "removed",
      diff: "del",
      label: "未再引用",
      items: row.removed,
      reportId: value.baseId,
      materials: value.baseMaterials,
      sources: row.old,
      side: "A 基准报告",
    },
    {
      key: "retained",
      diff: undefined,
      label: "沿用",
      items: row.retained,
      reportId: value.targetId,
      materials: value.targetMaterials,
      sources: row.now,
      side: "B 对照报告",
    },
  ] as const;
  const [active, setActive] = useState(
    groups.find((group) => group.items.length)?.key,
  );
  const selected = groups.find((group) => group.key === active);
  const a = groupComparisonSources(row.old?.evidenceList ?? []).length;
  const b = groupComparisonSources(row.now?.evidenceList ?? []).length;
  const changes = groups
    .filter((group) => group.items.length)
    .map((group) => `${group.label} ${group.items.length} 处`);
  return (
    <div className={styles.sources}>
      <p>
        引用：A {row.old ? `${a} 处` : "无此项"} → B{" "}
        {row.now ? `${b} 处` : "无此项"}
      </p>
      {selected && (
        <>
          {row.old && row.now && <p>B {changes.join("，")}。</p>}
          <details>
            <summary>查看引用明细</summary>
            <fieldset
              className="comparison-source-chart min-w-0"
              aria-label="引用数量变化"
            >
              {groups.map((group) => (
                <button
                  key={group.key}
                  type="button"
                  className="cvd-diff-control"
                  data-kind={group.key}
                  aria-pressed={active === group.key}
                  disabled={!group.items.length}
                  aria-controls="comparison-current-sources"
                  onClick={() => setActive(group.key)}
                >
                  <span
                    className={
                      group.diff && group.items.length
                        ? `cvd-diff-badge cvd-diff-line--${group.diff}`
                        : undefined
                    }
                  >
                    {group.diff && !!group.items.length && (
                      <DiffMarker kind={group.diff} />
                    )}
                    {group.label}
                  </span>
                  <span>{group.items.length} 处</span>
                </button>
              ))}
            </fieldset>
            <div id="comparison-current-sources">
              <p className={styles.side}>{selected.side}</p>
              <SourceGroup
                label={selected.label}
                groups={selected.items}
                reportId={selected.reportId}
                requirementId={row.item.requirementId}
                materials={selected.materials}
                sources={selected.sources}
                origin={origin}
              />
            </div>
          </details>
        </>
      )}
    </div>
  );
}

function RequirementChange({
  row,
  value,
  origin,
  returnSide,
  returnLink,
  onLeave,
}: {
  row: ComparisonRow;
  value: ReportComparison;
  origin?: string;
  returnSide?: ReportComparisonSelection["side"];
  returnLink: Ref<HTMLAnchorElement>;
  onLeave: (side: ReportComparisonSelection["side"]) => void;
}) {
  const { item } = row;
  const deltas = row.levelChanged
    ? [
        ...row.deltas,
        {
          label: "证据等级",
          before:
            item.baseLevel == null
              ? "未评级"
              : evidenceLevelName(item.baseLevel),
          after:
            item.targetLevel == null
              ? "未评级"
              : evidenceLevelName(item.targetLevel),
        },
      ]
    : row.deltas;
  function originalRequirement(
    id: string,
    requirementId: string,
    side: ReportComparisonSelection["side"],
    label: string,
  ) {
    const hash = `#requirement-${requirementId}`;
    return (
      <Link
        className="action-link cvd-diff-link"
        href={reportVersionHref(id, origin, hash)}
        ref={returnSide === side ? returnLink : undefined}
        onNavigate={(event) => {
          if (window.location.pathname !== `/reports/${id}`) {
            onLeave(side);
            return;
          }
          event.preventDefault();
          if (window.location.hash === hash)
            window.dispatchEvent(new Event("hashchange"));
          else navigateEvidenceFragment(hash);
        }}
      >
        {label}
      </Link>
    );
  }
  return (
    <div className="min-w-0 space-y-3">
      <h3 className="cvd-diff-heading break-words font-semibold">
        {item.title}
      </h3>
      <p>{judgmentChange(row)}</p>
      {!!deltas.length && (
        <ul className="space-y-1 text-sm">
          {deltas.map((delta) => (
            <li
              className="break-words cvd-diff-line cvd-diff-line--mod"
              key={delta.label}
            >
              <DiffMarker kind="mod" />
              <span className="sr-only">修改：</span>
              {delta.label}：{delta.before} → {delta.after}
            </li>
          ))}
        </ul>
      )}
      {row.reviewNoteChanged && (
        <div className="flex flex-wrap gap-4 text-sm">
          {row.old &&
            originalRequirement(
              value.baseId,
              row.old.requirementId,
              "A",
              "查看 A 原报告要求",
            )}
          {row.now &&
            originalRequirement(
              value.targetId,
              row.now.requirementId,
              "B",
              "查看 B 原报告要求",
            )}
        </div>
      )}
      <CitationChanges row={row} value={value} origin={origin} />
    </div>
  );
}

export default function ReportComparisonView({
  value,
  base,
  current,
  origin,
  returnTo,
  onChangeSelection,
  onLeave,
}: {
  value: ReportComparison;
  base: MatchReport;
  current: MatchReport;
  origin?: string;
  returnTo?: ReportComparisonReturn;
  onChangeSelection?: () => void;
  onLeave?: (selection: ReportComparisonSelection) => void;
}) {
  const [filter, setFilter] = useState<ComparisonFilter>(
    returnTo?.filter ?? "changed",
  );
  const rows = comparisonRows(value, base, current),
    counts = comparisonCounts(rows);
  const visible = filterComparisonRows(rows, filter);
  const [selectedId, setSelectedId] = useState(returnTo?.requirementId ?? "");
  const selected =
    visible.find((row) => row.item.requirementId === selectedId) ?? visible[0];
  const returnLink = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    if (returnTo && returnTo.hash === window.location.hash)
      returnLink.current?.focus();
  }, [returnTo]);
  const skillCounts = new Map<string, number>();
  for (const row of rows) {
    const skill = row.now?.skill || row.old?.skill;
    if (skill) skillCounts.set(skill, (skillCounts.get(skill) ?? 0) + 1);
  }
  return (
    <section
      className={`min-w-0 space-y-4 text-base ${styles.comparison}`}
      aria-label="按岗位要求查看证据变化"
    >
      {rows.some((row) =>
        row.deltas.some((delta) => delta.label === "判断规则"),
      ) && (
        <p className="text-sm leading-6 text-slate-700">
          两份报告使用的判断规则不同，请结合原文核对变化。规则变化本身不能说明个人能力有变化。
        </p>
      )}
      {[base, current].some((report) =>
        report.items.some((item) => !item.formulaVersion?.trim()),
      ) && (
        <p className="text-sm leading-6 text-slate-700">
          部分要求未记录判断规则，无法确认两份报告的判断标准是否一致。
        </p>
      )}
      <fieldset
        className="comparison-filter-bar min-w-0"
        aria-label="筛选要求变化"
      >
        {FILTERS.map(([key, label]) => (
          <button
            key={key}
            type="button"
            aria-pressed={filter === key}
            onClick={() => {
              onChangeSelection?.();
              setFilter(key);
            }}
            className="comparison-filter"
          >
            {label}
            <span className="comparison-filter-count">{counts[key]}</span>
          </button>
        ))}
      </fieldset>
      {counts.changed > 0 ? (
        <p className={styles.summary}>
          <strong>{counts.changed} 项要求有变化</strong>
          <span>{changeOverview(rows)}。</span>
        </p>
      ) : (
        <p className="comparison-no-change">
          本次没有检测到变化。可切换“全部要求”或“没有变化”查看原记录。
        </p>
      )}
      {visible.length === 0 && counts.changed > 0 && (
        <p className="py-3 text-slate-600">没有符合此筛选的要求。</p>
      )}
      {!!visible.length && (
        <div className="report-comparison-workbench cvd-diff-surface">
          <div className="min-w-0">
            <table className="report-comparison-matrix w-full text-left text-sm">
              <thead>
                <tr>
                  <th scope="col">岗位要求</th>
                  <th scope="col">A 基准 → B 对照</th>
                  <th scope="col">变化</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((row) => {
                  const changes = rowChanges(row);
                  const skill = row.now?.skill || row.old?.skill;
                  return (
                    <tr
                      key={row.item.requirementId}
                      data-selected={selected === row}
                    >
                      <th scope="row">
                        <button
                          type="button"
                          className="cvd-diff-control w-full text-left"
                          aria-pressed={selected === row}
                          aria-controls="comparison-requirement-reader"
                          onClick={() => {
                            onChangeSelection?.();
                            setSelectedId(row.item.requirementId);
                          }}
                        >
                          <span
                            className="block font-semibold"
                            title={row.item.title}
                          >
                            {skill || row.item.title}
                          </span>
                          {skill &&
                            (skillCounts.get(skill) ?? 0) > 1 &&
                            skill !== row.item.title && (
                              <small className="block">{row.item.title}</small>
                            )}
                        </button>
                      </th>
                      <td>
                        <StatusFlow row={row} />
                      </td>
                      <td>
                        <span className="comparison-change-tags">
                          {changes.map(({ label, kind }) => (
                            <span
                              key={label}
                              className={`cvd-diff-badge cvd-diff-line--${kind}`}
                            >
                              <DiffMarker kind={kind} />
                              {label}
                            </span>
                          ))}
                          {!changes.length && <small>无变化</small>}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {selected && (
            <article
              id="comparison-requirement-reader"
              className="report-comparison-reader min-w-0"
              key={selected.item.requirementId}
            >
              <RequirementChange
                row={selected}
                value={value}
                origin={origin}
                returnSide={
                  returnTo?.requirementId === selected.item.requirementId
                    ? returnTo.side
                    : undefined
                }
                returnLink={returnLink}
                onLeave={(side) =>
                  onLeave?.({
                    filter,
                    requirementId: selected.item.requirementId,
                    side,
                  })
                }
              />
            </article>
          )}
        </div>
      )}
    </section>
  );
}
