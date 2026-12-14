import Link from "next/link";
import HomeWorkspace from "@/components/HomeWorkspace";
import { Suspense } from "react";
import HomeScenarioPreview from "@/components/HomeScenarioPreview";
import PublicDemoEntryLink from "@/components/PublicDemoEntryLink";
import EvidenceSnippet from "@/components/EvidenceSnippet";
import JobDiscovery from "@/components/JobDiscovery";
import { LAB_BENCHMARK_ANCHOR, PUBLIC_GUARD_DRILLS, PUBLIC_LAB_DIMENSIONS } from "@/lib/public-evidence-lab";
import { VERDICT_LABELS } from "@/lib/verdict-display.js";
import styles from "./Home.module.css";

const [hybridBenchmark, , latencyBenchmark, pdfBenchmark] = LAB_BENCHMARK_ANCHOR;
const deploymentDrill = PUBLIC_GUARD_DRILLS.find(drill => drill.reasonCode === "deployment_outcome");
const [exampleRequirement] = PUBLIC_LAB_DIMENSIONS;
const exampleSource = exampleRequirement.hybrid;
const exampleEvidence = {
  filePath: exampleSource.filePath,
  lineStart: exampleSource.lines[0].line,
  lineEnd: exampleSource.lines[exampleSource.lines.length - 1].line,
  snippet: exampleSource.lines.map(line => line.text).join("\n"),
};
const exampleFocusLines = exampleSource.lines.filter(line => line.highlight).map(line => line.line);

export default function HomePage() {
  return <HomeWorkspace><div className={styles.landing}>
    <section className={styles.hero} aria-labelledby="home-title">
      <div className={styles.intro}>
        <h1 id="home-title" className={styles.lead}><span>用作品说清</span><span>你会什么</span></h1>
        <p className={styles.lede}>先看看你想投的岗位需要什么，再看看自己做过的项目里，有哪些能拿来举例。</p>
        <nav aria-label="工作入口" className={styles.entries}>
          <div className={styles.entryGroup}>
            <Link href="/jobs" className={`btn ${styles.primary}`}>选个岗位 <span aria-hidden="true">→</span></Link>
            <Link href="/demo" className={styles.secondary}>打开示例材料库</Link>
          </div>
          <div role="group" aria-label="企业入口"><p className={styles.enterpriseEntry}><Link href="/jobs/manage">企业岗位管理</Link></p></div>
        </nav>
      </div>
      <section aria-labelledby="home-example-title" className={styles.paperStack}>
        <div className={styles.example}>
          <header className={styles.exampleHeader}>
            <h2 id="home-example-title">订单接口</h2><span>公开样例</span>
          </header>
          <p className={styles.requirement}><strong>岗位要求</strong>用 Python 处理订单请求</p>
          <span className={styles.verdict} data-verdict={exampleRequirement.verdict}>{VERDICT_LABELS[exampleRequirement.verdict]}</span>
          <figure className={styles.figure}>
            <figcaption>{exampleSource.filePath}</figcaption>
            <EvidenceSnippet evidence={exampleEvidence} focusLines={exampleFocusLines} showContextNote={false} theme="dark" />
          </figure>
          <PublicDemoEntryLink id="home-example-compare" className={styles.exampleLink}>查看完整对照 <span aria-hidden="true">→</span></PublicDemoEntryLink>
        </div>
      </section>
    </section>

    <Suspense fallback={<p role="status">正在读取岗位…</p>}><JobDiscovery compact preview /></Suspense>

    <aside className="home-boundary">
      <details>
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
        <p className={styles.boundaryNote}>AI 负责证据解释与逐项初评，本地规则负责检索边界、引用校验和评级上限；模型断链、限流、超时或输出未通过校验时会保留本地兜底报告。材料有证据支持不等于个人能力认证，未找到证据也不等于没有能力。</p>
      </details>
    </aside>
  </div></HomeWorkspace>;
}
