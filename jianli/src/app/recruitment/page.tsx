import AccessGate from "@/components/AccessGate";
import RecruitmentDesk from "@/components/RecruitmentDesk";

export const metadata = { title: "招聘工作台 · 职证" };

export default function RecruitmentPage() {
  return (
    <AccessGate roles={["enterprise"]}>
      <RecruitmentDesk />
    </AccessGate>
  );
}
