"use client";

import { useEffect, useRef, useState, type RefObject } from "react";
import { useRouter } from "next/navigation";
import { errorMessage, request } from "@/lib/api/client";
import { matchTaskHref } from "@/lib/task-navigation";

type Props = {
  reportId: string;
  disclosure: RefObject<HTMLDetailsElement | null>;
  blocked: boolean;
};

export default function ReportExplanation({ reportId, disclosure, blocked }: Props) {
  const router = useRouter();
  const [history, setHistory] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);

  async function explain() {
    if (active.current || blocked) return;
    const controller = new AbortController();
    active.current = controller;
    setPending(true);
    setError("");
    try {
      const task = await request<{ taskId: string }>(
        `/match-reports/${encodeURIComponent(reportId)}/explanation`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ externalAiConsent: true, usePreviousReport: history }),
          signal: controller.signal,
        },
      );
      if (!controller.signal.aborted) router.push(matchTaskHref(task.taskId, reportId, null, { openReport: true }));
    } catch (reason) {
      if (!controller.signal.aborted) {
        setError(errorMessage(reason));
        setPending(false);
        active.current = null;
      }
    }
  }

  return <details id="report-explanation" ref={disclosure} className="report-explanation">
    <summary>AI 深度解读与修改建议</summary>
    <div>
      <p>同意后，职证会把这份报告的岗位要求、核对结果和每项最多 3 条脱敏片段发给 DeepSeek。不会发送完整简历、原文件或图片。</p>
      <p>系统会遮盖常见联系方式等信息，自由文本可能仍含个人信息，请先核对。解读单独保存，不改原报告，也不会自动投递。</p>
      <label><input type="checkbox" checked={history} disabled={pending || blocked}
        onChange={event => setHistory(event.currentTarget.checked)} /> 如有同岗位的上一份报告，也参考其中的脱敏解释、缺口和最多 2 条历史片段</label>
      <button className="btn-secondary" type="button" onClick={explain} disabled={pending || blocked}>
        {pending ? "正在提交…" : "同意发送并生成解读"}
      </button>
      {error && <p role="alert">{error}</p>}
      <p>没有可引用的材料、用量不足或服务不可用时，仍可查看站内核对结果。</p>
    </div>
  </details>;
}
