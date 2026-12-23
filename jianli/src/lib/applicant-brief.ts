import type { MatchReport, ReportEvidence, ReportItem } from "./api/domain";
import { effectiveReportStatus } from "./evidence-workspace";
import { sourceLimit } from "./source-limits";

export interface ApplicantBrief {
  status: string;
  finding: string;
  question?: string;
  action?: string;
}

// A shortcut to the student's saved notes, never an assertion that a test ran.
export function testRecordMatch(report: MatchReport, item: ReportItem, source: ReportEvidence) {
  if (source.provenance === "reference" || sourceLimit(report, source)
    || !report.materials.some(m => m.kind === "project" && m.id === source.projectVersionId && m.materialRole === "portfolio")
    || !/\.(md|log|txt)$/i.test(source.filePath)) return null;
  if (/重复|冲突/.test(item.requirementTitle) && /(?:再次|重复)提交.{0,60}(?:返回|得到|结果)/.test(source.snippet)) {
    return "specific";
  }
  return /(?:^|\n)\s*(?:=+\s*)?\d+ (?:passed|failed|skipped|errors?)\b/i.test(source.snippet) ? "summary" : null;
}

// A reading aid only. The saved requirement and explanations stay available.
export function plainRequirementTitle(title: string) {
  return title?.replace(/并对重复([\p{Script=Han}]{1,10})设置唯一约束([。.]?)$/u, "并防止重复$1$2");
}

export function applicantBrief(report: MatchReport, item: ReportItem): ApplicantBrief | null {
  const state = effectiveReportStatus(item);
  if (state !== "partial" && state !== "supported") return null;
  // Only translate facts recorded by the site's detectors. Never infer a
  // successful run, authorship or a missing feature from a file name or a score.
  const sources = item.evidenceList.filter(source =>
    source.provenance !== "reference" && !sourceLimit(report, source) &&
    report.materials.some(m => m.kind === "project" && m.id === source.projectVersionId && m.materialRole === "portfolio"));
  const status = state === "partial" ? "还需补充" : "已有依据";
  const has = (type: string, text: string) => sources.some(s => s.evidenceType === type && s.explanation?.startsWith(text));
  if (has("sql_query", "找到参数化写入、同表查询、写入字段的非空联合唯一约束") &&
      has("sql_schema", "找到对应表的定义")) {
    return {
      status,
      finding: "除了保存和查询，代码还限制了同一条记录被重复保存。",
      question: "同样的内容提交两次，最后只留下一条吗？",
      action: "先核对测试记录。只补上缺少的提交和查询结果，标明你负责的部分。",
    };
  }
  if (has("python_code", "源码中找到业务写入、数据库约束异常处理、请求字段约束")) {
    return {
      status,
      finding: "代码会检查填写的内容，也写了保存数据时发生冲突该怎么处理。",
      question: "填错内容或重复提交时，程序会给出什么提示？",
      action: "分别试一次，记录收到的提示，再检查有没有多保存一条数据。",
    };
  }
  if (has("fastapi_route", "代码中找到业务接口、关联输入")) {
    return {
      status,
      finding: "程序会接收用户提交的内容，并把它交给后续步骤处理。",
      question: "分别试一次正常提交和一次出错的提交，看看提示是否清楚。",
    };
  }
  if (has("pytest_test", "已找到接口请求与状态码断言") || has("pytest_test", "已找到接口请求与响应断言")) {
    return {
      status,
      finding: "测试代码会发出请求，再检查程序的回复是否符合预期。",
      question: "测试有没有通过，还要看这版代码的实际运行记录。",
    };
  }
  if (has("pytest_test", "存在测试断言")) {
    return { status, finding: "找到了检查结果的测试代码，还需要对照岗位要求看它测了哪些情况。",
      action: "列出每次测试用的输入、预期结果和实际结果。" };
  }
  return null;
}
