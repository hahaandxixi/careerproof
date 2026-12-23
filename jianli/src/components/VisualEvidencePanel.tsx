"use client";

import ConsentField from "./ConsentField";
import { useEffect, useState } from "react";
import Link from "next/link";
import { api, errorMessage } from "@/lib/api/client";
import type { VisualReview } from "@/lib/api/domain";

const LABELS: Record<string, string> = { architecture: "架构图", runtime: "运行界面", monitoring: "监控面板", document: "文档图片", other: "其他图片" };

const IMAGE_FILENAME_RE = /\.(png|jpe?g|webp|bmp)$/i;
const CURRENT_PROMPT = "visual-claim-v3-deepseek";

function unavailableMessage(value: VisualReview) {
  if (value.promptVersion !== CURRENT_PROMPT) return "图片分析已更新，可重新授权。";
  if (value.failureKind === "unverified_claim") return "描述中有图片无法证明的结论，已拦截。请对照原图核实。";
  if (value.failureKind === "invalid_region") return "模型返回的图片区域不准确，未保存描述。可重新授权后再试。";
  if (value.failureKind === "input_budget_exceeded") return "这次请求超过模型的输入限额，图片未发送。请联系管理员检查限额。";
  if (value.failureKind === "provider_http_401") return "图片服务认证未通过，请联系管理员检查配置。";
  return "这次没有获得可核对的图片描述。可重新勾选授权后再试。";
}

export default function VisualEvidencePanel({ versionId }: { versionId: string }) {
  const [supported, setSupported] = useState(false);
  const [result, setResult] = useState<VisualReview | null>(null);
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [selected, setSelected] = useState<number | null>(null);
  useEffect(() => {
    let current = true;
    (async () => {
      try {
        const projects = await api.listProjects(true);
        if (!current) return;
        const version = projects.flatMap(project => project.versions).find(item => item.id === versionId);
        // Only single-image uploads support visual review; wait for verified image metadata
        // before querying so non-image materials never trigger an expected 422, while true
        // image errors (e.g. corrupt image 422/409) still surface honestly.
        if (!version?.originalFilename || !IMAGE_FILENAME_RE.test(version.originalFilename)) return;
        const value = await api.getVisualReview(versionId);
        if (!current) return;
        setSupported(true);
        setResult(value);
        setNote(value?.reviewerNote ?? "");
      } catch (reason) {
        if (current) setError(errorMessage(reason));
      }
    })();
    return () => { current = false; };
  }, [versionId]);
  async function observe() {
    if (!consent || busy) return;
    setConsent(false); setBusy(true); setError("");
    try { const value = await api.observeImage(versionId); setResult(value); setSelected(null); }
    catch (reason) { setError(errorMessage(reason)); }
    finally { setBusy(false); }
  }
  async function review(status: VisualReview["reviewStatus"]) {
    if (!result || busy) return;
    setBusy(true); setError("");
    try { setResult(await api.reviewVisual(result.id, status, note)); }
    catch (reason) { setError(errorMessage(reason)); }
    finally { setBusy(false); }
  }
  if (!supported) return error ? <p role="alert" className="text-sm text-red-700">{error}</p> : null;
  const region = selected == null ? null : result?.observations?.observations[selected]?.region;
  const sourceUnavailable = result?.failureKind === "source_unavailable_or_changed";
  const historical = Boolean(result?.observations && result.promptVersion !== CURRENT_PROMPT);
  return <section className="panel space-y-4" aria-label="图片原件与分析">
    {sourceUnavailable ? <p role="status" className="rounded-lg bg-amber-50 p-3 text-sm">原图不可读取或与保存版本不一致，旧描述已停止展示。请<Link href="/portfolio" className="underline">上传新版本</Link>后再分析；原记录保留。</p> : <div className="relative mx-auto max-w-3xl overflow-hidden rounded-lg border">
      {/* Authenticated, same-origin, normalized PNG; no remote image URL is accepted. */}
      <img src={`/backend/api/v1/project-versions/${versionId}/image`} alt="本人上传的图片作品，用于核对视觉描述" className="block h-auto w-full" />
      {region && <div aria-hidden="true" className="pointer-events-none absolute border-2 border-amber-500 bg-amber-200/20" style={{ left: `${region[0] * 100}%`, top: `${region[1] * 100}%`, width: `${(region[2] - region[0]) * 100}%`, height: `${(region[3] - region[1]) * 100}%` }} />}
    </div>}
    {!sourceUnavailable && <details className="space-y-3" onToggle={event => {
      if (!event.currentTarget.open) { setConsent(false); setSelected(null); }
    }}>
      <summary className="disclosure">图片分析 · {busy ? "处理中" : !result?.observations ? "可选" :
        ({pending: "待核对", accepted: "已采纳", rejected: "已驳回"})[result.reviewStatus]}</summary>
      <p className="text-sm text-slate-600">仅描述画面，不计入评分。图片不能证明项目已运行或由谁完成。</p>
      {historical && <p className="rounded-lg bg-amber-50 p-3 text-sm">这是之前保存的图片描述。再次授权后可重新分析，原记录保留。</p>}
      {(!result?.observations || historical) && <>
        {!busy && result?.status === "unavailable" && <p role="status" className="rounded-lg bg-amber-50 p-3 text-sm">{unavailableMessage(result)}仍可查看原图和本地识别的文字。</p>}
        <ConsentField title="图片分析授权" checked={consent} disabled={busy} onChange={setConsent}>
          <p>我已确认图片不含密钥、私人联系方式或未授权内容，同意本次将整张图片发给 DeepSeek。</p>
          <p>图片不会自动脱敏，图片和文字均计入用量。</p>
        </ConsentField>
        <p className="text-sm text-amber-900">整张图片会发给 DeepSeek，不会自动遮挡敏感信息。</p>
        <button className="btn" disabled={!consent || busy} onClick={() => void observe()}>{busy ? "正在分析图片…" : "分析图片"}</button>
      </>}
      {result?.observations && <>
        <p className="text-xs text-slate-500">{LABELS[result.observations.image_kind]}</p>
        <ol className="space-y-3">{result.observations.observations.map((item, index) => <li key={index} className="rounded-lg bg-slate-50 p-3 text-sm leading-6"><p>{index + 1}. {item.description}</p>{item.visible_text && <p className="break-words">图中文字（模型读取）：{item.visible_text}</p>}<button type="button" className="selection-toggle mt-2" onClick={() => setSelected(selected === index ? null : index)} aria-pressed={selected === index}>定位区域 {index + 1}</button></li>)}</ol>
        <p className="text-xs text-slate-500">区域由模型估计，采纳仅记录本人对描述的核对。</p>
        <details className="text-sm"><summary className="disclosure">待核对事项</summary><ul className="mt-2 space-y-1">
          {result.observations.observations.map((item, index) => <li key={index}>{index + 1}. {item.needs_verification}</li>)}
        </ul></details>
        <label className="block text-sm">核对说明<textarea className="field mt-2" value={note} maxLength={500} onChange={event => setNote(event.target.value)} /></label>
        <div className="flex flex-wrap gap-2">{(["accepted", "rejected", "pending"] as const).map(status => <button key={status} disabled={busy} className="btn-secondary" onClick={() => void review(status)}>{({ accepted: "采纳描述", rejected: "驳回描述", pending: "恢复待核对" })[status]}</button>)}</div>
      </>}
    </details>}
    {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
  </section>;
}
