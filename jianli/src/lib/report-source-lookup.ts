import type { MatchReport, ProjectFileContent, ProjectFileSummary } from "./api/domain";
import type { AssistantCommand, AssistantReply } from "./bubble-assistant";

type Material = MatchReport["materials"][number];
type Source = { material: Material; file: ProjectFileContent; lines: string[] };
type Line = { source: Source; index: number; text: string };
type Run = Line & { status: string };
type TestCase = { key: string; name: string; material: Material; assertions: Line[]; runs: Run[] };
type Reader = {
  listProjectFiles(id: string): Promise<ProjectFileSummary[]>;
  getProjectFile(id: string): Promise<ProjectFileContent>;
};

const wordGroups = [
  /重复|冲突|占用|连续提交|多次提交|两次|两遍|两回|二次|再次|重[订约]|再[订约]|duplicate|conflict|already|repeat/i,
  /无效|非法|越界|超出范围|invalid|out.of.range/i,
  /空闲|可用|available|vacant/i,
  /未授权|无权限|拒绝访问|unauthorized|forbidden/i,
  /过期|超时|expired|timeout/i,
];
const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
const stop = /^(?:为什么|怎么|怎样|如何|哪个|哪些|哪一|哪段|哪条|哪行|什么|有没有|有没有人|这个|这份|那个|是否|结果|返回|用例|报告|检查|代码|断言|核对|测试|查看|原文|运行|记录|接口|对应|状态码|状态|实现|证据|系统|会有|产生|处理|哪里|材料|项目|说明|根据|可以|找到|问题|一下|看下|当前|发生|请问|提供|帮我|一次|什么样|时候|的时候|输入|输出|实际|通过|行为|assert|status|code|test|tests|the|does|why|what|show)$/i;

function queryTerms(question: string) {
  const words = Array.from(segmenter.segment(question.toLowerCase()), s => s.segment)
    .filter(s => s.length > 1 && /[\p{L}\p{N}]/u.test(s) && !stop.test(s));
  const codes: string[] = question.match(/\b[1-5]\d{2}\b/g) ?? [];
  // Preserve adjacent one-character words, e.g. a segmenter may split “扣款”.
  const topicClause = question.split(/为什么|为何|[，,？?]/)[0].trim() || question;
  const segments = Array.from(segmenter.segment(topicClause.toLowerCase()), s => s.segment);
  const topics = segments.flatMap((s, i) => {
    if (s.length > 1) return [s];
    const next = segments[i + 1] ?? "";
    return /^\p{Script=Han}$/u.test(s) && /^\p{Script=Han}$/u.test(next) ? [s + next] : [];
  }).filter(word => /[\p{L}]/u.test(word) && !stop.test(word) && !wordGroups.some(pattern => pattern.test(word))
    && !/^(?:一个|同一|同样|连续|相同|首次|第一次|第二次|提交|失败|通过|拒绝|真的|的时候|能否|预期|跑过|哪一|的第|再次|再订|是第|在哪|代码段)$/.test(word));
  return {
    words: [...new Set(words)],
    groups: wordGroups.filter(pattern => pattern.test(question)),
    codes,
    topics,
  };
}

type Terms = ReturnType<typeof queryTerms>;
function relevance(text: string, terms: Terms) {
  const lower = text.toLowerCase();
  return terms.words.reduce((score, word) => score + (lower.includes(word) ? 1 : 0), 0)
    + terms.groups.reduce((score, pattern) => score + (pattern.test(lower) ? 3 : 0), 0);
}

function citation(line: Line, reportId: string, kind: string): AssistantCommand {
  const { file, material } = line.source;
  const number = String(line.index + 1);
  const query = new URLSearchParams({ reportId, fileId: file.id, lineStart: number, lineEnd: number });
  const label = `${kind} · ${file.relativePath} 第 ${number} 行`;
  return { id: `source-${file.id}-${number}`, group: "材料原文", label, aliases: "",
    href: `/materials/project/${encodeURIComponent(material.id)}?${query}`, openSource: true };
}

function testEvidence(sources: Source[]) {
  const tests = new Map<string, TestCase>();
  const rows: Line[] = [];
  function get(material: Material, filePath: string, node: string) {
    const key = `${material.id}:${filePath}::${node}`;
    let test = tests.get(key);
    if (!test) {
      test = { key, name: node, material, assertions: [], runs: [] };
      tests.set(key, test);
    }
    return test;
  }
  for (const source of sources) {
    let active: TestCase | undefined;
    let className = "";
    let classIndent = -1;
    let indent = -1;
    const filePath = source.file.relativePath.replaceAll("\\", "/");
    for (const [index, text] of source.lines.entries()) {
      const line = { source, index, text: text.trim() };
      if (!line.text) continue;
      if (/\.py$/i.test(filePath)) {
        const depth = text.length - text.trimStart().length;
        if (depth <= indent) active = undefined;
        if (depth <= classIndent) className = "";
        const cls = line.text.match(/^class\s+(\w+)/);
        if (cls) { className = cls[1]; classIndent = depth; }
        const fn = line.text.match(/^(?:async\s+)?def\s+(test_\w+)\s*\(/);
        if (fn) {
          indent = depth;
          active = get(source.material, filePath, className ? `${className}::${fn[1]}` : fn[1]);
        } else if (active && /^assert\s|^self\.assert\w+\(/.test(line.text)) {
          active.assertions.push(line);
        }
      } else if (/\.(txt|log|out)$/i.test(filePath)) {
        const run = line.text.match(/^(?:\.\/)?(.+?\.py)::((?:\w+::)*test_\w+)(?:\[[^\]]*\])?\s+(PASSED|FAILED|ERROR|SKIPPED|XFAIL|XPASS)\b/);
        if (run) get(source.material, run[1].replaceAll("\\", "/"), run[2]).runs.push({ ...line, status: run[3] });
      } else if (/\.md$/i.test(filePath) && /^\|/.test(line.text) && !/^[\s|:-]+$/.test(line.text)) {
        rows.push(line);
      }
    }
  }
  return { tests: [...tests.values()], rows };
}

function statusCode(line: Line) {
  return line.text.match(/\bstatus_code\s*==\s*([1-5]\d\d)\b/)?.[1];
}

export function answerFromSources(question: string, reportId: string, sources: Source[]): AssistantReply {
  const terms = queryTerms(question);
  const matchesTopic = (text: string) => !terms.topics.length ||
    terms.topics.some(topic => text.toLowerCase().includes(topic));
  const { tests, rows } = testEvidence(sources);
  const frequency = new Map<string, number>();
  for (const test of tests) {
    for (const code of new Set(test.assertions.map(statusCode))) {
      if (code) frequency.set(code, (frequency.get(code) ?? 0) + 1);
    }
  }
  const choices = tests.map(test => {
    const titleScore = relevance(test.name, terms);
    const assertions = test.assertions.map(line => {
      const code = statusCode(line);
      // A shared setup assertion (e.g. a successful first request) is less specific.
      const distinct = code ? 1 / (frequency.get(code) ?? 1) : 0;
      const document = code && rows.filter(row => row.source.material.id === test.material.id
        && row.text.replace(/\|\s*$/, "").split("|").at(-1)?.match(/\b\d{3}\b/g)?.at(-1) === code)
        .map(row => ({ row, score: relevance(row.text, terms) }))
        .filter(hit => hit.score > 0)
        .sort((a, b) => b.score - a.score)[0];
      const literalScore = relevance(line.text, terms);
      const requestedCode = code && terms.codes.includes(code);
      const rank = literalScore + (requestedCode ? 10 : 0) + (document ? document.score * distinct : 0);
      return { line, rank, distinct, document, code };
    }).sort((a, b) => b.rank - a.rank || b.distinct - a.distinct);
    const best = assertions[0];
    const context = [test.material.title, test.name, ...test.assertions.map(a => a.text),
      best?.document ? best.document.row.text : ""].join(" ");
    const score = !matchesTopic(context) || (terms.codes.length && !assertions.some(a => a.code && terms.codes.includes(a.code)))
      ? 0 : titleScore + (best?.rank ?? 0);
    return { test, best, score };
  }).filter(hit => hit.score > 0).sort((a, b) => b.score - a.score);
  const choice = choices[0];
  if (!choice) {
    const hits = sources.flatMap(source => source.lines.map((text, index) => ({
      line: { source, index, text: text.trim() }, score: relevance(text, terms),
    }))).filter(hit => hit.score > 0 && matchesTopic(hit.line.source.material.title + " " + hit.line.text)
        && (!terms.codes.length || terms.codes.some(code => hit.line.text.match(/\b\d{3}\b/g)?.includes(code))))
      .sort((a, b) => b.score - a.score).slice(0, 3);
    return hits.length ? {
      reportId, text: "这些原文含有你问的关键词，还没能对上同一用例的断言和运行记录。",
      actions: hits.map(hit => citation(hit.line, reportId, "相关原文")),
    } : { reportId, text: "在这份报告选用的项目版本里，没有找到能回答这个问题的原文。可以用文件名里的测试名、状态码或报错文字再查。" };
  }
  const ties = choices.filter(hit => hit.score === choice.score);
  if (ties.length > 1) {
    return { reportId, text: `找到多个可能的用例：${ties.slice(0, 4).map(({test}) => test.name).join("、")}。请带上用例名或预期状态码再问。`,
      actions: ties.slice(0, 4).flatMap(({ best, test }) => best ? [citation(best.line, reportId, test.material.title)] : []) };
  }
  const { test, best } = choice;
  const actions: AssistantCommand[] = [];
  const parts: string[] = [];
  if (best?.document) {
    parts.push("用例表：" + best.document.row.text.replace(/^\||\|$/g, "").split("|").map(cell => cell.trim()).join(" · "));
  }
  if (best) {
    parts.push(`断言：${best.line.text}`);
    actions.push(citation(best.line, reportId, "断言代码"));
  } else parts.push("只找到了用例的运行记录，未定位到断言代码。");
  if (test.runs.length) {
    for (const run of test.runs.slice(0, 3)) {
      parts.push(`运行记录：${run.text.replace(/\s+\[\s*\d+%\]$/, "")}`); actions.push(citation(run, reportId, "运行记录"));
    }
    if (test.runs.length > 3) parts.push(`共有 ${test.runs.length} 条运行记录，这里列出前 3 条。`);
  } else parts.push("这版材料里没有找到与这个用例同名、同路径的 pytest 运行记录。");
  if (best?.document) {
    actions.push(citation(best.document.row, reportId, "用例说明"));
  }
  parts.push(`来源：「${test.material.title}」v${test.material.versionNumber}${test.material.materialRole === "reference" ? "（第三方参考材料）" : ""}。`);
  return { reportId, text: parts.join("\n"), actions };
}

export async function searchReportSources(question: string, reportId: string, materials: Material[], reader: Reader) {
  const sources: Source[] = [];
  const candidates: { material: Material; file: ProjectFileSummary; priority: number }[] = [];
  const terms = queryTerms(question);
  for (const material of materials.filter(m => m.kind === "project")) {
    const files = await reader.listProjectFiles(material.id);
    for (const file of files) {
      if (!/\.(py|js|jsx|tsx?|java|sql|md|txt|log|out|json|xml|ya?ml|go|rs|cs|cpp|sh)$/i.test(file.relativePath)) continue;
      const testOrRecord = /(?:^|\/)(?:tests?\/|test_)|(?:_test\.py|\.(?:txt|log|out|md))$/i.test(file.relativePath);
      candidates.push({ material, file, priority: relevance(file.relativePath, terms) + (testOrRecord ? 2 : 0) });
    }
  }
  // Bound each interactive read. The owner APIs check access on every request.
  const selected: typeof candidates = [];
  let bytes = 0;
  for (const candidate of candidates.sort((a, b) => b.priority - a.priority)) {
    if (selected.length === 40) break;
    if (bytes + candidate.file.sizeBytes > 3 * 1024 * 1024) continue;
    selected.push(candidate);
    bytes += candidate.file.sizeBytes;
  }
  for (let offset = 0; offset < selected.length; offset += 4) {
    const batch = await Promise.all(selected.slice(offset, offset + 4).map(async ({ material, file: summary }) => {
      const file = await reader.getProjectFile(summary.id);
      if (file.id !== summary.id || file.projectVersionId !== material.id || file.relativePath !== summary.relativePath)
        throw new Error("材料版本与原文不一致，请重新打开报告。");
      return { material, file, lines: file.content.split(/\r\n|\n|\r/) };
    }));
    sources.push(...batch);
  }
  const reply = answerFromSources(question, reportId, sources);
  if (selected.length < candidates.length)
    reply.text += `\n本次查阅了 ${selected.length}/${candidates.length} 份可检索文件，其余文件尚未核对。`;
  return reply;
}
