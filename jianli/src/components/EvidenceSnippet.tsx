"use client";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { sourceLabel, type SourceLocation, type SourceMaterial } from "@/lib/source-label";
import type { ReportEvidence } from "@/lib/api/domain";

type SnippetSource = SourceLocation & Pick<ReportEvidence, "lineStart" | "lineEnd" | "snippet">
  & Partial<Pick<ReportEvidence, "contextComplete" | "contextNote" | "unitComplete" | "truncatedLines" | "contentHash">>;

type SnippetMaterial = SourceMaterial & { contentHash?: string | null };

/** Find attributable lines in a saved excerpt. An empty result means the range is the citation. */
export function evidenceFocusLines(source: Pick<ReportEvidence, "lineStart" | "lineEnd" | "snippet">
  & Partial<Pick<ReportEvidence, "explanation" | "evidenceType">>, explanation: string | null = null) {
  if (source.lineStart < 1 || source.lineEnd < source.lineStart) return [];
  if (source.lineStart === source.lineEnd) return [source.lineStart];
  const lines = source.snippet.split("\n").slice(0, source.lineEnd - source.lineStart + 1);
  const savedLine = source.explanation?.trim();
  if (savedLine) {
    const exact = lines.flatMap((line, index) => line.trim() === savedLine ? [source.lineStart + index] : []);
    if (exact.length === 1) return exact;
  }
  const quoted = [source.explanation, explanation].flatMap(value => value
    ? Array.from(value.matchAll(/`([^`\n]+)`/g), match => match[1].trim()).filter(Boolean) : []);
  const matches = lines.flatMap((line, index) => quoted.some(text => line.includes(text) && lines.filter(other => other.includes(text)).length === 1)
    ? [source.lineStart + index] : []);
  if (matches.length) return matches;

  // The detector starts this evidence type at a route decorator and expands
  // the saved excerpt. Keep the range accent if it contains multiple decorators.
  if (source.evidenceType !== "fastapi_route") return [];
  const decorators = lines.flatMap((line, index) => /^\s*@(?:app|router)\.(?:get|post|put|patch|delete)\s*\(/.test(line)
    ? [source.lineStart + index] : []);
  return decorators.length === 1 ? decorators : [];
}

/** New completeness fields win; `contextComplete` stays the legacy fallback. */
export function evidenceCompleteness(evidence: SnippetSource) {
  const truncatedLines = Math.max(0, Math.floor(evidence.truncatedLines ?? 0));
  const complete = typeof evidence.unitComplete === "boolean" ? evidence.unitComplete : evidence.contextComplete === true;
  return { truncatedLines, complete };
}

/**
 * Flag a source that belongs to an older saved material version. `materials`
 * are the report's frozen snapshots; `latestMaterials` is an optional current
 * list supplied by a caller that can read it.
 */
export function materialVersionNotice(
  evidence: SnippetSource,
  materials: readonly SnippetMaterial[] = [],
  latestMaterials: readonly SnippetMaterial[] = [],
): string {
  if (!evidence.projectVersionId || !latestMaterials.length) return "";
  const frozen = materials.find(material => material.kind === "project" && material.id === evidence.projectVersionId);
  if (!frozen) return "";
  const latest = latestMaterials.find(material => material.kind === "project" && material.title === frozen.title);
  if (!latest) return "";
  const versionChanged = latest.id !== evidence.projectVersionId;
  const hashChanged = !!evidence.contentHash && !!latest.contentHash && latest.contentHash !== evidence.contentHash;
  return versionChanged || hashChanged ? "该行号属历史材料版本，最新版本可能已变化，请打开当前材料核对。" : "";
}

type CodePiece = { text: string; kind: "" | "cm" | "str" | "dec" | "kw" | "num" };

/* Single-line tokenizer for the evidence reader: zero dependencies, pure, and
   strictly lossless — it only cuts the saved line into colour runs, so joining
   the pieces back together returns the original line byte for byte. */
const CODE_KEYWORDS = new Set(["def", "class", "return", "import", "from", "if", "else", "for", "in", "async", "await", "const", "let", "function", "SELECT", "FROM", "WHERE", "JOIN"]);
export const EVIDENCE_CODE_FILE_PATTERN = /\.(?:py|js|jsx|ts|tsx|mjs|cjs|sql|java|go|rs|c|cpp|cc|h|hpp|cs|rb|php|sh|bash|zsh|ps1|yaml|yml|toml|json|css|scss|html|xml|vue|svelte|kt|swift)$/i;
const WORD_START = /[A-Za-z_$]/;
const WORD_BODY = /[A-Za-z0-9_$]/;
const NUMBER_LITERAL = /^(?:0[xX][0-9a-fA-F]+|0[bB][01]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/;

export function tokenizeCodeLine(line: string): CodePiece[] {
  const pieces: CodePiece[] = [];
  const add = (text: string, kind: CodePiece["kind"] = "") => {
    if (!text) return;
    const last = pieces[pieces.length - 1];
    if (last && last.kind === kind) last.text += text;
    else pieces.push({ text, kind });
  };
  let index = 0;
  while (index < line.length) {
    const char = line[index];
    if (char === "#" || (char === "/" && line[index + 1] === "/")) { add(line.slice(index), "cm"); break; }
    if (char === '"' || char === "'") {
      // Triple-quoted blocks stay one string even when the snippet starts inside one.
      const delimiter = line.startsWith(char.repeat(3), index) ? char.repeat(3) : char;
      let cursor = index + delimiter.length;
      while (cursor < line.length) {
        if (line[cursor] === "\\") { cursor += 2; continue; }
        if (line.startsWith(delimiter, cursor)) { cursor += delimiter.length; break; }
        cursor += 1;
      }
      add(line.slice(index, Math.min(cursor, line.length)), "str");
      index = Math.min(cursor, line.length);
      continue;
    }
    if (char === "@") {
      let cursor = index + 1;
      while (cursor < line.length && /[A-Za-z0-9_.]/.test(line[cursor])) cursor += 1;
      add(line.slice(index, cursor), "dec");
      index = cursor;
      continue;
    }
    const number = NUMBER_LITERAL.exec(line.slice(index));
    if (number) { add(number[0], "num"); index += number[0].length; continue; }
    if (WORD_START.test(char)) {
      let cursor = index + 1;
      while (cursor < line.length && WORD_BODY.test(line[cursor])) cursor += 1;
      const word = line.slice(index, cursor);
      add(word, CODE_KEYWORDS.has(word) ? "kw" : "");
      index = cursor;
      continue;
    }
    add(char);
    index += 1;
  }
  return pieces;
}

export async function copyEvidenceText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return "已复制原文";
  } catch {
    return "复制失败，请重试";
  }
}

export function renderEvidenceCodeLine(line: string, number: number, options: {
  highlightCode: boolean; wrap?: boolean; focused?: boolean; id?: string;
}) {
  const { highlightCode, wrap = false, focused, id } = options;
  const pieces = highlightCode ? tokenizeCodeLine(line) : [];
  const tinted = pieces.some(piece => piece.kind);
  const wrapMode = wrap ? "on" : "off";
  return <span className={`evidence-code-line flex ${wrap ? "min-w-0" : "min-w-max"}`}
    data-evidence-line={focused ? "focus" : undefined} key={number} id={id}>
    <span aria-hidden="true" className="evidence-line-number mr-4 inline-block w-8 shrink-0 select-none text-right">{number}</span>
    {tinted ? <>
      {/* The plain line stays the announced text; the coloured run is decoration. */}
      <span className={`sr-only select-none ${wrap ? "whitespace-pre-wrap" : "whitespace-pre"}`}>{line || " "}</span>
      <span aria-hidden="true" className="evidence-code-text min-w-0" data-wrap={wrapMode}>{pieces.map((piece, pieceIndex) => piece.kind
        ? <span key={pieceIndex} className={`tok-${piece.kind}`}>{piece.text}</span>
        : piece.text)}</span>
    </> : <span className="evidence-code-text min-w-0" data-wrap={wrapMode}>{line || " "}</span>}
  </span>;
}

export default function EvidenceSnippet({ evidence, materials = [], latestMaterials = [], showContextNote = true, theme = "light", focusLines, onExpand, onReflow, readingKey }: {
  evidence: SnippetSource; materials?: readonly SnippetMaterial[]; latestMaterials?: readonly SnippetMaterial[];
  showContextNote?: boolean; theme?: "light" | "dark"; focusLines?: readonly number[];
  onExpand?: (code: HTMLPreElement) => void; onReflow?: (code: HTMLPreElement) => void; readingKey?: string;
}) {
  const [wrap, setWrap] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [copy, setCopy] = useState("");
  const [overflow, setOverflow] = useState(false);
  const code = useRef<HTMLPreElement>(null);
  const expandButton = useRef<HTMLButtonElement>(null);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useLayoutEffect(() => {
    if (!readingKey) return;
    try {
      const saved = JSON.parse(window.sessionStorage.getItem("careerproof:snippet:" + readingKey) ?? "null");
      setWrap(saved?.wrap === true);
      setExpanded(saved?.expanded === true);
    } catch { /* Storage may be blocked. Reading still works in this view. */ }
  }, [readingKey]);
  function changeReading(nextWrap: boolean, nextExpanded: boolean) {
    setWrap(nextWrap);
    setExpanded(nextExpanded);
    if (!readingKey) return;
    try {
      window.sessionStorage.setItem("careerproof:snippet:" + readingKey, JSON.stringify({ wrap: nextWrap, expanded: nextExpanded }));
    } catch { /* Keep the controls usable even if the tab cannot store preferences. */ }
  }
  useEffect(() => {
    const element = code.current;
    if (!element || expanded) return;
    const measure = () => {
      setOverflow(element.scrollHeight > element.clientHeight + 1);
      onReflow?.(element);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, [expanded, wrap, evidence.snippet, onReflow]);
  useLayoutEffect(() => {
    if (expanded && code.current) onExpand?.(code.current);
  }, [expanded, onExpand]);

  // The clipboard receipt is a transient acknowledgement, never a permanent label.
  useEffect(() => () => { if (copyTimer.current) clearTimeout(copyTimer.current); }, []);
  const reportCopy = (message: string) => {
    if (copyTimer.current) clearTimeout(copyTimer.current);
    setCopy(message);
    const timer = setTimeout(() => setCopy(""), 2400);
    (timer as unknown as { unref?: () => void }).unref?.();
    copyTimer.current = timer;
  };
  const highlightCode = EVIDENCE_CODE_FILE_PATTERN.test(evidence.filePath ?? "");
  const { truncatedLines, complete } = evidenceCompleteness(evidence);
  const versionNotice = materialVersionNotice(evidence, materials, latestMaterials);
  return <div className={`min-w-0 evidence-snippet${theme === "dark" ? " evidence-reader-dark" : ""}`} data-evidence-focus={focusLines ? focusLines.length ? "lines" : "range" : undefined}>
    {showContextNote && (truncatedLines > 0
      ? <p className="mt-2 text-sm leading-6 text-slate-500">已展示单次上限内容，省略 {truncatedLines} 行，无需重复上传原文件。</p>
      : <p className={`mt-2 text-sm leading-6 ${complete ? "text-slate-500" : "text-amber-800"}`}>
        单个引用片段：{evidence.contextNote || (complete ? "该引用上下文已核验完整" : "历史引用未核验上下文完整性")}
      </p>)}
    {versionNotice && <p className="mt-1 text-xs leading-5 text-amber-800">{versionNotice}</p>}
    <div className="evidence-code-shell" data-word-wrap={wrap ? "on" : "off"}>
      <div className="evidence-code-bar">
        <div className="evidence-code-actions">
          <button type="button" className="btn-quiet" aria-pressed={wrap} onClick={() => changeReading(!wrap, expanded)}>{wrap ? "换行：开" : "换行：关"}</button>
          {(overflow || expanded) && <button ref={expandButton} type="button" className="btn-quiet" aria-expanded={expanded} onClick={() => changeReading(wrap, !expanded)}>{expanded?"收起阅读":"展开阅读"}</button>}
          <button type="button" className="btn-quiet" onClick={async () => reportCopy(await copyEvidenceText(evidence.snippet))}>复制原文</button>
          <span role="status" className="evidence-code-status">{copy}</span>
        </div>
      </div>
      <pre ref={code} tabIndex={0} aria-label={`原文 ${sourceLabel(evidence, materials)} 第 ${evidence.lineStart} 至 ${evidence.lineEnd} 行`}
        className={`evidence-code ${expanded?"":"max-h-80"} max-w-full overflow-auto`}>
        <code>{evidence.snippet.split("\n").map((line, index) => {
          const number = evidence.lineStart + index;
          return renderEvidenceCodeLine(line, number, { highlightCode, wrap, focused: focusLines?.includes(number) });
        })}</code>
      </pre>
      {expanded && <button type="button" className="btn-quiet evidence-code-collapse" onClick={() => { changeReading(wrap, false); expandButton.current?.focus(); }}>收起并返回引用</button>}
    </div>
  </div>;
}
