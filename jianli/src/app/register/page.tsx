"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import IdentityKeyReceipt from "@/components/IdentityKeyReceipt";
import { invitationLink, joinTeam } from "@/lib/departments";
import { useInvitation } from "@/lib/use-invitation";
import { useAuth } from "@/components/AuthProvider";
import { api, errorMessage, type UserRole } from "@/lib/api/client";
import { authEntry, checkedReturnPath, registrationDefaultRole, safeReturnPath } from "@/lib/auth-return";

type PublicRole = Exclude<UserRole, "admin">;

function registrationHint(initialRole: PublicRole, role: PublicRole) {
  if (initialRole === "enterprise") {
    return role === "enterprise"
      ? "注册后系统会生成个人身份密钥，仅显示一次，请保存到密码管理器。"
      : "你选择了求职者账号，注册后将进入「我的材料」。管理岗位请选择企业账号。";
  }
  return role === "enterprise"
    ? "注册后系统会生成个人身份密钥，仅显示一次，请保存到密码管理器。"
    : "注册后返回刚才的页面。仅能查看自己有权访问的内容。";
}

export default function RegisterPage() {
  const router = useRouter();
  const [returnTo, setReturnTo] = useState<string | null>(null);
  useEffect(() => { setReturnTo(safeReturnPath(new URLSearchParams(window.location.search).get("next"))); }, []);
  const { register } = useAuth();
  const [displayName, setDisplayName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [selectedRole, setRole] = useState<PublicRole | null>(null);
  const invitation = useInvitation();
  const initialRole = registrationDefaultRole(returnTo);
  const role = invitation ? "enterprise" : selectedRole ?? initialRole;
  const [receipt, setReceipt] = useState<{ userId: string; key: string } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    if (password.length < 8) {
      setError("密码至少需要8个字符");
      return;
    }
    if (password !== confirmPassword) {
      setError("两次输入的密码不一致");
      return;
    }
    setSubmitting(true);
    try {
      const { user, identityKey } = await register({
        displayName: displayName.trim(),
        email: email.trim(),
        password,
        role,
      });
      if (identityKey) {
        setPassword("");
        setConfirmPassword("");
        setSubmitting(false);
        setReceipt({ userId: user.id, key: identityKey });
        return;
      }
      router.replace(await checkedReturnPath(returnTo, user.role, api));
      router.refresh();
    } catch (reason) {
      setError(errorMessage(reason));
      setSubmitting(false);
    }
  }

  async function acceptInvitation() {
    if (!receipt || submitting) return;
    setSubmitting(true);
    setError("");
    try {
      if (invitation) await joinTeam(invitation, receipt.userId);
      window.location.replace("/");
    } catch (reason) {
      setError(errorMessage(reason));
      setSubmitting(false);
    }
  }

  if (invitation === "") return <div className="centered-page">
    <p role="alert">邀请链接不完整，请联系管理员重新邀请。</p>
  </div>;
  if (receipt) return <div className="centered-page">
    <div>
      <IdentityKeyReceipt secret={receipt.key} title="加入或创建企业后，密钥会绑定你的第一个工作身份。"
        nextLabel={invitation ? "已保存，核对邀请" : "已保存，前往企业空间"} busy={submitting} onContinue={acceptInvitation} />
      {error && <p role="alert" className="mt-3 text-rose-700">{error} <Link className="underline" href="/">返回企业空间</Link></p>}
    </div>
  </div>;

  return (
    <div className="centered-page">
      <div className="page-card">
        <div className="page-card-header">
          <h1 className="page-title">{invitation ? "注册企业账号" : "注册"}</h1>
        </div>

        {(returnTo || role === "enterprise") && <p className="mb-4 rounded-lg bg-slate-50 p-3 text-sm text-slate-600" aria-live="polite">
          {registrationHint(initialRole, role)}
        </p>}
        <form onSubmit={onSubmit} className="centered-form">
          {!invitation && <fieldset>
            <legend className="text-sm font-medium text-slate-700">账号类型</legend>
            <div className="mt-2 grid grid-cols-2 gap-3">
              {[
                { value: "student" as const, title: "求职者", detail: "投递简历，作品选填" },
                { value: "enterprise" as const, title: "企业", detail: "加入或创建企业" },
              ].map((item) => (
                <label
                  key={item.value}
                  className={`cursor-pointer rounded-xl border p-3 transition focus-within:ring-2 focus-within:ring-brand-primary focus-within:ring-offset-2 ${
                    role === item.value
                      ? "border-brand-primary bg-brand-surface ring-2 ring-brand-halo"
                      : "border-slate-200 hover:border-slate-300"
                  }`}
                >
                  <input
                    type="radio"
                    name="role"
                    value={item.value}
                    checked={role === item.value}
                    onChange={() => setRole(item.value)}
                    className="sr-only"
                  />
                  <span className="block text-sm font-semibold text-slate-800">{item.title}</span>
                  <span className="mt-1 block text-xs text-slate-500">{item.detail}</span>
                </label>
              ))}
            </div>
          </fieldset>}

          <label className="block">
            <span className="text-sm font-medium text-slate-700">姓名或显示名称</span>
            <input
              required
              maxLength={100}
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
              className="field"
              placeholder={role === "student" ? "如：小李" : "如：校园招聘负责人"}
            />
          </label>

          <label className="block">
            <span className="text-sm font-medium text-slate-700">邮箱</span>
            <input
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              className="field"
              placeholder="name@example.com"
            />
          </label>

          <div className="grid gap-4 sm:grid-cols-2">
            <label className="block">
              <span className="text-sm font-medium text-slate-700">密码</span>
              <input
                type="password"
                autoComplete="new-password"
                required
                minLength={8}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                className="field"
                placeholder="至少8个字符"
              />
            </label>
            <label className="block">
              <span className="text-sm font-medium text-slate-700">确认密码</span>
              <input
                type="password"
                autoComplete="new-password"
                required
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
                className="field"
                placeholder="再次输入密码"
              />
            </label>
          </div>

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
            {submitting ? "注册中…" : "注册并登录"}
          </button>
        </form>

        <p className="mt-5 text-center text-sm text-slate-500">
          已有账号？
          {invitation ? <a href={invitationLink(invitation)} className="ml-1 font-medium text-brand-primary">返回登录</a>
            : <Link href={authEntry("/login", returnTo)} className="ml-1 font-medium text-brand-primary hover:text-brand-hover">
              返回登录
            </Link>}
        </p>
      </div>
    </div>
  );
}
