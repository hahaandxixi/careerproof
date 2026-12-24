"use client";

import { useState } from "react";

export default function IdentityKeyReceipt({ secret, title, onContinue, nextLabel, busy }: {
  secret: string;
  title: string;
  onContinue: () => void;
  nextLabel: string;
  busy?: boolean;
}) {
  const [copied, setCopied] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(secret);
      setCopied("已复制，请妥善保存。");
    } catch {
      setCopied("请选择上面的密钥，按 Ctrl+C 复制。");
    }
  }

  return <section className="page-card" aria-labelledby="identity-title">
    <div className="page-card-header">
      <h1 className="page-title" id="identity-title">保存身份密钥</h1>
      <p className="mt-2 text-sm leading-6 text-slate-600">{title}</p>
    </div>
    <p className="mb-3 text-slate-700">密钥只显示一次，请存入密码管理器。以后登录企业账号时与密码一起使用，请勿转发。</p>
    <code className="block select-all break-all border-y border-slate-200 py-4 text-base">{secret}</code>
    <div className="mt-5 flex flex-wrap gap-3">
      <button type="button" className="btn-secondary" onClick={() => void copy()}>复制密钥</button>
      <button type="button" className="btn" disabled={busy} onClick={onContinue}>{nextLabel}</button>
    </div>
    <p role="status" className="mt-2 text-sm text-slate-600">{copied}</p>
  </section>;
}
