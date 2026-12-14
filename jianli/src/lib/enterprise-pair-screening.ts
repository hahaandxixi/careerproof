/**
 * Display-only reading helpers for the enterprise candidate comparison.
 * Saved judgments, scores, snapshots and permissions are never changed here.
 * No runtime imports, so focused tests can load this module directly.
 */

export type PairJudgment = { status: string; label: string; comparable: boolean };
export type PairScreeningAxis = { requirementId: string; title: string };
export type PairScreeningRow = {
  requirementId: string;
  /** Authored position, kept even when rows are re-ordered for reading. */
  number: string;
  title: string;
  cells: PairJudgment[];
  differs: boolean;
  pending: boolean;
};
export type PairScreeningFilter = "all" | "differences";

const UNRECORDED: PairJudgment = { status: "unrecorded", label: "未记录判断", comparable: false };

/**
 * One row per requirement identity. A difference is decided by the recorded
 * status of each side, never by the displayed wording, so two different
 * statuses can never collapse into one difference-free row.
 */
export function pairScreeningRows(
  axes: readonly PairScreeningAxis[],
  judgments: readonly (ReadonlyMap<string, PairJudgment>)[],
): PairScreeningRow[] {
  return axes.map((axis, index) => {
    const cells = judgments.map(map => map.get(axis.requirementId) ?? UNRECORDED);
    const pending = cells.some(cell => !cell.comparable);
    const differs = !pending && new Set(cells.map(cell => cell.status)).size > 1;
    return {
      requirementId: axis.requirementId,
      number: String(index + 1).padStart(2, "0"),
      title: axis.title,
      cells,
      differs,
      pending,
    };
  });
}

/**
 * Differences first, then items that still need verification, then the rest.
 * The difference filter shows only rows with a confirmed difference; pending
 * rows stay in "all" and keep their own count.
 */
export function pairScreeningView(rows: readonly PairScreeningRow[], filter: PairScreeningFilter = "all") {
  const different = rows.filter(row => row.differs);
  const pending = rows.filter(row => row.pending);
  const same = rows.filter(row => !row.differs && !row.pending);
  return {
    rows: filter === "differences" ? different : [...different, ...pending, ...same],
    different: different.length,
    pending: pending.length,
    same: same.length,
    total: rows.length,
  };
}
