"use client";

import Link from "next/link";
import LoginLink from "./LoginLink";
import { useAuth } from "./AuthProvider";
import type { UserRole } from "@/lib/api/client";

export function ErrorNotice({ message, retry, retryLabel = "重新加载" }: { message: string; retry?: () => void; retryLabel?: string }) {
  return <div role="alert" className="rounded-xl bg-rose-50 p-4 text-sm text-rose-800">
    <p>{message}</p>{retry && <button className="btn-secondary mt-2" onClick={retry}>{retryLabel}</button>}
  </div>;
}

function loginHint(roles?: UserRole[]) {
  const enterprise = roles?.includes("enterprise");
  const applicant = roles?.includes("student");
  if (enterprise && !applicant) return "登录企业账号后可管理岗位，查看本企业获授权的投递。";
  if (applicant && !enterprise) return "登录后查看属于你的材料、任务和报告。";
  return "登录后可查看当前账号有权访问的内容。";
}

export default function AccessGate({ children, roles }: { children: React.ReactNode; roles?: UserRole[] }) {
  const { user, status, error, reload } = useAuth();
  if (status === "loading") return <p className="py-12 text-center text-slate-500">正在确认登录状态…</p>;
  if (status === "error") return <ErrorNotice message={`暂时无法确认会话：${error}`} retry={() => void reload()} />;
  if (!user) return <div className="panel text-center"><h1 className="text-xl font-semibold">请先登录</h1><p className="my-3 text-sm text-slate-500">{loginHint(roles)}</p><LoginLink className="btn">登录并继续</LoginLink></div>;
  if (roles && !roles.includes(user.role)) return <div className="panel text-center">当前账号没有使用此功能的权限。<Link href="/jobs" className="btn-secondary ml-2">返回岗位列表</Link></div>;
  return <div key={user.id}>{children}</div>;
}
