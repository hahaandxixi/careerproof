"use client";

import ConsentField from "./ConsentField";
import { usePathname, useRouter } from "next/navigation";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { api, errorMessage } from "@/lib/api/client";
import {
  type AssistantCommand,
  type AssistantMembership,
  type AssistantReply,
  answerAssistant,
  assistantCommands,
  assistantNoMatch,
  assistantPage,
  isAssistantGuest,
  matchingCommands,
} from "@/lib/bubble-assistant";
import type { CommandBus, CommandId } from "@/lib/command-bus";
import { displayFixtureText } from "@/lib/demo-display-identity.js";
import { navigateEvidenceFragment } from "@/lib/evidence-anchor";
import { evidenceWorkspace } from "@/lib/evidence-workspace";
import { searchReportSources } from "@/lib/report-source-lookup";
import { useAuth } from "./AuthProvider";
import { useOptionalCommandContext } from "./CommandBusProvider";
import { openStudentMessages } from "./StudentMessages";

type CommandSelection = AssistantCommand & { keepOpen?: boolean };
type Message =
  | { id: number; kind: "user"; text: string }
  | { id: number; kind: "assistant"; reply: AssistantReply };
type Thread = {
  owner: string;
  greeting?: string;
  messages: Message[];
  pending: boolean;
  askingModel?: boolean;
  reportId?: string;
};
const sharedNavigation: Partial<Record<string, CommandId>> = {
  "/portfolio": "nav.evidenceWorkbench",
  "/jobs": "nav.jobs",
  "/reports": "nav.mcpConsole",
};
const modalSelector = 'dialog[open], [role="dialog"][aria-modal="true"]';

function emptyThread(owner: string): Thread {
  return { owner, messages: [], pending: false };
}

function isComposingKey(event: {
  nativeEvent?: KeyboardEvent;
  isComposing?: boolean;
  keyCode: number;
}) {
  return (
    event.nativeEvent?.isComposing || event.isComposing ||
    event.keyCode === 229 || event.nativeEvent?.keyCode === 229
  );
}

function PaletteBusConnection({
  busRef,
  select,
  setShortcutsEnabled,
}: {
  busRef: RefObject<CommandBus | null>;
  select: (command: CommandSelection) => void;
  setShortcutsEnabled: (enabled: boolean) => void;
}) {
  const context = useOptionalCommandContext();
  const bus = context?.bus;
  const shortcuts = context?.shortcuts;

  useEffect(() => {
    if (!bus) return;
    const unregister = bus.register<CommandSelection>({
      id: "palette.select",
      label: "执行快捷跳转",
      readOnlyForWebMcp: false,
      async run(command) {
        select(command);
      },
    });
    busRef.current = bus;
    return () => {
      busRef.current = null;
      unregister();
    };
  }, [bus, busRef, select]);

  useEffect(() => {
    if (!shortcuts) return;
    const unsubscribe = shortcuts.subscribe(setShortcutsEnabled);
    setShortcutsEnabled(shortcuts.isShortcutsEnabled());
    return unsubscribe;
  }, [shortcuts, setShortcutsEnabled]);

  return null;
}

function isVisibleFocusTarget(
  element: HTMLElement | null,
): element is HTMLElement {
  if (
    !element ||
    element === document.body ||
    !element.isConnected ||
    element.getClientRects().length === 0 ||
    element.hasAttribute("disabled") ||
    element.closest("details:not([open]) > :not(summary), [inert]")
  ) {
    return false;
  }
  const style = window.getComputedStyle(element);
  return (
    style.visibility !== "hidden" &&
    style.visibility !== "collapse" &&
    style.display !== "none"
  );
}

function focusReturnTarget(opener: HTMLElement | null) {
  if (isVisibleFocusTarget(opener)) return opener;
  const trigger = document.querySelector<HTMLElement>(".quick-command-trigger");
  return isVisibleFocusTarget(trigger) ? trigger : null;
}

export default function QuickCommandPalette({ membership }: { membership?: AssistantMembership } = {}) {
  const { user, status, error } = useAuth();
  const role = error || (status && status !== "authenticated")
    ? undefined
    : user?.role;
  const guest = isAssistantGuest(role);
  const access = role === "enterprise" ? membership?.role : undefined;
  const owner = user && !guest ? `${role}:${user.id}:${membership?.id ?? ""}:${access ?? ""}` : "guest";
  const pathname = usePathname();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [question, setQuestion] = useState("");
  const [active, setActive] = useState(0);
  const [showCommands, setShowCommands] = useState(false);
  const [history, setHistory] = useState(() => emptyThread(owner));
  const [shortcutsEnabled, setShortcutsEnabled] = useState<boolean>();
  const [commandStatus, setCommandStatus] = useState("");
  const [approvedQuestion, setApprovedQuestion] = useState<Message | null>(null);
  const busRef = useRef<CommandBus | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const stream = useRef<HTMLDivElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const restoreFocus = useRef<HTMLElement | null>(null);
  const openRef = useRef(false);
  const replyInFlight = useRef<symbol | null>(null);
  const thread = history.owner === owner ? history : emptyThread(owner);
  const { title, greeting, prompts, placeholder } = assistantPage(
    pathname,
    role,
    access,
  );
  const commands = useMemo(
    () => assistantCommands(pathname, role, access),
    [pathname, role, access],
  );
  const filtered = showCommands ? matchingCommands(commands, query) : [];
  const selected = Math.min(active, Math.max(0, filtered.length - 1));
  const activeCommand = filtered[selected];
  const activeId = activeCommand
    ? `quick-command-${activeCommand.id}`
    : undefined;

  useEffect(() => {
    setApprovedQuestion(null);
    setHistory((previous) =>
      previous.owner === owner ? previous : emptyThread(owner),
    );
    setQuery("");
    setQuestion("");
    setActive(0);
    setCommandStatus("");
    return () => {
      replyInFlight.current = null;
    };
  }, [owner]);

  const close = useMemo(
    () =>
      (focus: "opener" | "trigger" | "none" = "opener") => {
        openRef.current = false;
        setOpen(false);
        setApprovedQuestion(null);
        setQuery("");
        if (focus === "none") return;
        requestAnimationFrame(() => {
          if (openRef.current) return;
          const target = focusReturnTarget(
            focus === "opener" ? restoreFocus.current : null,
          );
          if (!target) return;
          target.focus();
          if (document.activeElement !== target)
            focusReturnTarget(null)?.focus();
        });
      },
    [],
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const page = window;
    const openDialog = (withCommands: boolean) => {
      if (openRef.current) return;
      openRef.current = true;
      restoreFocus.current =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      if (withCommands) setShowCommands(true);
      setActive(0);
      setCommandStatus("");
      setOpen(true);
    };
    const key = (event: KeyboardEvent) => {
      if (event.repeat || isComposingKey(event) || event.defaultPrevented)
        return;
      const toggle =
        event.ctrlKey !== event.metaKey &&
        !event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === "k";
      const dismiss = event.key === "Escape" && openRef.current;
      if ((!toggle && !dismiss) || document.querySelector(modalSelector))
        return;
      event.preventDefault();
      if (openRef.current) close();
      else openDialog(true);
    };
    const trigger = () => openDialog(false);
    page.addEventListener("keydown", key);
    page.addEventListener("careerproof:open-quick-command", trigger);
    return () => {
      page.removeEventListener("keydown", key);
      page.removeEventListener("careerproof:open-quick-command", trigger);
    };
  }, [close]);

  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => input.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [open]);
  useEffect(() => {
    if (!open || showCommands || !thread.messages.length || !stream.current) return;
    stream.current.scrollTop = stream.current.scrollHeight;
  }, [open, showCommands, thread.messages, thread.pending]);
  useEffect(() => {
    if (!open || !activeId) return;
    const list = results.current;
    const option = document.getElementById(activeId);
    if (!list || !option) return;
    const viewport = list.getBoundingClientRect();
    const item = option.getBoundingClientRect();
    const top = viewport.top + list.clientTop;
    const bottom = top + list.clientHeight;
    if (item.top < top) list.scrollTop += item.top - top;
    else if (item.bottom > bottom) list.scrollTop += item.bottom - bottom;
  }, [activeId, open]);

  const select = useMemo(
    () => (command: CommandSelection) => {
      const hashIndex = command.href.indexOf("#");
      const samePath = command.href.split("#")[0] === pathname;
      if (command.id === "messages") {
        if (!command.keepOpen) close("none");
        openStudentMessages(
          focusReturnTarget(
            command.keepOpen
              ? (document.activeElement as HTMLElement)
              : restoreFocus.current,
          ),
        );
        return;
      }
      if (samePath && hashIndex >= 0 && (role !== "enterprise" || !window.location?.search)) {
        const hash = command.href.slice(hashIndex);
        if (!command.keepOpen) flushSync(() => close("none"));
        navigateEvidenceFragment(hash);
        const destination = document.getElementById(
          decodeURIComponent(hash.slice(1)),
        );
        if (destination) {
          destination.tabIndex = -1;
          destination.focus({ preventScroll: true });
        }
        return;
      }
      if (!command.keepOpen) close();
      router.push(command.href);
    },
    [close, pathname, role, router],
  );

  const choose = (command: AssistantCommand, keepOpen = false) => {
    const bus = busRef.current;
    const selection = { ...command, keepOpen };
    if (!bus) {
      select(selection);
      return;
    }
    const navigationId = sharedNavigation[command.href];
    if (navigationId && !keepOpen) close();
    const dispatch = navigationId
      ? bus.dispatch(navigationId)
      : bus.dispatch("palette.select", selection);
    setCommandStatus("");
    void dispatch.then(
      () => setCommandStatus(`已选择 ${command.label}`),
      () => setCommandStatus(`无法打开 ${command.label}`),
    );
  };

  const send = async (value: string) => {
    const text = value.trim();
    if (!text || replyInFlight.current) return;
    const request = Symbol();
    replyInFlight.current = request;
    const id = (thread.messages.at(-1)?.id ?? -1) + 1;
    setHistory({
      ...thread,
      greeting: thread.greeting ?? greeting,
      pending: true,
      messages: [...thread.messages.filter(m => m.kind !== "assistant" || !m.reply.askDeepSeek), { id, kind: "user", text }],
    });
    setQuestion("");
    input.current?.focus();
    let reply: AssistantReply;
    try {
      reply = await answerAssistant(text, {
        pathname,
        role,
        access,
        previousReportId: thread.reportId,
        lastPlan: () => api.lastValidCareerPlanId(),
        async latestReport(jobId) {
          const { items } = await api.listReports(1, 1, { scope: "product", view: "reports", jobId });
          const report = items[0];
          if (report && (report.candidateId !== user?.id || report.recordProvenance === "test_fixture" ||
            (jobId && report.jobId !== jobId))) throw new Error("请刷新后核对当前账号和岗位");
          return report;
        },
        searchSources: (question, id, materials) => searchReportSources(question, id, materials, api),
        async readReport(reportId) {
          const report = await api.getReport(reportId);
          return {
            materials: report.materials,
            ...evidenceWorkspace(report.items),
          };
        },
      });
    } catch (error) {
      reply = {
        text: `暂时读不到这份报告。${displayFixtureText(errorMessage(error))}。可以打开报告核对，或稍后再问一次。`,
      };
    }
    if (replyInFlight.current !== request) return;
    replyInFlight.current = null;
    setHistory((current) => ({
      ...current,
      pending: false,
      reportId: reply.reportId ?? current.reportId,
      messages: [...current.messages, { id: id + 1, kind: "assistant", reply }],
    }));
  };

  const askDeepSeek = async () => {
    const prompt = thread.messages.at(-2);
    const notice = thread.messages.at(-1);
    if (guest || replyInFlight.current || prompt?.kind !== "user" ||
        notice?.kind !== "assistant" || !notice.reply.askDeepSeek || approvedQuestion !== notice) return;
    setApprovedQuestion(null);
    const request = Symbol();
    replyInFlight.current = request;
    const messages = thread.messages.slice(0, -1);
    setHistory({ ...thread, messages, pending: true, askingModel: true });
    input.current?.focus();
    let reply: AssistantReply;
    try {
      const { answer } = await api.askProductAssistant(prompt.text, true);
      if (!answer?.trim()) throw new Error("模型未返回有效回答");
      reply = { text: answer.trim(), fromDeepSeek: true };
    } catch (error) {
      reply = { text: "这次没有收到 AI 回答。" + errorMessage(error) };
    }
    if (replyInFlight.current !== request) return;
    replyInFlight.current = null;
    setHistory({ ...thread, messages: [...messages, { ...notice, reply }], pending: false });
  };

  const submitInput = () => {
    if (showCommands) {
      if (activeCommand) choose(activeCommand);
      return;
    }
    void send(question);
  };
  const inputKeys = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (isComposingKey(event)) return;
    if (event.key === "Enter") {
      event.preventDefault();
      if (!event.repeat) submitInput();
    } else if (
      (event.key === "ArrowDown" || event.key === "ArrowUp") &&
      showCommands
    ) {
      event.preventDefault();
      setActive(
        Math.min(
          Math.max(0, filtered.length - 1),
          Math.max(0, selected + (event.key === "ArrowDown" ? 1 : -1)),
        ),
      );
    }
  };
  const dialogKeys = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" && !isComposingKey(event)) {
      event.preventDefault();
      close();
    }
  };
  const enterHint = showCommands
    ? activeCommand ? "↑↓ 选择 · Enter 跳转" : "没有可跳转的页面 · Enter 无操作"
    : guest ? "Enter 发送 · 站内解答" : "Enter 发送 · 询问 AI 前会先确认";
  const shortcutStatus =
    shortcutsEnabled === undefined
      ? ""
      : shortcutsEnabled
        ? "单字符快捷键已开启"
        : "单字符快捷键已关闭";

  return (
    <>
      <PaletteBusConnection
        busRef={busRef}
        select={select}
        setShortcutsEnabled={setShortcutsEnabled}
      />
      <button
        type="button"
        className="quick-command-trigger quick-command-bubble"
        onClick={() => {
          if (openRef.current) close("trigger");
          else
            window.dispatchEvent(new Event("careerproof:open-quick-command"));
        }}
        aria-label="弈，智能助手，Ctrl K"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? "quick-command-assistant" : undefined}
        aria-keyshortcuts="Control+K Meta+K"
      >
        <span className="quick-command-bubble-icon" aria-hidden="true">
          弈
        </span>
        <span className="quick-command-trigger-label">弈</span>
        <kbd>Ctrl K</kbd>
      </button>
      <div
        className="sr-only"
        role="status"
        aria-live="polite"
        aria-atomic="true"
      >
        {commandStatus || shortcutStatus}
      </div>
      {open && (
        <div
          id="quick-command-assistant"
          className="quick-command-dialog"
          role="dialog"
          aria-labelledby="quick-command-title"
          onKeyDown={dialogKeys}
        >
          <div className="quick-command-head">
            <span className="quick-command-bubble-icon" aria-hidden="true">
              弈
            </span>
            <h2 id="quick-command-title">{showCommands ? "找页面" : title}</h2>
            {!showCommands && thread.pending && (
              <span className="quick-command-thinking" aria-hidden="true">
                {thread.askingModel ? "AI 回答中" : "读取中"}
              </span>
            )}
            <button
              type="button"
              className="quick-command-close"
              onClick={() => close()}
              aria-label={showCommands ? "关闭快捷跳转" : "关闭弈"}
              title="关闭 (Esc)"
            >
              ×
            </button>
          </div>
          <div className="quick-command-content">
            <div
              className="quick-command-stream"
              ref={stream}
              role={showCommands ? undefined : "log"}
              aria-label={showCommands ? undefined : "助手对话"}
            >
              <p className="quick-command-message">
                {showCommands
                  ? guest
                    ? "访客可直接看公开页面。管理岗位需登录企业账号。搜索不会发送问题。"
                    : "输入页面名称或关键词，选中后按回车打开。搜索不会发送问题。"
                  : thread.greeting ?? greeting}
              </p>
              {!showCommands && thread.messages.map((message) =>
                message.kind === "user" ? (
                  <p
                    key={message.id}
                    className="quick-command-message quick-command-message-user"
                  >
                    {message.text}
                  </p>
                ) : (
                  <div key={message.id} className="quick-command-message">
                    {message.reply.fromDeepSeek && <strong>DeepSeek</strong>}
                    <p>{message.reply.text}</p>
                    {message.reply.askDeepSeek && message === thread.messages.at(-1) && !guest && (
                      <div className="quick-command-actions">
                        <ConsentField title="提问授权" checked={approvedQuestion === message}
                          onChange={checked => setApprovedQuestion(checked ? message : null)}>
                          <p>仅将上面这条问题发给 DeepSeek，不附带材料或聊天记录。会使用 AI 额度。</p>
                        </ConsentField>
                        <button type="button" className="quick-command-action" disabled={approvedQuestion !== message} onClick={askDeepSeek}>
                          发送给 DeepSeek
                        </button>
                      </div>
                    )}
                    {!!message.reply.actions?.length && (
                      <div className="quick-command-actions">
                        {message.reply.actions.map((command) => (
                          <a
                            key={command.id}
                            href={command.href}
                            className="quick-command-action"
                            onClick={(event) => {
                              if (
                                event.metaKey ||
                                event.ctrlKey ||
                                event.shiftKey ||
                                event.altKey
                              )
                                return;
                              event.preventDefault();
                              choose(command, !command.openSource);
                            }}
                          >
                            {command.actionLabel ?? command.label}
                            <span aria-hidden="true">›</span>
                          </a>
                        ))}
                      </div>
                    )}
                  </div>
                ),
              )}
              {!showCommands && thread.pending && (
                <div
                  className="quick-command-message quick-command-loading"
                  role="status"
                  aria-label={thread.askingModel ? "正在等待 DeepSeek 回答" : "正在读取报告"}
                >
                  <span aria-hidden="true">•••</span>
                </div>
              )}
            </div>
            {showCommands && (
              <div
                ref={results}
                id="quick-command-results"
                className="quick-command-results"
                role="listbox"
                aria-label="快捷跳转"
              >
                {filtered.length ? (
                  filtered.map((command, index) => (
                    <button
                      id={`quick-command-${command.id}`}
                      key={command.id}
                      role="option"
                      aria-selected={index === selected}
                      tabIndex={-1}
                      type="button"
                      className="quick-command-item"
                      onMouseEnter={() => setActive(index)}
                      onClick={() => choose(command)}
                    >
                      <strong>{command.label}</strong>
                      <span>{command.group}</span>
                    </button>
                  ))
                ) : (
                  <p className="quick-command-empty" role="status">
                    {assistantNoMatch(query, role, access)}
                  </p>
                )}
              </div>
            )}
          </div>
          <div className="quick-command-footer">
            {!showCommands && (
              <div className="quick-command-prompts">
                {prompts.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    className="quick-command-prompt"
                    disabled={thread.pending}
                    onClick={() => void send(prompt)}
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            )}
            <div className="quick-command-composer">
              <input
                ref={input}
                className="quick-command-input"
                value={showCommands ? query : question}
                onChange={(event) => {
                  const value = event.target.value;
                  if (!showCommands && !value.trimStart().startsWith("/")) {
                    setQuestion(value);
                    return;
                  }
                  setShowCommands(true);
                  setQuery(value);
                  setActive(0);
                }}
                onKeyDown={inputKeys}
                placeholder={showCommands ? "输入页面名称或关键词" : placeholder}
                aria-label={showCommands ? "找页面" : "问助手"}
                aria-describedby="quick-command-enter"
                autoComplete="off"
                role="combobox"
                aria-autocomplete={showCommands ? "list" : "none"}
                aria-expanded={showCommands}
                aria-controls={
                  showCommands ? "quick-command-results" : undefined
                }
                aria-activedescendant={activeId}
              />
              <button
                type="button"
                className="quick-command-send"
                onClick={submitInput}
                disabled={
                  showCommands
                    ? !activeCommand
                    : !question.trim() || thread.pending
                }
              >
                {showCommands ? "跳转" : "发送"}
              </button>
            </div>
            <div className="quick-command-hint">
              <span id="quick-command-enter" aria-live="polite">
                {enterHint}
              </span>
              <button
                type="button"
                className="quick-command-link"
                onClick={() => {
                  setShowCommands(!showCommands);
                  setActive(0);
                  input.current?.focus();
                }}
              >
                {showCommands ? "问助手" : "找页面"}
              </button>
              {shortcutsEnabled !== undefined && (
                <button
                  type="button"
                  className="quick-command-link"
                  aria-label="单字符快捷键"
                  aria-pressed={shortcutsEnabled}
                  aria-keyshortcuts="Control+Shift+/"
                  onClick={() => {
                    setCommandStatus("");
                    void busRef.current
                      ?.dispatch("shortcuts.toggle")
                      .catch(() => setCommandStatus("无法更改单字符快捷键"));
                  }}
                >
                  单字符快捷键{" "}
                  <span aria-hidden="true">
                    {shortcutsEnabled ? "已开启" : "已关闭"}
                  </span>{" "}
                  <kbd>Ctrl+Shift+/</kbd>
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
