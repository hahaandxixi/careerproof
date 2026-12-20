import type { ReactNode } from "react";
import styles from "./EditorialPageHeader.module.css";

export default function EditorialPageHeader({ kicker, title, subtitle, aside }: {
  kicker: string;
  title: string;
  subtitle?: ReactNode;
  aside?: ReactNode;
}) {
  return <header className={styles.masthead}>
    <div className={styles.copy}>
      <p className={styles.kicker}>{kicker}</p>
      <h1 className={styles.title}>{title}</h1>
      {subtitle ? <p className={styles.subtitle}>{subtitle}</p> : null}
    </div>
    {aside ? <div className={styles.aside}>{aside}</div> : null}
  </header>;
}
