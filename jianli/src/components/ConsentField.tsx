"use client";

import type { ReactNode } from "react";

type Props = {
  title: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  describedBy?: string;
  children: ReactNode;
};

export default function ConsentField({ title, checked, onChange, disabled, describedBy, children }: Props) {
  return <div className="consent-field">
    <label>
      <input type="checkbox" autoComplete="off" aria-label={`同意《${title}》`}
        aria-describedby={describedBy} checked={checked} disabled={disabled}
        onChange={event => onChange(event.target.checked)} />
      同意
    </label>
    <button type="button" className="consent-open" aria-haspopup="dialog"
      onClick={event => event.currentTarget.parentElement?.querySelector("dialog")?.showModal()}>
      《{title}》
    </button>
    <dialog className="consent-letter" aria-label={title}
      onKeyDown={event => { if (event.key === "Escape") event.stopPropagation(); }}
      onClick={event => { if (event.target === event.currentTarget) event.currentTarget.close(); }}>
      <div className="consent-paper">
        <header>
          <h2>{title}</h2>
          <button type="button" aria-label="关闭授权书"
            onClick={event => event.currentTarget.closest("dialog")?.close()}>×</button>
        </header>
        <div className="consent-terms">{children}</div>
      </div>
    </dialog>
  </div>;
}
