"use client";

import type { MatchReport, ReportEvidence, ReportItem } from "@/lib/api/domain";
import { resolveRetrievalMode } from "@/lib/retrieval-mode";
import { compactSourceLabel, sourceLocationId } from "@/lib/source-label";
import EvidenceLink from "./EvidenceLink";

const VERDICT_LABELS: Record<string, string> = {
  supported: "材料里有依据",
  partial: "部分支持",
  claimed_only: "简历提过，项目佐证不足",
  gap: "材料缺口",
  unsupported: "暂未自动识别",
};

const GUARD_STATUS_LABELS: Record<string, string> = {
  passed: "引用守卫核验通过",
  partial_fallback: "部分解释未通过核验，对应要求采用站内判断",
  repaired: "引用守卫已拦截并修正越界表述",
  blocked_fallback: "引用守卫已拦截未采信输出（回退规则）",
  fallback: "规则兜底（未采信模型输出）",
  not_run: "纯规则模式（未调用外部模型）",
};

const GUARD_REASON_LABELS: Record<string, string> = {
  overclaim: "拦截未证实的能力/运行/测试断言",
  source_substitution: "拦截小组或参考材料替代本人实践",
  shared_account_extraction: "拦截从共用账号历史提取本人署名",
  missing_implementation: "拦截未先补实现却直接要求运行记录",
  deployment_outcome: "拦截以静态源码直接推断线上稳定运行",
  cache_mechanism: "拦截能力受限只读缓存结构缺少替代与对比核验",
  vague_plan: "拦截空泛非具名交付物或主观验收条件",
  compound_omission: "拦截复合岗位要求子要点漏项",
  citation_bound: "拦截引用编号越界或评级高于证据上限",
  schema_or_scope: "拦截结构化输出与证据范围不一致",
};

const GUARD_ACTION_LABELS: Record<string, string> = {
  repaired: "已定向重写修正",
  salvaged: "已局部返修替换",
  blocked_fallback: "已阻止采信并回退规则",
};

const GUARD_RULE_SHORT: Record<string, string> = {
  overclaim: "未证实断言",
  source_substitution: "材料主体边界",
  shared_account_extraction: "共用署名边界",
  missing_implementation: "前置实现边界",
  deployment_outcome: "静态推断上线",
  cache_mechanism: "只读缓存边界",
  vague_plan: "补证清单约束",
  compound_omission: "复合要点完整性",
  citation_bound: "引用边界守卫",
  schema_or_scope: "范围一致守卫",
};

function sourceKindLabel(evidence: ReportEvidence): string {
  if (evidence.provenance === "reference") return "第三方参考";
  if (evidence.evidenceType === "semantic_document_candidate") return "ONNX 语义命中";
  if (evidence.evidenceType === "retrieved_context") return "词法检索命中";
  return "规则检测命中";
}

function itemAiStageCopy(report: MatchReport, item: ReportItem): { label: string; tone: "ok" | "warn" | "neutral" } {
  if (report.aiFallbackUsed) return { label: "规则兜底 · 未采信 AI 解释", tone: "warn" };
  if (item.aiStatus === "validated") {
    const citationCount = item.aiCitationIds?.length ?? 0;
    return { label: `AI 已通过白名单校验 · 引用 ${citationCount} 条`, tone: "ok" };
  }
  return { label: "仅规则引擎判定", tone: "neutral" };
}

export default function ReportEvidenceTimeline({ report, showRetrievalChip = true }: { report: MatchReport; showRetrievalChip?: boolean }) {
  if (!report.items.length) return null;
  const retrieval = resolveRetrievalMode(report);
  const guard = report.guardAudit ?? {
    status: report.aiFallbackUsed ? "fallback" : report.analysisMode === "ai_evidence" ? "passed" : "not_run",
    repaired: false,
    interceptionCount: 0,
    interceptions: [],
  };
  const totalEvidence = report.items.reduce((sum, item) => sum + item.evidenceList.length, 0);
  const toolCalls = report.aiToolCalls ?? [];
  const executedTools = toolCalls.filter(call => call.status !== "not_requested" && call.status !== "rejected");
  const executedSearches = executedTools.filter(call => call.tool === "retrieve_more_evidence").length;
  const executedHistory = executedTools.filter(call => call.tool === "get_previous_report_context").length;
  const semanticHits = report.items.reduce(
    (sum, item) =>
      sum + item.evidenceList.filter(e => e.evidenceType === "semantic_document_candidate").length,
    0,
  );
  const reportWideInterceptions = (guard.interceptions ?? []).filter(entry => !entry.requirementId);

  return (
    <details
      className="evidence-timeline-disclosure"
      data-retrieval-mode={retrieval.mode}
      data-guard-status={guard.status}
    >
      <summary id="evidence-timeline-title" className="disclosure evidence-timeline-summary">
        <span className="evidence-timeline-summary-main">
          <span className="font-semibold text-slate-900">证据链追踪时间线（{report.items.length} 项要求）</span>
          {showRetrievalChip && <span
            className="report-retrieval-chip"
            data-retrieval-mode={retrieval.mode}
            data-retrieval-tone={retrieval.tone}
          >
            {retrieval.label}
          </span>}
          <span className="evidence-timeline-metrics" data-tabular>
            命中片段 {totalEvidence} 条{semanticHits > 0 ? `（含语义 ${semanticHits} 条）` : ""} · {GUARD_STATUS_LABELS[guard.status] ?? "已审计"}
          </span>
        </span>
      </summary>
      <div className="evidence-timeline-body">
        <div className="evidence-timeline-meta-bar" data-tabular>
          <span>检索路径：{retrieval.detail}</span>
          <span>
            实际补检索：{executedSearches} 次{executedHistory > 0 ? ` · 历史读取：${executedHistory} 次` : ""} · 守卫拦截：{guard.interceptionCount} 次
          </span>
        </div>
        {reportWideInterceptions.length > 0 && (
          <div className="evidence-timeline-interception" role="note">
            <p className="text-xs font-semibold text-[var(--sem-guardrail-fg)]">
              报告级守卫记录：{GUARD_REASON_LABELS[reportWideInterceptions[0].reasonCode] ?? "结构化范围拦截"}（{GUARD_ACTION_LABELS[reportWideInterceptions[0].action] ?? reportWideInterceptions[0].action}）
            </p>
          </div>
        )}
        <ol className="evidence-timeline-list">
          {report.items.map((item, reqIndex) => {
            const aiStage = itemAiStageCopy(report, item);
            const itemInterceptions = (guard.interceptions ?? []).filter(
              entry => entry.requirementId === item.requirementId,
            );
            const itemSearches = executedTools.filter(
              call => call.requirementId === item.requirementId && call.tool === "retrieve_more_evidence",
            ).length;
            const itemHistory = executedTools.filter(
              call => call.requirementId === item.requirementId && call.tool === "get_previous_report_context",
            ).length;
            return (
              <li key={item.requirementId} className="evidence-timeline-item">
                <div className="evidence-timeline-item-head">
                  <span className="evidence-timeline-index" data-tabular>#{reqIndex + 1}</span>
                  <strong className="text-slate-900">{item.skill}</strong>
                  <span className="status-chip">{VERDICT_LABELS[item.verdict] ?? item.verdict}</span>
                  <span className="text-xs text-slate-600" data-tabular>权重 {item.weight} / 5</span>
                </div>
                <ol className="evidence-timeline-rail">
                  <li className="evidence-timeline-stage" data-stage="claim">
                    <p className="evidence-timeline-stage-label">1. 岗位要求与简历声明</p>
                    <p className="text-sm text-slate-800">{item.requirementTitle}</p>
                    <p className="text-xs text-slate-600">
                      {item.claimed ? `简历已声明：${item.claimText ?? item.skill}` : "简历未显式声明"}
                    </p>
                  </li>
                  <li className="evidence-timeline-stage" data-stage="retrieval">
                    <p className="evidence-timeline-stage-label">
                      2. 混合检索命中（<span data-tabular>{item.evidenceList.length}</span> 条）
                    </p>
                    {item.evidenceList.length > 0 ? (
                      <ul className="evidence-timeline-hits">
                        {item.evidenceList.slice(0, 4).map((ev, evIndex) => {
                          const compact = compactSourceLabel(ev, report.materials);
                          const targetId = sourceLocationId(item.requirementId, ev, evIndex);
                          return (
                            <li key={`${targetId}-${evIndex}`} className="evidence-timeline-hit">
                              <span className="evidence-timeline-source-tag">{sourceKindLabel(ev)}</span>
                              <EvidenceLink
                                targetId={targetId}
                                className="evidence-timeline-line-link"
                              >
                                {compact.fileName} · L{ev.lineStart}–L{ev.lineEnd}
                              </EvidenceLink>
                            </li>
                          );
                        })}
                      </ul>
                    ) : (
                      <p className="text-xs text-slate-600">未检索到可定位源码或文档片段。</p>
                    )}
                  </li>
                  <li className="evidence-timeline-stage" data-stage="guard">
                    <p className="evidence-timeline-stage-label">3. AI 初评与引用守卫</p>
                    <div className="flex flex-wrap items-center gap-2 text-sm text-slate-800">
                      <span className="evidence-timeline-guard-chip" data-guard-tone={aiStage.tone}>
                        {aiStage.label}
                      </span>
                      {itemSearches > 0 && (
                        <span className="evidence-timeline-badge" data-tabular>
                          补检索 {itemSearches} 次
                        </span>
                      )}
                      {itemHistory > 0 && (
                        <span className="evidence-timeline-badge" data-tabular>
                          历史参考读取 {itemHistory} 次
                        </span>
                      )}
                    </div>
                    {itemInterceptions.length > 0 ? (
                      <div className="guard-comparison-card" data-guard-comparison="enum-pair">
                        <div className="guard-comparison-pane" data-guard-side="intercepted">
                          <div className="guard-comparison-head">
                            <span className="guard-comparison-tag" data-guard-kind="intercepted">
                              守卫拦截 · {GUARD_RULE_SHORT[itemInterceptions[0].reasonCode] ?? "越界规则"}
                            </span>
                          </div>
                          <p className="guard-comparison-detail">
                            {GUARD_ACTION_LABELS[itemInterceptions[0].action] ?? "守卫已拦截"}：{GUARD_REASON_LABELS[itemInterceptions[0].reasonCode] ?? "越界表述未通过守卫"}
                          </p>
                        </div>
                        <div className="guard-comparison-pane" data-guard-side="verified">
                          <div className="guard-comparison-head">
                            <span className="guard-comparison-tag" data-guard-kind="verified">
                              {itemInterceptions[0].action === "blocked_fallback" || report.aiFallbackUsed ? "已核验 · 规则兜底" : "已核验"}
                            </span>
                          </div>
                          {item.evidenceList.length > 0 ? (
                            <div className="guard-comparison-chips">
                              {item.evidenceList.slice(0, 3).map((ev, evIndex) => {
                                const compact = compactSourceLabel(ev, report.materials);
                                const targetId = sourceLocationId(item.requirementId, ev, evIndex);
                                return (
                                  <EvidenceLink key={`${targetId}-guard-${evIndex}`} targetId={targetId} className="evidence-timeline-line-link">
                                    {compact.fileName} L{ev.lineStart}–L{ev.lineEnd}
                                  </EvidenceLink>
                                );
                              })}
                            </div>
                          ) : (
                            <p className="guard-comparison-detail">未采信越界输出，保留已核验规则判定。</p>
                          )}
                        </div>
                      </div>
                    ) : (
                      !report.aiFallbackUsed && item.aiStatus === "validated" && (
                        <div className="guard-comparison-verified-bar" data-guard-comparison="verified-only">
                          <span className="guard-comparison-tag" data-guard-kind="verified">已核验</span>
                          <span className="guard-comparison-detail">
                            {item.aiCitationIds?.length
                              ? `白名单引用 ${item.aiCitationIds.length} 条已定位核对`
                              : "输出未触发守卫拦截"}
                          </span>
                        </div>
                      )
                    )}
                  </li>
                  <li className="evidence-timeline-stage" data-stage="verdict">
                    <p className="evidence-timeline-stage-label">4. 最终裁决与原路定位</p>
                    <div className="flex flex-wrap items-center gap-3 text-sm">
                      <span className="font-medium text-slate-900">
                        判定：{VERDICT_LABELS[item.verdict] ?? item.verdict}
                      </span>
                      {item.evidenceLevel != null && (
                        <span className="evidence-timeline-badge" data-tabular>
                          证据等级：{item.evidenceLevel} 级
                        </span>
                      )}
                      <a
                        href={`#requirement-${item.requirementId}`}
                        className="action-link timeline-return-link"
                      >
                        返回该要求并定位结论 →
                      </a>
                    </div>
                  </li>
                </ol>
              </li>
            );
          })}
        </ol>
      </div>
    </details>
  );
}
