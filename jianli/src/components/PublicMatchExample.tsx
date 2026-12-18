import Link from "next/link";
import { PUBLIC_LAB_DIMENSIONS } from "@/lib/public-evidence-lab";

export default function PublicMatchExample() {
  const source = PUBLIC_LAB_DIMENSIONS[0].hybrid;
  return <section className="match-example" aria-labelledby="match-example-title">
    <header><h3 id="match-example-title">看看一条要求是怎么核对的</h3><span>公开示例</span></header>
    <div className="match-example-sheet">
      <div><h4>岗位要求与简历说法</h4><dl><dt>岗位要求</dt><dd>用 Python 处理订单请求</dd><dt>简历里的说法</dt><dd>熟悉 Python 接口开发</dd></dl></div>
      <div><h4>项目里的依据</h4><p>订单接口</p><p className="match-source-meta">{source.filePath} · 第 {source.lines[0].line}–{source.lines.at(-1)?.line} 行</p>
        <pre className="match-example-code"><code>{source.lines.slice(0, 2).map(line => <span key={line.line}>{line.line}  {line.text}{"\n"}</span>)}</code></pre>
        <Link href="/demo/heatmap" className="action-link">查看完整对照 →</Link>
      </div>
      <footer><span className="match-verdict" data-verdict="supported">材料里有依据</span>项目里有处理订单的接口。仅凭这段代码，还不能判断线上运行情况。</footer>
    </div>
  </section>;
}
