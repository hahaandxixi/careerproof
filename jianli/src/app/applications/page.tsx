import { Suspense } from "react";
import ApplicantWorkbench from "@/components/ApplicantWorkbench";

export default function Page() {
  return <Suspense fallback={<p role="status">正在打开求职工作台…</p>}><ApplicantWorkbench /></Suspense>;
}
