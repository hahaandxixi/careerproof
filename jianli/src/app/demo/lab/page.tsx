import Link from "next/link";
import HomeScenarioPreview from "@/components/HomeScenarioPreview";
import PublicEvidenceLab from "@/components/PublicEvidenceLab";
import { LAB_BENCHMARK_ANCHOR, PUBLIC_GUARD_DRILLS, PUBLIC_LAB_DIMENSIONS } from "@/lib/public-evidence-lab";
import styles from "../../Home.module.css";

const [hybridBenchmark, , latencyBenchmark, pdfBenchmark] = LAB_BENCHMARK_ANCHOR;
const deploymentDrill = PUBLIC_GUARD_DRILLS.find(drill => drill.reasonCode === "deployment_outcome");

export default function LabPage() {
  return <div className={styles.lab}>
    <nav aria-label="公开示例导航" className="flex flex-wrap items-center gap-x-4">
      <Link className="action-link" href="/demo">← 返回示例材料库</Link>
      <Link className="action-link" href="/demo/heatmap">查看完整报告示例 →</Link>
    </nav>
    <h1 className="page-title">底层技术实验台</h1>
    <p>这里用固定样例说明检索召回、引用守卫与人工核对边界，不读取你的材料。</p>
    <section aria-label="公开证据实验台">
      <PublicEvidenceLab />
    </section>
    <aside className="home-boundary">
      <details open>
        <summary>技术详情与分析边界</summary>
        <ul className="home-benchmark-strip" aria-label="检索基准与技术约束">
          <li>{hybridBenchmark.label} <strong>{hybridBenchmark.value}</strong></li>
          <li>{latencyBenchmark.label} <strong>{latencyBenchmark.value}</strong></li>
          <li>引用白名单守卫</li>
          <li>{pdfBenchmark.value}</li>
        </ul>
        <div className={`home-hero-preview ${styles.drill}`}>
          <HomeScenarioPreview dimensions={PUBLIC_LAB_DIMENSIONS} deploymentDrill={deploymentDrill} />
        </div>
        <p className={styles.boundaryNote}>本地规则负责检索边界、引用核对和评级上限。启用 AI 后，可以获得解释和补充材料建议。AI 不可用时仍能查看站内核对结果。材料只能说明项目里记录了什么，不能证明全部由本人完成。</p>
      </details>
    </aside>
  </div>;
}
