import ApplicationBoard from "@/components/ApplicationBoard";
import layout from "@/components/ApplicationBoard.module.css";

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <div className={layout.board}><ApplicationBoard jobId={id}/></div>;
}
