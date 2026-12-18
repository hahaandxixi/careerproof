"use client";

import { useEffect, useId, useState } from "react";
import { displayOriginalFilename } from "../lib/demo-display-identity.js";
import {
  type SecurityScanResult,
  scanAndRedactText,
} from "../lib/security-redactor";
import type {
  EvidenceInspectorRequest,
  EvidenceInspectorResponse,
} from "../workers/evidence-inspector.worker";

export type SecurityPreflightSummary = Pick<
  SecurityScanResult,
  "clean" | "bidiClean" | "stats"
> & { pending: boolean };

type Props = { summary?: SecurityPreflightSummary };
type ScanOutcome = SecurityPreflightSummary | "unsupported" | "failed";
type CompletedScan = { file: File; outcome: ScanOutcome };

const textApplicationSubtypes = new Set([
  "json",
  "xml",
  "javascript",
  "x-javascript",
  "typescript",
]);

function isTextMimeType(value: string): boolean {
  const mime = value.split(";", 1)[0].trim().toLowerCase();
  const parts =
    /^([a-z0-9][a-z0-9!#$&^_.+-]*)\/([a-z0-9][a-z0-9!#$&^_.+-]*)$/.exec(mime);
  if (!parts) return false;
  const [, type, subtype] = parts;
  return (
    type === "text" ||
    (type === "application" && textApplicationSubtypes.has(subtype)) ||
    subtype.endsWith("+json") ||
    subtype.endsWith("+xml")
  );
}

async function readPreflightText(file: File): Promise<string | null> {
  let text: string;
  if (typeof file.arrayBuffer === "function") {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let encoding = "utf-8";
    if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = "utf-16le";
    if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = "utf-16be";
    try {
      // TextDecoder consumes the matching BOM, including EF BB BF for UTF-8.
      text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    } catch {
      return null;
    }
  } else {
    text = await file.text();
  }
  // Check decoded characters: ASCII in UTF-16 legitimately contains zero bytes.
  if (text.startsWith("%PDF-")) return null;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 9 || code === 11 || (code > 13 && code < 32) || code === 127)
      return null;
  }
  return text;
}

function summarize({
  clean,
  bidiClean,
  stats,
}: SecurityScanResult): SecurityPreflightSummary {
  return { clean, bidiClean, stats, pending: false };
}

export default function LocalSecurityPreflight({
  summary,
  selectedFile,
}: Props & { selectedFile?: File }) {
  const heading = useId();
  const [localFile, setLocalFile] = useState<File | null>(null);
  const [completed, setCompleted] = useState<CompletedScan | null>(null);
  const selection = selectedFile ?? localFile;
  const binaryMime = !!selection?.type && !isTextMimeType(selection.type);
  const unsupported =
    !!selection && (binaryMime || !/\.txt$/i.test(selection.name));
  const file = unsupported ? null : selection;

  useEffect(() => {
    if (!file) return;
    let active = true;
    let worker: Worker | undefined;

    const stop = () => {
      active = false;
      worker?.terminate();
      worker = undefined;
    };
    const finish = (outcome: ScanOutcome) => {
      if (!active) return;
      stop();
      setCompleted({ file, outcome });
    };

    const scanFile = async () => {
      try {
        const text = await readPreflightText(file);
        if (!active) return;
        if (text === null) {
          finish("unsupported");
          return;
        }
        if (typeof Worker === "undefined") {
          finish(summarize(scanAndRedactText(text)));
          return;
        }
        worker = new Worker(
          new URL("../workers/evidence-inspector.worker.ts", import.meta.url),
          { type: "module" },
        );
        const request: EvidenceInspectorRequest = { id: 1, type: "scan", text };
        const onMessage = ({
          data,
        }: MessageEvent<EvidenceInspectorResponse>) => {
          if (data.id !== request.id) return;
          if (data.type === "scan") finish(summarize(data.result));
          if (data.type === "error") finish("failed");
        };
        const onError = () => finish("failed");
        worker.addEventListener("message", onMessage);
        worker.addEventListener("error", onError);
        worker.addEventListener("messageerror", onError);
        worker.postMessage(request);
      } catch {
        finish("failed");
      }
    };
    void scanFile();
    return stop;
  }, [file]);

  const current = completed?.file === file ? completed : null;
  const outcome = selection ? current?.outcome : summary;
  const result = typeof outcome === "object" ? outcome : undefined;
  const pending = file ? !current : result?.pending;
  // A project archive or a PDF is a normal upload, not a broken text file.
  if (selectedFile && !/\.txt$/i.test(selectedFile.name)) {
    return <p role="status" className="text-sm leading-6 text-[color:var(--ink-secondary)]">
      浏览器仅扫描 TXT 内容。上传前请自行检查这份材料里的隐私信息。
    </p>;
  }
  let status = "等待材料";
  if (binaryMime || outcome === "unsupported")
    status =
      "无法预检二进制内容或不支持的编码，请选择 UTF-8 或带 BOM 的 UTF-16 文本";
  else if (unsupported) status = "本地预检仅扫描 TXT 内容";
  else if (pending) status = "正在扫描";
  else if (outcome === "failed") status = "扫描失败";
  else if (result) status = result.clean ? "未发现风险" : "发现风险";
  const statusColor =
    !pending && result?.clean
      ? "text-[color:var(--sem-verified-fg)]"
      : !pending && (result || current || unsupported)
        ? "text-[color:var(--sem-guardrail-fg)]"
        : "text-[color:var(--ink-muted)]";

  return (
    <section
      aria-labelledby={heading}
      className="cvd-diff-surface rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2 text-sm leading-6 text-[color:var(--ink-primary)]"
    >
      <h2 id={heading} className="font-semibold">
        本地安全预检
      </h2>
      {selectedFile ? (
        <p>预检只在此浏览器中运行，显示风险数量。</p>
      ) : (
        <label className="flex w-fit max-w-full cursor-pointer flex-wrap items-baseline gap-x-2 rounded-sm focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-brand-primary">
          选择本地文件
          <input
            type="file"
            name="localCheck"
            className="sr-only"
            onChange={({ currentTarget }) => {
              const selected = currentTarget.files?.[0];
              if (selected) setLocalFile(selected);
            }}
          />
          <span aria-live="polite" className="min-w-0 break-all">
            {localFile && displayOriginalFilename(localFile.name)}
          </span>
        </label>
      )}
      <div
        role="status"
        aria-atomic="true"
        aria-live="polite"
        className="flex flex-wrap items-baseline gap-x-4"
      >
        <p className={`font-semibold ${statusColor}`}>{status}</p>
        <dl className="flex flex-wrap gap-x-4 text-[color:var(--ink-secondary)]">
          <div className="flex gap-1.5">
            <dt>密钥</dt>
            <dd>
              {result?.stats.secrets ?? "—"}
              {!!result?.stats.entropy &&
                `（另有 ${result.stats.entropy} 个高熵疑似项）`}
            </dd>
          </div>
          <div className="flex gap-1.5">
            <dt>身份证号（GB 11643）</dt>
            <dd>{result?.stats.pii ?? "—"}</dd>
          </div>
          <div className="flex gap-1.5">
            <dt>Trojan Source</dt>
            <dd>
              {result
                ? result.bidiClean
                  ? "未发现异常字符"
                  : `${result.stats.trojanSource} 个异常字符`
                : "—"}
            </dd>
          </div>
        </dl>
      </div>
    </section>
  );
}
