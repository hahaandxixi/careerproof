import AccessGate from "@/components/AccessGate";
import GrowthHistory from "@/components/GrowthHistory";
import ReportList from "@/components/ReportList";
import { Suspense } from "react";
export default async function ReportsPage({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  if ((await searchParams).tab === "supplements") {
    return <AccessGate roles={["student"]}><GrowthHistory /></AccessGate>;
  }
  return <AccessGate roles={["student", "admin"]}><Suspense><ReportList /></Suspense></AccessGate>;
}
