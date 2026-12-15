import { displayMaterialTitle, displayOriginalFilename } from "./demo-display-identity.js";

/** Resolve labels only against this report's frozen material list. */
export interface SourceMaterial {
  kind: string; id: string; title: string; versionNumber: number;
  /** Present on report snapshots; lets the reader flag a newer saved version. */
  contentHash?: string | null;
}
export function materialPathReadingText(text: string, materials: readonly SourceMaterial[]): string {
  return materials.filter(material => material.kind === "project").reduce(
    (value, material) => value.replaceAll(`${material.id}/`, ""), text,
  );
}

export interface SourceLocation {
  filePath: string; projectVersionId?: string | null;
}

export function sourceRelativePath(source: SourceLocation): string {
  const { filePath, projectVersionId: prefix } = source;
  const boundary = prefix && filePath[prefix.length];
  const relativePath = prefix && filePath.startsWith(prefix) && (boundary === "/" || boundary === "\\")
    ? filePath.slice(prefix.length + 1)
    : filePath;
  return displayOriginalFilename(relativePath);
}

/** Short identity for compact source labels and selectors. */
export function compactSourceLabel(source: SourceLocation, materials: readonly SourceMaterial[] = []) {
  const fileName = displayOriginalFilename(source.filePath.split(/[\\/]/).filter(Boolean).at(-1) || source.filePath);
  const material = materials.find(m => m.kind === "project" && m.id === source.projectVersionId);
  if (!material) return { fileName, material: "历史来源 · 版本未记录" };
  const peers = materials.filter(m => m.kind === "project" && m.title === material.title && m.versionNumber === material.versionNumber);
  const index = peers.findIndex(m => m.id === material.id);
  return { fileName, material: `${displayMaterialTitle(material.title, material.id) || "未命名项目"} · 第 ${material.versionNumber} 版${peers.length > 1 ? ` · 材料 ${index + 1}` : ""}` };
}

export function sourceLabel(source: SourceLocation, materials: readonly SourceMaterial[] = []): string {
  const material = materials.find(m => m.kind === "project" && m.id === source.projectVersionId);
  const relative = sourceRelativePath(source);
  return material ? `${compactSourceLabel(source, materials).material} · ${relative}` : relative;
}

/** Add fixed material identity only when the short file/line label collides. */
export function sourceLinkLabels(
  sources: readonly (SourceLocation & { lineStart: number; lineEnd: number })[],
  materials: readonly SourceMaterial[],
): string[] {
  const entries = sources.map(source => ({
    ...compactSourceLabel(source, materials),
    path: sourceRelativePath(source),
    range: `${source.lineStart}–${source.lineEnd}行`,
  }));
  return entries.map(({ fileName, material, path, range }) => {
    const peers = entries.filter(peer => peer.fileName === fileName && peer.range === range);
    if (peers.length === 1) return `${fileName} · ${range}`;
    const name = peers.filter(peer => peer.material === material).length > 1 ? path : fileName;
    return `${name} · ${material} · ${range}`;
  });
}

/** UI-only anchors for rule candidates never acquire a model citation ID. */
export function sourceLocationId(requirementId: string, source: { citationId?: string | null }, index: number): string {
  return source.citationId ? `citation-${source.citationId}` : `rule-source-${requirementId}-${index + 1}`;
}
