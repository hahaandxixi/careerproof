/** Display wording only. Historical verdict values and scores remain unchanged. */
/** @type {Record<string, string>} */
export const VERDICT_LABELS = {
  supported: "材料里有依据",
  partial: "材料待补充",
  claimed_only: "简历提过，项目佐证不足",
  gap: "材料待补充",
  unsupported: "暂未自动识别",
  verified: "材料里有依据",
};

// Enterprise reviews and printed records retain their existing vocabulary.
/** @type {Record<string, string>} */
export const REVIEW_VERDICT_LABELS = {
  ...VERDICT_LABELS,
  supported: "有证据支持",
  verified: "有证据支持",
  claimed_only: "仅简历声明",
  unsupported: "规则暂未支持",
};

/** @param {string} verdict */
export function isMaterialGap(verdict) {
  return verdict === "gap" || verdict === "partial";
}

export const EVIDENCE_FILTERS = [
  ["supported_only", REVIEW_VERDICT_LABELS.supported],
  ["needs_material", REVIEW_VERDICT_LABELS.gap],
  ["claimed_only", REVIEW_VERDICT_LABELS.claimed_only],
  ["unsupported", REVIEW_VERDICT_LABELS.unsupported],
];

/** @type {Record<string, string>} */
export const APPLICATION_STATUS_LABELS = {
  submitted: "已投递",
  viewed: "企业已查看",
  downloaded: "简历下载已交付",
  replied: "企业已回复",
  withdrawn: "已撤回授权",
};

/** @param {string | null | undefined} verdict */
export function verdictLabel(verdict) {
  if (!verdict || verdict === "not_evaluated") return "尚未评估";
  return VERDICT_LABELS[verdict] ?? verdict;
}

/** @param {string | null | undefined} verdict */
export function reviewVerdictLabel(verdict) {
  return (verdict && REVIEW_VERDICT_LABELS[verdict]) || verdictLabel(verdict);
}
