type SourceRow = {
  readonly ordinal: number;
  readonly sources: readonly string[];
};

type ConsentSourcesProps = {
  readonly rows: readonly SourceRow[];
};

export default function ConsentSources({ rows }: ConsentSourcesProps) {
  if (rows.length === 0) {
    return <p>这份报告未记录逐项引用来源。</p>;
  }

  const normalized = rows.map((row) => ({
    ordinal: row.ordinal,
    sources: row.sources.map((source) => source.trim()).filter((source) => source.length > 0),
  }));
  const citedCount = normalized.filter((row) => row.sources.length > 0).length;

  return (
    <div className="consent-sources">
      <p>{citedCount} 项要求有引用。取消选择材料后，对应引用也会移除。</p>
      <ul className="space-y-2">
        {normalized.map((row, index) => (
          <li key={`${row.ordinal}-${index}`} className="min-w-0 break-words [overflow-wrap:anywhere]">
            <span className="font-medium text-blue-950">第 {row.ordinal} 项要求　</span>
            {row.sources.length === 0 ? <span className="text-stone-600">无引用</span> : row.sources.map((source, i) => <span key={i} className="block">{source}</span>)}
          </li>
        ))}
      </ul>
    </div>
  );
}
