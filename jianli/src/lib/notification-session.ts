import type { NotificationItem, NotificationPage } from "./api/domain";
import type { ApplicationView } from "./api/client";

const topics = ["面试安排", "核验与转交", "回复与结果", "投递动态", "已失效"] as const;

export function notificationTopic(item: NotificationItem, enterprise: boolean) {
  if (!item.accessible) return { index: 4, action: "" };
  const event = item.type.split(":")[0];
  if (event === "replied" || event === "final_result") return { index: 2, action: "查看反馈" };
  if (enterprise && event === "team_decision") return { index: 2, action: "核对结果" };
  if (enterprise && event === "team_feedback") return { index: 2, action: "查看反馈" };
  if (enterprise && event === "team_rate") return { index: 0, action: "填写评分" };
  if (enterprise && event === "team_queued") return { index: 0, action: "查看约面" };
  if (enterprise && event === "team_revoked") return { index: 1, action: "查看投递" };
  if (event === "team_completed") return { index: 2, action: "查看面试结果" };
  if (enterprise && event.startsWith("team_")) return { index: 0, action: "查看进度" };
  if (event === "scheduled" || event.startsWith("team_")) return { index: 0, action: "查看面试安排" };
  if (enterprise && ["submitted", "handoff", "revoked"].includes(event)) return { index: 1, action: "查看投递" };
  return { index: 3, action: "查看投递" };
}

// Keep pagination and the server's newest-first ordering inside each group.
// An old notification describes an event, not an outstanding confirmation.
export function notificationGroups(items: NotificationItem[], enterprise: boolean) {
  const groups = topics.map(label => ({ label, items: [] as NotificationItem[] }));
  for (const item of items) groups[notificationTopic(item, enterprise).index].items.push(item);
  return groups.filter(group => group.items.length > 0);
}

const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

// Only server-authorized internal destinations may be opened.
export function notificationHref(href: string) {
  return new RegExp(`^(?:/applications|/jobs/${uuid}/applications)#application-${uuid}$`).test(href)
    || href === "/"
    || new RegExp(`^/recruitment[?]applicationId=${uuid}&round=[1-9][0-9]*#score$`).test(href)
    || new RegExp(`^/jobs/${uuid}/applications[?]applicationId=${uuid}&round=[1-9][0-9]*#technical-score$`).test(href)
    || new RegExp(`^/recruitment[?]requestId=${uuid}(?:#schedule)?$`).test(href)
    || new RegExp(`^/recruitment[?]applicationId=${uuid}(?:#(?:schedule|score|feedback|archive))?$`).test(href)
    || new RegExp(`^/jobs/${uuid}/applications[?]applicationId=${uuid}#technical-(?:handoff|score|history)$`).test(href);
}

export async function openEnterpriseNotification(
  item: NotificationItem,
  api: {
    notificationTarget(id: string): Promise<{ href: string }>;
    readNotification(id: string): Promise<unknown>;
  },
  current: () => boolean,
) {
  if (!item.accessible || !current()) return;
  const { href } = await api.notificationTarget(item.id);
  if (!current()) return;
  if (!notificationHref(href) || href.startsWith("/applications#")) throw new Error("通知目的地无效，请刷新。");
  // A department submission without an owner grants access to the queue only.
  let destination = href;
  if (href === "/") {
    if (item.type !== "submitted" || !item.jobId || !new RegExp(`^${uuid}$`).test(item.jobId)) {
      throw new Error("通知目的地无效，请刷新。");
    }
    destination = `/jobs/${item.jobId}/applications#available`;
  }
  if (!item.readAt) await api.readNotification(item.id);
  return current() ? destination : undefined;
}

export function notificationsChanged() {
  if (typeof window !== "undefined") window.dispatchEvent(new Event("notifications-changed"));
}

export function revealApplicationAnchor() {
  const id = applicationAnchorId();
  if (id) document.getElementById(`application-${id}`)?.scrollIntoView({ block: "center" });
}

export function applicationAnchorId(hash = typeof location === "undefined" ? "" : location.hash) {
  return /^#application-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(hash)
    ? hash.slice("#application-".length) : null;
}

export const TRACKING_HREF = "/applications?tab=tracking";

export function isApplicationTracking(params: Pick<URLSearchParams, "has" | "get">, hash: string) {
  return params.get("tab") === "tracking" || ["q", "view", "page"].some(key => params.has(key))
    || Boolean(applicationAnchorId(hash)) || hash === "#workspace-recent-report" || hash === "#workspace-career-plan";
}
export function clearApplicationAnchor(id: string) {
  if (typeof location !== "undefined" && applicationAnchorId() === id) {
    history.replaceState(history.state, "", location.pathname + location.search);
  }
}
export async function includeApplicationTarget<T extends { id: string; jobId: string }>(
  items: T[], lookup: (id: string) => Promise<T>, id: string | null, jobId?: string,
  onUnavailable?: () => void,
) {
  if (!id || items.some(item => item.id === id)) return items;
  let target: T;
  try {
    target = await lookup(id);
  } catch (error) {
    if (typeof error !== "object" || error === null || !("status" in error) || error.status !== 404) throw error;
    onUnavailable?.();
    return items;
  }
  if (target.id !== id || (jobId && target.jobId !== jobId)) {
    onUnavailable?.();
    return items;
  }
  return [...items, target];
}

function studentTarget(href: string) {
  return href.startsWith("/applications#") && notificationHref(href)
    ? applicationAnchorId(href.slice("/applications".length)) : null;
}

type VisibleApplication = Pick<ApplicationView, "id" | "jobId" | "events" | "finalResult">;

export function showsNotice(item: VisibleApplication, notice: NotificationItem) {
  return item.jobId === notice.jobId && (notice.type === "final_result"
    ? Boolean(item.finalResult)
    : item.events.some(event => event.type === notice.type));
}

/** The same job may have several submissions. Only a notification's authorized
 * target identifies which one it belongs to. Find the newest unread event per
 * visible submission, without requesting any material or changing read state. */
export async function unreadApplications(
  items: VisibleApplication[],
  api: {
    notifications(page: number, unread: boolean, size: number): Promise<NotificationPage>;
    notificationTarget(id: string): Promise<{ href: string }>;
  },
  current: () => boolean,
) {
  const pending = new Map(items.map(item => [item.id, item]));
  const unread = new Map<string, NotificationItem>();
  for (let page = 1; pending.size && current(); page++) {
    const result = await api.notifications(page, true, 50);
    if (!current() || result.page !== page) break;
    for (const notice of result.items) {
      if (!notice.accessible || notice.readAt ||
        !items.some(item => pending.has(item.id) && showsNotice(item, notice))) continue;
      let href: string;
      try {
        ({ href } = await api.notificationTarget(notice.id));
      } catch (error) {
        if (error && typeof error === "object" && "status" in error && error.status === 404) continue;
        throw error;
      }
      if (!current()) return unread;
      const target = studentTarget(href);
      const item = target && pending.get(target);
      if (item && showsNotice(item, notice)) {
        unread.set(item.id, notice);
        pending.delete(item.id);
      }
    }
    if (!result.items.length || page * result.pageSize >= result.total) break;
  }
  return unread;
}

/** Read and open only the authorized application. Each await may outlive the drawer. */
export async function openStudentNotification<T extends { id: string }>(
  id: string,
  api: {
    notificationTarget(id: string): Promise<{ href: string }>;
    applicationDetail(id: string): Promise<T>;
    readNotification(id: string): Promise<unknown>;
  },
  current: () => boolean,
  onRead: () => void,
): Promise<T | undefined> {
  const { href } = await api.notificationTarget(id);
  if (!current()) return;
  const target = studentTarget(href);
  if (!target) throw new Error("通知目的地无效，请刷新。");
  const item = await api.applicationDetail(target);
  if (!current()) return;
  if (item.id !== target) throw new Error("通知对应的投递已不可访问，请刷新。");
  await api.readNotification(id);
  onRead();
  return current() ? item : undefined;
}
