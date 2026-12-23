"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, type ApplicationView } from "@/lib/api/client";
import type { NotificationItem } from "@/lib/api/domain";
import { notificationsChanged, showsNotice, unreadApplications } from "@/lib/notification-session";

export function ApplicationUnreadDot() {
  return <span className="mr-1.5 inline-block size-[7px] shrink-0 align-middle rounded-full bg-[var(--status-failure)]" role="img" aria-label="未读消息" />;
}

export function useApplicationUnread(items: ApplicationView[]) {
  const [unread, setUnread] = useState(new Map<string, NotificationItem>());
  const [readError, setReadError] = useState("");
  const latest = useRef<ReturnType<typeof unreadApplications> | null>(null);
  const reading = useRef(new Set<string>());

  useEffect(() => {
    let revision = 0;
    function refresh() {
      const ticket = ++revision;
      const current = () => ticket === revision && document.visibilityState !== "hidden";
      latest.current = unreadApplications(items, api, current).then(result => {
        if (current()) {
          setUnread(result);
          setReadError("");
        }
        return result;
      }, () => {
        if (current()) setReadError("未读消息暂时无法获取，请刷新。");
        return new Map<string, NotificationItem>();
      });
    }
    refresh();
    window.addEventListener("notifications-changed", refresh);
    return () => {
      ++revision;
      latest.current = null;
      window.removeEventListener("notifications-changed", refresh);
    };
  }, [items]);

  // Only an explicit row open after a successful detail load calls this.
  // The drawer already reads its own notice; default selection never does.
  const openUnread = useCallback(async (item: ApplicationView) => {
    const lookup = latest.current;
    if (!lookup) return;
    const notice = (await lookup).get(item.id);
    if (!notice || lookup !== latest.current || document.visibilityState === "hidden"
      || !showsNotice(item, notice) || reading.current.has(notice.id)) return;
    reading.current.add(notice.id);
    try {
      await api.readNotification(notice.id);
      notificationsChanged();
    } catch {
      if (latest.current === lookup) setReadError("消息未能标为已读，请重新打开投递。");
    } finally {
      reading.current.delete(notice.id);
    }
  }, []);
  return { hasUnread: (id: string) => unread.has(id), openUnread, readError };
}
