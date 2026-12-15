"use client";

import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent, RefObject } from "react";
import styles from "./HrTeamPanel.module.css";

export type TeamData = {
  accountId: string;
  owned: {
    enterpriseId: string;
    name: string;
    members: {
      membershipId: string;
      displayName: string;
      userId: string;
    }[];
    pending: {
      invitationId: string;
      displayName: string;
      userId: string;
      expiresAt: string;
    }[];
  }[];
  invitations: {
    invitationId: string;
    enterpriseId: string;
    name: string;
    expiresAt: string;
  }[];
  joined: {
    enterpriseId: string;
    name: string;
  }[];
};

export type TeamAction =
  | { kind: "invite"; enterpriseId: string; userId: string }
  | {
      kind: "decision";
      invitationId: string;
      decision: "accept" | "decline" | "cancel";
    }
  | { kind: "deactivate"; enterpriseId: string; membershipId: string };

type HrTeamPanelProps = {
  team: TeamData;
  busy: boolean;
  onAction: (action: TeamAction) => Promise<boolean>;
};

type OwnedEnterprise = TeamData["owned"][number];
type PendingInvitation = OwnedEnterprise["pending"][number];
type Member = OwnedEnterprise["members"][number];
type ReceivedInvitation = TeamData["invitations"][number];

type PendingConfirmation =
  | {
      kind: "invite";
      enterpriseId: string;
      enterpriseName: string;
      userId: string;
    }
  | {
      kind: "accept";
      invitationId: string;
      enterpriseId: string;
      enterpriseName: string;
      expiresAt: string;
    }
  | {
      kind: "deactivate";
      enterpriseId: string;
      enterpriseName: string;
      membershipId: string;
      displayName: string;
      userId: string;
    };

type InviteConfirmation = Extract<PendingConfirmation, { kind: "invite" }>;
type AcceptConfirmation = Extract<PendingConfirmation, { kind: "accept" }>;
type DeactivateConfirmation = Extract<
  PendingConfirmation,
  { kind: "deactivate" }
>;

type Notice = {
  tone: "success" | "error";
  message: string;
};

type CopyState = "idle" | "copied" | "failed";

type PanelIds = {
  title: string;
  ownedTitle: string;
  receivedTitle: string;
  joinedTitle: string;
  panel: string;
  inviteInput: string;
  inviteHint: string;
  inviteError: string;
  confirmBox: string;
  confirmTitle: string;
  tabPrefix: string;
};

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ACTION_FAILED_MESSAGE =
  "请刷新成员，核对操作结果。";

function createPanelIds(idBase: string): PanelIds {
  return {
    title: `${idBase}-title`,
    ownedTitle: `${idBase}-owned-title`,
    receivedTitle: `${idBase}-received-title`,
    joinedTitle: `${idBase}-joined-title`,
    panel: `${idBase}-panel`,
    inviteInput: `${idBase}-invite-input`,
    inviteHint: `${idBase}-invite-hint`,
    inviteError: `${idBase}-invite-error`,
    confirmBox: `${idBase}-confirm`,
    confirmTitle: `${idBase}-confirm-title`,
    tabPrefix: `${idBase}-tab`,
  };
}

function formatTimestamp(value: string): string {
  if (!value) return "未提供";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(
    date.getDate(),
  )} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function isExpired(value: string): boolean {
  if (!value) return false;
  const time = new Date(value).getTime();
  return Number.isFinite(time) && time <= Date.now();
}

function displayNameOrFallback(name: string): string {
  const trimmed = typeof name === "string" ? name.trim() : "";
  return trimmed || "未命名成员";
}

function initialOf(name: string): string {
  return Array.from(displayNameOrFallback(name))[0] ?? "企";
}

function getAccountHint(copyState: CopyState): string {
  if (copyState === "copied") {
    return "已复制到剪贴板，可发给用人部门。";
  }
  if (copyState === "failed") {
    return "复制未成功，请手动选中编号复制。";
  }
  return "把编号发给用人部门，在本页接受邀请。";
}

function getNextTabIndex(
  key: string,
  currentIndex: number,
  tabCount: number,
): number | null {
  if (key === "ArrowRight" || key === "ArrowDown") {
    return (currentIndex + 1) % tabCount;
  }
  if (key === "ArrowLeft" || key === "ArrowUp") {
    return (currentIndex - 1 + tabCount) % tabCount;
  }
  if (key === "Home") return 0;
  if (key === "End") return tabCount - 1;
  return null;
}

function getInviteValidationError(normalized: string): string | null {
  if (!normalized) return "请输入对方的企业账号编号。";
  if (!UUID_PATTERN.test(normalized)) {
    return "编号格式不正确，请复制完整的 36 位企业账号编号。";
  }
  return null;
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the selection-based fallback below.
  }

  if (typeof document === "undefined") return false;

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "0";
  textarea.style.left = "-9999px";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);

  try {
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}

function useGuardedAction(
  busy: boolean,
  onAction: (action: TeamAction) => Promise<boolean>,
) {
  const [notice, setNotice] = useState<Notice | null>(null);
  const [locallyBusy, setLocallyBusy] = useState(false);
  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const networkLocked = busy || locallyBusy;

  const performAction = async (
    action: TeamAction,
    successMessage: string,
  ): Promise<boolean> => {
    if (inFlightRef.current || networkLocked) return false;
    inFlightRef.current = true;
    setLocallyBusy(true);
    setNotice(null);

    try {
      const ok = Boolean(await onAction(action));
      if (mountedRef.current) {
        setNotice(
          ok
            ? { tone: "success", message: successMessage }
            : { tone: "error", message: ACTION_FAILED_MESSAGE },
        );
      }
      return ok;
    } catch {
      if (mountedRef.current) {
        setNotice({ tone: "error", message: ACTION_FAILED_MESSAGE });
      }
      return false;
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) {
        setLocallyBusy(false);
      }
    }
  };

  return {
    notice,
    setNotice,
    locallyBusy,
    mountedRef,
    networkLocked,
    performAction,
  };
}

function useAccountCopy(
  accountId: string,
  mountedRef: RefObject<boolean>,
) {
  const [copyState, setCopyState] = useState<CopyState>("idle");
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previousAccountRef = useRef(accountId);

  useEffect(() => {
    if (previousAccountRef.current === accountId) return;
    previousAccountRef.current = accountId;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopyState("idle");
  }, [accountId]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const handleCopy = async () => {
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    const copied = await copyToClipboard(accountId);
    if (!mountedRef.current) return;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopyState(copied ? "copied" : "failed");
    copyTimerRef.current = setTimeout(
      () => {
        if (mountedRef.current) setCopyState("idle");
        copyTimerRef.current = null;
      },
      copied ? 2400 : 5000,
    );
  };

  return { copyState, handleCopy };
}

type HrTeamHeaderProps = {
  titleId: string;
  accountId: string;
  copyState: CopyState;
  networkLocked: boolean;
  onCopy: () => void;
};

function HrTeamHeader({
  titleId,
  accountId,
  copyState,
  networkLocked,
  onCopy,
}: HrTeamHeaderProps) {
  return (
    <header className={styles.masthead}>
      <div className={styles.mastheadCopy}>
        <p className={styles.eyebrow}>企业协作 · HR 成员</p>
        <h1 id={titleId} className={styles.title}>
          企业 HR 成员管理
        </h1>
        <p className={styles.lede}>
          企业负责人可邀请或停用 HR。收到邀请后，请先核对企业名称。
        </p>
      </div>

      <div
        className={styles.accountCard}
        role="group"
        aria-label="你的企业账号编号"
      >
        <div className={styles.accountHeader}>
          <span className={styles.accountLabel}>你的企业账号编号</span>
          <button
            type="button"
            className={styles.copyButton}
            onClick={onCopy}
            disabled={networkLocked}
          >
            复制账号编号
          </button>
        </div>
        <code className={styles.accountCode}>{accountId}</code>
        <p
          className={
            copyState === "failed"
              ? `${styles.accountHint} ${styles.copyFailed}`
              : styles.accountHint
          }
          role="status"
          aria-live="polite"
        >
          {getAccountHint(copyState)}
        </p>
      </div>
    </header>
  );
}

type PanelStatusProps = {
  networkLocked: boolean;
  busy: boolean;
  locallyBusy: boolean;
  notice: Notice | null;
  onDismissNotice: () => void;
};

function PanelStatus({
  networkLocked,
  busy,
  locallyBusy,
  notice,
  onDismissNotice,
}: PanelStatusProps) {
  return (
    <>
      {networkLocked ? (
        <div className={styles.busyBar} role="status" aria-live="polite">
          <span className={styles.busyDot} aria-hidden="true" />
          <span>
            {busy && !locallyBusy
              ? "正在同步成员信息…"
              : "正在提交，请稍候。"}
          </span>
        </div>
      ) : null}

      {notice ? (
        <div
          className={
            notice.tone === "error"
              ? `${styles.notice} ${styles.noticeError}`
              : `${styles.notice} ${styles.noticeSuccess}`
          }
          role="status"
          aria-live="polite"
        >
          <span>{notice.message}</span>
          <button
            type="button"
            className={styles.noticeDismiss}
            onClick={onDismissNotice}
            aria-label="关闭提示"
          >
            关闭
          </button>
        </div>
      ) : null}
    </>
  );
}

type EnterpriseTabsProps = {
  owned: TeamData["owned"];
  activeEnterpriseId: string | null;
  ids: PanelIds;
  networkLocked: boolean;
  switchLocked: boolean;
  onSelectEnterprise: (enterpriseId: string) => void;
  onTabKeyDown: (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => void;
};

function EnterpriseTabs({
  owned,
  activeEnterpriseId,
  ids,
  networkLocked,
  switchLocked,
  onSelectEnterprise,
  onTabKeyDown,
}: EnterpriseTabsProps) {
  return (
    <div
      className={styles.tabList}
      role="tablist"
      aria-label="选择要管理的企业"
    >
      {owned.map((enterprise, index) => {
        const isActive = enterprise.enterpriseId === activeEnterpriseId;
        return (
          <button
            key={enterprise.enterpriseId}
            id={`${ids.tabPrefix}-${index}`}
            type="button"
            role="tab"
            aria-selected={isActive}
            aria-controls={ids.panel}
            tabIndex={isActive ? 0 : -1}
            disabled={switchLocked}
            title={
              switchLocked &&
              !networkLocked &&
              owned.length > 1
                ? "请先完成或取消当前确认，再切换企业"
                : undefined
            }
            className={
              isActive
                ? `${styles.tab} ${styles.tabActive}`
                : styles.tab
            }
            onClick={() => onSelectEnterprise(enterprise.enterpriseId)}
            onKeyDown={(event) => onTabKeyDown(event, index)}
          >
            <span className={styles.tabName}>{enterprise.name}</span>
            <span className={styles.tabMeta}>
              {enterprise.members.length} 位成员 ·{" "}
              {enterprise.pending.length} 条待接受
            </span>
          </button>
        );
      })}
    </div>
  );
}

type InviteFormProps = {
  inviteInput: string;
  inviteError: string | null;
  inviteConfirmation: InviteConfirmation | null;
  confirmOpen: boolean;
  networkLocked: boolean;
  actionLocked: boolean;
  ids: PanelIds;
  confirmRef: RefObject<HTMLDivElement | null>;
  onInputChange: (value: string) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onCancelConfirmation: () => void;
  onConfirm: () => void;
};

function InviteForm({
  inviteInput,
  inviteError,
  inviteConfirmation,
  confirmOpen,
  networkLocked,
  actionLocked,
  ids,
  confirmRef,
  onInputChange,
  onSubmit,
  onCancelConfirmation,
  onConfirm,
}: InviteFormProps) {
  return (
    <form className={styles.inviteForm} onSubmit={onSubmit} noValidate>
      <div className={styles.inviteHeader}>
        <h3 className={styles.inviteTitle}>发送 HR 邀请</h3>
        <p className={styles.inviteDescription}>
          请输入对方提供的编号。邀请 7 天内有效，请自行通知对方登录确认。
        </p>
      </div>

      <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor={ids.inviteInput}>
          对方的企业账号编号
        </label>
        <div className={styles.inviteRow}>
          <input
            id={ids.inviteInput}
            className={
              inviteError
                ? `${styles.input} ${styles.inputInvalid}`
                : styles.input
            }
            type="text"
            inputMode="text"
            autoComplete="off"
            spellCheck={false}
            placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
            value={inviteInput}
            onChange={(event) => onInputChange(event.target.value)}
            readOnly={confirmOpen}
            disabled={networkLocked}
            aria-invalid={inviteError ? true : undefined}
            aria-describedby={
              inviteError ? ids.inviteError : ids.inviteHint
            }
          />
          <button
            type="submit"
            className={styles.primaryButton}
            disabled={actionLocked}
          >
            发送邀请
          </button>
        </div>
        {inviteError ? (
          <p
            id={ids.inviteError}
            className={styles.errorText}
            role="alert"
          >
            {inviteError}
          </p>
        ) : (
          <p id={ids.inviteHint} className={styles.hintText}>
            编号可从对方的「HR 成员与邀请」页面复制。
          </p>
        )}
      </div>

      {inviteConfirmation ? (
        <div
          ref={confirmRef}
          id={ids.confirmBox}
          tabIndex={-1}
          className={styles.confirmBox}
          role="group"
          aria-labelledby={ids.confirmTitle}
        >
          <p className={styles.confirmKicker}>发送前确认</p>
          <h4 id={ids.confirmTitle} className={styles.confirmTitle}>
            确认向以下账号发送 HR 邀请？
          </h4>
          <dl className={styles.confirmFacts}>
            <div className={styles.confirmFact}>
              <dt>企业</dt>
              <dd>{inviteConfirmation.enterpriseName}</dd>
            </div>
            <div className={styles.confirmFact}>
              <dt>对方账号编号</dt>
              <dd>
                <code>{inviteConfirmation.userId}</code>
              </dd>
            </div>
          </dl>
          <p className={styles.confirmImpact}>
            对方接受后可管理本企业岗位，并查看所有已转交给本企业 HR 的投递。
          </p>
          <div className={styles.confirmActions}>
            <button
              type="button"
              className={styles.secondaryButton}
              onClick={onCancelConfirmation}
              disabled={networkLocked}
            >
              返回修改
            </button>
            <button
              type="button"
              className={styles.primaryButton}
              onClick={onConfirm}
              disabled={networkLocked}
            >
              确认发送邀请
            </button>
          </div>
        </div>
      ) : null}
    </form>
  );
}

type MembersSubsectionProps = {
  enterprise: OwnedEnterprise;
  actionLocked: boolean;
  networkLocked: boolean;
  ids: PanelIds;
  deactivateConfirmation: DeactivateConfirmation | null;
  confirmRef: RefObject<HTMLDivElement | null>;
  onRequestDeactivate: (
    enterprise: OwnedEnterprise,
    member: Member,
  ) => void;
  onCancelConfirmation: () => void;
  onConfirmDeactivate: () => void;
};

function MembersSubsection({
  enterprise,
  actionLocked,
  networkLocked,
  ids,
  deactivateConfirmation,
  confirmRef,
  onRequestDeactivate,
  onCancelConfirmation,
  onConfirmDeactivate,
}: MembersSubsectionProps) {
  return (
    <div className={styles.subsection}>
      <div className={styles.subsectionHead}>
        <h3 className={styles.subsectionTitle}>已加入的 HR 成员</h3>
        <span className={styles.subsectionCount}>
          {enterprise.members.length} 人
        </span>
      </div>
      {enterprise.members.length === 0 ? (
        <p className={styles.emptyInline}>
          还没有已加入的 HR
          成员。发送邀请并由对方手动接受后，成员会显示在这里。
        </p>
      ) : (
        <ul className={styles.itemList}>
          {enterprise.members.map((member) => {
            const memberName = displayNameOrFallback(member.displayName);
            const isConfirmingDeactivate =
              deactivateConfirmation !== null &&
              deactivateConfirmation.membershipId ===
                member.membershipId &&
              deactivateConfirmation.enterpriseId ===
                enterprise.enterpriseId;
            return (
              <li key={member.membershipId} className={styles.memberRow}>
                <div className={styles.memberMain}>
                  <div className={styles.memberIdentity}>
                    <span className={styles.avatar} aria-hidden="true">
                      {initialOf(memberName)}
                    </span>
                    <div className={styles.identityText}>
                      <p className={styles.itemName}>{memberName}</p>
                      <p className={styles.idLine}>
                        <span>企业账号编号</span>
                        <code>{member.userId}</code>
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    className={`${styles.smallButton} ${styles.dangerButton}`}
                    onClick={() => onRequestDeactivate(enterprise, member)}
                    disabled={actionLocked}
                    aria-expanded={isConfirmingDeactivate}
                    aria-controls={
                      isConfirmingDeactivate ? ids.confirmBox : undefined
                    }
                  >
                    停用成员
                  </button>
                </div>

                {isConfirmingDeactivate && deactivateConfirmation ? (
                  <div
                    ref={confirmRef}
                    id={ids.confirmBox}
                    tabIndex={-1}
                    className={`${styles.confirmBox} ${styles.confirmDanger}`}
                    role="group"
                    aria-labelledby={ids.confirmTitle}
                  >
                    <p className={styles.confirmKicker}>停用前确认</p>
                    <h4
                      id={ids.confirmTitle}
                      className={styles.confirmTitle}
                    >
                      确认停用成员「
                      {deactivateConfirmation.displayName}
                      」？
                    </h4>
                    <dl className={styles.confirmFacts}>
                      <div className={styles.confirmFact}>
                        <dt>企业</dt>
                        <dd>{deactivateConfirmation.enterpriseName}</dd>
                      </div>
                      <div className={styles.confirmFact}>
                        <dt>成员</dt>
                        <dd>{deactivateConfirmation.displayName}</dd>
                      </div>
                      <div className={styles.confirmFact}>
                        <dt>企业账号编号</dt>
                        <dd>
                          <code>{deactivateConfirmation.userId}</code>
                        </dd>
                      </div>
                    </dl>
                    <p className={styles.confirmImpact}>
                      停用后，该成员将立即失去在「
                      {deactivateConfirmation.enterpriseName}
                      」的 HR
                      权限，无法再管理岗位或查看投递。如需恢复，请重新邀请。
                    </p>
                    <div className={styles.confirmActions}>
                      <button
                        type="button"
                        className={styles.secondaryButton}
                        onClick={onCancelConfirmation}
                        disabled={networkLocked}
                      >
                        取消停用
                      </button>
                      <button
                        type="button"
                        className={styles.dangerSolidButton}
                        onClick={onConfirmDeactivate}
                        disabled={networkLocked}
                      >
                        确认停用成员
                      </button>
                    </div>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

type PendingInvitationsSubsectionProps = {
  enterprise: OwnedEnterprise;
  actionLocked: boolean;
  onCancelInvitation: (
    enterprise: OwnedEnterprise,
    pending: PendingInvitation,
  ) => void;
};

function PendingInvitationsSubsection({
  enterprise,
  actionLocked,
  onCancelInvitation,
}: PendingInvitationsSubsectionProps) {
  return (
    <div className={styles.subsection}>
      <div className={styles.subsectionHead}>
        <h3 className={styles.subsectionTitle}>待接受的邀请</h3>
        <span className={styles.subsectionCount}>
          {enterprise.pending.length} 条
        </span>
      </div>
      {enterprise.pending.length === 0 ? (
        <p className={styles.emptyInline}>当前没有待接受的邀请。</p>
      ) : (
        <ul className={styles.itemList}>
          {enterprise.pending.map((pending) => {
            const expired = isExpired(pending.expiresAt);
            const pendingName = displayNameOrFallback(pending.displayName);
            return (
              <li
                key={pending.invitationId}
                className={styles.pendingRow}
              >
                <div className={styles.memberMain}>
                  <div className={styles.identityText}>
                    <p className={styles.itemName}>
                      <span>{pendingName}</span>
                      <span className={styles.pendingBadge}>待接受</span>
                      {expired ? (
                        <span className={styles.expiredBadge}>已过期</span>
                      ) : null}
                    </p>
                    <p className={styles.idLine}>
                      <span>企业账号编号</span>
                      <code>{pending.userId}</code>
                    </p>
                    <p className={styles.expiryLine}>
                      邀请有效期至{" "}
                      <time dateTime={pending.expiresAt}>
                        {formatTimestamp(pending.expiresAt)}
                      </time>
                    </p>
                  </div>
                  <button
                    type="button"
                    className={`${styles.smallButton} ${styles.secondaryButton}`}
                    onClick={() => onCancelInvitation(enterprise, pending)}
                    disabled={actionLocked}
                  >
                    取消邀请
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

type OwnedOrganizationsCardProps = {
  owned: TeamData["owned"];
  activeEnterprise: OwnedEnterprise | null;
  activeEnterpriseId: string | null;
  ids: PanelIds;
  networkLocked: boolean;
  actionLocked: boolean;
  switchLocked: boolean;
  confirmOpen: boolean;
  inviteInput: string;
  inviteError: string | null;
  inviteConfirmation: InviteConfirmation | null;
  deactivateConfirmation: DeactivateConfirmation | null;
  confirmRef: RefObject<HTMLDivElement | null>;
  onSelectEnterprise: (enterpriseId: string) => void;
  onTabKeyDown: (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => void;
  onInviteInputChange: (value: string) => void;
  onInviteSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onInviteConfirm: () => void;
  onCancelConfirmation: () => void;
  onCancelInvitation: (
    enterprise: OwnedEnterprise,
    pending: PendingInvitation,
  ) => void;
  onRequestDeactivate: (
    enterprise: OwnedEnterprise,
    member: Member,
  ) => void;
  onDeactivateConfirm: () => void;
};

function OwnedOrganizationsCard({
  owned,
  activeEnterprise,
  activeEnterpriseId,
  ids,
  networkLocked,
  actionLocked,
  switchLocked,
  confirmOpen,
  inviteInput,
  inviteError,
  inviteConfirmation,
  deactivateConfirmation,
  confirmRef,
  onSelectEnterprise,
  onTabKeyDown,
  onInviteInputChange,
  onInviteSubmit,
  onInviteConfirm,
  onCancelConfirmation,
  onCancelInvitation,
  onRequestDeactivate,
  onDeactivateConfirm,
}: OwnedOrganizationsCardProps) {
  const activeTabIndex = activeEnterprise
    ? owned.findIndex(
        (org) => org.enterpriseId === activeEnterprise.enterpriseId,
      )
    : -1;
  const activeTabId =
    activeTabIndex >= 0 ? `${ids.tabPrefix}-${activeTabIndex}` : undefined;

  return (
    <section className={styles.card} aria-labelledby={ids.ownedTitle}>
      <div className={styles.sectionHead}>
        <div>
          <p className={styles.kicker}>我管理的组织</p>
          <h2 id={ids.ownedTitle} className={styles.sectionTitle}>
            成员与邀请
          </h2>
        </div>
        <span className={styles.countPill}>{owned.length} 个组织</span>
      </div>

      {owned.length === 0 ? (
        <div className={styles.emptyState}>
          <p className={styles.emptyTitle}>你还没有管理中的企业</p>
          <p>仅企业负责人可以邀请或停用 HR。</p>
        </div>
      ) : (
        <>
          {owned.length > 1 && (
            <EnterpriseTabs
              owned={owned}
              activeEnterpriseId={activeEnterpriseId}
              ids={ids}
              networkLocked={networkLocked}
              switchLocked={switchLocked}
              onSelectEnterprise={onSelectEnterprise}
              onTabKeyDown={onTabKeyDown}
            />
          )}

          {activeEnterprise ? (
            <div
              id={ids.panel}
              role={owned.length > 1 ? "tabpanel" : undefined}
              aria-labelledby={owned.length > 1 ? activeTabId : undefined}
              className={styles.tabPanel}
            >
              <div className={styles.orgBanner}>
                <div className={styles.orgBannerText}>
                  <p className={styles.orgKicker}>当前企业</p>
                  <h3 className={styles.orgName}>{activeEnterprise.name}</h3>
                </div>
                <span className={styles.ownerBadge}>企业负责人</span>
              </div>

              <InviteForm
                inviteInput={inviteInput}
                inviteError={inviteError}
                inviteConfirmation={inviteConfirmation}
                confirmOpen={confirmOpen}
                networkLocked={networkLocked}
                actionLocked={actionLocked}
                ids={ids}
                confirmRef={confirmRef}
                onInputChange={onInviteInputChange}
                onSubmit={onInviteSubmit}
                onCancelConfirmation={onCancelConfirmation}
                onConfirm={onInviteConfirm}
              />

              <MembersSubsection
                enterprise={activeEnterprise}
                actionLocked={actionLocked}
                networkLocked={networkLocked}
                ids={ids}
                deactivateConfirmation={deactivateConfirmation}
                confirmRef={confirmRef}
                onRequestDeactivate={onRequestDeactivate}
                onCancelConfirmation={onCancelConfirmation}
                onConfirmDeactivate={onDeactivateConfirm}
              />

              <PendingInvitationsSubsection
                enterprise={activeEnterprise}
                actionLocked={actionLocked}
                onCancelInvitation={onCancelInvitation}
              />
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}

type ReceivedInvitationsCardProps = {
  invitations: TeamData["invitations"];
  acceptConfirmation: AcceptConfirmation | null;
  actionLocked: boolean;
  networkLocked: boolean;
  ids: PanelIds;
  confirmRef: RefObject<HTMLDivElement | null>;
  onRequestAccept: (invitation: ReceivedInvitation) => void;
  onDecline: (invitation: ReceivedInvitation) => void;
  onCancelConfirmation: () => void;
  onAcceptConfirm: () => void;
};

function ReceivedInvitationsCard({
  invitations,
  acceptConfirmation,
  actionLocked,
  networkLocked,
  ids,
  confirmRef,
  onRequestAccept,
  onDecline,
  onCancelConfirmation,
  onAcceptConfirm,
}: ReceivedInvitationsCardProps) {
  return (
    <section
      className={`${styles.card} ${styles.receivedCard}`}
      aria-labelledby={ids.receivedTitle}
    >
      <div className={styles.sectionHead}>
        <div>
          <p className={styles.kicker}>等待你确认</p>
          <h2 id={ids.receivedTitle} className={styles.sectionTitle}>
            收到的邀请
          </h2>
        </div>
        <span className={styles.countPill}>{invitations.length} 条</span>
      </div>

      {invitations.length === 0 ? (
        <div className={styles.emptyState}>
          <p className={styles.emptyTitle}>暂时没有待处理的邀请</p>
          <p>收到邀请后，可在此核对企业并确认是否加入。</p>
        </div>
      ) : (
        <ul className={styles.inviteList}>
          {invitations.map((invitation) => {
            const expired = isExpired(invitation.expiresAt);
            const isAccepting =
              acceptConfirmation?.invitationId === invitation.invitationId;
            return (
              <li
                key={invitation.invitationId}
                className={styles.invitationCard}
              >
                <div className={styles.invitationTop}>
                  <div>
                    <p className={styles.invitationKicker}>
                      邀请你以 HR 身份加入
                    </p>
                    <h3 className={styles.invitationName}>
                      {invitation.name}
                    </h3>
                  </div>
                  <span className={styles.badgeGroup}>
                    <span className={styles.pendingBadge}>待接受</span>
                    {expired ? (
                      <span className={styles.expiredBadge}>已过期</span>
                    ) : null}
                  </span>
                </div>
                <p className={styles.invitationMeta}>
                  邀请有效期至{" "}
                  <time dateTime={invitation.expiresAt}>
                    {formatTimestamp(invitation.expiresAt)}
                  </time>
                </p>
                <p className={styles.invitationImpact}>
                  仅在你确认后开通该企业的 HR 权限。
                </p>
                <div className={styles.invitationActions}>
                  <button
                    type="button"
                    className={styles.primaryButton}
                    onClick={() => onRequestAccept(invitation)}
                    disabled={actionLocked}
                    aria-expanded={isAccepting}
                    aria-controls={isAccepting ? ids.confirmBox : undefined}
                  >
                    接受邀请
                  </button>
                  <button
                    type="button"
                    className={styles.secondaryButton}
                    onClick={() => onDecline(invitation)}
                    disabled={actionLocked}
                  >
                    拒绝邀请
                  </button>
                </div>

                {isAccepting && acceptConfirmation ? (
                  <div
                    ref={confirmRef}
                    id={ids.confirmBox}
                    tabIndex={-1}
                    className={styles.confirmBox}
                    role="group"
                    aria-labelledby={ids.confirmTitle}
                  >
                    <p className={styles.confirmKicker}>接受前确认</p>
                    <h4 id={ids.confirmTitle} className={styles.confirmTitle}>
                      确认接受「
                      {acceptConfirmation.enterpriseName}
                      」的邀请？
                    </h4>
                    <dl className={styles.confirmFacts}>
                      <div className={styles.confirmFact}>
                        <dt>企业</dt>
                        <dd>{acceptConfirmation.enterpriseName}</dd>
                      </div>
                      <div className={styles.confirmFact}>
                        <dt>邀请有效期</dt>
                        <dd>
                          <time dateTime={acceptConfirmation.expiresAt}>
                            {formatTimestamp(
                              acceptConfirmation.expiresAt,
                            )}
                          </time>
                        </dd>
                      </div>
                    </dl>
                    <p className={styles.confirmImpact}>
                      接受后，你将加入该企业并成为企业 HR
                      成员，可管理该企业岗位，并查看已转交给该企业 HR 的投递。
                    </p>
                    <div className={styles.confirmActions}>
                      <button
                        type="button"
                        className={styles.secondaryButton}
                        onClick={onCancelConfirmation}
                        disabled={networkLocked}
                      >
                        暂不接受
                      </button>
                      <button
                        type="button"
                        className={styles.primaryButton}
                        onClick={onAcceptConfirm}
                        disabled={networkLocked}
                      >
                        确认接受邀请
                      </button>
                    </div>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

type JoinedEnterprisesCardProps = {
  joined: TeamData["joined"];
  titleId: string;
};

function JoinedEnterprisesCard({
  joined,
  titleId,
}: JoinedEnterprisesCardProps) {
  return (
    <section className={styles.card} aria-labelledby={titleId}>
      <div className={styles.sectionHead}>
        <div>
          <p className={styles.kicker}>成员身份</p>
          <h2 id={titleId} className={styles.sectionTitle}>
            已加入的企业
          </h2>
        </div>
        <span className={styles.countPill}>{joined.length} 家</span>
      </div>

      {joined.length === 0 ? (
        <p className={styles.emptyInline}>
          暂无已加入的企业。接受邀请后会显示在这里。
        </p>
      ) : (
        <ul className={styles.joinedList}>
          {joined.map((enterprise) => (
            <li
              key={enterprise.enterpriseId}
              className={styles.joinedRow}
            >
              <span className={styles.joinedMark} aria-hidden="true" />
              <div>
                <p className={styles.joinedName}>{enterprise.name}</p>
                <p className={styles.joinedMeta}>HR 成员 · 已加入</p>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export default function HrTeamPanel({
  team,
  busy,
  onAction,
}: HrTeamPanelProps) {
  const rawId = useId();
  const idBase = rawId.replace(/[^a-zA-Z0-9_-]/g, "") || "hr-team";
  const ids = createPanelIds(idBase);

  const {
    notice,
    setNotice,
    locallyBusy,
    mountedRef,
    networkLocked,
    performAction,
  } = useGuardedAction(busy, onAction);
  const { copyState, handleCopy } = useAccountCopy(team.accountId, mountedRef);

  const [selectedEnterpriseId, setSelectedEnterpriseId] = useState<
    string | null
  >(team.owned[0]?.enterpriseId ?? null);
  const [inviteInput, setInviteInput] = useState("");
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [pendingConfirmation, setPendingConfirmation] =
    useState<PendingConfirmation | null>(null);

  const confirmRef = useRef<HTMLDivElement | null>(null);
  const previousAccountRef = useRef(team.accountId);

  const activeEnterprise =
    team.owned.find((org) => org.enterpriseId === selectedEnterpriseId) ??
    team.owned[0] ??
    null;
  const activeEnterpriseId = activeEnterprise?.enterpriseId ?? null;

  const confirmOpen = pendingConfirmation !== null;
  const actionLocked = networkLocked || confirmOpen;
  const switchLocked = networkLocked || confirmOpen;

  const inviteConfirmation =
    pendingConfirmation?.kind === "invite" &&
    activeEnterprise &&
    pendingConfirmation.enterpriseId === activeEnterprise.enterpriseId
      ? pendingConfirmation
      : null;
  const acceptConfirmation =
    pendingConfirmation?.kind === "accept" ? pendingConfirmation : null;
  const deactivateConfirmation =
    pendingConfirmation?.kind === "deactivate" &&
    activeEnterprise &&
    pendingConfirmation.enterpriseId === activeEnterprise.enterpriseId
      ? pendingConfirmation
      : null;

  useEffect(() => {
    if (previousAccountRef.current === team.accountId) return;
    previousAccountRef.current = team.accountId;
    setSelectedEnterpriseId(team.owned[0]?.enterpriseId ?? null);
    setInviteInput("");
    setInviteError(null);
    setPendingConfirmation(null);
    setNotice(null);
  }, [team.accountId, team.owned, setNotice]);

  useEffect(() => {
    if (
      selectedEnterpriseId !== null &&
      team.owned.some((org) => org.enterpriseId === selectedEnterpriseId)
    ) {
      return;
    }
    const nextId = team.owned[0]?.enterpriseId ?? null;
    if (nextId !== selectedEnterpriseId) {
      setSelectedEnterpriseId(nextId);
      setPendingConfirmation(null);
      setInviteError(null);
      setInviteInput("");
    }
  }, [team.owned, selectedEnterpriseId]);

  useEffect(() => {
    setPendingConfirmation((current) => {
      if (!current) return current;
      if (current.kind === "accept") {
        return team.invitations.some(
          (invitation) => invitation.invitationId === current.invitationId,
        )
          ? current
          : null;
      }
      const enterprise = team.owned.find(
        (org) => org.enterpriseId === current.enterpriseId,
      );
      if (!enterprise) return null;
      if (current.kind === "deactivate") {
        return enterprise.members.some(
          (member) => member.membershipId === current.membershipId,
        )
          ? current
          : null;
      }
      return activeEnterpriseId === current.enterpriseId ? current : null;
    });
  }, [team, activeEnterpriseId]);

  useEffect(() => {
    if (!pendingConfirmation) return;
    const node = confirmRef.current;
    if (node) node.focus();
  }, [pendingConfirmation]);

  const handleDismissNotice = () => setNotice(null);

  const handleCancelConfirmation = () => setPendingConfirmation(null);

  const handleSelectEnterprise = (enterpriseId: string) => {
    if (switchLocked || enterpriseId === activeEnterpriseId) return;
    setSelectedEnterpriseId(enterpriseId);
    setInviteInput("");
    setInviteError(null);
    setPendingConfirmation(null);
    setNotice(null);
  };

  const handleTabKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    if (switchLocked || team.owned.length <= 1) return;

    const nextIndex = getNextTabIndex(
      event.key,
      index,
      team.owned.length,
    );
    if (nextIndex === null) return;

    event.preventDefault();
    const nextOrg = team.owned[nextIndex];
    if (!nextOrg) return;
    handleSelectEnterprise(nextOrg.enterpriseId);
    document.getElementById(`${ids.tabPrefix}-${nextIndex}`)?.focus();
  };

  const handleInviteInputChange = (value: string) => {
    setInviteInput(value);
    if (inviteError) setInviteError(null);
  };

  const handleInviteSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (actionLocked || !activeEnterprise) return;

    const normalized = inviteInput.trim();
    const validationError = getInviteValidationError(normalized);
    if (validationError) {
      setInviteError(validationError);
      setNotice(null);
      return;
    }

    setInviteError(null);
    setNotice(null);
    setInviteInput(normalized);
    setPendingConfirmation({
      kind: "invite",
      enterpriseId: activeEnterprise.enterpriseId,
      enterpriseName: activeEnterprise.name,
      userId: normalized,
    });
  };

  const handleInviteConfirm = async () => {
    if (
      networkLocked ||
      !activeEnterprise ||
      pendingConfirmation?.kind !== "invite" ||
      pendingConfirmation.enterpriseId !== activeEnterprise.enterpriseId
    ) {
      return;
    }

    const ok = await performAction(
      {
        kind: "invite",
        enterpriseId: pendingConfirmation.enterpriseId,
        userId: pendingConfirmation.userId,
      },
      "邀请已发送，等待对方登录后手动接受。",
    );

    if (ok && mountedRef.current) {
      setPendingConfirmation(null);
      setInviteInput("");
      setInviteError(null);
    }
  };

  const requestAccept = (invitation: ReceivedInvitation) => {
    if (actionLocked) return;
    setNotice(null);
    setPendingConfirmation({
      kind: "accept",
      invitationId: invitation.invitationId,
      enterpriseId: invitation.enterpriseId,
      enterpriseName: invitation.name,
      expiresAt: invitation.expiresAt,
    });
  };

  const handleAcceptConfirm = async () => {
    if (networkLocked || pendingConfirmation?.kind !== "accept") return;

    const target = team.invitations.find(
      (invitation) =>
        invitation.invitationId === pendingConfirmation.invitationId,
    );
    if (!target) {
      setPendingConfirmation(null);
      return;
    }

    const ok = await performAction(
      {
        kind: "decision",
        invitationId: pendingConfirmation.invitationId,
        decision: "accept",
      },
      `已接受「${pendingConfirmation.enterpriseName}」的邀请，现已成为该企业 HR 成员。`,
    );

    if (ok && mountedRef.current) setPendingConfirmation(null);
  };

  const handleDeclineInvitation = async (
    invitation: ReceivedInvitation,
  ) => {
    if (actionLocked) return;
    setNotice(null);
    await performAction(
      {
        kind: "decision",
        invitationId: invitation.invitationId,
        decision: "decline",
      },
      `已拒绝加入「${invitation.name}」。`,
    );
  };

  const handleCancelInvitation = async (
    enterprise: OwnedEnterprise,
    pending: PendingInvitation,
  ) => {
    if (actionLocked || activeEnterpriseId !== enterprise.enterpriseId) return;
    setNotice(null);
    await performAction(
      {
        kind: "decision",
        invitationId: pending.invitationId,
        decision: "cancel",
      },
      `已取消对 ${displayNameOrFallback(pending.displayName)} 的邀请。`,
    );
  };

  const requestDeactivate = (
    enterprise: OwnedEnterprise,
    member: Member,
  ) => {
    if (actionLocked) return;
    setNotice(null);
    setPendingConfirmation({
      kind: "deactivate",
      enterpriseId: enterprise.enterpriseId,
      enterpriseName: enterprise.name,
      membershipId: member.membershipId,
      displayName: displayNameOrFallback(member.displayName),
      userId: member.userId,
    });
  };

  const handleDeactivateConfirm = async () => {
    if (
      networkLocked ||
      !activeEnterprise ||
      pendingConfirmation?.kind !== "deactivate" ||
      pendingConfirmation.enterpriseId !== activeEnterprise.enterpriseId
    ) {
      return;
    }

    const memberExists = activeEnterprise.members.some(
      (member) => member.membershipId === pendingConfirmation.membershipId,
    );
    if (!memberExists) {
      setPendingConfirmation(null);
      return;
    }

    const ok = await performAction(
      {
        kind: "deactivate",
        enterpriseId: pendingConfirmation.enterpriseId,
        membershipId: pendingConfirmation.membershipId,
      },
      `已停用「${pendingConfirmation.enterpriseName}」的成员 ${pendingConfirmation.displayName}。`,
    );

    if (ok && mountedRef.current) setPendingConfirmation(null);
  };

  return (
    <section
      className={styles.panel}
      aria-labelledby={ids.title}
      aria-busy={networkLocked}
    >
      <HrTeamHeader
        titleId={ids.title}
        accountId={team.accountId}
        copyState={copyState}
        networkLocked={networkLocked}
        onCopy={handleCopy}
      />

      <div className={styles.body}>
        <div className={styles.policyBar} role="note">
          <span className={styles.policyLabel}>权限边界</span>
          <p>
            加入后可管理该企业的岗位。用人部门转交的投递对该企业所有在岗 HR 可见。
          </p>
        </div>

        <PanelStatus
          networkLocked={networkLocked}
          busy={busy}
          locallyBusy={locallyBusy}
          notice={notice}
          onDismissNotice={handleDismissNotice}
        />

        <div className={styles.layout} data-recipient={team.owned.length === 0}>
          <div className={styles.primaryColumn}>
            <OwnedOrganizationsCard
              owned={team.owned}
              activeEnterprise={activeEnterprise}
              activeEnterpriseId={activeEnterpriseId}
              ids={ids}
              networkLocked={networkLocked}
              actionLocked={actionLocked}
              switchLocked={switchLocked}
              confirmOpen={confirmOpen}
              inviteInput={inviteInput}
              inviteError={inviteError}
              inviteConfirmation={inviteConfirmation}
              deactivateConfirmation={deactivateConfirmation}
              confirmRef={confirmRef}
              onSelectEnterprise={handleSelectEnterprise}
              onTabKeyDown={handleTabKeyDown}
              onInviteInputChange={handleInviteInputChange}
              onInviteSubmit={handleInviteSubmit}
              onInviteConfirm={handleInviteConfirm}
              onCancelConfirmation={handleCancelConfirmation}
              onCancelInvitation={handleCancelInvitation}
              onRequestDeactivate={requestDeactivate}
              onDeactivateConfirm={handleDeactivateConfirm}
            />
          </div>

          <aside className={styles.sideColumn} aria-label="邀请与已加入企业">
            <ReceivedInvitationsCard
              invitations={team.invitations}
              acceptConfirmation={acceptConfirmation}
              actionLocked={actionLocked}
              networkLocked={networkLocked}
              ids={ids}
              confirmRef={confirmRef}
              onRequestAccept={requestAccept}
              onDecline={handleDeclineInvitation}
              onCancelConfirmation={handleCancelConfirmation}
              onAcceptConfirm={handleAcceptConfirm}
            />
            <JoinedEnterprisesCard
              joined={team.joined}
              titleId={ids.joinedTitle}
            />
          </aside>
        </div>

        <p className={styles.footerNote}>
          请勿把登录密码或验证码发送给邀请人。
        </p>
      </div>
    </section>
  );
}
