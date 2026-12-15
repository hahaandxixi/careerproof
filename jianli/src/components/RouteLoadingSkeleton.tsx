export default function RouteLoadingSkeleton({ label }: { label: string }) {
  return (
    <div className="space-y-4" role="status" aria-label={label}>
      <div className="h-8 w-64 animate-pulse rounded-lg bg-slate-200" />
      <div className="panel h-20 animate-pulse" />
      <div className="panel h-20 animate-pulse" />
      <div className="panel h-20 animate-pulse" />
    </div>
  );
}
