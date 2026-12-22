/**
 * The single job × single work "full report example" behind /demo/heatmap.
 *
 * The two supported requirements reuse the verified order-example source
 * snapshots from public-evidence-lab.ts. The two missing items intentionally
 * carry no fabricated source file: they explain what to add instead.
 */
import { PUBLIC_LAB_DIMENSIONS, type LabCodeLine } from "./public-evidence-lab";

export type PublicReportVerdict = "supported" | "claimed_only" | "gap";

export type PublicReportEvidence = {
  filePath: string;
  lineStart: number;
  lineEnd: number;
  lines: readonly LabCodeLine[];
  summary: string;
};

export type PublicReportSuggestion = {
  intro: string;
  actions: readonly string[];
};

export type PublicReportRequirement = {
  id: "demo-python" | "demo-sql" | "demo-test" | "demo-contribution";
  order: string;
  title: string;
  requirement: string;
  verdict: PublicReportVerdict;
  evidence?: PublicReportEvidence;
  suggestion?: PublicReportSuggestion;
};

export const PUBLIC_REPORT_JOB = "Python 后端实习";
export const PUBLIC_REPORT_WORK = "订单接口";

function evidenceOf(id: string, summary: string): PublicReportEvidence {
  const snapshot = PUBLIC_LAB_DIMENSIONS.find(item => item.id === id)!.hybrid;
  const lines = snapshot.lines;
  return {
    filePath: snapshot.filePath,
    lineStart: lines[0].line,
    lineEnd: lines[lines.length - 1].line,
    lines,
    summary,
  };
}

export const PUBLIC_REPORT_REQUIREMENTS: readonly PublicReportRequirement[] = [
  {
    id: "demo-python",
    order: "01",
    title: "Python 数据处理",
    requirement: "用 Python 处理订单请求",
    verdict: "supported",
    evidence: evidenceOf("demo-python", "定位到了订单创建接口与参数校验逻辑。"),
  },
  {
    id: "demo-sql",
    order: "02",
    title: "SQL 聚合查询",
    requirement: "用 SQL 按日汇总订单销售额",
    verdict: "supported",
    evidence: evidenceOf("demo-sql", "命中按日汇总的 SUM 与 GROUP BY 聚合查询。"),
  },
  {
    id: "demo-test",
    order: "03",
    title: "自动化测试",
    requirement: "为订单接口补充自动化测试",
    verdict: "claimed_only",
    suggestion: {
      intro: "简历里写了熟悉 pytest，但作品里没有可定位的测试代码或运行记录。",
      actions: [
        "补充 tests/ 下的订单创建单测，覆盖成功与参数错误的返回结果。",
        "附上一次能定位到当前版本的测试运行记录。",
      ],
    },
  },
  {
    id: "demo-contribution",
    order: "04",
    title: "本人贡献记录",
    requirement: "能说明本人负责的模块与改动",
    verdict: "gap",
    suggestion: {
      intro: "这份作品没有可核对的提交记录，暂时无法确认你负责的模块。",
      actions: [
        "补充 git 提交记录（作者、日期、改动文件），或项目说明里的分工与交付范围。",
        "指出你负责的入口文件或函数，方便逐条核对。",
      ],
    },
  },
];

export function reportLineRange(evidence: PublicReportEvidence) {
  return `L${evidence.lineStart}–L${evidence.lineEnd}`;
}
