"use client";

import Link from "next/link";
import type { ApplicationView } from "@/lib/api/client";
import CandidatePairComparison from "@/components/CandidatePairComparison";
import layout from "@/components/ApplicationBoard.module.css";
import { comparableApplicationGroup } from "@/lib/application-comparison";

const material = { kind: "project", id: "project-scenario", title: "清洗脚本", versionNumber: 1, contentHash: "scenario" };
const source = (path: string, snippet: string) => ({
  citationId: "SCENARIO-1", functionLineStart: null, functionLineEnd: null, sourceLineCount: 2,
  provenance: "portfolio", contextComplete: true, contextNote: "", projectVersionId: "project-scenario",
  contentHash: "scenario", skill: "Python", evidenceType: "code", filePath: path, lineStart: 1, lineEnd: 2,
  snippet, strength: "strong", explanation: "清除每行首尾空白。",
});
const items = [
  { requirementId: "r-python", requirementTitle: "使用 Python 清洗输入数据", skill: "Python", verdict: "supported", finalScore: 1, evidenceList: [source("pipeline.py", "def clean(rows):\n    return [row.strip() for row in rows]")], aiStatus: "validated", aiCitationIds: ["SCENARIO-1"], aiExplanation: "脚本逐行去除了首尾空白。", confirmationStatus: "pending", weight: 1, formulaVersion: "v1", evidenceLevel: 3, evidenceLevelLabel: "任务实现", evidenceLevelSource: "rules", evidenceLevelVersion: "v1" },
  { requirementId: "r-sql", requirementTitle: "使用 SQL 核查异常结果", skill: "SQL", verdict: "claimed_only", finalScore: 0.3, evidenceList: [], aiStatus: "validated", aiCitationIds: [], aiExplanation: "仅简历声明。", confirmationStatus: "pending", weight: 1, formulaVersion: "v1", evidenceLevel: 1, evidenceLevelLabel: "基础线索", evidenceLevelSource: "rules", evidenceLevelVersion: "v1" },
];
const dimensions = [
  { requirementId: "r-python", title: "使用 Python 清洗输入数据", skill: "Python", score: 1, verdict: "supported", weight: 1, evidenceLevel: 3, evidenceLevelSource: "rules", evidenceLevelVersion: "v1", formulaVersion: "v1" },
  { requirementId: "r-sql", title: "使用 SQL 核查异常结果", skill: "SQL", score: 0.3, verdict: "claimed_only", weight: 1, evidenceLevel: 1, evidenceLevelSource: "rules", evidenceLevelVersion: "v1", formulaVersion: "v1" },
];
const report = (id: string) => ({
  id, summary: "岗位匹配报告", createdAt: "2026-11-08T00:00:00Z", analysisMode: "rules", aiFallbackUsed: false,
  aiProvider: null, aiModel: null, items: items.map(item => ({ ...item })), materials: [material],
  evidenceContextVersion: "source-context-v2", confirmationStatus: "pending",
});
const candidate = (id: string, name: string, overrides: Partial<ApplicationView> = {}): ApplicationView => ({
  id, jobId: "scenario-job", jobTitle: "数据工程实习生", companyName: "松桥科技",
  candidateId: `candidate-${id}`, candidateName: name, reportId: `report-${id}`, status: "viewed",
  createdAt: "2026-11-08T00:00:00Z", overallScore: 1, consentVersion: "synthetic", replyKind: null,
  replyText: null, replyReferences: [], comparisonBasis: "scenario-basis", fixedRequirementBasisComplete: true,
  events: [], dimensions: dimensions.map(value => ({ ...value })), report: report(`report-${id}`) as never,
  ...overrides,
});
const A = candidate("a", "林晓");
const B = candidate("b", "周宁");
const C = candidate("c", "陈舟", { comparisonBasis: "different-basis" });
const D = candidate("d", "许言", { fixedRequirementBasisComplete: false });
const E = candidate("e", "沈禾", { dimensions: [{ ...dimensions[0], title: "检查输入数据格式", weight: 2 }] });
const ALL = [A, B, C, D, E];
const grouping = comparableApplicationGroup(ALL);
const exclusionReason = (item: ApplicationView) => {
  if (item.fixedRequirementBasisComplete !== true) return "投递时的要求不完整";
  if (!item.comparisonBasis || item.comparisonBasis !== A.comparisonBasis) return "比较依据不同";
  return "岗位要求或权重不同";
};

export default function EnterpriseScenarioPage() {
  const pairShown = grouping.comparable.length >= 2;
  return <div className={`${layout.board} mx-auto max-w-6xl space-y-5`}>
    <header className="space-y-2">
      <Link href="/demo" className="btn-secondary btn-compact">← 返回材料库</Link>
      <h1 className="page-title">企业审阅示例</h1>
    </header>
    {pairShown
      ? <CandidatePairComparison candidates={[grouping.comparable[0], grouping.comparable[1]]} busy={false} workbench onOpen={() => {}} />
      : <p className="panel text-sm text-slate-600">暂无可对照的候选人。</p>}
    {grouping.excluded.length > 0 && <section className="enterprise-uncomparable-list panel" aria-labelledby="scenario-other-reports">
      {/* 没有双人对照时这里是其余报告的唯一入口，保持展开。 */}
      <details open={!pairShown}>
        <summary id="scenario-other-reports" className="disclosure">另有 {grouping.excluded.length} 份报告需单独核对</summary>
        <div className="space-y-3">
          <p className="text-sm text-slate-600">固定材料：{material.title} · 第 {material.versionNumber} 版</p>
          <ul className="divide-y divide-brand-line border-y border-brand-line">
            {grouping.excluded.map(item => <li key={item.id} className="py-3">
              <p className="font-semibold">{item.candidateName} · {exclusionReason(item)}</p>
            </li>)}
          </ul>
        </div>
      </details>
    </section>}
  </div>;
}
