"use client";

import Link from "next/link";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import HeatmapDemo, { type DemoChoice } from "@/components/HeatmapDemo";
import PublicEvidenceLab, { type PublicLabChoice } from "@/components/PublicEvidenceLab";
import { takeHomeDemoEntry } from "@/components/PublicDemoEntryLink";

type Reading = {home?: boolean; lab?: PublicLabChoice; matrix?: DemoChoice; scrollY?: number; focus?: number};
const controls = "a[href], button, input, select, summary, [tabindex='0']";

export default function HeatmapDemoPage() {
  const panel = useRef<HTMLDivElement>(null);
  const reading = useRef<Reading>({});
  const [initial, setInitial] = useState<Reading | null>(null);
  const scheduled = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const save = useCallback(() => {
    clearTimeout(scheduled.current);
    if (!panel.current || location.pathname !== "/demo/heatmap") return;
    const elements = Array.from(panel.current.querySelectorAll(controls));
    const focus = elements.findIndex(el => el === document.activeElement);
    history.replaceState({...history.state, publicDemoReading: {...reading.current, scrollY: window.scrollY, focus}}, "");
  }, []);

  const schedule = useCallback(() => {
    clearTimeout(scheduled.current);
    scheduled.current = setTimeout(save, 160);
  }, [save]);

  useLayoutEffect(() => {
    const saved: Reading = window.history.state?.publicDemoReading ?? {};
    if (takeHomeDemoEntry()) {
      saved.home = true;
      history.replaceState({...history.state, publicDemoReading: saved}, "");
    }
    reading.current = {...saved};
    setInitial(saved);
    // Store this entry before a link changes it. Each new visit starts fresh.
    function leaving(event: MouseEvent) {
      if (event.target instanceof Element && event.target.closest("a[href]")) save();
    }
    document.addEventListener("click", leaving, true);
    window.addEventListener("pagehide", save);
    window.addEventListener("scrollend", schedule);
    return () => {
      clearTimeout(scheduled.current);
      document.removeEventListener("click", leaving, true);
      window.removeEventListener("pagehide", save);
      window.removeEventListener("scrollend", schedule);
    };
  }, [save, schedule]);

  useLayoutEffect(() => {
    if (initial?.scrollY === undefined) return;
    const frame = requestAnimationFrame(() => {
      const target = panel.current?.querySelectorAll<HTMLElement | SVGElement>(controls)[initial.focus ?? -1];
      target?.focus({preventScroll: true});
      window.scrollTo({top: initial.scrollY, behavior: "instant"});
    });
    return () => cancelAnimationFrame(frame);
  }, [initial]);

  return <div ref={panel} onFocusCapture={save} className="demo-heatmap-page">
    <header className="heatmap-page-header">
      {initial?.home && <Link href="/" className="action-link mr-4" onNavigate={event => {
        event.preventDefault();
        history.back();
      }}>← 返回首页</Link>}
      <Link href="/demo" className="btn-secondary btn-compact">去材料库</Link>
      <h1 className="page-title">候选人材料对照示例</h1>
    </header>
    <PublicEvidenceLab key={initial ? "lab-ready" : "lab"} initial={initial?.lab}
      onChange={lab => {reading.current.lab = lab; save();}} />
    <HeatmapDemo key={initial ? "matrix-ready" : "matrix"} initial={initial?.matrix}
      onChange={matrix => {reading.current.matrix = matrix; save();}} />
  </div>;
}
