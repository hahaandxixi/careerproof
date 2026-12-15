type SourceRow = {
  readonly ordinal: number;
  readonly sources: readonly string[];
};

type ConsentSourcesProps = {
  readonly rows: readonly SourceRow[];
};

export default function ConsentSources({ rows }: ConsentSourcesProps) {
  if (rows.length === 0) {
    return (
      <p className="w-full rounded-md border border-stone-200 bg-stone-50 px-4 py-3 text-sm leading-5 text-stone-700">
        <span className="font-medium text-blue-950">这份报告未记录逐项引用来源</span>
      </p>
    );
  }

  const normalized = rows.map((row) => ({
    ordinal: row.ordinal,
    sources: row.sources.map((source) => source.trim()).filter((source) => source.length > 0),
  }));
  const citedCount = normalized.filter((row) => row.sources.length > 0).length;

  return (
    <details className="w-full min-w-0 rounded-md border border-stone-200 bg-stone-50 text-sm leading-5 text-stone-700">
      <summary className="cursor-pointer select-none rounded-md px-4 py-3 font-medium text-blue-950 marker:text-blue-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-800">
        核对引用来源 · {citedCount} 项要求有引用
      </summary>
      <div className="border-t border-stone-200 px-4 py-3">
        <p className="mb-3 text-stone-600">引用随对应材料一同授权。取消选择材料后，该材料的引用也会移除。</p>
        <ul className="space-y-2">
          {normalized.map((row, index) => (
            <li key={`${row.ordinal}-${index}`} className="min-w-0 break-words [overflow-wrap:anywhere]">
              <span className="font-medium text-blue-950">第 {row.ordinal} 项要求　</span>
              {row.sources.length === 0 ? <span className="text-stone-600">无引用</span> : row.sources.map((source, i) => <span key={i} className="block">{source}</span>)}
            </li>
          ))}
        </ul>
      </div>
    </details>
  );
}
