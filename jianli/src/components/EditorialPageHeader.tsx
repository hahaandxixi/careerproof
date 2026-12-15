import type { ReactNode } from "react";
import styles from "./EditorialPageHeader.module.css";

/**
 * Shared editorial masthead for the public and job-seeker pages.
 *
 * The page keeps its own ivory paper canvas; this header only adds a
 * four-edge faded micro-grid, a small uppercase breadcrumb kicker and the
 * serif page title, so every surface opens with the same typographic gesture.
 */
export default function EditorialPageHeader({ kicker, title, subtitle, aside }: {
  kicker: string;
  title: string;
  subtitle?: ReactNode;
  aside?: ReactNode;
}) {
  return <header className={styles.masthead}>
    <span className={styles.grid} aria-hidden="true" />
    <div className={styles.copy}>
      <p className={styles.kicker}>{kicker}</p>
      <h1 className={styles.title}>{title}</h1>
      {subtitle ? <p className={styles.subtitle}>{subtitle}</p> : null}
    </div>
    {aside ? <div className={styles.aside}>{aside}</div> : null}
  </header>;
}
