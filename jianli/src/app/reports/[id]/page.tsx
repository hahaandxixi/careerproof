import AccessGate from "@/components/AccessGate";
import SkillPracticeReport from "@/components/SkillPracticeReport";
export default async function ReportPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <AccessGate roles={["student", "admin"]}><SkillPracticeReport id={id} /></AccessGate>;
}
