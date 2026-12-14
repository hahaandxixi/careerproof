import AccessGate from "@/components/AccessGate";
import GrowthHistory from "@/components/GrowthHistory";
import WorkbenchTabs from "@/components/WorkbenchTabs";

export default function GrowthListPage() {
  return <AccessGate roles={["student"]}>
    <WorkbenchTabs active="growth" />
    <GrowthHistory />
  </AccessGate>;
}
