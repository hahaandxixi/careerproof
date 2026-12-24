import type { ReactNode } from "react";
import type { NotificationItem } from "@/lib/api/domain";
import { notificationGroups } from "@/lib/notification-session";

export default function NotificationGroups({ items, enterprise = false, children }: {
  items: NotificationItem[];
  enterprise?: boolean;
  children: (item: NotificationItem) => ReactNode;
}) {
  const list = (rows: NotificationItem[], label: string) =>
    <ul aria-label={label} className={enterprise ? "workspace-sheet workspace-list" : undefined}>
      {rows.map(children)}
    </ul>;
  return <div className="notice-groups" aria-label="本页消息分类">
    {notificationGroups(items, enterprise).map(group => {
      const unread = group.items.filter(item => !item.readAt).length;
      // Keep unread enterprise rows visible and in their original time order.
      const limit = enterprise ? Math.max(3, group.items.findLastIndex(item => !item.readAt) + 1) : 3;
      const rest = group.items.slice(limit);
      return <section key={group.label} aria-label={group.label}>
        <h2>{group.label}{!enterprise && <span>{group.items.length} 条{unread > 0 && ` · ${unread} 条未读`}</span>}</h2>
        {list(group.items.slice(0, limit), group.label)}
        {rest.length > 0 && <details>
          <summary className="action-link">其余 {rest.length} 条{group.label}</summary>
          {list(rest, "更多" + group.label)}
        </details>}
      </section>;
    })}
  </div>;
}
