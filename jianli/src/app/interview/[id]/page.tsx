import AccessGate from "@/components/AccessGate";
import InterviewPractice from "@/components/InterviewPractice";

export default async function InterviewPage({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ from?: string | string[] }>;
}) {
  const [{ id }, { from }] = await Promise.all([params, searchParams]);
  const origin = typeof from === "string" && from.startsWith("/skills?") && from.length <= 2048 ? from : undefined;
  return <AccessGate roles={["student", "admin"]}><InterviewPractice id={id} skillOrigin={origin} /></AccessGate>;
}
