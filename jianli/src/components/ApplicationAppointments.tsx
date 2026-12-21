import type { ReactNode } from "react";
import { interviewName } from "@/lib/interview-rounds";
import type { ApplicationView } from "@/lib/api/client";

const appointmentTime = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "long", day: "numeric",
  weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

export type AppointmentView = NonNullable<ApplicationView["appointments"]>[number];

export default function ApplicationAppointments({ appointments, withdrawn, excludeRounds = [], children }: {
  appointments?: readonly AppointmentView[] | null;
  withdrawn: boolean;
  excludeRounds?: readonly number[];
  children?: ReactNode;
}) {
  const list = (appointments ?? []).filter(({ roundNumber }) => !excludeRounds.includes(roundNumber));
  if (!list.length && !children) return null;

  return <section aria-label="面试安排" className="min-w-0 text-sm">
    <header className="flex flex-wrap items-baseline justify-between gap-2">
      <h3 className="font-semibold text-brand-ink">面试安排</h3>
      <span className="text-xs text-brand-secondary">北京时间</span>
    </header>
    {children}
    {list.length > 0 && <ol role="list" className="mt-2 divide-y divide-brand-line">
      {list.map(({ roundNumber, startsAt, location, status }, index) => {
        const completed = status === "submitted";
        const cancelled = status === "cancelled" || (withdrawn && !completed);
        const active = !cancelled && (status === "pending" || status === "draft");
        const time = Date.parse(startsAt);
        return <li key={`${roundNumber}-${startsAt}-${index}`} className="space-y-1 py-2 last:pb-0">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <strong className="font-medium text-brand-ink">{interviewName(roundNumber)}</strong>
            <span className={cancelled ? "font-medium text-amber-800" : "font-medium text-brand-hover"}>
              {cancelled ? "已取消" : completed ? "已完成" : active ? "已安排" : "请刷新核对"}
            </span>
          </div>
          {!cancelled && Number.isFinite(time) ? <p className="text-brand-secondary">
            <time dateTime={startsAt}>{appointmentTime.format(time)}</time>
          </p> : active && <p className="text-amber-800">面试时间待确认</p>}
          {active && <p className="whitespace-pre-wrap break-words text-brand-ink">
            {location?.trim() || "面试地点待确认"}
          </p>}
        </li>;
      })}
    </ol>}
  </section>;
}
