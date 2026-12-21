import Link from "next/link";
import NotificationGroups from "./NotificationGroups";
import type { NotificationItem, NotificationPage } from "@/lib/api/domain";
import { displayJobCompany, displayJobTitle } from "@/lib/demo-display-identity.js";
import { pageBounds } from "@/lib/list-pagination.js";

type Criteria = { page: number; unread: boolean; pageSize: number };
const timeFormat = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

function NoticeRow({ item, busy, open, read }: {
  item: NotificationItem; busy: boolean; open: () => void; read: () => void;
}) {
  const company = item.accessible && item.companyName ? displayJobCompany(item.companyName, item.jobId) : "";
  const job = item.accessible && item.jobTitle ? displayJobTitle(item.jobTitle, item.jobId) : "";
  const actor = company || "企业";
  const revoked = item.type === "withdrawn";
  const namedEvent = item.accessible && (item.type === "replied" || item.type === "viewed");
  const title = revoked ? "投递授权已撤回" : !item.accessible ? "投递暂不可查看" : namedEvent
    ? actor + (item.type === "replied" ? "回复了你的投递" : "查看了你的投递") : item.title;
  const menu = "notice-actions-" + item.id;
  return <li className="student-notice" data-unread={!item.readAt || undefined}>
    <div className="student-notice-heading">
      {item.accessible ? <button type="button" className="student-notice-open" disabled={busy} onClick={open}>
        <span className="sr-only">{item.readAt ? "已读" : "未读"}，</span>{title}
        {job && <span className="sr-only">，{job}</span>}
      </button> : <span><span className="sr-only">{item.readAt ? "已读" : "未读"}，</span>{title}</span>}
      <time dateTime={item.createdAt} title={new Date(item.createdAt).toLocaleString("zh-CN")}>{timeFormat.format(new Date(item.createdAt))}</time>
    </div>
    {(job || (company && !namedEvent)) && <p className="student-notice-context">{job}{company && !namedEvent && <span>{job && " · "}{company}</span>}</p>}
    {revoked ? <p className="student-notice-note">材料已停止共享</p> : !item.accessible && <p className="student-notice-note">当前无法从这里打开投递</p>}
    {!item.readAt && <><button className="student-notice-more" type="button" aria-label={`${title}，更多操作`} popoverTarget={menu}>···</button>
      <div id={menu} popover="auto" className="student-notice-menu">
        <button type="button" disabled={busy} popoverTarget={menu} popoverTargetAction="hide" onClick={read}>标为已读</button>
      </div></>}
  </li>;
}

export default function StudentNoticeList({ data, busy, error, criteria, select, refresh, readAll, open, read, onLeave }: {
  data: NotificationPage | null; busy: boolean; error: string; criteria: Criteria;
  select(next: Criteria): void; refresh(): void; readAll(): void;
  open(id: string): void; read(id: string): void; onLeave?: () => void;
}) {
  const { unread, pageSize } = criteria;
  const bounds = data && pageBounds(data);
  const menu = "student-message-actions";
  return <div className="student-notice-workspace">
    <nav className="student-notice-tools" aria-label="消息筛选">
      <button type="button" aria-pressed={!unread} aria-disabled={busy} onClick={() => select({ page: 1, unread: false, pageSize })}>全部</button>
      <button type="button" aria-pressed={unread} aria-disabled={busy} onClick={() => select({ page: 1, unread: true, pageSize })}>未读{data && <small> {data.unreadCount}</small>}</button>
      <button className="student-notice-tools-more" type="button" aria-label="更多消息操作" popoverTarget={menu}>···</button>
      <div className="student-notice-menu" id={menu} popover="auto">
        <button type="button" disabled={busy} popoverTarget={menu} popoverTargetAction="hide" onClick={refresh}>刷新</button>
        <button type="button" disabled={busy || !data?.unreadCount} popoverTarget={menu} popoverTargetAction="hide" onClick={readAll}>全部标为已读</button>
      </div>
    </nav>
    <div className="student-notice-scroll" key={`${criteria.page}-${pageSize}-${unread}`}>
      {busy && <p className="student-notice-status" role="status">正在更新消息…</p>}
      {error && <p className="student-notice-status" role="alert">{error}</p>}
      {data && (data.items.length ? <NotificationGroups items={data.items}>
        {item => <NoticeRow key={item.id} item={item} busy={busy} open={() => open(item.id)} read={() => read(item.id)} />}
      </NotificationGroups> :
        <div className="student-notice-status"><p>{unread ? "没有未读消息" : "还没有消息"}</p>{!unread && <Link href="/reports" onNavigate={onLeave}>查看我的报告</Link>}</div>)}
    </div>
    {data && bounds && <footer className="student-notice-footer">
      {data.total > pageSize && <label>每页 <select aria-label="每页通知数" disabled={busy} value={pageSize} onChange={e => select({ page: 1, unread, pageSize: Number(e.target.value) })}><option value={20}>20 条</option><option value={50}>50 条</option></select></label>}
      {bounds.pages <= 1 ? (data.total > 20 ? <>
        <button type="button" aria-label={`共 ${data.total} 条，调整每页条数`} popoverTarget="student-message-size">共 {data.total} 条</button>
        <div className="student-notice-menu" id="student-message-size" popover="auto"><button type="button" disabled={busy}
          popoverTarget="student-message-size" popoverTargetAction="hide" onClick={() => select({ page: 1, unread, pageSize: 20 })}>每页 20 条</button></div>
      </> : <span>共 {data.total} 条</span>) : <nav aria-label="通知分页" className="student-notice-pager">
        <button type="button" disabled={busy || !bounds.previous} onClick={() => select({ page: data.page - 1, unread, pageSize })}>上一页</button>
        <span>第 {data.page} / {bounds.pages} 页</span>
        <button type="button" disabled={busy || !bounds.next} onClick={() => select({ page: data.page + 1, unread, pageSize })}>下一页</button>
      </nav>}
    </footer>}
  </div>;
}
