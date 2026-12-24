import Link from "next/link";

export default function LegacyMatchPage() {
  return <div className="panel text-center"><h1 className="text-xl font-semibold">匹配报告已迁移</h1><p className="my-4 text-sm text-slate-500">请到我的匹配报告中查看，或选择岗位和材料生成新报告。</p><Link className="btn" href="/reports">我的匹配报告</Link></div>;
}
