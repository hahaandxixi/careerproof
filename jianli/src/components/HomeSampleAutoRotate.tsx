"use client";

import { useEffect, useState } from "react";
import { HOME_SAMPLE_IDS, HOME_SAMPLE_ROTATE_MS, nextHomeSampleId } from "@/lib/home-sample-motion";

function sampleInputs() {
  return HOME_SAMPLE_IDS.map(id => document.getElementById(id)).filter((element): element is HTMLInputElement => element instanceof HTMLInputElement);
}

export default function HomeSampleAutoRotate() {
  const [reducedMotion, setReducedMotion] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [resetKey, setResetKey] = useState(0);

  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReducedMotion(media.matches);
    const onChange = (event: MediaQueryListEvent) => setReducedMotion(event.matches);
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    const fieldset = document.getElementById("sample-data")?.closest("fieldset");
    if (!fieldset) return;
    const reset = () => setResetKey(value => value + 1);
    fieldset.addEventListener("change", reset);
    return () => fieldset.removeEventListener("change", reset);
  }, []);

  useEffect(() => {
    const update = () => setHidden(document.hidden);
    update();
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);

  useEffect(() => {
    if (reducedMotion || hidden) return;
    const timer = window.setTimeout(() => {
      const inputs = sampleInputs();
      const current = inputs.find(input => input.checked);
      const next = document.getElementById(nextHomeSampleId(current?.id ?? HOME_SAMPLE_IDS[0]));
      if (next instanceof HTMLInputElement) {
        next.checked = true;
        next.dispatchEvent(new Event("change", { bubbles: true }));
      }
    }, HOME_SAMPLE_ROTATE_MS);
    return () => window.clearTimeout(timer);
  }, [reducedMotion, hidden, resetKey]);

  return null;
}
