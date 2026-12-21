"use client";

import Link from "next/link";
import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "./AuthProvider";
import EnterpriseWorkspace from "./EnterpriseWorkspace";

export default function HomeWorkspace({ children }: { children: React.ReactNode }) {
  const { user, status, reload } = useAuth();
  if (status === "loading") return <p role="status" className="panel text-slate-600">正在读取你的工作区…</p>;
  if (status === "error") return <div className="space-y-4"><div role="alert" className="surface-muted">暂时无法确认登录状态。<button className="btn-secondary btn-compact ml-2" onClick={() => void reload()}>重试连接</button></div>{children}</div>;
  if (user?.role === "admin") return <section className="panel space-y-4">
    <h1 className="page-title">管理员工作区</h1>
    <div className="flex flex-wrap gap-3">
      <Link className="btn" href="/admin/matching">求职转化</Link>
      <Link className="btn-secondary" href="/jobs">查看岗位</Link>
      <Link className="btn-secondary" href="/reports">查看报告</Link>
    </div>
  </section>;
  if (user?.role === "student") return <StudentHomeRedirect />;
  if (user) return <EnterpriseWorkspace key={user.id} user={user} />;
  return <>{children}</>;
}

function StudentHomeRedirect() {
  const router = useRouter();
  useEffect(() => { router.replace("/applications"); }, [router]);
  return <p role="status" className="text-slate-600">正在打开求职工作台…</p>;
}
