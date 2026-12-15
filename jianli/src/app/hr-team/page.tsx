import AccessGate from "@/components/AccessGate";
import HrTeamDesk from "@/components/HrTeamDesk";

export const metadata = { title: "HR 成员与邀请 · 职证" };

export default function HrTeamPage() {
  return <AccessGate roles={["enterprise"]}><HrTeamDesk /></AccessGate>;
}
