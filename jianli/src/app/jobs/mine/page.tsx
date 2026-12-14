import AccessGate from "@/components/AccessGate";
import JobList from "@/components/JobList";
export default async function MyJobsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(await searchParams)) {
    if (typeof value === "string") search.set(key, value);
  }
  return <AccessGate roles={["enterprise", "admin"]}><JobList key={search.toString()} mine initialQuery={search.toString()} /></AccessGate>;
}
