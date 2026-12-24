"use client";
import Link from "next/link";
import { Suspense, useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { api, errorMessage, type ApplicationView } from "@/lib/api/client";
import type { NotificationItem, NotificationPage } from "@/lib/api/domain";
import NotificationGroups from "./NotificationGroups";
import { notificationTopic, notificationsChanged, openEnterpriseNotification, openStudentNotification } from "@/lib/notification-session";
import AccessGate from "./AccessGate";
import { useAuth } from "./AuthProvider";
import ListPagination from "./ListPagination";
import StudentNoticeList from "./StudentNoticeList";
import { displayJobCompany, displayJobTitle } from "@/lib/demo-display-identity.js";

export function NotificationCard({ item, busy, onOpen, onRead }: {
  item: NotificationItem; busy: boolean; onOpen(id: string): void; onRead(id: string): void;
}) {
  return <li className="workspace-row space-y-2">
    <div className="flex flex-wrap items-baseline justify-between gap-3">
      <h3 className="flex min-w-0 items-center gap-2 font-semibold">
        {!item.readAt && <span role="img" aria-label="未读通知" className="size-[7px] shrink-0 rounded-full bg-[var(--status-failure)]" />}
        <span className="break-words">{item.title}</span>
      </h3>
      <time className="shrink-0 text-sm text-slate-600" dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" })}</time>
    </div>
    {item.accessible && item.jobTitle && <p className="break-words text-sm text-slate-600">{displayJobTitle(item.jobTitle, item.jobId)}{item.companyName && <> · {displayJobCompany(item.companyName, item.jobId)}</>}</p>}
    <div className="card-actions">{item.accessible ? <button type="button" className="btn-secondary" disabled={busy} onClick={() => onOpen(item.id)}>{notificationTopic(item, true).action}</button> : <p className="text-sm text-slate-600">{item.type.startsWith("team_rate:") ? "此轮评分提醒已失效。" : "当前投递不可访问，不能从旧通知查看报告或材料。"}</p>}{!item.readAt && <button type="button" className="btn-quiet" disabled={busy} onClick={() => onRead(item.id)}>标为已读</button>}</div>
  </li>;
}

export default function NotificationCenter() {
  const { user } = useAuth();
  return <AccessGate roles={["student", "enterprise"]}>
    {user?.role === "student" ? <StudentMessagesRedirect /> : <Suspense fallback={null}>
      <EnterpriseNotificationWorkspace key={user?.id} />
    </Suspense>}
  </AccessGate>;
}

type NotificationCriteria = { page: number; unread: boolean; pageSize: number };
const DEFAULT_CRITERIA: NotificationCriteria = { page: 1, unread: false, pageSize: 20 };

function readNotificationCriteria(search: Pick<URLSearchParams, "get">): NotificationCriteria {
  const page = Number(search.get("page"));
  return {
    unread: search.get("unread") === "1",
    pageSize: search.get("pageSize") === "50" ? 50 : DEFAULT_CRITERIA.pageSize,
    page: Number.isSafeInteger(page) && page > 0 ? page : DEFAULT_CRITERIA.page,
  };
}

function writeNotificationCriteria(next: NotificationCriteria, correctedFrom?: NotificationCriteria) {
  const url = new URL(window.location.href);
  if (correctedFrom) {
    // Back/forward can change the address before React cleans up the previous request.
    const current = readNotificationCriteria(url.searchParams);
    if (url.pathname !== "/notifications" || current.page !== correctedFrom.page ||
        current.unread !== correctedFrom.unread || current.pageSize !== correctedFrom.pageSize) return;
  } else {
    if (next.unread) url.searchParams.set("unread", "1");
    else url.searchParams.delete("unread");
    if (next.pageSize !== DEFAULT_CRITERIA.pageSize) url.searchParams.set("pageSize", String(next.pageSize));
    else url.searchParams.delete("pageSize");
  }
  if (next.page > 1) url.searchParams.set("page", String(next.page));
  else url.searchParams.delete("page");
  if (url.href === window.location.href) return;
  if (correctedFrom) window.history.replaceState(null, "", url);
  else window.history.pushState(null, "", url);
}

function EnterpriseNotificationWorkspace() {
  const criteria = readNotificationCriteria(useSearchParams());
  return <NotificationWorkspace criteria={criteria} onCriteriaChange={writeNotificationCriteria} />;
}

function StudentMessagesRedirect() {
  const router = useRouter();
  useEffect(() => { router.replace("/applications?messages=1"); }, [router]);
  return <p role="status">正在打开求职工作台消息…</p>;
}

export function NotificationWorkspace({ active = true, onApplication, canAct, onLeave, criteria, onCriteriaChange }: {
  active?: boolean;
  onApplication?: (application: ApplicationView) => void;
  canAct?: () => boolean;
  onLeave?: () => void;
  criteria?: NotificationCriteria;
  onCriteriaChange?: (next: NotificationCriteria, correctedFrom?: NotificationCriteria) => void;
} = {}) {
  const { user } = useAuth();
  const router = useRouter();
  // generation 只在 effect 体、act 与可见性处理里推进（清理不读取）；
  // alive 在清理中只做常量赋值：卸载后在途回执一律丢弃，依赖变化由
  // effect 重跑时的新票据使旧回执失效，行为与原先清理内推进计数器一致。
  const generation = useRef(0), locked = useRef<number | null>(null), alive = useRef(true);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [data, setData] = useState<NotificationPage | null>(null);
  const [localCriteria, setLocalCriteria] = useState(DEFAULT_CRITERIA);
  const { page, unread, pageSize } = criteria ?? localCriteria;
  const [revision, setRevision] = useState(0), [busy, setBusy] = useState(false), [error, setError] = useState("");
  useEffect(() => {
    if (!active) return;
    alive.current = true;
    const ticket = ++generation.current; setData(null); setError(""); setBusy(true);
    if (document.visibilityState !== "hidden") {
      void api.notifications(page, unread, pageSize).then(result => {
        if (!alive.current || ticket !== generation.current) return;
        if (result.page !== page) {
          const next = { page: result.page, unread, pageSize };
          if (onCriteriaChange) onCriteriaChange(next, { page, unread, pageSize });
          else setLocalCriteria(next);
        } else setData(result);
        if (!onApplication) notificationsChanged();
      })
        .catch(reason => { if (alive.current && ticket === generation.current) setError(errorMessage(reason)); })
        .finally(() => { if (alive.current && ticket === generation.current) setBusy(false); });
    }
    const visibility = () => {
      if (document.visibilityState === "hidden") { ++generation.current; setData(null); setError(""); setBusy(false); }
      else setRevision(value => value + 1);
    };
    document.addEventListener("visibilitychange", visibility);
    return () => { alive.current = false; locked.current = null; document.removeEventListener("visibilitychange", visibility); };
  }, [active, page, pageSize, unread, revision, onApplication, onCriteriaChange]);
  async function act(operation: () => Promise<unknown>, id?: string) {
    if (locked.current !== null) return;
    const ticket = ++generation.current;
    locked.current = ticket; setBusy(true); setError("");
    const current = () => alive.current && ticket === generation.current && (canAct?.() ?? true);
    const publishCount = () => { if (mounted.current) notificationsChanged(); };
    try {
      if (id && onApplication) {
        const item = await openStudentNotification(id, api, current, publishCount);
        if (item) {
          setRevision(value => value + 1);
          onApplication(item);
        }
      } else if (id) {
        const item = data?.items.find(row => row.id === id);
        if (!item) return;
        const href = await openEnterpriseNotification(item, api, current);
        if (!href) return;
        if (!item.readAt) notificationsChanged();
        router.push(href);
      } else {
        await operation();
        if (onApplication) publishCount();
        if (!current()) return;
        if (!onApplication) notificationsChanged();
        setRevision(value => value + 1);
      }
    } catch (reason) { if (current()) setError(errorMessage(reason)); }
    finally { if (locked.current === ticket) locked.current = null; if (current()) setBusy(false); }
  }
  function selectCriteria(next: NotificationCriteria) {
    if (busy) return;
    if (onCriteriaChange) onCriteriaChange(next);
    else setLocalCriteria(next);
  }
  if (onApplication) return <StudentNoticeList data={data} busy={busy} error={error} criteria={{ page, unread, pageSize }}
    select={selectCriteria} refresh={() => setRevision(value => value + 1)} readAll={() => void act(api.readAllNotifications)}
    open={id => void act(() => Promise.resolve(), id)} read={id => void act(() => api.readNotification(id))} onLeave={onLeave} />;
  return <div className="space-y-5"><h1 className="page-title">通知</h1>
    <div className="flex flex-wrap items-center gap-3">
      <button type="button" aria-pressed={!unread} aria-disabled={busy} className="selection-toggle aria-disabled:opacity-50" onClick={() => selectCriteria({ page: 1, unread: false, pageSize })}>全部</button>
      <button type="button" aria-pressed={unread} aria-disabled={busy} className="selection-toggle aria-disabled:opacity-50" onClick={() => selectCriteria({ page: 1, unread: true, pageSize })}>未读</button>
      <button className="btn-secondary" disabled={busy} onClick={() => setRevision(value => value + 1)}>刷新</button>
      <button className="btn-quiet" disabled={busy || !data?.unreadCount} onClick={() => void act(api.readAllNotifications)}>全部标为已读</button>
      <label className="flex items-center gap-2 text-sm">每页<select className="field w-auto" disabled={busy} value={pageSize} onChange={event => selectCriteria({ page: 1, unread, pageSize: Number(event.target.value) })}><option value={20}>20条</option><option value={50}>50条</option></select></label>
    </div>
    {busy && <p role="status">正在更新…</p>}{error && <p role="alert" className="panel text-rose-700">{error}</p>}
    {data && <>
      {!data.items.length && <div className="panel"><p className="reading-copy">{unread ? "暂无未读通知" : "暂无通知"}</p>{!unread && <Link className="btn-secondary mt-3" href={user?.role === "enterprise" ? "/jobs/mine" : "/reports"} onNavigate={onLeave}>{user?.role === "enterprise" ? "查看岗位" : "查看我的报告"}</Link>}</div>}
      {!!data.items.length && <NotificationGroups items={data.items} enterprise={user?.role === "enterprise"}>
        {item => <NotificationCard key={item.id} item={item} busy={busy}
          onOpen={id => void act(() => Promise.resolve(), id)} onRead={id => void act(() => api.readNotification(id))} />}
      </NotificationGroups>}
      <ListPagination label="通知分页" value={data} busy={busy} onPage={page => selectCriteria({ page, unread, pageSize })}/></>}
  </div>;
}
