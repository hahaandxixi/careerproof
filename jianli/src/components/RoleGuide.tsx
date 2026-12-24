"use client";

import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from "react";
import { createPortal } from "react-dom";
import { api } from "@/lib/api/client";
import styles from "./RoleGuide.module.css";

const steps = {
  student: [
    ["resume", "上传简历", "选一份简历，看看哪些岗位适合你。"],
    ["project", "添加项目", "上传自己做过的项目，给简历里的技能补上依据。"],
    ["recommend", "查看推荐", "打开感兴趣的岗位，了解具体要求。"],
    ["report", "选择投递材料", "核对简历版本，确认授权后投递。"],
  ],
  hr: [
    ["publish", "发布岗位", "在岗位列表里填写招聘需求，核对后再发布。"],
    ["candidate", "查看候选人", "打开你负责的投递，查看候选人授权的材料。"],
    ["schedule", "安排面试", "查看用人部门提供的时间，再向候选人发出邀请。"],
    ["results", "查看结果", "核对面试意见，单独准备发给候选人的回复。"],
  ],
  reviewer: [
    ["queue", "待认领", "这里是部门里还没有人认领的投递。"],
    ["claim", "认领投递", "确认由你跟进后再认领。"],
    ["verify", "核对投递材料", "对照岗位要求，查看候选人提供的材料。"],
    ["opinion", "填写评分", "根据本轮面试独立评分，确认后再提交。"],
  ],
  owner: [
    ["department", "创建部门", "填写部门名，生成邀请链接后即创建部门。"],
    ["invite", "邀请成员", "核对分工，将邀请链接发给对应同事。"],
    ["assign", "分配岗位", "为岗位选择负责核验的部门，再保存分工。"],
  ],
} as const;

type Role = keyof typeof steps;
type Step = (typeof steps)[Role][number];
type Target = { step: Step; element: HTMLElement };
type Frame = { target: Target; index: number; total: number };
type GuideProps = { userId: string; role: Role; enterpriseId?: string; ref: Ref<() => void> };

export function guideKey(userId: string, role: Role, enterpriseId = "") {
  return `careerproof:guide:${userId}:${enterpriseId}:${role}`;
}

const closed = new Set<string>();
function finished(key: string) {
  try { return localStorage.getItem(key) === "done"; }
  catch { return closed.has(key); }
}
function remember(key: string) {
  closed.add(key);
  try {
    localStorage.setItem(key, "done");
  } catch { /* A restricted browser still remembers this choice for this tab. */ }
}

function usable(node: HTMLElement) {
  if (node.matches(":disabled") || node.closest('[hidden],[inert],[aria-disabled="true"],[aria-hidden="true"]')) return false;
  const style = getComputedStyle(node);
  return node.getClientRects().length > 0 && style.visibility === "visible" && style.pointerEvents !== "none" && style.opacity !== "0";
}

// Only offer controls that already exist for this identity and this stage.
// Neither finding a target nor moving the highlight invokes the control.
export function guideTargets(role: Role, emptyJobs: boolean) {
  const targets: Target[] = [];
  const main = document.querySelector("main");
  if (!main || document.querySelector("dialog[open], .account-menu[open]")) return targets;
  const missing = main.querySelector<HTMLElement>("[data-guide-missing]")?.dataset.guideMissing;
  for (const step of steps[role]) {
    const id = step[0];
    const controls = [...main.querySelectorAll<HTMLElement>(`[data-guide="${id}"]`)];
    if (id === missing) {
      controls.push(...document.querySelectorAll<HTMLElement>('nav[aria-label="主导航"] a[href="/portfolio"]'));
    }
    if (id === "results" && main.querySelector("[data-guide-results]")) {
      controls.push(...document.querySelectorAll<HTMLElement>('nav[aria-label="主导航"] a[href="/recruitment#results"]'));
    }
    if (id === "publish" && emptyJobs) controls.push(...main.querySelectorAll<HTMLElement>("[data-guide-check-jobs]"));
    if (id === "assign") controls.push(...main.querySelectorAll<HTMLElement>('#job-assignments form:has([data-pending]) select'));
    if (id === "report") controls.push(...main.querySelectorAll<HTMLElement>('#job-match .match-submit button[type="submit"]'));
    if (id === "opinion") controls.push(...main.querySelectorAll<HTMLElement>('#technical-score [data-side="technical"] input[type="number"]'));
    if (id === "recommend" && !main.querySelector("[data-applicant-workbench]")) {
      controls.push(...main.querySelectorAll<HTMLElement>('li[id^="recommendation-job-"] > a'));
    }
    const element = controls.find(usable);
    if (element) targets.push({ step, element });
  }
  return targets;
}

export function guidePlacement(rect: Pick<DOMRect, "left" | "top" | "right" | "bottom">, width: number, height: number, viewWidth: number, viewHeight: number) {
  const clamp = (value: number, limit: number) => Math.max(12, Math.min(value, limit - 12));
  const right = rect.right + 18 + width <= viewWidth - 12;
  const left = rect.left - 18 - width >= 12;
  const x = right ? rect.right + 18 : left ? rect.left - 18 - width : (rect.left + rect.right - width) / 2;
  const y = right || left ? (rect.top + rect.bottom - height) / 2
    : rect.bottom + 18 + height <= viewHeight - 12 ? rect.bottom + 18 : rect.top - height - 18;
  return { left: clamp(x, viewWidth - width), top: clamp(y, viewHeight - height) };
}

// A sibling can move the control without resizing it. Track its viewport position
// only while a step is open, and never ease towards a moving scroll position.
export function trackGuide(target: HTMLElement, marker: HTMLElement, bubble: HTMLElement) {
  let previous: number[] | undefined;
  let pending = 0;
  let first = true;
  let viewWidth = 0, viewHeight = 0;
  function place() {
    let rect = target.getBoundingClientRect();
    const width = bubble.offsetWidth, height = bubble.offsetHeight;
    const viewport = window.visualViewport;
    const x = viewport?.offsetLeft ?? 0, y = viewport?.offsetTop ?? 0;
    const vw = viewport?.width ?? innerWidth, vh = viewport?.height ?? innerHeight;
    // Recenter on a new step or a resize only. Ordinary scrolling remains user-controlled.
    if (vw !== viewWidth || vh !== viewHeight) {
      viewWidth = vw;
      viewHeight = vh;
      if (target.isConnected && rect.width && rect.height && usable(target)
          && (rect.top < y + 80 || rect.bottom > y + vh - 45 || rect.left < x || rect.right > x + vw)) {
        target.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
        rect = target.getBoundingClientRect();
      }
    }
    const bounds = [rect.left, rect.top, rect.width, rect.height, width, height, x, y, vw, vh];
    const centerX = rect.left + rect.width / 2, centerY = rect.top + rect.height / 2;
    const visible = target.isConnected && rect.width > 0 && rect.height > 0
      && centerX >= x && centerX < x + vw && centerY >= y && centerY < y + vh && usable(target);
    if (!visible) {
      if (marker.style.visibility !== "hidden") marker.style.visibility = bubble.style.visibility = "hidden";
      previous = undefined;
      first = false;
      return;
    }
    if (previous && bounds.every((value, i) => value === previous?.[i])) return;
    previous = bounds;
    const pos = guidePlacement({ left: rect.left - x, right: rect.right - x,
      top: rect.top - y, bottom: rect.bottom - y }, width, height, vw, vh);
    const move = first && !!marker.style.left && marker.style.visibility !== "hidden";
    first = false;
    marker.toggleAttribute("data-moving", move);
    bubble.toggleAttribute("data-moving", move);
    Object.assign(marker.style, { visibility: "visible", left: rect.left - 5 + "px", top: rect.top - 5 + "px",
      width: rect.width + 10 + "px", height: rect.height + 10 + "px" });
    Object.assign(bubble.style, { visibility: "visible", left: pos.left + x + "px", top: pos.top + y + "px" });
  }
  function follow() {
    place();
    pending = requestAnimationFrame(follow);
  }
  follow();
  return () => cancelAnimationFrame(pending);
}

export default function RoleGuide({ userId, role, enterpriseId, ref }: GuideProps) {
  const [replay, setReplay] = useState(0);
  useImperativeHandle(ref, () => () => setReplay(value => value + 1), []);
  const key = guideKey(userId, role, enterpriseId);
  const [frame, setFrame] = useState<Frame | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const card = useRef<HTMLDivElement>(null);
  const ring = useRef<HTMLDivElement>(null);
  const actions = useRef<{ next(): void; close(): void } | null>(null);

  useEffect(() => {
    const scope = role === "student" ? userId + ":student" : userId + ":" + enterpriseId + ":" + role;
    const complete = () => {
      remember(key);
      void api.completeGuide(scope).catch(() => { /* Retry the local choice at the next sign-in. */ });
    };
    let ended = false;
    let current: HTMLElement | undefined;
    let pending = 0;
    let checked: Element | null = null;
    let emptyJobs = false;
    let shown = false;
    const seen = new Set<string>();
    const observer = new MutationObserver(queue);
    function stop() {
      ended = true;
      observer.disconnect();
      window.removeEventListener("resize", queue);
      cancelAnimationFrame(pending);
    }
    function close() {
      stop();
      complete();
      setFrame(null);
      setUnavailable(false);
      if (current?.isConnected && usable(current)) current.focus({ preventScroll: true });
    }
    function queue() {
      if (!ended && !pending) pending = requestAnimationFrame(scan);
    }
    function scan() {
      pending = 0;
      if (ended) return;
      if (!replay && role === "student" && document.querySelector("main [data-guide-graduated]")) {
        stop();
        complete();
        setFrame(null);
        return;
      }
      if (role === "hr") {
        const entry = document.querySelector("main [data-guide-check-jobs]");
        if (entry !== checked) {
          checked = entry;
          emptyJobs = false;
          if (entry) void api.listJobs({ page: 1, pageSize: 1 }, true).then(result => {
            if (!ended && entry === checked && result.total === 0) { emptyJobs = true; queue(); }
          }, () => { /* No offer to publish when ownership could not be checked. */ });
        }
      }
      const available = guideTargets(role, emptyJobs).filter(item => !seen.has(item.step[0]));
      const target = available[0];
      current = target?.element;
      if (!target) { setFrame(null); return; }
      shown = true;
      setUnavailable(false);
      const total = seen.size + available.length;
      setFrame(old => old && old.target.element === target.element && old.target.step === target.step && old.total === total
        ? old : { target, total, index: seen.size + 1 });
      actions.current = { close, next() {
        if (available.length === 1) { close(); return; }
        seen.add(target.step[0]);
        queue();
      } };
    }
    function start() {
      observer.observe(document.body, { subtree: true, childList: true, attributes: true,
        attributeFilter: ["data-guide", "data-guide-results", "data-guide-missing", "data-guide-graduated", "data-guide-check-jobs",
          "data-pending", "disabled", "inert", "hidden", "open", "aria-disabled", "aria-hidden", "class"] });
      window.addEventListener("resize", queue);
      queue();
    }
    if (replay) start();
    else void api.guideCompleted().then(done => {
      if (ended) return;
      if (done) remember(key);
      else if (finished(key)) complete();
      else start();
    }).catch(() => { /* Manual replay remains available when status cannot be read. */ });
    const noTarget = replay ? window.setTimeout(() => {
      if (!shown && !ended) { setUnavailable(true); stop(); complete(); }
    }, 1300) : undefined;
    return () => { stop(); window.clearTimeout(noTarget); };
  }, [key, role, replay, enterpriseId, userId]);

  useEffect(() => {
    if (!unavailable) return;
    const timer = window.setTimeout(() => setUnavailable(false), 2600);
    return () => window.clearTimeout(timer);
  }, [unavailable]);

  useLayoutEffect(() => {
    const bubble = card.current;
    const marker = ring.current;
    const target = frame?.target.element;
    if (!target || !bubble || !marker) return;
    const stopTracking = trackGuide(target, marker, bubble);
    const next = bubble.querySelector<HTMLButtonElement>("button:last-child");
    if (!target.contains(document.activeElement) && !document.activeElement?.matches('input, textarea, select, [contenteditable="true"]')) {
      next?.focus({ preventScroll: true });
    }
    function keyboard(event: KeyboardEvent) {
      if (event.key === "Escape") { event.preventDefault(); actions.current?.close(); return; }
      if (event.key !== "Tab" || !target || !bubble || bubble.style.visibility === "hidden") return;
      const controls = [target, ...bubble.querySelectorAll("button")];
      const index = controls.indexOf(document.activeElement as HTMLElement);
      if (index < 0) return;
      event.preventDefault();
      controls[(index + (event.shiftKey ? -1 : 1) + controls.length) % controls.length].focus({ preventScroll: true });
    }
    window.addEventListener("keydown", keyboard);
    return () => {
      stopTracking();
      window.removeEventListener("keydown", keyboard);
    };
  }, [frame]);

  if (unavailable) return createPortal(<p className={styles.status} role="status">当前页面没有待引导的操作。</p>, document.body);
  if (!frame) return null;
  const [step, title, hint] = frame.target.step;
  const label = frame.target.element.textContent?.trim();
  let instruction: string = hint;
  if (label === "添加材料" && (step === "resume" || step === "project")) {
    instruction = `点「添加材料」，再选「${step === "resume" ? "上传简历" : "上传项目"}」。`;
  } else if (step === "recommend" && label?.startsWith("看全部匹配或换材料")) {
    instruction = "点「看全部匹配或换材料」，挑一个岗位查看要求。";
  } else if (step === "publish" && label === "岗位管理") {
    instruction = "先打开「岗位管理」，再创建岗位。";
  } else if (step === "invite" && (label === "邀请 HR" || label === "邀请核验人")) {
    instruction = `点「${label}」，为同事生成邀请链接。`;
  }
  return createPortal(<>
    <div ref={ring} aria-hidden="true" className={styles.ring} />
    <div className={styles.bubble} ref={card} role="dialog" aria-labelledby="guide-title" aria-describedby="guide-hint">
      <div aria-live="polite" aria-atomic="true">
        <div className={styles.line}><strong id="guide-title">{title}</strong>{frame.total > 1 && <span>{frame.index} / {frame.total}</span>}</div>
        <p id="guide-hint">{instruction}</p>
      </div>
      <div className={styles.line}>
        <button type="button" onClick={() => actions.current?.close()}>跳过引导</button>
        <button type="button" className={styles.next} onClick={() => actions.current?.next()}>{frame.index < frame.total ? "下一步" : "完成引导"}</button>
      </div>
    </div>
  </>, document.body);
}
