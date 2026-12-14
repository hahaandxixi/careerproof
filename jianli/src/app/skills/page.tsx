import { Suspense } from "react";
import SkillPanorama from "@/components/SkillPanorama";
import WorkbenchTabs from "@/components/WorkbenchTabs";

export default function SkillsPage() {
  return <div className="skills-page">
    <WorkbenchTabs active="skills" />
    <Suspense fallback={null}><SkillPanorama /></Suspense>
  </div>;
}
