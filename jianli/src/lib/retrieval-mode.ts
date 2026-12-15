import type { MatchReport } from "./api/domain";

export type RetrievalModeTone = "semantic" | "ready" | "degraded" | "lexical";

export interface ResolvedRetrievalMode {
  mode: string;
  label: string;
  detail: string;
  tone: RetrievalModeTone;
  semanticActive: boolean;
}

function formatCount(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? String(value) : "未知";
}

/**
 * Derive user-facing retrieval status strictly from persisted report metadata.
 * Never fabricates ONNX semantic activation when the report fell back or lacks metadata.
 */
export function resolveRetrievalMode(report: MatchReport): ResolvedRetrievalMode {
  const summary = report.retrievalSummary;
  const mode = summary?.mode ?? "lexical_only";
  const windowCount = formatCount(summary?.windowCount);
  const semanticCandidates = formatCount(summary?.candidateCount);
  const lexicalCandidates = formatCount(summary?.lexicalCandidateCount);

  if (mode === "grounding_failed") {
    return {
      mode,
      label: "上下文核验异常（规则兜底）",
      detail: "证据上下文核验未完成，仅保留已核对的确定性规则报告，未启用模型检索。",
      tone: "degraded",
      semanticActive: false,
    };
  }
  if (mode === "detector_lexical_semantic") {
    return {
      mode,
      label: "混合语义检索已启用",
      detail: `本地 ONNX 模型已检索 ${windowCount} 段项目文档，召回 ${semanticCandidates} 条语义线索（联合词法候选 ${lexicalCandidates} 条）。`,
      tone: "semantic",
      semanticActive: true,
    };
  }
  if (mode === "detector_lexical_semantic_ready") {
    return {
      mode,
      label: "混合检索就绪 · 规则词法",
      detail: "本地 ONNX 模型已配置且本次上传无说明文档切片，已由规则与词法检索引擎完成定位。",
      tone: "ready",
      semanticActive: false,
    };
  }
  if (mode === "lexical_fallback") {
    return {
      mode,
      label: "词法降级模式",
      detail: "本地语义模型缺失或不可用，系统已安全降级为规则检测 + 词法混合检索（不影响确定性评分）。",
      tone: "degraded",
      semanticActive: false,
    };
  }
  if (mode === "lexical_disabled") {
    return {
      mode,
      label: "词法检索模式（语义已关闭）",
      detail: "当前环境未开启本地语义检索开关，由规则与词法引擎检索证据。",
      tone: "lexical",
      semanticActive: false,
    };
  }
  return {
    mode: "lexical_only",
    label: "词法检索模式",
    detail: "由确定性规则与词法引擎检索候选证据，未记录本地 ONNX 语义向量步骤。",
    tone: "lexical",
    semanticActive: false,
  };
}
