/**
 * Pure formatting helpers for the read-only MCP panel.
 *
 * This module deliberately imports nothing (no React, no browser globals) so
 * `node --experimental-strip-types --test` can load it directly.
 */

export type McpToolName = "get_report_summary" | "search_evidence" | "compare_reports";

export interface McpToolDefinition {
  name: McpToolName;
  title: string;
  description: string;
  argsHint: string;
}

/** Mirrors backend/app/services/mcp_tools.py TOOLS (read-only allow-list). */
export const MCP_READONLY_TOOLS: readonly McpToolDefinition[] = Object.freeze([
  {
    name: "get_report_summary",
    title: "读取报告摘要",
    description: "只读返回一份已授权报告的脱敏摘要、分析模式与逐条要求的证据等级。",
    argsHint: '{ "report_id": "<报告 UUID>" }',
  },
  {
    name: "search_evidence",
    title: "检索报告证据",
    description: "只读检索已授权报告快照中的证据片段，返回文件路径、行号及脱敏/截断标记。",
    argsHint: '{ "report_id": "<报告 UUID>", "query": "Python", "limit": 3 }',
  },
  {
    name: "compare_reports",
    title: "比较两份报告",
    description: "只读比较两份已授权报告之间的要求、证据等级与引用变化。",
    argsHint: '{ "base_id": "<基准报告 UUID>", "target_id": "<对照报告 UUID>" }',
  },
]);

export const MCP_DEFAULT_API_URL = "http://127.0.0.1:8140";
export const MCP_TOKEN_PLACEHOLDER = "<PASTE_TEMP_TOKEN_HERE>";
export const MCP_CALL_LIMIT = 40;

/**
 * Stdio config template for the bundled local MCP bridge (`python -m app.mcp_server`).
 * The token stays a placeholder: the real ten-minute grant must be pasted into
 * the client's local environment and never embedded in a shared file.
 */
export function buildMcpClientConfig(apiUrl = MCP_DEFAULT_API_URL): string {
  const base = apiUrl.replace(/\/+$/, "") || MCP_DEFAULT_API_URL;
  return JSON.stringify(
    {
      mcpServers: {
        "careerproof-readonly": {
          command: "python",
          args: ["-m", "app.mcp_server"],
          env: {
            CAREERPROOF_API_URL: base,
            CAREERPROOF_MCP_TOKEN: MCP_TOKEN_PLACEHOLDER,
          },
        },
      },
    },
    null,
    2,
  );
}

export interface McpInvokeItem {
  label: string;
  detail: string;
  badges: string[];
}

export interface McpInvokeView {
  headline: string;
  boundary: string;
  items: McpInvokeItem[];
  rawJson: string;
}

type JsonRecord = Record<string, unknown>;

const DEFAULT_BOUNDARY =
  "结果只来自本次授权的报告快照，是只读副本，不能上传、修改或复核报告；片段可能已脱敏或截断，行号和哈希指向原始来源，等级不代表能力结论。";

const LEVEL_NAMES: Readonly<Record<number, string>> = {
  1: "基础线索",
  2: "局部操作",
  3: "任务实现",
};

const CHANGE_NAMES: Readonly<Record<string, string>> = {
  materials: "材料版本变化",
  requirements: "岗位要求变化",
  requirement: "该要求变化",
  job: "目标岗位变化",
  retrieval_version: "检索版本变化",
  rule_version: "规则版本变化",
};

function asRecord(value: unknown): JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
}

function asRecords(value: unknown): JsonRecord[] {
  return Array.isArray(value) ? value.map(asRecord) : [];
}

function asText(value: unknown, fallback = ""): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asBoolean(value: unknown): boolean {
  return value === true;
}

function asStrings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim() !== "")
    : [];
}

function levelName(value: unknown): string {
  const numeric = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (Number.isInteger(numeric)) {
    const name = LEVEL_NAMES[numeric];
    return name ? `${name}（${numeric}级）` : `等级 ${numeric}`;
  }
  return "未评级";
}

function lineRange(source: JsonRecord): string {
  const start = asNumber(source.lineStart);
  const end = asNumber(source.lineEnd);
  if (start === null) return "行号未标注";
  if (end === null || end === start) return `第${start}行`;
  return `第${start}–${end}行`;
}

function sourceLocation(value: unknown): string {
  const source = asRecord(value);
  return `${asText(source.filePath, "未标注文件")}（${lineRange(source)}）`;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? "{}";
  } catch {
    return "{}";
  }
}

function summaryView(result: JsonRecord): { headline: string; items: McpInvokeItem[] } {
  const requirements = asRecords(result.items);
  const total = asNumber(result.totalItems) ?? requirements.length;
  const mode = asText(result.analysisMode);
  const fallback = asBoolean(result.aiFallbackUsed);
  const headline = `报告摘要：${asText(result.jobTitle, "未命名岗位")} · 共 ${total} 条要求${mode ? ` · 分析模式 ${mode}` : ""}${fallback ? " · 已使用降级说明" : ""}`;

  const items = requirements.map((requirement) => {
    const citations = asRecords(requirement.citations);
    const level = levelName(requirement.level);
    const levelSource = asText(requirement.levelSource);
    const gap = asText(requirement.gap);
    const detail = [
      `证据等级：${level}${levelSource ? `（来源：${levelSource}）` : ""}`,
      gap ? `缺口：${gap}` : "",
      citations.length ? `引用位置：${citations.map(sourceLocation).join("；")}` : "引用位置：本次未返回引用",
    ].filter(Boolean);
    const badges = [`等级：${level}`];
    if (citations.length) badges.push(`引用 ${citations.length} 条`);
    return {
      label: asText(requirement.title, "未命名要求"),
      detail: detail.join("\n"),
      badges,
    };
  });

  return { headline, items };
}

function evidenceView(result: JsonRecord): { headline: string; items: McpInvokeItem[] } {
  const hits = asRecords(result.evidence);
  const total = asNumber(result.totalMatches) ?? hits.length;
  const headline = `证据检索：命中 ${total} 条${asText(result.retrieval) ? ` · ${asText(result.retrieval)}` : ""}`;

  const items = hits.map((hit) => {
    const filePath = asText(hit.filePath, "未标注文件");
    const range = lineRange(hit);
    const redacted = asBoolean(hit.snippetRedacted);
    const truncated = asBoolean(hit.snippetTruncated);
    const returnedChars = asNumber(hit.snippetReturnedChars);
    const badges = [range];
    if (redacted) badges.push("已脱敏");
    if (truncated) badges.push("已截断");
    if (returnedChars !== null) badges.push(`返回 ${returnedChars} 字`);
    const detail = [
      asText(hit.snippet, "（本次未返回片段）"),
      `来源：${filePath} · ${range}`,
      redacted ? "片段经过隐私脱敏，原文以报告和原始材料为准。" : "",
      truncated ? "片段已截断（上限 1000 字），请回原报告核对完整上下文。" : "",
    ].filter(Boolean);
    return {
      label: `${asText(hit.skill, "未标注技能")} · ${filePath}`,
      detail: detail.join("\n"),
      badges,
    };
  });

  return { headline, items };
}

function comparisonView(result: JsonRecord): { headline: string; items: McpInvokeItem[] } {
  const rows = asRecords(result.items);
  const total = asNumber(result.totalItems) ?? rows.length;
  const limitations = asStrings(result.limitations);
  const contextChanges = asStrings(result.contextChanges);
  const headline = `报告对比：共 ${total} 条要求${contextChanges.length ? ` · 上下文变化 ${contextChanges.length} 项` : ""}${limitations.length ? ` · 对比限制 ${limitations.length} 项` : ""}`;

  const items = rows.map((row) => {
    const baseLevel = levelName(row.baseLevel);
    const targetLevel = levelName(row.targetLevel);
    const changes = asStrings(row.changes).map((change) => CHANGE_NAMES[change] ?? change);
    const added = asRecords(row.addedEvidence);
    const removed = asRecords(row.removedEvidence);
    const badges = [`A ${baseLevel} → B ${targetLevel}`];
    if (added.length) badges.push(`新增证据 ${added.length}`);
    if (removed.length) badges.push(`移除证据 ${removed.length}`);
    const detail = [
      `证据等级：A ${baseLevel} → B ${targetLevel}`,
      `变化：${changes.length ? changes.join("、") : "无已记录变化"}`,
      added.length ? `新增证据：${added.map(sourceLocation).join("；")}` : "",
      removed.length ? `移除证据：${removed.map(sourceLocation).join("；")}` : "",
    ].filter(Boolean);
    return {
      label: asText(row.title, "未命名要求"),
      detail: detail.join("\n"),
      badges,
    };
  });

  return { headline, items };
}

/** Formats the `data` envelope of a read-only MCP invocation for display. */
export function formatMcpInvokeResult(
  tool: string,
  data: { result?: Record<string, unknown>; boundary?: string; grantId?: string },
): McpInvokeView {
  const result = asRecord(data.result);
  const boundary = asText(data.boundary, DEFAULT_BOUNDARY);
  let view: { headline: string; items: McpInvokeItem[] };

  if (tool === "get_report_summary") view = summaryView(result);
  else if (tool === "search_evidence") view = evidenceView(result);
  else if (tool === "compare_reports") view = comparisonView(result);
  else view = { headline: `只读工具结果：${tool || "未知工具"}`, items: [] };

  return {
    headline: view.headline,
    boundary,
    items: view.items,
    rawJson: safeJson(data),
  };
}

const INVOKE_ERROR_MESSAGES: Readonly<Record<number, string>> = {
  401: "只读授权无效、已过期或已撤销，请撤销后重新生成十分钟授权。",
  403: "当前账号没有只读调用权限，请确认账号仍为已启用的学生本人。",
  404: "报告不存在或不在本次授权范围内，请核对授权范围后重试。",
  422: "工具参数无效，请检查报告编号、检索关键词和返回条数（1–5）。",
  429: "本次只读授权已达到 40 次调用上限，请撤销后重新授权。",
  503: "只读工具暂时不可用，请稍后重试；本次调用未返回结果。",
};

/** Maps gateway failures to actionable Chinese messages without leaking details. */
export function mcpInvokeErrorMessage(status: number, serverMessage?: string): string {
  const mapped = INVOKE_ERROR_MESSAGES[status];
  if (mapped) return `${mapped.replace(/。$/, "")}（HTTP ${status}）。`;
  const base = `只读调用失败（HTTP ${status}）`;
  const detail = serverMessage?.trim();
  return detail ? `${base}：${detail}` : `${base}，请稍后重试。`;
}

export function formatMcpCountdown(expiresAt: string, nowMs = Date.now()): { text: string; remainingSec: number; expired: boolean } {
  const expiresMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiresMs)) return { text: "10:00", remainingSec: 600, expired: false };
  const remainingSec = Math.max(0, Math.floor((expiresMs - nowMs) / 1000));
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  return {
    text: `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`,
    remainingSec,
    expired: remainingSec === 0,
  };
}

export function buildMcpJsonRpcPreview(tool: McpToolName, args: Record<string, unknown>): string {
  return safeJson({
    jsonrpc: "2.0",
    method: "tools/call",
    params: {
      name: tool,
      arguments: args,
    },
  });
}
