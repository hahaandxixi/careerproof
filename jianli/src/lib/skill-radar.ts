import type { ApplicationView } from "./api/client";
import type { ReportItem } from "./api/domain";
import { VERDICT_LABELS } from "./verdict-display.js";
export { REVIEW_VERDICT_LABELS as REVIEW_STATUS } from "./verdict-display.js";
import { resolveSupportScale, supportMeasure, type SupportScale } from "./support-index.js";

export type RadarDimension = ApplicationView["dimensions"][number];
export const RADAR_STATUS = VERDICT_LABELS;
/** Keep selection keyed by requirementId, even when skills or titles repeat. */
export function radarRequirementLabels(dimensions: readonly Pick<RadarDimension, "requirementId" | "title" | "skill">[]) {
  const primary = dimensions.map(dimension => dimension.skill?.trim() || dimension.title.trim());
  const counts = new Map<string, number>();
  for (const name of primary) counts.set(name.toLowerCase(), (counts.get(name.toLowerCase()) ?? 0) + 1);
  return new Map(dimensions.map((dimension, index) => {
    const name = primary[index];
    const duplicate = (counts.get(name.toLowerCase()) ?? 0) > 1;
    const number = `要求 ${index + 1}`;
    const title = dimension.title.trim() || name;
    const label = duplicate ? `${number} · ${title}` : name || number;
    const repeatedTitle = duplicate && dimensions.some((other, otherIndex) => otherIndex !== index && other.title.trim() === title);
    const chart = repeatedTitle ? radarAxisCaption("", `${index + 1}·${title || name}`) : radarAxisCaption(title, name || number);
    return [dimension.requirementId, { label, chart, fullTitle: duplicate ? label : title || number }] as const;
  }));
}

export function reportRequirementLabels(items: readonly Pick<ReportItem, "requirementId" | "requirementTitle" | "skill">[]) {
  return radarRequirementLabels(items.map(({ requirementId, requirementTitle, skill }) => ({ requirementId, title: requirementTitle, skill })));
}

/** One line holds six CJK glyphs or up to twelve narrow Latin glyphs. */
export function radarAxisCaption(requirementTitle: string, skill: string) {
  const width = (glyph: string) => /^[a-z0-9 .·+/#-]$/i.test(glyph) ? 1 : 2;
  const title = requirementTitle.trim().replace(/\s+/g, " ");
  if (title && Array.from(title).reduce((sum, glyph) => sum + width(glyph), 0) <= 12) return title;
  const compactSkill = skill.trim();
  const short = (compactSkill === "SQL" && title.includes("存储") ? "SQL 存储" : compactSkill || title).replace(/\s+/g, " ");
  let remaining = 12;
  let caption = "";
  for (const glyph of short) {
    remaining -= width(glyph);
    if (remaining < 0) break;
    caption += glyph;
  }
  return caption.trimEnd();
}

export function radarPosition(index: number, count: number, ratio: number) {
  const angle = index * 2 * Math.PI / count - Math.PI / 2;
  return { x: 200 + 108 * ratio * Math.cos(angle), y: 200 + 108 * ratio * Math.sin(angle) };
}
/** Place a centered label box along its axis ray using the rectangle's support
 * function so every corner stays at least `clearance` units from center (200, 200). */
export function radarLabelPosition(
  index: number,
  count: number,
  halfWidth = 60,
  halfHeight = 22,
  clearance = 132,
  centerX = 200,
  centerY = 200,
) {
  const angle = index * 2 * Math.PI / count - Math.PI / 2;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const distance = clearance + halfWidth * Math.abs(cos) + halfHeight * Math.abs(sin);
  return { x: centerX + distance * cos, y: centerY + distance * sin };
}
export function radarScore(d: RadarDimension, scale = resolveSupportScale([d])): number | null {
  return d.verdict !== "unsupported" && RADAR_STATUS[d.verdict] &&
    !supportMeasure(d, scale).issue && typeof d.score === "number" ? d.score : null;
}
export function radarPointKind(d: RadarDimension, scale?: SupportScale): "backed" | "claimed" | "none" {
  if (radarScore(d, scale) === null) return "none";
  if (["supported", "verified", "partial"].includes(d.verdict)) return "backed";
  return d.verdict === "claimed_only" ? "claimed" : "none";
}
export function radarSelection(dimensions: RadarDimension[], id: string, items: ReportItem[] = []) {
  const dimension = dimensions.find(d => d.requirementId === id) ?? dimensions[0];
  const item = dimension ? items.find(i => i.requirementId === dimension.requirementId) : undefined;
  return { dimension, item };
}
export function radarSegments(dimensions: RadarDimension[], scale = resolveSupportScale(dimensions)): [number, number][] {
  if (dimensions.length < 3) return [];
  return dimensions.flatMap((d, i) => {
    const next = (i + 1) % dimensions.length;
    return radarPointKind(d, scale) === "backed" && radarPointKind(dimensions[next], scale) === "backed" ? [[i, next] as [number, number]] : [];
  });
}
