import Link from "next/link";
import HomeWorkspace from "@/components/HomeWorkspace";
import { Suspense } from "react";
import PublicDemoEntryLink from "@/components/PublicDemoEntryLink";
import HomeSampleAutoRotate from "@/components/HomeSampleAutoRotate";
import EvidenceSnippet from "@/components/EvidenceSnippet";
import JobDiscovery from "@/components/JobDiscovery";
import { PUBLIC_LAB_DIMENSIONS } from "@/lib/public-evidence-lab";
import { VERDICT_LABELS } from "@/lib/verdict-display.js";
import styles from "./Home.module.css";
import { authEntry } from "@/lib/auth-return";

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
        <h1 id="home-title" className={styles.lead}><span>用做过的项目</span><span>找合适的工作</span></h1>
        <p className={styles.lede}>上传简历或项目，看看哪些岗位需要你会的技能。</p>
        <nav aria-label="工作入口" className={styles.entries}>
          <div className={styles.entryGroup}>
            <Link data-match-start="true" href={authEntry("/login", "/portfolio?match=1")} className={`btn ${styles.primary}`}>上传材料，查看匹配岗位 <span aria-hidden="true">→</span></Link>
            <Link href="/jobs" className={styles.secondary}>先看岗位</Link>
          </div>
          <p className={styles.enterpriseEntry}><Link href="/jobs/manage">企业岗位管理</Link></p>
        </nav>
      </div>
      <section aria-labelledby="home-example-title" className={styles.paperStack}>
        <div className={styles.example}>
          <header className={styles.exampleHeader}>
            <h2 id="home-example-title">从作品看岗位要求</h2><span>公开样例</span>
            <HomeSampleAutoRotate />
          </header>
          <fieldset className={styles.examples}>
            <legend className="sr-only">选择示例方向</legend>
            <input className="sr-only" id="sample-data" name="home-example" type="radio" defaultChecked />
            <label htmlFor="sample-data">数据分析</label>
            <input className="sr-only" id="sample-ops" name="home-example" type="radio" />
            <label htmlFor="sample-ops">用户运营</label>
            <input className="sr-only" id="sample-dev" name="home-example" type="radio" />
            <label htmlFor="sample-dev">开发</label>
            <div className={styles.story} data-story="data">
              <h3>活动漏斗分析</h3>
              <p className={styles.requirement}><strong>岗位要求</strong><span>清洗活动数据，比较点击率</span></p>
              <div className={styles.excerpt}>
                <p className={styles.excerptLabel}>作品里写了</p>
                <p className={styles.excerptText}>按活动编号去重，曝光量缺失时单独标记，不把缺失值当成零。</p>
              </div>
              <p className={styles.supplement}><strong>可以补充</strong><span>加一张点击率对比图，标出缺失的数据。</span></p>
              <Link href="/demo?group=data" className={styles.exampleLink}>查看数据分析材料 <span aria-hidden="true">→</span></Link>
            </div>
            <div className={styles.story} data-story="ops">
              <h3>七日读书活动方案</h3>
              <p className={styles.requirement}><strong>岗位要求</strong><span>策划用户活动，明确活动目标</span></p>
              <div className={styles.excerpt}>
                <p className={styles.excerptLabel}>作品里写了</p>
                <p className={styles.excerptText}>活动为期七天，目标是让报名者完成三次读书打卡，预算为 200 元。</p>
              </div>
              <p className={styles.supplement}><strong>可以补充</strong><span>如果活动已落地，附上打卡记录和完成情况。</span></p>
              <Link href="/demo?group=product" className={styles.exampleLink}>查看产品与运营材料 <span aria-hidden="true">→</span></Link>
            </div>
            <div className={styles.story} data-story="dev">
              <h3>订单接口</h3>
              <p className={styles.requirement}><strong>岗位要求</strong><span>用 Python 处理订单请求</span></p>
              <span className={styles.verdict} data-verdict={exampleRequirement.verdict}>{VERDICT_LABELS[exampleRequirement.verdict]}</span>
              <figure className={styles.figure}>
                <figcaption>{exampleSource.filePath}</figcaption>
                <EvidenceSnippet evidence={exampleEvidence} focusLines={exampleFocusLines} showContextNote={false} theme="light" />
              </figure>
              <PublicDemoEntryLink id="home-example-compare" className={styles.exampleLink}>查看完整对照 <span aria-hidden="true">→</span></PublicDemoEntryLink>
            </div>
          </fieldset>
        </div>
      </section>
    </section>

    <Suspense fallback={<p role="status">正在读取岗位…</p>}><JobDiscovery compact preview /></Suspense>

    <aside className="home-boundary">
      <Link className="action-link" href="/demo/lab">了解匹配过程和判断依据 →</Link>
    </aside>
  </div></HomeWorkspace>;
}
