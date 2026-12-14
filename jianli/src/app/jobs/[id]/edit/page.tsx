import AccessGate from "@/components/AccessGate";
import JobForm from "@/components/JobForm";
import { managedJobListHref } from "@/lib/managed-job-navigation";
export default async function EditJobPage({ params, searchParams }: {
  params: Promise<{ id: string }>; searchParams: Promise<{ manage?: string | string[] }>;
}) {
  const { id } = await params;
  const { manage } = await searchParams;
  const managementHref = managedJobListHref(typeof manage === "string" ? manage : "");
  return <AccessGate roles={["enterprise", "admin"]}><JobForm jobId={id} managementHref={managementHref} /></AccessGate>;
}
