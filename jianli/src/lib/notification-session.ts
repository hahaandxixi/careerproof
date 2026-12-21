import type { NotificationItem } from "./api/domain";

const topics = ["面试安排", "核验与转交", "回复与结果", "投递动态", "已失效"] as const;

export function notificationTopic(item: NotificationItem, enterprise: boolean) {
  if (!item.accessible) return { index: 4, action: "" };
  const event = item.type.split(":")[0];
  if (event === "replied" || event === "final_result") return { index: 2, action: "查看反馈" };
  if (event === "team_completed") return { index: 2, action: "查看面试结果" };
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

// Only server-authorized internal destinations may be opened.
export function notificationHref(href: string) {
  const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
  return new RegExp(`^(?:/applications|/jobs/${uuid}/applications)#application-${uuid}$`).test(href)
    || href === "/"
    || new RegExp(`^/recruitment[?]requestId=${uuid}(?:#schedule)?$`).test(href)
    || new RegExp(`^/recruitment[?]applicationId=${uuid}(?:#(?:schedule|score|feedback|archive))?$`).test(href)
    || new RegExp(`^/jobs/${uuid}/applications[?]applicationId=${uuid}#technical-(?:handoff|score|history)$`).test(href);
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
  const target = href.startsWith("/applications#") && notificationHref(href)
    ? applicationAnchorId(href.slice("/applications".length)) : null;
  if (!target) throw new Error("通知目的地无效，请刷新。");
  const item = await api.applicationDetail(target);
  if (!current()) return;
  if (item.id !== target) throw new Error("通知对应的投递已不可访问，请刷新。");
  await api.readNotification(id);
  onRead();
  return current() ? item : undefined;
}
