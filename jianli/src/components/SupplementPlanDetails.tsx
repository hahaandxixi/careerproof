const HYPOTHESIS_PREFIX = /^\s*待测假设：/;

type SupplementPlanDetailsProps = {
  deliverable: string;
  steps: readonly string[];
  acceptanceChecks: readonly string[];
  gap?: string;
  supplement?: boolean;
};

function hypothesisSample(step: string): string | null {
  const match = HYPOTHESIS_PREFIX.exec(step);
  if (!match) return null;
  const sample = step.slice(match[0].length);
  return sample.trim() ? sample : null;
}

/** The saved plan's fields share the same reading order across both scopes. */
export default function SupplementPlanDetails({ deliverable, steps, acceptanceChecks, gap = "", supplement = false }: SupplementPlanDetailsProps) {
  if (!supplement) {
    return <>
      {deliverable && <div>
        <p className="font-medium">提交什么</p>
        <p className="whitespace-pre-wrap break-words">{deliverable}</p>
      </div>}
      {steps.length > 0 && <div>
        <p className="font-medium">执行步骤</p>
        <ol className="list-decimal space-y-1 pl-5">{steps.map((step, index) => <li key={index} className="whitespace-pre-wrap break-words">{step}</li>)}</ol>
      </div>}
      {acceptanceChecks.length > 0 && <div>
        <p className="font-medium">核对项</p>
        <ul className="list-disc space-y-1 pl-5">{acceptanceChecks.map((check, index) => <li key={index} className="whitespace-pre-wrap break-words">{check}</li>)}</ul>
      </div>}
    </>;
  }
  const samples = steps.map(step => ({ step, sample: hypothesisSample(step) }));
  const hasSamples = samples.some(entry => entry.sample !== null);
  return <div className="supplement-reading__plan">
    {(gap || deliverable) && <div className="supplement-reading__summary">
      {gap && <div className="supplement-reading__block">
        <p className="supplement-reading__label">缺少的材料</p>
        <p className="supplement-reading__text whitespace-pre-wrap break-words">{gap}</p>
      </div>}
      {deliverable && <div className="supplement-reading__block">
        <p className="supplement-reading__label">要交什么</p>
        <p className="supplement-reading__text whitespace-pre-wrap break-words">{deliverable}</p>
      </div>}
    </div>}
    {steps.length > 0 && (hasSamples
      ? <div className="supplement-reading__section">
          <p className="supplement-reading__label">待验证的样例</p>
          <div className="supplement-reading__samples">
            {samples.map((entry, index) => entry.sample !== null
              ? <div key={index} className="supplement-reading__sample"><code>{entry.sample}</code></div>
              : <p key={index} className="supplement-reading__plain-step whitespace-pre-wrap break-words">{entry.step}</p>)}
          </div>
        </div>
      : <div className="supplement-reading__section">
          <p className="supplement-reading__label">执行步骤</p>
          <ol className="list-decimal space-y-1 pl-5">{steps.map((step, index) => <li key={index} className="whitespace-pre-wrap break-words">{step}</li>)}</ol>
        </div>)}
    {acceptanceChecks.length > 0 && <div className="supplement-reading__section">
      <p className="supplement-reading__label">核对方法</p>
      <ul className="list-disc space-y-1 pl-5">{acceptanceChecks.map((check, index) => <li key={index} className="whitespace-pre-wrap break-words">{check}</li>)}</ul>
    </div>}
  </div>;
}
