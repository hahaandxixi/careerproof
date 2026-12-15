"use client";

import { useEffect, useRef, type ReactNode } from "react";

export default function OverflowMenu({ label, name, className, popoverClassName, children }: {
  label: string;
  name: string;
  className: string;
  popoverClassName: string;
  children: ReactNode;
}) {
  const menu = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const disclosure = menu.current;
    if (!disclosure) return;
    const dismiss = (event: PointerEvent) => {
      if (disclosure.open && !event.composedPath().includes(disclosure)) disclosure.open = false;
    };
    const page = disclosure.ownerDocument;
    page.addEventListener("pointerdown", dismiss, { capture: true });
    return () => page.removeEventListener("pointerdown", dismiss, { capture: true });
  }, []);

  return <details ref={menu} className={className} name={name} onBlur={event => {
    const disclosure = event.currentTarget;
    if (disclosure.open && !disclosure.contains(event.relatedTarget)) disclosure.open = false;
  }} onKeyDown={event => {
    const disclosure = event.currentTarget;
    if (event.key !== "Escape" || !disclosure.open) return;
    event.preventDefault();
    disclosure.open = false;
    disclosure.querySelector("summary")?.focus();
  }}>
    <summary className="btn-ghost" aria-label={label}>···</summary>
    <div className={popoverClassName}>{children}</div>
  </details>;
}
