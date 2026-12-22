import { useId } from "react";
import type { MaterialVersion } from "@/lib/api/client";
import { materialFileSize, materialVersionTime } from "@/lib/material-upload";
import { displayOriginalFilename, hideOriginalResumeFilename } from "@/lib/demo-display-identity.js";

export function versionDetails(version: MaterialVersion, resume = false) {
  return [
    !resume || !hideOriginalResumeFilename(version.id) ? displayOriginalFilename(version.originalFilename) : null,
    materialVersionTime(version.createdAt),
    version.sizeBytes == null ? null : materialFileSize(version.sizeBytes),
    version.materialRole === "reference" ? "第三方参考，不计入个人评级" : null,
  ].filter(Boolean).join(" · ");
}

export function MaterialName({ name, versions, resume = false, detailLabel, search }: {
  name: string; versions: MaterialVersion[]; resume?: boolean; detailLabel?: string;
  search?: { matchIds: Set<string>; selectedIds: string[] };
}) {
  const id = useId();
  const close = <button type="button" popoverTarget={id} popoverTargetAction="hide">关闭</button>;
  return <>
    <button type="button" className="rec-name" popoverTarget={id}
      aria-label={`查看${detailLabel ?? name}的材料详情`}
      title={detailLabel ? undefined : versions.map(v => `v${v.versionNumber}　${versionDetails(v, resume)}`).join("\n")}>
      {detailLabel ? "详情" : name}
    </button>
    <div id={id} popover="auto" className="rec-pop rec-file" aria-label={detailLabel ?? name}
      onToggle={detailLabel ? event => {
        if (event.newState === "open") event.currentTarget.querySelector("button")?.focus({ preventScroll: true });
      } : undefined}>
      {search ? <>
        <div><strong>{name}</strong>{close}</div>
        {versions.map(v => {
          const matched = search.matchIds.has(v.id);
          const status = search.selectedIds.includes(v.id) ? "本次已选" : matched ? "该版未选" : "预览中，未选";
          return <p key={v.id} data-match={matched}>
            <b>v{v.versionNumber}{matched && "　匹配搜索"}</b>
            {" · "}{status}
            <br />{versionDetails(v, resume)}
          </p>;
        })}
      </> : <>
        <strong>{name}</strong>
        {versions.map(v => <p key={v.id}><b>第 {v.versionNumber} 版</b>　{versionDetails(v, resume)}</p>)}
        {close}
      </>}
    </div>
  </>;
}
