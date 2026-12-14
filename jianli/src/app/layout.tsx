import type { Metadata } from "next";
import { Suspense } from "react";
import Link from "next/link";
import { AuthProvider } from "@/components/AuthProvider";
import CommandBusProvider from "@/components/CommandBusProvider";
import StudentMessages from "@/components/StudentMessages";
import SiteHeader from "@/components/SiteHeader";
import "./globals.css";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/evidence-reader.css";
import "./styles/cvd-diff.css";
import "./styles/enterprise.css";
import "./styles/student-messages.css";

export const metadata: Metadata = {
  title: "可追溯人才匹配平台",
  description:
    "关联真实简历、项目版本与岗位要求，提供可追溯的材料证据和匹配报告",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="zh-CN">
      <body>
        <Link href="#main-content" replace prefetch={false} className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-2 focus:z-50 focus:rounded-lg focus:bg-white focus:p-3 focus:text-brand-hover">跳到主要内容</Link>
        <AuthProvider>
          <CommandBusProvider>
            <Suspense fallback={<div className="h-14" aria-hidden="true" />}><SiteHeader /></Suspense>
            <StudentMessages />
            <main id="main-content" tabIndex={-1} className="site-frame py-5 sm:py-8">{children}</main>
          </CommandBusProvider>
        </AuthProvider>
      </body>
    </html>
  );
}
