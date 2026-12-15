import type { ReactNode } from "react";
import type { ApplicationView } from "@/lib/api/client";
import VerificationPrintSheet, { verificationSnapshot } from "./VerificationPrintSheet";
import styles from "./VerificationPrintPreview.module.css";

/** The board owns the print button and revalidates access before printing. */
export default function VerificationPrintPreview({ application, children }: {
  application: ApplicationView;
  children: ReactNode;
}) {
  const report = verificationSnapshot(application);
  if (!report) return null;

  return (
    <section className={styles.preview} aria-label="核验摘要预览">
      <div className={styles.paper} tabIndex={0} role="region" aria-label="打印预览">
        <VerificationPrintSheet application={application} report={report} />
      </div>
      <aside className={styles.scope}>
        <h2>摘要</h2>
        <p>按投递时固定的版本导出。</p>
        <dl>
          <dt>导出内容</dt>
          <dd>逐项判断、已授权的材料名称与版本、引用文件和行号。</dd>
          <dt>仅限站内查看</dt>
          <dd>材料原文和代码片段。</dd>
        </dl>
        {children}
      </aside>
    </section>
  );
}
