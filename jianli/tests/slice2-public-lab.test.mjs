import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire, registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(here, "../src");
const require = createRequire(import.meta.url);
const { transform } = require("sucrase");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("next/") && !specifier.endsWith(".js")) {
      try { return nextResolve(specifier + ".js", context); } catch {}
      return nextResolve(specifier, context);
    }
    if (specifier.startsWith("@/")) {
      const base = path.join(SRC, specifier.slice(2));
      for (const candidate of [base, base + ".ts", base + ".tsx", path.join(base, "index.ts"), path.join(base, "index.tsx")]) {
        try { return nextResolve(pathToFileURL(candidate).href, context); } catch {}
      }
      throw new Error(`无法解析别名导入：${specifier}`);
    }
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && !path.extname(specifier)) {
      for (const suffix of ["", ".ts", ".tsx", "/index.ts", "/index.tsx", ".js", "/index.js"]) {
        try { return nextResolve(new URL(specifier + suffix, context.parentURL).href, context); } catch {}
      }
      return nextResolve(specifier, context);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".module.css")) {
      return { format: "module", source: "export default new Proxy({}, { get: (_, key) => key });", shortCircuit: true };
    }
    if (url.endsWith("/components/JobDiscovery.tsx")) {
      return { format: "module", source: "export default function JobDiscovery() { return null; }", shortCircuit: true };
    }
    if (url.endsWith(".ts") || url.endsWith(".tsx")) {
      const out = transform(readFileSync(fileURLToPath(url), "utf8"), {
        transforms: ["typescript", "jsx"], jsxRuntime: "automatic", production: false, filePath: url,
      });
      return { format: "module", source: out.code, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");

const labSourcePath = path.join(SRC, "lib/public-evidence-lab.ts");
const lab = await import(pathToFileURL(labSourcePath).href);
const { DEMO_REQUIREMENTS } = await import(pathToFileURL(path.join(SRC, "lib/heatmap-demo.ts")).href);
const { VERDICT_LABELS } = await import(pathToFileURL(path.join(SRC, "lib/verdict-display.js")).href);

const DIMENSION_IDS = ["demo-python", "demo-sql", "demo-test", "demo-contribution"];
const VERDICTS = ["supported", "partial", "gap", "claimed_only"];
const ANCHORS = {
  "demo-python": { filePath: "route_handlers.py", targetRange: "L18-L21" },
  "demo-sql": { filePath: "analytics_repo.py", targetRange: "L42-L46" },
  "demo-test": { filePath: "test_orders.py", targetRange: "L11-L15" },
  "demo-contribution": { filePath: "git_log_audit.txt", targetRange: "L3-L6" },
};
// Match the repo-wide anti-slop guard (design-system-tokens.test.mjs): Tailwind
// color utilities and frosted glass, not legitimate tone identifiers.
const FORBIDDEN_SLOP = [/\bindigo-\d+/i, /\bpurple-\d+/i, /\bviolet-\d+/i, /\bbackdrop-blur\b/i];

const highlights = snapshot => snapshot.lines.filter(line => line.highlight === true);
const parseRange = snapshot => {
  const match = /^L(\d+)-L(\d+)$/.exec(snapshot.targetRange);
  assert.ok(match, `非法行范围：${snapshot.targetRange}`);
  return [Number(match[1]), Number(match[2])];
};
// Extract the body of every `@media (<query>) { ... }` block with brace matching,
// so layout contracts are checked inside the actual breakpoint, not anywhere in the file.
const mediaBlocks = (css, query) => {
  const blocks = [];
  const needle = `@media (${query})`;
  let from = css.indexOf(needle);
  while (from !== -1) {
    const open = css.indexOf("{", from + needle.length);
    if (open === -1) break;
    let depth = 1;
    let index = open + 1;
    while (index < css.length && depth > 0) {
      if (css[index] === "{") depth += 1;
      else if (css[index] === "}") depth -= 1;
      index += 1;
    }
    blocks.push(css.slice(open + 1, index - 1));
    from = css.indexOf(needle, index);
  }
  return blocks;
};

test("public-evidence-lab 是零导入纯数据模块，基准与模式元数据使用 Task #4 实测值", () => {
  const source = readFileSync(labSourcePath, "utf8");
  assert.doesNotMatch(source, /^(?:import\s|export\s[^\n]*\bfrom\s)/m, "公共样例库不得引入后端或接口客户端");
  assert.doesNotMatch(source, /\brequire\s*\(/, "公共样例库不得使用 CommonJS require");

  assert.deepEqual(
    lab.LAB_BENCHMARK_ANCHOR.map(item => [item.label, item.value]),
    [
      ["离线文档检索 Recall@2", "95.2%"],
      ["词法基线对照", "76.2%"],
      ["检索 p95", "27.3ms"],
      ["合规PDF堆栈", "零 AGPL"],
    ],
  );
  assert.deepEqual(Object.keys(lab.LAB_MODE_META).sort(), ["hybrid", "lexical"]);
  assert.equal(lab.LAB_MODE_META.lexical.title, "词法基线");
  assert.equal(lab.LAB_MODE_META.lexical.metric, "离线文档检索 Recall@2 76.2%");
  assert.equal(lab.LAB_MODE_META.hybrid.title, "混合语义 RAG");
  assert.equal(lab.LAB_MODE_META.hybrid.metric, "离线文档检索 Recall@2 95.2% · 检索 p95 27.3ms");
  for (const mode of ["lexical", "hybrid"]) {
    assert.ok(lab.LAB_MODE_META[mode].note.length > 10, `${mode} 模式缺少边界说明`);
  }
});

test("4 个公共维度与 DEMO_REQUIREMENTS 对齐，hybrid 比 lexical 覆盖更多匹配行并落到真实源码行", () => {
  assert.equal(lab.PUBLIC_LAB_DIMENSIONS.length, 4);
  assert.deepEqual(lab.PUBLIC_LAB_DIMENSIONS.map(dimension => dimension.id), DIMENSION_IDS);
  assert.deepEqual(lab.PUBLIC_LAB_DIMENSIONS.map(dimension => dimension.id), DEMO_REQUIREMENTS.map(item => item.id));

  let lexicalHighlights = 0;
  let hybridHighlights = 0;
  for (const [index, dimension] of lab.PUBLIC_LAB_DIMENSIONS.entries()) {
    const demo = DEMO_REQUIREMENTS[index];
    assert.equal(dimension.title, demo.title, `${dimension.id} 标题必须与固定演示要求一致`);
    assert.equal(dimension.skill, demo.skill, `${dimension.id} 技能必须与固定演示要求一致`);
    assert.ok(VERDICTS.includes(dimension.verdict), `${dimension.id} verdict 非法`);
    assert.ok(Number.isFinite(dimension.scoreIndex) && dimension.scoreIndex >= 0 && dimension.scoreIndex <= 100,
      `${dimension.id} scoreIndex 必须在 0-100 的支持度指数范围内`);
    assert.deepEqual(
      [dimension.hybrid.filePath, dimension.hybrid.targetRange],
      [ANCHORS[dimension.id].filePath, ANCHORS[dimension.id].targetRange],
      `${dimension.id} hybrid 必须定位到指定源码行`,
    );
    assert.notDeepEqual(dimension.lexical, dimension.hybrid, `${dimension.id} 两种模式不能是同一快照`);

    for (const mode of ["lexical", "hybrid"]) {
      const snapshot = dimension[mode];
      for (const field of ["badge", "verdictLabel", "summary", "filePath", "targetRange"]) {
        assert.ok(typeof snapshot[field] === "string" && snapshot[field].trim().length > 0,
          `${dimension.id}/${mode} 缺少 ${field}`);
      }
      assert.ok(snapshot.lines.length >= 4 && snapshot.lines.length <= 5,
        `${dimension.id}/${mode} 应展示 4-5 行脱敏源码，实际 ${snapshot.lines.length}`);
      const [start, end] = parseRange(snapshot);
      const numbers = snapshot.lines.map(line => line.line);
      assert.deepEqual(numbers, [...numbers].sort((a, b) => a - b), `${dimension.id}/${mode} 行号必须升序`);
      assert.equal(new Set(numbers).size, numbers.length, `${dimension.id}/${mode} 行号不能重复`);
      for (const line of snapshot.lines) {
        assert.ok(line.line >= start && line.line <= end,
          `${dimension.id}/${mode} 第 ${line.line} 行不在 ${snapshot.targetRange} 内`);
        assert.equal(typeof line.text, "string", `${dimension.id}/${mode} 第 ${line.line} 行缺少文本`);
      }
      const matched = highlights(snapshot);
      assert.ok(matched.length >= 1, `${dimension.id}/${mode} 必须至少高亮一行命中`);
      for (const line of matched) assert.ok(line.text.trim().length > 0, `${dimension.id}/${mode} 高亮行不能为空`);
      if (mode === "lexical") lexicalHighlights += matched.length;
      else hybridHighlights += matched.length;
    }

    assert.ok(highlights(dimension.hybrid).length > highlights(dimension.lexical).length,
      `${dimension.id} hybrid 必须比 lexical 暴露更多命中行`);
  }

  assert.ok(hybridHighlights > lexicalHighlights,
    `hybrid 总覆盖 ${hybridHighlights} 行必须高于 lexical ${lexicalHighlights} 行`);

  const byId = Object.fromEntries(lab.PUBLIC_LAB_DIMENSIONS.map(dimension => [dimension.id, dimension]));
  assert.equal(byId["demo-python"].lexical.filePath, "README.md", "词法基线在 Python 维度只能命中说明文档");
  const sqlHybrid = byId["demo-sql"].hybrid;
  const sqlHighlightTexts = highlights(sqlHybrid).map(line => line.text);
  assert.ok(sqlHighlightTexts.some(text => /SUM\(/.test(text)), "demo-sql.hybrid 高亮行必须包含 SUM( 聚合列");
  assert.ok(sqlHighlightTexts.some(text => /GROUP BY/.test(text)), "demo-sql.hybrid 高亮行必须包含 GROUP BY 聚合分组");
  assert.deepEqual(highlights(sqlHybrid).map(line => line.line), [43, 44],
    "demo-sql.hybrid 只应高亮 L43（SUM）与 L44（GROUP BY）两行");
  const sqlAssignmentText = sqlHybrid.lines
    .filter(line => /^\s*sql\s*(?:\+=|=)/.test(line.text))
    .map(line => line.text)
    .join("\n");
  assert.equal(sqlAssignmentText.length > 0, true, "demo-sql.hybrid 必须展示 sql 赋值语句");
  assert.equal((sqlAssignmentText.match(/\?/g) ?? []).length, 2,
    "demo-sql.hybrid 组合后的 SQL 必须恰好包含 2 个 ? 占位符");
  assert.ok(sqlHybrid.lines.some(line => /conn\.execute\(sql,\s*\(start,\s*end\)\)/.test(line.text)),
    "demo-sql.hybrid 必须以 (start, end) 绑定两个 ? 占位符");
  assert.ok(highlights(byId["demo-sql"].lexical).every(line => !/GROUP BY/.test(line.text)), "词法基线应漏掉 SQL 聚合行");
  assert.ok(highlights(byId["demo-test"].hybrid).some(line => /assert\s/.test(line.text)), "hybrid 必须命中测试断言");
  assert.ok(highlights(byId["demo-test"].lexical).every(line => /import/.test(line.text)), "词法基线在测试维度只命中导入");
  assert.ok(highlights(byId["demo-contribution"].hybrid).some(line => /Author:/.test(line.text)), "hybrid 必须命中作者行");
  assert.ok(highlights(byId["demo-contribution"].lexical).every(line => !/Author:/.test(line.text)), "词法基线不应命中作者行");

  const percentages = new Set(
    JSON.stringify({
      anchor: lab.LAB_BENCHMARK_ANCHOR,
      modes: lab.LAB_MODE_META,
      dimensions: lab.PUBLIC_LAB_DIMENSIONS,
      drills: lab.PUBLIC_GUARD_DRILLS,
    }).match(/\d+(?:\.\d+)?%/g) ?? [],
  );
  assert.deepEqual([...percentages].sort(), ["76.2%", "95.2%"], "公共样例不得出现未实测的百分比");
});

test("3 个公开守卫演练按枚举原因码覆盖静态推断上线、只读缓存边界与未证实断言，且不含真实个人信息", () => {
  assert.equal(lab.PUBLIC_GUARD_DRILLS.length, 3);
  assert.deepEqual(lab.PUBLIC_GUARD_DRILLS.map(drill => drill.reasonCode), [
    "deployment_outcome",
    "cache_mechanism",
    "overclaim",
  ]);
  assert.deepEqual(lab.PUBLIC_GUARD_DRILLS.map(drill => drill.ruleShort), [
    "静态推断上线",
    "只读缓存边界",
    "未证实断言",
  ]);
  assert.equal(new Set(lab.PUBLIC_GUARD_DRILLS.map(drill => drill.id)).size, 3, "演练 id 不能重复");

  for (const drill of lab.PUBLIC_GUARD_DRILLS) {
    for (const field of ["id", "ruleShort", "interceptedClaim", "disposition", "verifiedNote", "citationChip"]) {
      assert.ok(typeof drill[field] === "string" && drill[field].trim().length > 0, `${drill.id} 缺少 ${field}`);
    }
    assert.match(drill.disposition, /拦截|修正/, `${drill.id} 必须写明处置方式`);
    assert.match(drill.citationChip, /^[\w./-]+ L\d+-L\d+$/, `${drill.id} 引用标签必须可核对`);
  }
  assert.doesNotMatch(JSON.stringify(lab.PUBLIC_GUARD_DRILLS), /@|1[3-9]\d{9}/, "演练不得包含邮箱或手机号");
});

test("PublicEvidenceLab 渲染 42-58 实验室、模式切换、4 个要求按钮、亮色代码面、守卫对比卡与 SVG 雷达，且无 pre 与禁用文案", async () => {
  const componentPath = path.join(SRC, "components/PublicEvidenceLab.tsx");
  const componentSource = readFileSync(componentPath, "utf8");
  const { default: PublicEvidenceLab } = await import(pathToFileURL(componentPath).href);
  const html = renderToStaticMarkup(React.createElement(PublicEvidenceLab));

  assert.match(html, /data-lab-layout="42-58"|public-lab-grid/, "缺少 42-58 实验室容器");
  const buttons = [...html.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g)].map(match => match[1]);
  for (const label of ["词法基线", "混合语义 RAG"]) {
    assert.ok(buttons.some(inner => inner.includes(label)), `缺少模式切换按钮：${label}`);
  }
  assert.ok(buttons.length >= 6, `至少需要 2 个模式按钮 + 4 个要求按钮，实际 ${buttons.length}`);
  for (const dimension of lab.PUBLIC_LAB_DIMENSIONS) {
    assert.ok(buttons.some(inner => inner.includes(dimension.title)), `缺少要求按钮：${dimension.title}`);
  }
  for (const drill of lab.PUBLIC_GUARD_DRILLS) {
    assert.ok(buttons.some(inner => inner.includes(drill.ruleShort)), `缺少守卫演练按钮：${drill.ruleShort}`);
  }

  assert.match(html, /lab-code-pane/, "PublicEvidenceLab 必须渲染 .lab-code-pane 亮色源码容器");
  const evidenceCss = readFileSync(path.join(SRC, "app/styles/evidence-reader.css"), "utf8");
  const globalsCss = readFileSync(path.join(SRC, "app/globals.css"), "utf8");
  const tokensCss = readFileSync(path.join(SRC, "app/styles/tokens.css"), "utf8");
  assert.match(tokensCss, /--bg-code-light:\s*#f7fafd/i,
    "tokens.css 必须声明亮色代码面变量 --bg-code-light: #f7fafd");
  const labPaneRule = /\.lab-code-pane(?![\w-])[^{}]*\{[^}]*background(?:-color)?:\s*(?:var\(--bg-code-light\)|#f7fafd)/i;
  assert.ok(labPaneRule.test(evidenceCss) || labPaneRule.test(globalsCss),
    "evidence-reader.css / globals.css 的 .lab-code-pane 必须声明 background: var(--bg-code-light) 或 #f7fafd");
  assert.doesNotMatch(html, /#141820|evidence-reader-dark/i, "公共样例不得回退到深色代码面");

  assert.ok(html.includes("守卫拦截"), "缺少守卫拦截卡");
  assert.ok(html.includes("已核验"), "缺少已核验对照");
  assert.match(html, /<svg[\s>]/, "缺少 SVG 雷达");
  assert.ok(html.includes("命中，第 "), "PublicEvidenceLab 必须渲染屏幕阅读器命中说明「命中，第 」");
  assert.match(html, /class="[^"]*\bsr-only\b[^"]*"/, "命中行说明必须带 sr-only 类，只对屏幕阅读器可见");

  assert.doesNotMatch(html, /<pre\b/i, "公共样例源码必须用行容器渲染，不能出现 <pre>");
  assert.doesNotMatch(
    html,
    /数据说明|来源说明|不读取真实投递|固定材料 v1|筛选逻辑与真实投递页面共用|点选候选人后/,
    "公共样例不得出现固定材料免责声明或真实投递入口文案",
  );
  for (const pattern of FORBIDDEN_SLOP) {
    assert.doesNotMatch(componentSource, pattern, `组件不得使用反套路色或毛玻璃：${pattern}`);
  }
});

test("公开示例切换检索方式保留同一项，词法结果不再引用混合模式的预设分数", async () => {
  const source = readFileSync(path.join(SRC, "components/PublicEvidenceLab.tsx"), "utf8");
  const {code} = transform(source, {transforms:["typescript","jsx","imports"], jsxRuntime:"automatic"});
  const state = [];
  let cursor;
  const hooks = {
    useId: () => "lab",
    useState(initial) {
      const index = cursor++;
      if (!(index in state)) state[index] = initial;
      return [state[index], value => {state[index] = value;}];
    },
  };
  const mod = {exports:{}};
  new Function("require", "module", "exports", code)(name =>
    name === "react" ? hooks : name === "@/lib/public-evidence-lab" ? lab : require(name), mod, mod.exports);
  const draw = () => {cursor = 0; return mod.exports.default();};
  const nodes = node => !React.isValidElement(node) ? [] : [node,...React.Children.toArray(node.props.children).flatMap(nodes)];
  const click = label => nodes(draw()).find(node => node.type === "button"
    && React.Children.toArray(node.props.children)[0]?.props?.children === label).props.onClick();
  for (const dimension of lab.PUBLIC_LAB_DIMENSIONS) {
    click(dimension.title);
    click(lab.LAB_MODE_META.lexical.title);
    const lexical = renderToStaticMarkup(draw());
    assert.ok(lexical.includes(dimension.lexical.targetRange));
    assert.ok(lexical.includes(dimension.lexical.verdictLabel));
    assert.doesNotMatch(lexical, /材料支持度指数|lab-radar-data|四项技能雷达/);
    click(lab.LAB_MODE_META.hybrid.title);
    const hybrid = renderToStaticMarkup(draw());
    assert.ok(hybrid.includes(dimension.hybrid.targetRange));
    assert.match(hybrid, /预设示例.*材料支持度指数/);
    assert.ok(hybrid.includes(dimension.skill + "：示例材料支持度指数 " + dimension.scoreIndex));
  }
  const { default: HeatmapDemo } = await import(pathToFileURL(path.join(SRC, "components/HeatmapDemo.tsx")).href);
  assert.match(renderToStaticMarkup(React.createElement(HeatmapDemo)), /<caption[^>]*>.*预设.*不含个人原文.*<\/caption>/);
});

test("首页公开样例把亮色 IDE 开发示例放在三方向切换后，/demo/lab 承载检索基准、演练与边界", async () => {
  const { default: HomePage } = await import(pathToFileURL(path.join(SRC, "app/page.tsx")).href);
  const { default: LabPage } = await import(pathToFileURL(path.join(SRC, "app/demo/lab/page.tsx")).href);
  const { default: EvidenceSnippet } = await import(pathToFileURL(path.join(SRC, "components/EvidenceSnippet.tsx")).href);
  const [hero, jobs, aside] = React.Children.toArray(HomePage().props.children.props.children);
  const [intro, example] = React.Children.toArray(hero.props.children);
  const html = renderToStaticMarkup(example);
  const preview = lab.PUBLIC_LAB_DIMENSIONS[0];
  const snapshot = preview.hybrid;
  const [lineStart, lineEnd] = parseRange(snapshot);
  const nodes = node => !React.isValidElement(node) ? []
    : [node, ...React.Children.toArray(node.props?.children).flatMap(nodes)];
  const tree = nodes(example);

  assert.match(html, /公开样例/);
  assert.doesNotMatch(html, /合成演示|演示学生/);
  assert.ok(html.includes("用 Python 处理订单请求"));
  assert.ok(html.indexOf("用 Python 处理订单请求") < html.indexOf(VERDICT_LABELS[preview.verdict]));
  assert.ok(html.indexOf(VERDICT_LABELS[preview.verdict]) < html.indexOf(snapshot.filePath));
  assert.ok(html.includes(snapshot.filePath));
  assert.match(html, /href="\/demo\/heatmap"[^>]*>查看完整对照/);
  assert.match(html, /data-verdict="supported">材料里有依据/);
  assert.match(html, /href="\/demo\?group=data"[^>]*>查看数据分析材料/);
  assert.match(html, /href="\/demo\?group=product"[^>]*>查看产品与运营材料/);
  assert.ok(html.includes("活动漏斗分析"));
  assert.ok(html.includes("七日读书活动方案"));
  assert.ok(html.includes("订单接口"));
  assert.doesNotMatch(html, /evidence-reader-dark/);
  assert.doesNotMatch(html, /检索 p95|Recall@2|守卫演练|SQL 聚合查询|home-benchmark-strip/);
  assert.doesNotMatch(html, /<details\b/);

  const inputs = tree.filter(node => node.type === "input" && node.props.name === "home-example");
  assert.deepEqual(inputs.map(node => node.props.id), ["sample-data", "sample-ops", "sample-dev"]);
  assert.equal(inputs[0].props.defaultChecked, true);
  assert.equal(inputs[1].props.defaultChecked, undefined);
  assert.equal(inputs[2].props.defaultChecked, undefined, "亮色 IDE 开发示例默认收起");
  for (const label of ["数据分析", "用户运营", "开发"]) assert.ok(html.includes(`>${label}</label>`), label);

  const stories = tree.filter(node => node.type === "div" && node.props["data-story"]);
  assert.deepEqual(stories.map(node => node.props["data-story"]), ["data", "ops", "dev"]);
  const devStory = stories.find(node => node.props["data-story"] === "dev");
  const devHtml = renderToStaticMarkup(devStory);
  assert.match(devHtml, /evidence-snippet/);
  assert.doesNotMatch(devHtml, /evidence-reader-dark/);
  assert.match(devHtml, /复制原文/);
  const snippet = nodes(devStory).find(node => node.type === EvidenceSnippet);
  assert.ok(snippet, "开发示例必须渲染 EvidenceSnippet");
  assert.equal(snippet.props.theme, "light");
  assert.deepEqual(snippet.props.evidence, {
    filePath: snapshot.filePath,
    lineStart, lineEnd,
    snippet: snapshot.lines.map(line => line.text).join("\n"),
  });
  assert.deepEqual(snippet.props.focusLines, highlights(snapshot).map(line => line.line));

  const introHtml = renderToStaticMarkup(intro);
  for (const href of ["/jobs", "/jobs/manage", "/login?next=%2Fportfolio%3Fmatch%3D1"]) {
    assert.ok(introHtml.includes(`href="${href}"`), href);
  }
  assert.match(introHtml, /找合适的工作/);
  assert.match(introHtml, />上传材料，查看匹配岗位 /);
  assert.match(introHtml, />先看岗位</);
  assert.match(introHtml, />企业岗位管理</);
  assert.equal(jobs.props.children.props.compact, true);
  assert.equal(jobs.props.children.props.preview, true);
  assert.equal(aside.props.className, "home-boundary");
  const asideHtml = renderToStaticMarkup(aside);
  assert.match(asideHtml, /href="\/demo\/lab"[^>]*>了解匹配过程和判断依据/);
  assert.equal(React.Children.toArray(aside.props.children).length, 1, "首页只保留去 /demo/lab 的一个边界入口");

  const labTree = LabPage();
  const labHtml = renderToStaticMarkup(labTree);
  assert.match(labHtml, /<h1[^>]*>底层技术实验台<\/h1>/);
  assert.match(labHtml, /href="\/demo"[^>]*>← 返回示例材料库/);
  assert.match(labHtml, /class="public-evidence-lab"/);
  assert.ok(labHtml.includes("公开证据实验台"));
  assert.match(labHtml, /词法基线/);
  assert.match(labHtml, /守卫 Diff 演练/);
  assert.match(labHtml, /href="\/demo\/heatmap"[^>]*>查看完整报告示例/);
  assert.equal([...labHtml.matchAll(/<details\b/g)].length, 1);
  const details = nodes(labTree).find(node => node.type === "details");
  assert.ok(details);
  assert.equal(details.props.open, true);
  assert.match(labHtml, /<summary>技术详情与分析边界<\/summary>/);
  assert.match(labHtml, /class="home-benchmark-strip"/);
  assert.match(labHtml, /aria-label="检索基准与技术约束"/);
  for (const item of [lab.LAB_BENCHMARK_ANCHOR[0], lab.LAB_BENCHMARK_ANCHOR[2]]) {
    assert.ok(labHtml.includes(item.label), item.label);
    assert.ok(labHtml.includes(item.value), item.value);
  }
  assert.ok(labHtml.includes(lab.LAB_BENCHMARK_ANCHOR[3].value));
  assert.match(labHtml, /引用白名单守卫/);
  assert.match(labHtml, /守卫拦截 · 静态推断上线/);
  assert.match(labHtml, /已核验/);
  assert.match(labHtml, /本地规则负责检索边界/);
  assert.match(labHtml, /材料只能说明项目里记录了什么，不能证明全部由本人完成/);
  const labPreview = nodes(labTree).find(node => node.props?.dimensions && node.props?.deploymentDrill);
  assert.ok(labPreview, "实验室页面必须渲染带公开维度的预览");
  assert.deepEqual(labPreview.props.dimensions.map(item => item.id), lab.PUBLIC_LAB_DIMENSIONS.map(item => item.id));
  assert.equal(labPreview.props.deploymentDrill.reasonCode, "deployment_outcome");
});

test("首页三方向切换、/demo/lab 与公开实验台样式契约落地，并通过亮色与反套路检查", () => {
  const files = {
    "page.tsx": readFileSync(path.join(SRC, "app/page.tsx"), "utf8"),
    "HomeScenarioPreview.tsx": readFileSync(path.join(SRC, "components/HomeScenarioPreview.tsx"), "utf8"),
    "demo/lab/page.tsx": readFileSync(path.join(SRC, "app/demo/lab/page.tsx"), "utf8"),
    "Home.module.css": readFileSync(path.join(SRC, "app/Home.module.css"), "utf8"),
    "globals.css": readFileSync(path.join(SRC, "app/globals.css"), "utf8"),
    "evidence-reader.css": readFileSync(path.join(SRC, "app/styles/evidence-reader.css"), "utf8"),
  };
  const corpus = Object.values(files).join("\n");
  const problems = [];
  for (const token of ["42fr", "58fr", "180ms", "prefers-reduced-motion", "home-benchmark-strip"]) {
    if (!corpus.includes(token)) problems.push(`相关文件均未出现 ${token}`);
  }
  for (const [name, text] of Object.entries(files)) {
    text.split(/\r?\n/).forEach((line, index) => {
      if (/#94a3b8/i.test(line)) problems.push(`${name}:${index + 1} 使用 #94a3b8`);
      for (const pattern of FORBIDDEN_SLOP) {
        if (pattern.test(line)) {
          problems.push(`${name}:${index + 1} 使用禁用色/毛玻璃 ${pattern} → ${line.trim().slice(0, 90)}`);
        }
      }
    });
  }
  assert.deepEqual(problems, [], `首页与演示样式契约未满足：\n- ${problems.join("\n- ")}`);

  assert.match(files["Home.module.css"], /\.hero\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*minmax\(0,\s*0\.94fr\)\s+minmax\(0,\s*1fr\)/,
    "首页 hero 布局为双栏网格");
  assert.match(files["Home.module.css"], /\.story\s*\{\s*display:\s*none;/, "三个方向故事默认隐藏");
  for (const [id, story] of [["sample-data", "data"], ["sample-ops", "ops"], ["sample-dev", "dev"]]) {
    assert.match(files["Home.module.css"], new RegExp(`#${id}\\):checked ~ \\[data-story="${story}"\\]`),
      `方向切换 ${id} 必须显示 ${story} 示例`);
  }
  assert.match(files["globals.css"], /\.home-benchmark-strip(?![\w-])/);
  assert.ok(files["demo/lab/page.tsx"].includes("home-benchmark-strip"), "/demo/lab 渲染检索基准带");
  assert.ok(!files["page.tsx"].includes("home-benchmark-strip"), "首页不再渲染检索基准带");
  assert.ok(!files["HomeScenarioPreview.tsx"].includes("home-benchmark-strip"), "技术详情已移出首页预览组件");

  const labMediaBlocks = mediaBlocks(files["evidence-reader.css"], "min-width: 1024px");
  const labGridRule = /\.public-lab-grid(?![\w-])[^{}]*\{[^}]*grid-template-columns:\s*minmax\(0,\s*42fr\)\s+minmax\(0,\s*58fr\)/;
  assert.ok(labMediaBlocks.some(block => labGridRule.test(block)),
    "evidence-reader.css 的 @media (min-width: 1024px) 必须在 .public-lab-grid 上声明 minmax(0, 42fr) minmax(0, 58fr)");
  assert.match(files["evidence-reader.css"], /transition:\s*background-color 180ms ease, border-color 180ms ease/);
  assert.ok(mediaBlocks(files["evidence-reader.css"], "prefers-reduced-motion: reduce")
    .some(block => /\.lab-code-lines > li\s*\{[^}]*transition:\s*none/.test(block)),
    "reduced-motion 必须关闭公开样例行过渡");
});
