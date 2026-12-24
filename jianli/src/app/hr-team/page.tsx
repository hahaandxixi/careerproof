import AccessGate from "@/components/AccessGate";
import HrTeamDesk from "@/components/HrTeamDesk";

export const metadata = { title: "团队成员与分工 · 智能捷聘" };

export default function HrTeamPage() {
  return <AccessGate roles={["enterprise"]}><HrTeamDesk /></AccessGate>;
}
