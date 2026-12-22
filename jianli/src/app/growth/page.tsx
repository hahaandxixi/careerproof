import { redirect } from "next/navigation";

export default function GrowthListPage() {
  redirect("/reports?tab=supplements");
}
