// Historical fixture aliases take precedence over the seeded display names.
const identities = [
  { userId: "03766867-2df3-442a-8434-296275ee7545", displayName: "林同学" },
  { userId: "2f182cd4-31c1-49aa-8c38-5bb922476ab8", displayName: "唐同学" },
  { userId: "568df462-33af-4824-9ebd-11a9b2760e0a", displayName: "云栈科技" },
  { userId: "4fe755da-a513-40b9-89e4-b271cec00eb8", displayName: "许同学" },
  {
    "userId": "3e1e80a0-c7e0-4203-9aa9-f770b7ba3fe3",
    "displayName": "陈同学"
  },
  {
    "userId": "b5ec33cb-c669-4ae5-8a86-c1a591f5d2de",
    "displayName": "林同学"
  },
  {
    "userId": "a12657c4-48d1-436c-96c9-857243294838",
    "displayName": "周同学"
  },
  {
    "userId": "b0bfd306-2277-4b1c-91d7-07920ab52e0e",
    "displayName": "赵同学"
  }
];

// Display-only aliases for verified technical fixtures. Stored titles, employers,
// report text and diagnostic records stay untouched; example disclosure remains.
const jobAliases = new Map([
  ["80be904d-28a1-42e2-afa6-4d60858c0345", {
    title: "Python 后端开发实习生", companyName: "云栈科技",
    description: "参与课程任务 API 的开发与测试，重视可验证的项目证据。",
  }],
  ["1233f1e2-169f-4ea5-a5a0-542fa940e897", {
    title: "材料核查实习生", companyName: "云栈科技", description: undefined,
    boundaryFixture: true,
  }],
  ["72e49e95-4f27-4412-ac94-f1675a5f8970", {
    title: "Django 后端开发实习生", companyName: "云栈科技", description: undefined,
  }],
  ["6c8ad563-ebf8-427c-b4a3-82905f37dbd0", {
    title: "数据工程实习生", companyName: "云栈科技", description: undefined,
  }],
  ["f05872f3-1b5f-4bb3-bfcd-9629d170b471", {
    title: "数据处理实习生", companyName: "云栈科技", description: undefined,
  }],
  ["c21c2feb-83db-4fda-a6f9-cb964bc98295", {
    title: "Web 前端开发实习生", companyName: "青禾科技", description: undefined,
  }],
]);

const resumeAliasesWithoutOriginalFilename = new Map([
  ["d18b3087-99dc-4657-9a0d-7d26dc9d1a84", "数据工程方向简历"],
  ["1495ceaf-3251-4ab3-b84e-71b312f82009", "数据工程方向简历"],
  ["b827831f-f31a-4f71-b1c0-ee9e6459a58e", "Python 技能说明"],
  ["e6a6d7b2-8e26-48c0-a989-d9af8dda26db", "林同学的简历"],
]);

const materialAliases = new Map([
  ...resumeAliasesWithoutOriginalFilename,
  ["32593aad-3fbd-47fb-9397-70b5e6f32b95", "数据清洗工具"],
  ["c90a4283-f9ab-4247-8fdc-16ef6e7ae56a", "数据清洗工具"],
  ["4e22b722-44c7-4c19-8eb6-f22b5e8a2f8a", "数据清洗工具"],
  ["34c164be-b013-49ea-a6c1-f6bfbd3e2564", "文本清洗练习"],
  ["58c280fc-c6b1-48c5-8e5d-fed933ad1670", "文本清洗练习"],
  ["398da206-77d7-4ac8-b342-ded4c6d60a67", "数据清洗脚本"],
  ["d3caa012-3ea5-4c49-9dc3-a4d9ebe17fe8", "数据清洗脚本"],
  ["374469a7-f893-4f4c-9960-198fc65cf43e", "Python 技能说明"],
  ["10149ddd-d310-4c22-bf28-a499715c6d4d", "数据工程方向简历"],
  ["4df0cd38-f8d1-45d5-91b5-6f97958eb1dc", "数据工程方向简历"],
  ["80fc3405-f09e-4a01-95e7-940a02827104", "个人简历初稿"],
  ["eec74199-e26a-48a2-8a9a-058d27ad3a88", "个人简历初稿"],
  ["cc6e7c3d-63f5-4109-b581-9b3ae9a7224d", "林同学的简历"],
  ["7a17865f-1a64-41cd-8f31-984f060f32b9", "数据工程方向简历"],
  ["d5e9073d-3df2-44ee-832e-70ced6e69487", "数据工程方向简历"],
  ["cf78e715-485b-4b2a-94fa-bcb4256ac4dd", "唐同学的简历"],
  ["cecf2ec3-df56-4015-8ef7-1118c3910d96", "唐同学的简历"],
]);

export function demoJobAlias(id) {
  return jobAliases.get(id);
}

const scenarioCompany = "职证场景实验室（虚构）";
const scenarioCompanyName = "青禾科技";
const verificationOrganization = "核验界面专项组织";
const organizationAliases = new Map([
  [scenarioCompany, scenarioCompanyName],
  ["CareerProof 合成演示企业", "云栈科技"],
  ["合成演示企业", "云栈科技"],
  ["AI验收合成企业", "云栈科技"],
  ["验收企业（合成）", "云栈科技"],
  ["演示企业", "云栈科技"],
  [verificationOrganization, "云栈科技"],
]);
const personAliases = new Map([
  ["演示招聘负责人", "沈若岚"],
  ["投递点击验收学生", "周予安"],
]);
const seededCandidatePrefix = /^演示学生/;
const seededCandidateName = "林知远";
// Whole-value aliases only; these never rewrite occurrences inside body text.
const exactIdentityAliases = new Map([
  ["合成求职人", "林知远"],
  ["合成岗位方", "陈静宜"],
  ["离线合成数据工作室", "数据工作室"],
]);
const fixtureMarkers = /[（(](?:合成演示|合成验收|离线合成|合成示例|合成|演示)[）)]/g;
const bareFixtureMarkers = /合成演示|合成验收|离线合成(?=$|[\s/\\\-_.。])|合成示例/g;
const fixtureEnterprise = /^(?:核验界面专项|补证闭环).*enterprise/i;
const fixtureStudent = [[/^核验界面专项.*student/i, "陈同学"], [/^补证闭环.*student/i, "许同学"]];
const legacyProjectName = /^(?:历史验收项目 \d{8}|视觉(?:与代码组合)?合成验收 \d{8}|Function Calling 合成项目 ?\d{8}|AI完整报告合成项目 ?\d{8}|浏览器(?:全链路|完整链路)(?:合成)?项目[- ]?\d{8}|历史完整报告 |合成视觉并发 |开源归属回归[:：])/u;
const comparedFixtureTitles = new Map([
  ["f05872f3-1b5f-4bb3-bfcd-9629d170b471", ["数据工程实习生 · 本地合成验收", "本地合成验收"]],
  ["6c8ad563-ebf8-427c-b4a3-82905f37dbd0", ["数据工程实习生 · 合成流程验收", "合成流程验收"]],
  ["72e49e95-4f27-4412-ac94-f1675a5f8970", ["Django 后端开发 · 本地验收", "本地验收"]],
]);

function stripDemoTitleMarkers(text) {
  if (text == null) return text;
  const clean = text.replace(fixtureMarkers, "").replace(/(?:（合成验证）|\(合成验证\))\s*$/u, "");
  return clean === text ? text : clean.replace(/[ \t]{2,}/g, " ").trim();
}

export const sampleProjectDescription = "公开样例作品，未执行，不代表本人贡献。";
const legacySampleProjectDescription = "合成静态测试作品，未执行，不代表本人贡献。";

export function isSampleProjectDescription(description) {
  return description === sampleProjectDescription || description === legacySampleProjectDescription;
}

export function displayFixtureText(text) {
  if (text == null) return text;
  for (const [name, replacement] of [...organizationAliases, ...personAliases]) {
    text = text.replaceAll(name, replacement);
  }
  const clean = stripDemoTitleMarkers(text
    .replace(/(?:本岗位和企业均为本地)?合成演示数据。/g, "")
    .replaceAll("合成示例岗位，不是真实招聘。", "公开体验岗位，不是真实招聘。")
    .replaceAll("合成静态测试作品", "公开样例作品")
    .replaceAll("演示学生", seededCandidateName));
  const withoutBareMarkers = clean.replace(bareFixtureMarkers, "");
  return withoutBareMarkers === clean ? clean : withoutBareMarkers.replace(/[ \t]{2,}/g, " ").trim();
}

export function isHistoricalProjectName(name) {
  return legacyProjectName.test(name);
}

/** Prefer the recorded title aliases before removing any remaining fixture markers. */
export function displayCareerComparisonText(text, jobs) {
  if (text == null) return text;
  for (const { jobId } of jobs) {
    const names = comparedFixtureTitles.get(jobId);
    const alias = demoJobAlias(jobId);
    if (names && alias) text = text.replaceAll(names[0], alias.title).replaceAll(`“${names[1]}”`, `“${alias.title}”`);
  }
  return displayFixtureText(text.replaceAll("本地合成验收", "本地验收"));
}

export function displayJobCompany(name, jobId) {
  return jobAliases.get(jobId)?.companyName ?? displayOrganizationName(name);
}

export function displayOrganizationName(name, id) {
  if (id === "015bf297-5cf8-46d1-94bb-cc1cb0e12a60" && name === "验收企业（合成）") return "云栈科技";
  if (id === "4d659934-55ec-42f7-a08c-3c26ba44a7f1" && name === scenarioCompany) return scenarioCompanyName;
  const clean = stripDemoTitleMarkers(name);
  if (clean?.startsWith(verificationOrganization) || fixtureEnterprise.test(clean) || (clean === "验收企业" && clean !== name)) return "云栈科技";
  return exactIdentityAliases.get(name) ?? organizationAliases.get(name) ?? organizationAliases.get(clean) ?? displayFixtureText(clean);
}

export function experienceJobCopy(job) {
  const companyName = displayJobCompany(job.companyName, job.id);
  let description = demoJobAlias(job.id)?.description ?? job.description;
  if (job.isDemo && job.companyName === scenarioCompany) {
    description = description.replace(/(?:此为原创体验岗位，不是真实招聘。|合成示例岗位，不是真实招聘。|此为职证体验岗位。)$/, "").trimEnd();
  }
  description = displayFixtureText(description);
  if (description !== job.description) description = description.trimEnd();
  return companyName === job.companyName && description === job.description ? job : { ...job, companyName, description };
}

/** Explicit historical boundary fixture; never used as a default/demo job. */
export function boundaryFixtureJob(id) {
  return jobAliases.get(id)?.boundaryFixture === true;
}

// Only split the known historical example or a suffix explicitly labelled as a
// project. Parentheses often carry important hiring details such as 校招 or 夜班.
function jobParts(title, id) {
  const source = displayFixtureText(title);
  const alias = jobAliases.get(id)?.title;
  const match = typeof source === "string" && (
    source.match(/^(.+?)\s*(?:[（(]项目场景\s*[:：]\s*([^()（）\n]+)[）)]|·\s*项目场景\s*[:：]\s*([^\n]+))$/u)
    || source.match(/^(Python 后端开发实习生)\s*[（(](场地预约)[）)]$/u)
  );
  if (match && match[1].trim() && (match[2] || match[3]).trim()) {
    return { title: alias ?? match[1].trim(), scenario: (match[2] || match[3]).trim() };
  }
  return { title: alias ?? source, scenario: "" };
}

export function displayJobTitle(title, id) {
  return jobParts(title, id).title;
}

export function jobScenario(title, id) {
  return jobParts(title, id).scenario;
}

// Verified library cases, mirroring app/demo/samples.json (resume, project).
// A stored title is a fixture label only when it repeats a case code together
// with that case's own resume or project name; other titles stay as authored.
const caseNames = [
  ["CP01", "Python 后端", "任务管理 API"],
  ["CP02", "前端开发", "任务列表页面"],
  ["CP03", "软件测试", "任务接口测试"],
  ["CP04", "数据分析", "活动漏斗分析"],
  ["CP05", "产品助理", "校园失物登记方案"],
  ["CP06", "用户运营", "七日读书活动方案"],
  ["CP07", "自动化运维", "服务健康检查"],
  ["CP08", "数据库 DBA", "任务数据库管理"],
  ["CP09", "数据工程", "CSV 入库管道"],
];
const caseNameKinds = new Map(caseNames.flatMap(([caseId, resume, project]) => [
  [`${caseId}|${resume}`, "resume"], [`${caseId}|${project}`, "project"],
]));
const caseLabel = /^(CP\d{2})\s*[|｜]\s*([^|｜]+?)(?:\s*[|｜]\s*.*)?$/;
// Only the case label's own role/project segment is shown. A parenthetical
// walkthrough or test marker on that segment is a fixture suffix, not a name.
const caseNameSuffix = /(?:[（(](?:视频演示|视频讲解|视频走查|测试项目|测试简历|测试)[）)]|(?:视频演示|视频讲解|视频走查))\s*$/u;

function caseRoleName(name) {
  return name.replace(caseNameSuffix, "").replace(/\s+/g, " ").trim();
}

/** Display name of a verified library case label, or undefined for any other title. */
export function demoCaseMaterialTitle(title) {
  if (!title) return undefined;
  const match = caseLabel.exec(title);
  if (!match) return undefined;
  const [, caseId, rawName] = match;
  const name = caseRoleName(rawName);
  const kind = caseNameKinds.get(`${caseId}|${name}`);
  if (!kind) return undefined;
  if (/｜样例(?:简历|项目)$/.test(title)) return kind === "project" ? `${name} · 样例作品` : `${name} · 样例简历`;
  return kind === "project" ? name : `${seededCandidateName} · ${name}简历`;
}

export const demoCaseNames = caseNames.map(([caseId, resume, project]) => ({ caseId, resume, project }));

export function displayMaterialTitle(title, id) {
  return materialAliases.get(id) ?? demoCaseMaterialTitle(title) ?? displayFixtureText(title);
}

function displayFilenameSegment(segment) {
  const clean = displayFixtureText(segment);
  if (clean === segment) return segment;

  const name = clean
    .replace(/([-_])(?:[ \t]*[-_])+/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/^[-_ \t]+|[-_ \t]+(?=\.|$)/g, "");
  return !name || (name.startsWith(".") && !segment.trimStart().startsWith("."))
    ? `示例材料${name}`
    : name;
}

export function displayOriginalFilename(filename) {
  if (filename == null) return filename;
  return filename.split(/([\\/])/).map(displayFilenameSegment).join("");
}

/** Suppress fixture filenames only for these verified historical versions. */
export function hideOriginalResumeFilename(versionId) {
  return resumeAliasesWithoutOriginalFilename.has(versionId);
}

export function displayIdentity(originalName, identityId) {
  const known = identityId && identities.find(item => item.userId === identityId);
  const clean = stripDemoTitleMarkers(originalName);
  const name = known?.displayName ?? (seededCandidatePrefix.test(clean) ? seededCandidateName : undefined)
    ?? personAliases.get(clean) ?? fixtureStudent.find(([pattern]) => pattern.test(clean))?.[1]
    ?? displayOrganizationName(originalName);
  return { name, originalName, isExample: Boolean(known) || name !== originalName };
}

export function identityLabel(originalName, identityId) {
  const value = displayIdentity(originalName, identityId);
  return value.name;
}
