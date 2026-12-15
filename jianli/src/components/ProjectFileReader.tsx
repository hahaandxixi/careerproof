"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, errorMessage } from "@/lib/api/client";
import type { ProjectFileSummary, ProjectFileContent } from "@/lib/api/domain";
import { displayOriginalFilename } from "@/lib/demo-display-identity.js";
import { navigateEvidenceFragment } from "@/lib/evidence-anchor";
import { ErrorNotice } from "./AccessGate";
import { copyEvidenceText, EVIDENCE_CODE_FILE_PATTERN, renderEvidenceCodeLine } from "./EvidenceSnippet";

export function defaultProjectSource(files: readonly ProjectFileSummary[]) {
  return files.reduce<ProjectFileSummary | undefined>((longest, file) => {
    // The parser tags source languages, and uses Document or null for other files.
    if (!file.language || file.language === "Document" || file.sizeBytes === 0) return longest;
    return !longest || file.lineCount > longest.lineCount ? file : longest;
  }, undefined);
}

/** The parser only lists indexed text. Keep the report's source-only default separate. */
export function previewProjectSource(files: readonly ProjectFileSummary[], savedId: string | null) {
  const readable = files.filter(file => file.sizeBytes > 0);
  return readable.find(file => file.id === savedId)
    ?? readable.find(file => /^readme(?:\.md|\.txt)?$/i.test(file.relativePath))
    ?? readable.find(file => /[\\/]readme(?:\.md|\.txt)?$/i.test(file.relativePath))
    ?? defaultProjectSource(readable)
    ?? readable[0];
}

function lastPreviewFile(key: string) {
  try { return window.sessionStorage.getItem(key); }
  catch { return null; } // Storage can be blocked even when the user can read the project.
}

function ProjectCode({ file, heading: Heading, inReport, focusStart, focusEnd }: {
  file: ProjectFileContent; heading: "h2" | "h4"; inReport: boolean; focusStart?: number; focusEnd?: number;
}) {
  const [copy, setCopy] = useState("");
  const code = useRef<HTMLPreElement>(null);
  const path = displayOriginalFilename(file.relativePath);
  const lines = useMemo(() => {
    const highlightCode = EVIDENCE_CODE_FILE_PATTERN.test(file.relativePath);
    return file.content.split("\n").map((line, index) => {
      const number = index + 1;
      return renderEvidenceCodeLine(line, number, {
        highlightCode,
        id: inReport ? undefined : `source-line-${number}`,
        focused: focusStart !== undefined && focusEnd !== undefined && number >= focusStart && number <= focusEnd,
      });
    });
  }, [file.content, file.relativePath, focusEnd, focusStart, inReport]);

  useEffect(() => {
    if (!inReport || !focusStart || !focusEnd) return;
    const pane = code.current;
    const first = pane?.querySelector<HTMLElement>('[data-evidence-line="focus"]');
    if (!pane || !first || !pane.getClientRects().length) return;
    const line = first.getBoundingClientRect();
    const rangeHeight = line.height * (focusEnd - focusStart + 1);
    pane.scrollTop += line.top - pane.getBoundingClientRect().top - Math.max(0, (pane.clientHeight - rangeHeight) / 2);
    pane.focus({ preventScroll: true });
    first.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [file, focusStart, focusEnd, inReport]);

  return <div className="fixed-project-source evidence-snippet evidence-reader-dark">
    <div className="evidence-code-shell">
      <div className="evidence-code-bar">
        <Heading className="fixed-project-path">{path}</Heading>
        <div className="evidence-code-actions">
          <button type="button" className="btn-quiet" onClick={async () => setCopy(await copyEvidenceText(file.content))}>复制原文</button>
        </div>
      </div>
      <pre ref={code} tabIndex={0} aria-label={`${path} 内容`} className="fixed-project-code evidence-code">
        <code>{lines}</code>
      </pre>
    </div>
    <span role="status" className="fixed-project-copy-status">{copy}</span>
  </div>;
}

export default function ProjectFileReader({
  id, initialFileId, initialLineStart, initialLineEnd, beforeFiles, inReport = false, onChooseFile, previewOwnerId,
}: {
  id: string;
  initialFileId?: string;
  initialLineStart?: number;
  initialLineEnd?: number;
  beforeFiles?: ReactNode | ((files: readonly ProjectFileSummary[]) => ReactNode);
  inReport?: boolean;
  previewOwnerId?: string;
  onChooseFile?: (id: string) => void;
}) {
  const [files, setFiles] = useState<ProjectFileSummary[]>([]);
  const [selected, setSelected] = useState<ProjectFileContent | null>(null);
  const [loading, setLoading] = useState(true);
  const [fileLoading, setFileLoading] = useState("");
  const [error, setError] = useState("");
  const [fileError, setFileError] = useState("");
  const [revision, setRevision] = useState(0);
  const [fileRequest, setFileRequest] = useState<{ fileId: string; seq: number } | null>(null);
  const previewKey = !inReport && previewOwnerId ? "careerproof:material-file:" + JSON.stringify([previewOwnerId, id]) : undefined;

  useEffect(() => {
    let current = true;
    setLoading(true);
    setError("");
    setSelected(null);
    setFileError("");
    // The list and its file request belong to the same fixed version.
    setFileRequest(null);
    setFileLoading("");
    api.listProjectFiles(id).then(value => {
      if (!current) return;
      setFiles(value);

    }).catch(reason => {
      if (current) setError(errorMessage(reason));
    }).finally(() => {
      if (current) setLoading(false);
    });
    return () => { current = false; };
  }, [id, revision]);

  useEffect(() => {
    if (loading) return;
    const explicit = files.find(file => file.id === initialFileId);
    let initial = explicit?.id;
    if (initialFileId === undefined) {
      if (inReport) initial = defaultProjectSource(files)?.id;
      else if (previewKey) initial = previewProjectSource(files, lastPreviewFile(previewKey))?.id;
    } else if (previewKey && explicit?.sizeBytes === 0) {
      initial = undefined;
    }
    setSelected(null);
    setFileError("");
    setFileLoading(initial ?? "");
    setFileRequest(previous => initial ? { fileId: initial, seq: (previous?.seq ?? 0) + 1 } : null);
  }, [files, initialFileId, inReport, loading, previewKey]);

  function selectFile(fileId: string) {
    setFileRequest(previous => ({ fileId, seq: (previous?.seq ?? 0) + 1 }));
  }

  useEffect(() => {
    if (!fileRequest) return;
    let current = true;
    setFileLoading(fileRequest.fileId);
    setFileError("");
    setSelected(null);
    api.getProjectFile(fileRequest.fileId).then(value => {
      if (!current) return;
      if (value.projectVersionId !== id) {
        setFileError("文件与当前项目版本不一致。");
        return;
      }
      if ((inReport || previewKey) && value.id !== fileRequest.fileId) {
        setFileError("返回的文件与所选文件不一致。");
        return;
      }
      if (previewKey) {
        if (!value.content.trim()) {
          setFileError("文件没有可预览的文本。");
          return;
        }
        try { window.sessionStorage.setItem(previewKey, value.id); }
        catch { /* The preview remains available without tab storage. */ }
      }
      setSelected(value);
    }).catch(reason => {
      if (current) setFileError(errorMessage(reason));
    }).finally(() => {
      if (current) setFileLoading("");
    });
    return () => { current = false; };
  }, [fileRequest, id, inReport, previewKey]);

  const target = files.find(file => file.id === initialFileId);
  const invalidRange = (inReport || !!previewKey) && !!target && (initialLineStart !== undefined || initialLineEnd !== undefined)
    && (initialLineStart === undefined || initialLineEnd === undefined
      || !Number.isSafeInteger(initialLineStart) || !Number.isSafeInteger(initialLineEnd)
      || initialLineStart < 1 || initialLineEnd < initialLineStart || initialLineEnd > target.lineCount);
  useEffect(() => {
    if (inReport || invalidRange || selected?.id !== initialFileId || !Number.isInteger(initialLineStart) || (initialLineStart ?? 0) < 1) return;
    document.getElementById("source-line-" + initialLineStart)?.scrollIntoView({ block: "center" });
  }, [selected, initialFileId, initialLineStart, inReport, invalidRange]);

  const reportBack = inReport && <a className="fixed-project-return" href="#report-matching" onClick={event => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigateEvidenceFragment("#report-matching");
  }}><span aria-hidden="true">←</span> 返回岗位对照</a>;
  if (error) return <>{reportBack}<ErrorNotice message={error} retry={() => setRevision(value => value + 1)} /></>;
  if (loading) return <>{reportBack}<p role="status" className="text-sm text-slate-500">加载解析结果…</p></>;

  const Heading = inReport ? "h4" : "h2";
  const missingFile = initialFileId !== undefined && !target;
  const placeholder = missingFile ? "此版本没有指定文件，可选择其他已解析文件。"
    : inReport ? "此版本没有可默认打开的源码，可选择其他已解析文件。"
    : !previewKey ? "选择文件查看静态文本，不执行上传内容。"
    : target?.sizeBytes === 0 ? "指定文件为空，请选择其他文件。"
    : files.some(file => file.sizeBytes > 0) ? "正在加载文件…" : "此版本没有可预览的文本文件。";

  const renderedBeforeFiles = typeof beforeFiles === "function" ? beforeFiles(files) : beforeFiles;

  return <>
    {reportBack}
    {renderedBeforeFiles}
    {!files.length
      ? inReport ? <p className="reading-copy">此版本没有可读源码。</p>
        : <p className="panel text-sm text-slate-600">{missingFile ? "此版本没有指定文件。" : "此版本没有已解析的文本文件。"}</p>
      : <div className="fixed-project-reader">
          <section className="fixed-project-tree" aria-label="已解析文件">
            <Heading className="font-semibold">已解析文件（{files.length}）</Heading>
            <ul className="fixed-project-files">
              {files.map(file => {
                const active = fileRequest?.fileId === file.id;
                const size = file.sizeBytes < 1024 ? `${file.sizeBytes} B` : `${(file.sizeBytes / 1024).toFixed(1)} KB`;
                return <li key={file.id}>
                  <button type="button" aria-pressed={active} className="fixed-project-file"
                    onClick={() => onChooseFile ? onChooseFile(file.id) : selectFile(file.id)}>
                    <span className="fixed-project-file-path">{displayOriginalFilename(file.relativePath)}</span>
                    <span className="fixed-project-file-meta">{file.lineCount} 行 · {size}</span>
                  </button>
                </li>;
              })}
            </ul>
          </section>
          <section className="min-w-0" aria-label="文件内容">
            {fileError && fileRequest && <ErrorNotice message={fileError} retry={() => selectFile(fileRequest.fileId)} />}
            {invalidRange && selected?.id === initialFileId && <p role="status" className="text-sm text-slate-600">指定行号超出文件范围或无效，已打开原文件。</p>}
            {fileLoading ? <p role="status" className="text-sm text-slate-500">正在加载文件…</p> : selected
              ? <ProjectCode key={selected.id} file={selected} heading={Heading} inReport={inReport}
                  focusStart={!invalidRange && selected.id === initialFileId && Number.isInteger(initialLineStart) ? initialLineStart : undefined}
                  focusEnd={!invalidRange && selected.id === initialFileId && Number.isInteger(initialLineEnd) ? initialLineEnd : undefined} />
              : !fileError && <p className="text-sm text-slate-500">{placeholder}</p>}
          </section>
        </div>}
  </>;
}
