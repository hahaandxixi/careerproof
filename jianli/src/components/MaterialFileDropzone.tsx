"use client";

import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { displayOriginalFilename } from "@/lib/demo-display-identity.js";
import {
  MATERIAL_ACCEPT,
  MATERIAL_CONSTRAINTS,
  type MaterialKind,
  materialFileSize,
  materialFileType,
  pickMaterialFile,
} from "@/lib/material-upload";

function SelectedMaterialPreflight({ file }: { file: File }) {
  const [LocalSecurityPreflight] = useState(() =>
    lazy(() => import("./LocalSecurityPreflight")),
  );

  return (
    <Suspense fallback={<p role="status">正在加载本地安全预检</p>}>
      <LocalSecurityPreflight selectedFile={file} />
    </Suspense>
  );
}

export default function MaterialFileDropzone({
  id,
  kind,
  file,
  target,
  disabled = false,
  error = "",
  onChange,
  onError,
}: {
  id: string;
  kind: MaterialKind;
  file: File | null;
  target: string;
  disabled?: boolean;
  error?: string;
  onChange: (file: File | null) => void;
  onError: (message: string) => void;
}) {
  const [dragging, setDragging] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const field = input.current;
    if (!field || (field.files?.[0] ?? null) === file) return;
    if (!file) {
      field.value = "";
      return;
    }
    const selection = new DataTransfer();
    selection.items.add(file);
    field.files = selection.files;
  }, [file]);
  function choose(files: readonly File[]) {
    if (disabled) return;
    const result = pickMaterialFile(kind, files);
    onChange(result.file);
    onError(result.error);
  }
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: The native input provides keyboard-equivalent file selection.
    <div
      className={`material-file-dropzone rounded-xl border-2 border-dashed p-4 ${dragging ? "border-brand-primary bg-brand-surface" : "border-brand-border bg-white"}`}
      onDragOver={(event) => {
        event.preventDefault();
        if (!disabled) setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        choose(Array.from(event.dataTransfer.files));
      }}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm leading-6 text-slate-600">
        <label id={`${id}-label`} htmlFor={id} className={disabled ? "cursor-not-allowed" : "cursor-pointer"}>
          <span className="font-medium text-slate-800">{kind === "resume" ? "简历文件" : "项目文件或 ZIP 包"}</span> · 可拖入 1 个文件
        </label>
        <details className="group open:basis-full">
          <summary className="disclosure before:hidden">支持格式与大小 <span aria-hidden="true" className="inline-block group-open:rotate-90">↗</span></summary>
          <p id={`${id}-help`}>{MATERIAL_CONSTRAINTS[kind]}</p>
        </details>
      </div>
      {/* biome-ignore lint/a11y/useAriaPropsSupportedByRole: Preserve the required hint while the existing form validates the selected or dropped file. */}
      <input
        ref={input}
        id={id}
        type="file"
        accept={MATERIAL_ACCEPT[kind]}
        disabled={disabled}
        aria-labelledby={`${id}-label`}
        aria-required="true"
        aria-invalid={error ? true : undefined}
        aria-describedby={`${id}-help ${id}-filename ${id}-selected${file ? ` ${id}-preflight` : ""}${error ? ` ${id}-error` : ""}`}
        className="peer sr-only"
        onChange={(event) => choose(Array.from(event.target.files ?? []))}
      />
      <label
        htmlFor={id}
        className={`mt-3 flex w-fit max-w-full flex-wrap items-center gap-x-3 gap-y-1 rounded-lg text-sm text-brand-secondary peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-4 peer-focus-visible:outline-brand-primary ${disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer"}`}
      >
        <span className="rounded-lg bg-brand-surface px-3 py-2 font-medium text-brand-ink">
          {file ? "重新选择文件" : "选择文件"}
        </span>
        <span
          id={`${id}-filename`}
          aria-live="polite"
          className="min-w-0 break-all"
        >
          {file ? displayOriginalFilename(file.name) : "未选择任何文件"}
        </span>
      </label>
      {error && (
        <p
          id={`${id}-error`}
          role="alert"
          className="mt-2 text-sm text-rose-600"
        >
          {error}
        </p>
      )}
      <div
        id={`${id}-selected`}
        className="mt-3 space-y-1 break-words text-sm leading-6 text-slate-600"
        aria-live="polite"
      >
        <p>
          上传目标：<span className="font-medium text-slate-800">{target}</span>
        </p>
        {file && (
          <>
            <p>
              {materialFileSize(file.size)} · <span title={materialFileType(file)}>{file.name.split(".").pop()?.toUpperCase()}</span>
            </p>
            {/\.(pdf|png|jpe?g|webp|bmp)$/i.test(file.name) && (
              <p>图片和扫描件请对照原图核对文字。</p>
            )}
          </>
        )}
      </div>
      {file && (
        <div id={`${id}-preflight`} className="mt-3">
          <SelectedMaterialPreflight file={file} />
        </div>
      )}
    </div>
  );
}
