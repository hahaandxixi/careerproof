"use client";

import { useEffect, useRef, useState } from "react";
import { api, errorMessage, type McpGrant } from "@/lib/api/client";
import {
  MCP_CALL_LIMIT,
  MCP_DEFAULT_API_URL,
  MCP_READONLY_TOOLS,
  buildMcpClientConfig,
  buildMcpJsonRpcPreview,
  formatMcpCountdown,
  formatMcpInvokeResult,
  mcpInvokeErrorMessage,
  type McpInvokeView,
  type McpToolName,
} from "@/lib/mcp-panel";

interface InvokeEnvelope {
  data?: { result?: Record<string, unknown>; boundary?: string; grantId?: string };
  message?: string;
}

interface RevokedAuditState {
  grantId: string;
  revokedAt: string;
  calls: number;
  token: string;
  retesting: boolean;
  retestStatus: number | null;
  retestMessage: string;
  retestJson: string;
}

export default function McpAccessPanel({ reportId }: { reportId: string }) {
  const [consent, setConsent] = useState(false);
  const [history, setHistory] = useState(false);
  const [grant, setGrant] = useState<McpGrant | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [previousReportId, setPreviousReportId] = useState("");
  const [tool, setTool] = useState<McpToolName>("get_report_summary");
  const [keyword, setKeyword] = useState("Python");
  const [limit, setLimit] = useState(3);
  const [calls, setCalls] = useState(0);
  const [invoking, setInvoking] = useState(false);
  const [invokeView, setInvokeView] = useState<McpInvokeView | null>(null);
  const [invokeError, setInvokeError] = useState("");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [revokedAudit, setRevokedAudit] = useState<RevokedAuditState | null>(null);
  // 同步记录当前有效授权与在途请求代次：撤销或重发后，旧响应与旧 finally 均不得改写新状态。
  const activeGrantId = useRef<string | null>(null);
  const invokeEpoch = useRef(0);
  const invokeAbort = useRef<AbortController | null>(null);

  useEffect(() => () => {
    invokeEpoch.current += 1;
    invokeAbort.current?.abort();
    invokeAbort.current = null;
  }, []);

  useEffect(() => {
    if (!grant) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [grant]);

  const compareReady = history && previousReportId !== "";
  const atLimit = calls >= MCP_CALL_LIMIT;
  const consoleState = grant ? "active" : revokedAudit ? "revoked-401" : "idle";
  const countdown = grant ? formatMcpCountdown(grant.expiresAt, nowMs) : null;
  const displayCalls = grant ? calls : revokedAudit ? revokedAudit.calls : 0;
  const quotaPct = Math.min(100, Math.round((displayCalls / MCP_CALL_LIMIT) * 100));

  const currentArgs: Record<string, unknown> = tool === "compare_reports"
    ? { base_id: previousReportId || "<上一份报告 UUID>", target_id: reportId }
    : tool === "search_evidence"
      ? { report_id: reportId, query: keyword.trim() || "Python", limit }
      : { report_id: reportId };
  const requestPreview = buildMcpJsonRpcPreview(tool, currentArgs);

  async function issue() {
    if (!consent || busy || grant) return;
    setBusy(true); setMessage("");
    try {
      const previous = history ? await api.previousComparison(reportId) : null;
      if (history && !previous) { setMessage("没有可授权的上一份同岗位报告，请取消勾选后继续。"); return; }
      const ids = previous ? [previous.baseId, reportId] : [reportId];
      const issued = await api.issueMcpGrant(ids);
      invokeEpoch.current += 1;
      invokeAbort.current?.abort();
      invokeAbort.current = null;
      activeGrantId.current = issued.grantId;
      setGrant(issued);
      setRevokedAudit(null);
      setPreviousReportId(previous?.baseId ?? "");
      setTool("get_report_summary");
      setCalls(0);
      setInvoking(false);
      setInvokeView(null);
      setInvokeError("");
    } catch (error) { setMessage(errorMessage(error)); }
    finally { setBusy(false); }
  }

  async function revoke() {
    if (!grant || busy) return;
    setBusy(true); setMessage("");
    const snapshotGrant = grant;
    const snapshotCalls = calls;
    try {
      await api.revokeMcpGrant(snapshotGrant.grantId);
      // 撤销成功即终止在途试调，清空当前生效授权并立即翻转为 401 断权态。
      invokeEpoch.current += 1;
      invokeAbort.current?.abort();
      invokeAbort.current = null;
      activeGrantId.current = null;
      setGrant(null);
      setInvoking(false);
      setInvokeView(null);
      setInvokeError("");
      setCalls(0);
      setPreviousReportId("");
      setTool("get_report_summary");
      setRevokedAudit({
        grantId: snapshotGrant.grantId,
        revokedAt: new Date().toLocaleTimeString("zh-CN"),
        calls: snapshotCalls,
        token: snapshotGrant.token,
        retesting: false,
        retestStatus: null,
        retestMessage: "",
        retestJson: "",
      });
      setMessage("授权已撤销，服务端凭证已失效，客户端不能再读取。");
    } catch (error) { setMessage(errorMessage(error)); }
    finally { setBusy(false); }
  }

  async function retestRevokedToken() {
    if (!revokedAudit || revokedAudit.retesting) return;
    setRevokedAudit(prev => prev ? { ...prev, retesting: true } : prev);
    try {
      const response = await fetch("/backend/api/v1/mcp-tools/invoke", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${revokedAudit.token}`,
        },
        body: JSON.stringify({ tool: "get_report_summary", arguments: { report_id: reportId } }),
      });
      let payload: InvokeEnvelope = {};
      try { payload = await response.json() as InvokeEnvelope; } catch { payload = {}; }
      setRevokedAudit(prev => prev ? {
        ...prev,
        retesting: false,
        retestStatus: response.status,
        retestMessage: mcpInvokeErrorMessage(response.status, payload.message),
        retestJson: JSON.stringify({ httpStatus: response.status, ...payload }, null, 2),
      } : prev);
    } catch {
      setRevokedAudit(prev => prev ? {
        ...prev,
        retesting: false,
        retestStatus: 0,
        retestMessage: "复测请求未送达，请检查本机后端状态。",
        retestJson: "",
      } : prev);
    }
  }

  async function runInvoke() {
    if (!grant || invoking || atLimit) return;
    const query = keyword.trim();
    if (tool === "search_evidence" && !query) {
      setInvokeError("请输入用于检索证据的关键词。");
      return;
    }
    if (tool === "compare_reports" && !compareReady) {
      setInvokeError("比较工具需要授权时勾选“同时授权上一份同岗位报告”。");
      return;
    }
    const args: Record<string, unknown> = tool === "compare_reports"
      ? { base_id: previousReportId, target_id: reportId }
      : tool === "search_evidence"
        ? { report_id: reportId, query, limit }
        : { report_id: reportId };
    const grantId = grant.grantId;
    const epoch = ++invokeEpoch.current;
    invokeAbort.current?.abort();
    const controller = new AbortController();
    invokeAbort.current = controller;
    setInvoking(true);
    setInvokeView(null);
    setInvokeError("");
    try {
      const response = await fetch("/backend/api/v1/mcp-tools/invoke", {
        method: "POST",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${grant.token}`,
        },
        body: JSON.stringify({ tool, arguments: args }),
      });
      if (activeGrantId.current !== grantId || invokeEpoch.current !== epoch) return;
      let payload: InvokeEnvelope = {};
      try { payload = await response.json() as InvokeEnvelope; } catch { payload = {}; }
      // 解析响应体期间若发生撤销或重授，必须再次核对授权与请求代次后再写状态。
      if (activeGrantId.current !== grantId || invokeEpoch.current !== epoch) return;
      // 服务端对失败的尝试也写审计，因此每次完整收到归属当前授权的响应都计入本页计数。
      setCalls(count => Math.min(MCP_CALL_LIMIT, count + 1));
      if (!response.ok) {
        setInvokeError(mcpInvokeErrorMessage(response.status, payload.message));
        if (response.status === 429) setCalls(MCP_CALL_LIMIT);
        return;
      }
      setInvokeView(formatMcpInvokeResult(tool, payload.data ?? {}));
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") return;
      // 请求未送达时不计数：服务端没有收到这次调用，也没有产生审计记录。
      if (activeGrantId.current === grantId && invokeEpoch.current === epoch) {
        setInvokeError("只读试调请求未送达，请检查本机后端是否已启动后重试。");
      }
    } finally {
      if (invokeEpoch.current === epoch) {
        setInvoking(false);
        if (invokeAbort.current === controller) invokeAbort.current = null;
      }
    }
  }

  async function copyClientConfig() {
    try {
      // 模板配置本地 stdio MCP 桥接且不含真实 token。
      await navigator.clipboard.writeText(buildMcpClientConfig(MCP_DEFAULT_API_URL));
      setMessage("本地 stdio MCP 客户端配置模板已复制；模板不含真实凭证，请将临时凭证粘贴到 CAREERPROOF_MCP_TOKEN。");
    } catch { setMessage("无法复制，请检查浏览器剪贴板权限。"); }
  }

  return <details className="mcp-protocol-console" data-mcp-state={consoleState}>
    <summary className="mcp-console-summary">
      <span className="mcp-console-summary-title">外部工具只读连接（MCP）</span>
      <span className="mcp-console-telemetry">
        <span className="mcp-status-pill" data-mcp-pill={consoleState}>
          {consoleState === "active"
            ? "200 只读授权生效"
            : consoleState === "revoked-401"
              ? "401 已断权拦截"
              : "未授权"}
        </span>
      </span>
    </summary>
    <div className="mcp-console-body">
      <div className="mcp-telemetry-strip" data-tabular>
        <div className="mcp-telemetry-metric">
          <span className="mcp-telemetry-label">凭证时效</span>
          <strong className="mcp-telemetry-value">
            {consoleState === "active"
              ? `${countdown?.text ?? "10:00"}（至 ${new Date(grant!.expiresAt).toLocaleTimeString("zh-CN")}）`
              : consoleState === "revoked-401"
                ? `00:00 · 已于 ${revokedAudit?.revokedAt} 撤销`
                : "10:00（按需签发）"}
          </strong>
        </div>
        <div className="mcp-telemetry-metric mcp-telemetry-quota">
          <div className="mcp-quota-head">
            <span className="mcp-telemetry-label">调用配额</span>
            <strong className="mcp-telemetry-value">
              {displayCalls} / {MCP_CALL_LIMIT} 次{consoleState === "revoked-401" ? " · 配额已锁定" : ""}
            </strong>
          </div>
          <div className="mcp-quota-track" aria-hidden="true">
            <span className="mcp-quota-fill" style={{ width: `${quotaPct}%` }} />
          </div>
        </div>
        <div className="mcp-telemetry-metric">
          <span className="mcp-telemetry-label">数据边界</span>
          <strong className="mcp-telemetry-value">只读快照 · 已脱敏 / 截断保护</strong>
        </div>
      </div>

      <p className="mcp-console-desc">允许你选择的 MCP 客户端检索本报告证据、读取摘要和比较已授权报告。客户端可能把内容发送给其模型服务；自动脱敏不能保证清除全部隐私。请先检查材料，选择可信客户端。</p>

      <section className="space-y-2" aria-label="可用只读 MCP 工具">
        <p className="mcp-section-heading">可用的只读 MCP 工具</p>
        <p className="mcp-console-muted">以下工具只读取已授权报告快照，不能上传、修改、复核或访问其他报告。</p>
        <ul className="grid gap-2.5 sm:grid-cols-3">
          {MCP_READONLY_TOOLS.map(item => <li key={item.name} className="mcp-tool-card">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="mcp-tool-title">{item.title}</span>
              <span className="mcp-readonly-badge">只读</span>
            </div>
            <code className="mcp-tool-name">{item.name}</code>
            <p className="mcp-tool-desc">{item.description}</p>
            <p className="mcp-tool-args">参数：{item.argsHint}</p>
          </li>)}
        </ul>
      </section>

      {consoleState === "revoked-401" && revokedAudit && (
        <section className="mcp-revoked-panel" role="status" aria-label="授权已撤销断权状态">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="space-y-1">
              <p className="mcp-revoked-headline">401 已断权拦截 · 授权 {revokedAudit.grantId.slice(0, 8)}… 已失效</p>
              <p className="mcp-console-muted">服务端已吊销该临时凭证，内存中的有效会话已锁定。可直接向后端重放原凭证核验 HTTP 401 阻断，或重新签发。</p>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className="mcp-btn-danger"
                disabled={revokedAudit.retesting}
                onClick={() => void retestRevokedToken()}
              >
                {revokedAudit.retesting ? "核验 401 中…" : "复测已撤凭证（验证 401）"}
              </button>
              <button
                type="button"
                className="mcp-btn-secondary"
                onClick={() => setRevokedAudit(null)}
              >
                清除断权回执
              </button>
            </div>
          </div>
          {revokedAudit.retestStatus !== null && (
            <div className="mcp-retest-result" role="alert">
              <p className="mcp-retest-status" data-tabular>
                实测拦截响应：HTTP {revokedAudit.retestStatus} · {revokedAudit.retestMessage}
              </p>
              {revokedAudit.retestJson && (
                <pre className="mcp-json-block">{revokedAudit.retestJson}</pre>
              )}
            </div>
          )}
        </section>
      )}

      <div className="mcp-consent-group">
        <label className="mcp-checkbox-row"><input type="checkbox" checked={history} disabled={!!grant || busy} onChange={e => setHistory(e.target.checked)} />同时授权上一份同岗位报告，用于比较（不会授权其他报告）</label>
        <label className="mcp-checkbox-row"><input type="checkbox" checked={consent} disabled={!!grant || busy} onChange={e => setConsent(e.target.checked)} />我已检查敏感信息，同意把选定报告的脱敏摘要和证据提供给我的外部客户端</label>
      </div>

      {!grant ? (
        <button type="button" className="mcp-btn-primary" disabled={!consent || busy} onClick={issue}>
          {consoleState === "revoked-401" ? "重新生成十分钟只读授权" : "生成十分钟只读授权"}
        </button>
      ) : (
        <div className="mcp-active-grant">
          <p className="mcp-grant-summary" data-tabular>授权 {grant.reportIds.length} 份报告；有效至 {new Date(grant.expiresAt).toLocaleTimeString("zh-CN")}（剩余 {countdown?.text}），最多调用 {MCP_CALL_LIMIT} 次。不能上传、修改或复核。</p>
          <label className="mcp-field-label">临时凭证（不会写入浏览器存储）<input className="mcp-input mt-2" type="password" readOnly autoComplete="off" value={grant.token} /></label>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="mcp-btn-secondary" onClick={async () => { try { await navigator.clipboard.writeText(grant.token); setMessage("临时凭证已复制。只放入本机客户端环境变量，勿分享或提交。"); } catch { setMessage("无法复制，请检查浏览器剪贴板权限。"); } }}>复制临时凭证</button>
            <button type="button" className="mcp-btn-danger" disabled={busy} onClick={revoke}>立即撤销</button>
          </div>
          <p className="mcp-console-muted break-all">授权编号：{grant.grantId}。刷新页面会隐藏凭证，服务端仍在到期或撤销前有效；需要继续管理时请先撤销再离开。</p>

          <section className="mcp-invoke-surface" aria-label="在线试调只读 MCP 工具">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="mcp-section-heading">在线试调只读 MCP 工具</h3>
              <span className="mcp-quota-badge" data-tabular>本页 {calls} / {MCP_CALL_LIMIT} 次</span>
            </div>
            <p className="mcp-console-muted">试调只读取授权报告快照，不写入、不修改；服务端按审计独立计数，结果仍可能脱敏或截断。</p>
            <label className="mcp-field-label">选择工具
              <select className="mcp-input mt-2" value={tool} disabled={invoking} onChange={event => setTool(event.target.value as McpToolName)}>
                {MCP_READONLY_TOOLS.map(item => {
                  const unavailable = item.name === "compare_reports" && !compareReady;
                  return <option key={item.name} value={item.name} disabled={unavailable}>{item.title}（{item.name}）{unavailable ? " · 需先授权上一份同岗位报告" : ""}</option>;
                })}
              </select>
            </label>
            {tool === "search_evidence" && <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_9rem]">
              <label className="mcp-field-label">检索关键词<input className="mcp-input mt-2" value={keyword} maxLength={200} disabled={invoking} onChange={event => setKeyword(event.target.value)} /></label>
              <label className="mcp-field-label">返回条数<select className="mcp-input mt-2" value={limit} disabled={invoking} onChange={event => setLimit(Number(event.target.value))}>{[1, 2, 3, 4, 5].map(value => <option key={value} value={value}>{value}</option>)}</select></label>
            </div>}
            {tool === "compare_reports" && <p className="mcp-console-muted">{compareReady ? `将只读比较上一份同岗位报告（${previousReportId}）与当前报告。` : "比较工具需要先在授权时勾选“同时授权上一份同岗位报告”。"}</p>}

            <div className="mcp-jsonrpc-grid">
              <div className="mcp-jsonrpc-box mcp-jsonrpc-request">
                <div className="mcp-jsonrpc-head">
                  <span>JSON-RPC 请求载荷</span>
                  <span className="mcp-readonly-badge">只读方法</span>
                </div>
                <pre className="mcp-json-block">{requestPreview}</pre>
              </div>
              <div className="mcp-jsonrpc-box">
                <div className="mcp-jsonrpc-head">
                  <span>安全约束状态</span>
                  <span className="mcp-protect-badge">已脱敏 / 截断保护</span>
                </div>
                <p className="mcp-console-muted p-2">只读快照授权作用域严格限定于当前授权 ID；单条文本超长截断至 1000 字符并过滤敏感凭据模式。</p>
              </div>
            </div>

            <div className="flex flex-wrap gap-2">
              <button type="button" className="mcp-btn-primary" disabled={invoking || atLimit || (tool === "search_evidence" && !keyword.trim()) || (tool === "compare_reports" && !compareReady)} onClick={() => void runInvoke()}>{invoking ? "读取中…" : "执行只读试调"}</button>
              <button type="button" className="mcp-btn-secondary" onClick={() => void copyClientConfig()}>复制客户端配置模板</button>
            </div>
            {atLimit && <p role="status" className="mcp-warn-text">本页已达到 {MCP_CALL_LIMIT} 次试调上限；请撤销后重新生成授权。</p>}
            {invokeError && <p role="alert" className="mcp-err-text">{invokeError}</p>}
            {invokeView && <div className="mcp-result-box">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="mcp-tool-title">{invokeView.headline}</p>
                <div className="flex flex-wrap gap-2">
                  <span className="mcp-readonly-badge">只读结果</span>
                  <span className="mcp-protect-badge">已脱敏 · 截断保护</span>
                </div>
              </div>
              <p className="mcp-boundary-note"><strong>安全边界：</strong>{invokeView.boundary}</p>
              {invokeView.items.length > 0 ? <ul className="space-y-2">
                {invokeView.items.map((item, index) => <li key={`${item.label}:${index}`} className="mcp-result-item">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="break-words text-sm font-medium">{item.label}</span>
                    {item.badges.map((badge, badgeIndex) => <span key={`${badge}:${badgeIndex}`} className={badge === "已脱敏" || badge === "已截断" ? "mcp-protect-badge" : "mcp-meta-badge"}>{badge}</span>)}
                  </div>
                  <p className="mcp-result-detail">{item.detail}</p>
                </li>)}
              </ul> : <p className="mcp-console-muted">本次只读结果没有可展示的条目。</p>}
              <details className="text-xs"><summary className="mcp-raw-summary">查看原始 JSON</summary><pre className="mcp-json-block mt-2 max-h-80">{invokeView.rawJson}</pre></details>
            </div>}
          </section>
        </div>
      )}
      {message && <p role="status" className="mcp-status-msg">{message}</p>}
    </div>
  </details>;
}
