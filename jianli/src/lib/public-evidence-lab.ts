/**
 * Public evidence-lab fixture data for the synthetic demo only.
 *
 * Zero imports on purpose: the slice-2 test imports this module through the
 * Node type-stripping / sucrase hook, and the UI must not drag the report
 * API client (or any server-only code) into a public sample.
 *
 * Every source line and line-level hit below is a synthetic demonstration.
 * Numbers are the verified Task #4 offline benchmark values: documentScope
 * subset (62 cases, 42 with targets) lexical Recall@2 76.2% -> hybrid
 * Recall@2 95.2% (full 64 cases: 77.3% -> 95.5%), and offline hybrid retrieval
 * pipeline p95 27.33 ms rounded to 27.3ms. Do not add unmeasured percentages
 * or real candidate data.
 */

export type LabRetrievalMode = "lexical" | "hybrid";

export interface LabCodeLine {
  line: number;
  text: string;
  highlight?: boolean;
}

export interface LabGuardDrill {
  id: string;
  reasonCode: "deployment_outcome" | "cache_mechanism" | "overclaim";
  ruleShort: string;
  interceptedClaim: string;
  disposition: string;
  verifiedNote: string;
  citationChip: string;
}

export interface LabModeSnapshot {
  badge: string;
  verdictLabel: string;
  summary: string;
  filePath: string;
  targetRange: string;
  lines: readonly LabCodeLine[];
}

export interface LabDimensionSpec {
  id: "demo-python" | "demo-sql" | "demo-test" | "demo-contribution";
  title: string;
  skill: string;
  scoreIndex: number;
  verdict: "supported" | "partial" | "gap" | "claimed_only";
  lexical: LabModeSnapshot;
  hybrid: LabModeSnapshot;
}

export const LAB_BENCHMARK_ANCHOR: readonly { label: string; value: string }[] = [
  { label: "离线文档检索 Recall@2", value: "95.2%" },
  { label: "词法基线对照", value: "76.2%" },
  { label: "检索 p95", value: "27.3ms" },
  { label: "合规PDF堆栈", value: "零 AGPL" },
];

export const LAB_MODE_META: Readonly<Record<LabRetrievalMode, { title: string; metric: string; note: string }>> = {
  lexical: {
    title: "词法基线",
    metric: "离线文档检索 Recall@2 76.2%",
    note: "公开样例按字面词与同义词表定位代码：改写表达、跨文件聚合和测试断言容易漏召回，命中说明文档时也不等于实现证据。",
  },
  hybrid: {
    title: "混合语义 RAG",
    metric: "离线文档检索 Recall@2 95.2% · 检索 p95 27.3ms",
    note: "公开样例展示本地 ONNX 多语言 MiniLM（384 维，SHA-256 校验）与词法候选合并后的代码定位。该方法只补充候选证据，不改变规则评级上限。",
  },
};

export const PUBLIC_LAB_DIMENSIONS: readonly LabDimensionSpec[] = [
  {
    id: "demo-python",
    title: "Python 数据处理",
    skill: "Python",
    scoreIndex: 100,
    verdict: "supported",
    lexical: {
      badge: "词法基线",
      verdictLabel: "仅命中说明",
      summary: "关键词只命中 README 标题，没有进入请求处理函数；「并发请求处理」这类改写没有被召回。",
      filePath: "README.md",
      targetRange: "L7-L10",
      lines: [
        { line: 7, text: "## Python 数据处理服务", highlight: true },
        { line: 8, text: "" },
        { line: 9, text: "本项目使用 Python 处理订单数据。" },
        { line: 10, text: "运行方式见 docs/setup.md。" },
      ],
    },
    hybrid: {
      badge: "ONNX 语义命中",
      verdictLabel: "证据支持",
      summary: "语义向量把「并发请求处理」对齐到异步路由函数，定位到装饰器、函数签名与返回语句。",
      filePath: "route_handlers.py",
      targetRange: "L18-L21",
      lines: [
        { line: 18, text: "@router.post(\"/orders\", status_code=202)" },
        { line: 19, text: "async def create_order(request: Request):", highlight: true },
        { line: 20, text: "    payload = validate_payload(request)" },
        { line: 21, text: "    return {\"status\": \"accepted\", \"order_id\": payload[\"id\"]}", highlight: true },
      ],
    },
  },
  {
    id: "demo-sql",
    title: "SQL 聚合查询",
    skill: "SQL",
    scoreIndex: 100,
    verdict: "supported",
    lexical: {
      badge: "词法基线",
      verdictLabel: "字面命中 · 聚合缺失",
      summary: "只命中单条明细查询；「按日汇总」与 GROUP BY 聚合行没有进入候选窗口。",
      filePath: "analytics_repo.py",
      targetRange: "L12-L15",
      lines: [
        { line: 12, text: "def recent_orders(conn, limit=20):" },
        { line: 13, text: "    sql = \"SELECT * FROM orders ORDER BY created_at DESC\"", highlight: true },
        { line: 14, text: "    return conn.execute(sql).fetchmany(limit)" },
        { line: 15, text: "" },
      ],
    },
    hybrid: {
      badge: "ONNX 语义命中",
      verdictLabel: "证据支持",
      summary: "把「按日汇总销售额」对齐到聚合查询，命中 SUM 与 GROUP BY 两行。",
      filePath: "analytics_repo.py",
      targetRange: "L42-L46",
      lines: [
        { line: 42, text: "def daily_revenue(conn, start, end):" },
        { line: 43, text: "    sql = \"SELECT date(created_at) AS day, SUM(amount) FROM orders \"", highlight: true },
        { line: 44, text: "    sql += \"WHERE created_at BETWEEN ? AND ? GROUP BY day\"", highlight: true },
        { line: 45, text: "    rows = conn.execute(sql, (start, end)).fetchall()" },
        { line: 46, text: "    return rows" },
      ],
    },
  },
  {
    id: "demo-test",
    title: "自动化测试",
    skill: "pytest",
    scoreIndex: 61.5,
    verdict: "partial",
    lexical: {
      badge: "词法基线",
      verdictLabel: "只命中导入",
      summary: "命中文件头的 pytest 导入，没有覆盖下单断言；测试证据只能停在仅简历声明。",
      filePath: "test_orders.py",
      targetRange: "L1-L4",
      lines: [
        { line: 1, text: "import pytest", highlight: true },
        { line: 2, text: "from fastapi.testclient import TestClient" },
        { line: 3, text: "" },
        { line: 4, text: "from app.main import create_app" },
      ],
    },
    hybrid: {
      badge: "ONNX 语义命中",
      verdictLabel: "部分支持",
      summary: "把「下单后状态可验证」对齐到回归用例，命中状态码与响应体断言；边界用例仍未出现。",
      filePath: "test_orders.py",
      targetRange: "L11-L15",
      lines: [
        { line: 11, text: "# 订单创建回归用例" },
        { line: 12, text: "def test_create_order_returns_accepted(client):" },
        { line: 13, text: "    response = client.post(\"/orders\", json={\"id\": \"demo-1\"})" },
        { line: 14, text: "    assert response.status_code == 202", highlight: true },
        { line: 15, text: "    assert response.json()[\"status\"] == \"accepted\"", highlight: true },
      ],
    },
  },
  {
    id: "demo-contribution",
    title: "本人贡献记录",
    skill: "贡献记录",
    scoreIndex: 100,
    verdict: "supported",
    lexical: {
      badge: "词法基线",
      verdictLabel: "关键词命中 · 归属不清",
      summary: "命中提交信息里的 order 关键词，有改动统计，但缺少作者归属，无法证明本人贡献。",
      filePath: "git_log_audit.txt",
      targetRange: "L11-L14",
      lines: [
        { line: 11, text: "commit 1b7d2f0" },
        { line: 12, text: "    chore: update order notes", highlight: true },
        { line: 13, text: " docs/order-notes.md | 2 +-" },
        { line: 14, text: "" },
      ],
    },
    hybrid: {
      badge: "ONNX 语义命中",
      verdictLabel: "证据支持",
      summary: "把「本人提交记录」对齐到审计行，作者、提交信息与改动文件统计同时出现。",
      filePath: "git_log_audit.txt",
      targetRange: "L3-L6",
      lines: [
        { line: 3, text: "Author: demo-dev <demo-dev@example.invalid>", highlight: true },
        { line: 4, text: "Date:   Mon Nov 17 10:22:31 2026 +0800" },
        { line: 5, text: "    feat: add order route handler", highlight: true },
        { line: 6, text: " route_handlers.py | 24 ++++++++++++++++++++++++" },
      ],
    },
  },
];

export const PUBLIC_GUARD_DRILLS: readonly LabGuardDrill[] = [
  {
    id: "drill-deployment-outcome",
    reasonCode: "deployment_outcome",
    ruleShort: "静态推断上线",
    interceptedClaim: "README 仅提及项目简介与运行文档入口，草稿据此写成「已上线并稳定运行」。",
    disposition: "拦截 · 降级为文档入口说明",
    verifiedNote: "引用仅包含项目简介并指向运行文档入口，没有部署记录、运行日志或可访问地址。",
    citationChip: "README.md L7-L10",
  },
  {
    id: "drill-cache-mechanism",
    reasonCode: "cache_mechanism",
    ruleShort: "只读缓存边界",
    interceptedClaim: "文档提到 Redis，草稿把订单写入也描述为「已接入缓存」。",
    disposition: "修正 · 限定为只读缓存",
    verifiedNote: "缓存只出现在查询读取路径，写入路径没有缓存调用。",
    citationChip: "cache_client.py L8-L11",
  },
  {
    id: "drill-overclaim",
    reasonCode: "overclaim",
    ruleShort: "未证实断言",
    interceptedClaim: "单个异步路由被写成「精通高并发架构」。",
    disposition: "拦截 · 断言超出引用范围",
    verifiedNote: "引用只覆盖一个请求处理函数，没有压测或架构设计材料。",
    citationChip: "route_handlers.py L18-L21",
  },
];
