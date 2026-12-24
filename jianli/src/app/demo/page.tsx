import Link from "next/link";
import { Suspense } from "react";
import DemoCaseGallery from "@/components/DemoCaseGallery";
import StickyRail from "@/components/StickyRail";
import samples from "./samples.json";

export default function DemoPage() {
  return <div className="case-library-page">
    <header className="case-library-heading">
      <h1 className="page-title">示例材料库</h1>
      <div className="case-library-entry"><Link href="/portfolio" className="btn-secondary">进入我的材料</Link></div>
    </header>
    <div className="case-library-layout">
      <Suspense fallback={null}><DemoCaseGallery samples={samples} /></Suspense>
      <StickyRail>
        <section className="case-library-notes">
          <nav aria-label="企业示例" className="case-library-note">
            <h2>企业示例</h2>
            <p><Link href="/demo/enterprise-scenario" className="action-link">企业对照示例 →</Link></p>
          </nav>
          <div className="case-library-note"><h2>材料使用说明</h2><p>以下为练习样例，不代表真实求职经历。导入需登录求职者账号，已导入的同一版本会保留。代码不会执行，报告和投递由你发起。</p></div>
        </section>
      </StickyRail>
    </div>
  </div>;
}
