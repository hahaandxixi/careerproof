"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import IdentityKeyReceipt from "@/components/IdentityKeyReceipt";
import { useAuth } from "@/components/AuthProvider";
import { api, ApiError, errorMessage } from "@/lib/api/client";
import { confirmJoin, invitationLink, joinTeam } from "@/lib/departments";
import { useInvitation } from "@/lib/use-invitation";

import { authEntry, checkedReturnPath, registrationDefaultRole, safeReturnPath } from "@/lib/auth-return";

export default function LoginPage() {
  const router = useRouter();
  const [returnTo, setReturnTo] = useState<string | null>(null);
  useEffect(() => { setReturnTo(safeReturnPath(new URLSearchParams(window.location.search).get("next"))); }, []);
  const [enterpriseMode, setEnterpriseMode] = useState<boolean | null>(null);
  const invitation = useInvitation();
  const enterpriseEntry = !!invitation || (enterpriseMode ?? registrationDefaultRole(returnTo) === "enterprise");
  const [identityKey, setIdentityKey] = useState("");
  const [rejoining, setRejoining] = useState(false);
  const [replacement, setReplacement] = useState<{ secret: string; title: string } | null>(null);
  const { login } = useAuth();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    setSubmitting(true);
    try {
      if (invitation && rejoining) {
        const payload = { email: email.trim(), password, code: invitation };
        if (!confirmJoin(await api.previewRejoin(payload))) {
          setSubmitting(false);
          return;
        }
        const joined = await api.rejoin(payload);
        setPassword("");
        setIdentityKey("");
        setReplacement({ secret: joined.identityKey, title: `${joined.name} · ${joined.departmentName || "HR"}` });
        setSubmitting(false);
        return;
      }
      const user = await login(email.trim(), password, enterpriseEntry ? identityKey.trim() : undefined);
      setIdentityKey("");
      setPassword("");
      if (invitation) {
        const joined = await joinTeam(invitation, user.id);
        if (joined?.identityKey) {
          setReplacement({ secret: joined.identityKey, title: `${joined.name} · ${joined.departmentName || "HR"}` });
          return;
        }
        window.location.replace("/");
        return;
      }
      const target = user.role === "enterprise" && ["/jobs/manage", "/hr-team"].includes(returnTo ?? "")
        ? "/" : await checkedReturnPath(returnTo, user.role, api);
      router.replace(target);
      router.refresh();
    } catch (reason) {
      if (rejoining && reason instanceof ApiError && reason.code === 4012) {
        setError("请核对原企业账号的邮箱和密码。");
      } else if (reason instanceof ApiError && reason.code === 4012) {
        setError(enterpriseEntry
          ? "登录未成功。请核对邮箱、密码和本人保存的身份密钥。找不到密钥时，请联系企业管理员核对成员身份。"
          : "登录未成功。请检查邮箱和密码。使用企业账号时，请先切换到「企业」。");
      } else {
        setError(errorMessage(reason));
      }
      setSubmitting(false);
    }
  }

  if (replacement) return <div className="centered-page">
    <IdentityKeyReceipt {...replacement} nextLabel="已保存，返回登录"
      onContinue={() => window.location.replace("/login?next=%2Fjobs%2Fmanage")} />
  </div>;
  if (invitation === "") return <div className="centered-page">
    <p role="alert">邀请链接不完整，请联系管理员重新邀请。</p>
  </div>;
  return (
    <div className="centered-page">
      <div className="page-card">
        <div className="page-card-header">
          <h1 className="page-title">{invitation ? rejoining ? "转岗后重新加入" : "登录企业账号" : "登录"}</h1>
        </div>
        <form onSubmit={onSubmit} className="centered-form">
          {!invitation && <fieldset className="flex border-b border-slate-200" disabled={submitting}>
            <legend className="sr-only">登录身份</legend>
            {["求职者", "企业"].map((label, i) => (
              <label key={label} className={`flex-1 cursor-pointer border-b-2 py-3 text-center focus-within:ring-2 focus-within:ring-brand-primary ${enterpriseEntry === !!i
                ? "border-brand-primary font-semibold text-brand-ink" : "border-transparent text-slate-600"}`}>
                <input type="radio" name="accountType" className="sr-only"
                  checked={enterpriseEntry === !!i} onChange={() => {
                    setEnterpriseMode(!!i);
                    setRejoining(false);
                    setIdentityKey("");
                    setError("");
                  }} />
                {label}
              </label>
            ))}
          </fieldset>}
          <label className="block">
            <span className="text-sm font-medium text-slate-700">账号（邮箱）</span>
            <input
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              className="field"
              placeholder="请输入邮箱账号"
            />
          </label>

          <label className="block">
            <span className="text-sm font-medium text-slate-700">密码</span>
            <input
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              className="field"
              placeholder="请输入密码"
            />
          </label>

          {enterpriseEntry && !rejoining && <label className="block">
            <span className="text-sm font-medium text-slate-700">个人身份密钥</span>
            <input type="password" className="field" value={identityKey} required maxLength={128}
              autoComplete="off" spellCheck={false} placeholder="输入个人身份密钥"
              onChange={event => setIdentityKey(event.target.value)} />
            <span className="mt-1 block text-sm leading-6 text-slate-600">企业账号注册时由系统生成。登录时请填写自己保存的密钥，遗失请联系企业管理员。</span>
          </label>}

          {error && (
            <div role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="btn w-full"
          >
            {invitation ? submitting ? "正在核对…" : "核对邀请" : submitting ? "登录中…" : "登录"}
          </button>
          {invitation && <button type="button" disabled={submitting}
            className="text-sm text-brand-primary underline underline-offset-4"
            onClick={() => { setIdentityKey(""); setError(""); setRejoining(value => !value); }}>
            {rejoining ? "返回企业登录" : "转岗后重新加入"}
          </button>}
        </form>

        <p className="mt-5 text-center text-sm text-slate-500">
          还没有账号？
          {invitation ? <a href={invitationLink(invitation, "/register")} className="ml-1 font-medium text-brand-primary">注册企业账号</a>
            : <Link href={authEntry("/register", enterpriseEntry ? "/jobs/manage" : returnTo)} className="ml-1 font-medium text-brand-primary hover:text-brand-ink">
              立即注册
            </Link>}
        </p>
      </div>
    </div>
  );
}


