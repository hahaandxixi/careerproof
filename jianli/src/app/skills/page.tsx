import { Suspense } from "react";
import SkillPanorama from "@/components/SkillPanorama";

export default function SkillsPage() {
  return <div className="skills-page"><Suspense fallback={null}><SkillPanorama /></Suspense></div>;
}
