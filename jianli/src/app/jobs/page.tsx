"use client";

import JobList from "@/components/JobList";
import WorkbenchTabs from "@/components/WorkbenchTabs";
import { discoveryRecommendationHref, readDiscoveryQuery } from "@/lib/job-discovery";
import { useSearchParams } from "next/navigation";
import { Suspense } from "react";

function JobTabs() {
  const query = readDiscoveryQuery(useSearchParams());
  return <WorkbenchTabs active="jobs" recommendationsHref={discoveryRecommendationHref(query)} />;
}

export default function JobsPage() {
  return <Suspense fallback={<p role="status" className="panel">正在读取岗位筛选…</p>}>
    <JobTabs />
    <JobList />
  </Suspense>;
}
