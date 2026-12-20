import type { UserRole } from "./api/client";
import type { MatchReport, ReportItem } from "./api/domain";
import {
  displayFixtureText,
  displayMaterialTitle,
} from "./demo-display-identity.js";

export type AssistantCommand = {
  id: string;
  label: string;
  group: string;
  href: string;
  aliases: string;
  actionLabel?: string;
  openSource?: boolean;
};

export type AssistantReply = {
  text: string;
  actions?: AssistantCommand[];
  askDeepSeek?: true;
  fromDeepSeek?: true;
  reportId?: string;
};

type ReportReading = {
  materials: MatchReport["materials"];
  supported: ReportItem[];
  gaps: ReportItem[];
  other: ReportItem[];
};

const reportPath = /^\/reports\/([^/]+)$/;
const applicationBoardPath = /^\/jobs\/[^/]+\/applications$/;
const personalPage = /面试|工作台|我的材料|我的报告|我的投递|技能全景/;
const personalLoginHint = "请先登录求职者账号，再使用个人功能。";

export function isAssistantGuest(role?: UserRole) {
  return role !== "student" && role !== "enterprise" && role !== "admin";
}

export function assistantNoMatch(query: string, role?: UserRole) {
  if (personalPage.test(query)) {
    if (isAssistantGuest(role)) return `${personalLoginHint}输入 /示例 可先看公开示例。`;
    if (role === "enterprise") return "企业账号没有这个求职者端入口。输入 /岗位 可查看岗位管理。";
  }
  return "没有匹配的入口。试试 /岗位，或切到「问助手」。";
}

export function assistantCommands(
  pathname: string,
  role?: UserRole,
): AssistantCommand[] {
  const report = pathname.match(reportPath)?.[1];
  const jobs = {
    id: "jobs",
    label: "发现岗位",
    group: "岗位",
    href: "/jobs",
    aliases: "岗位 找工作 发现 推荐",
  };
  const managedJobs = {
    id: "mine",
    label: "岗位管理",
    group: "岗位",
    href: "/jobs/mine",
    aliases: "管理 已发布 在招 企业",
  };
  const demo = {
    id: "demo",
    label: "材料库",
    group: "材料",
    href: "/demo",
    aliases: "案例 材料库 示例项目 示例 下载 导入",
  };
  if (isAssistantGuest(role))
    return [
      { ...jobs, group: "公开" },
      {
        id: "enterprise-login",
        label: "企业岗位管理",
        group: "需登录企业账号",
        href: "/login?next=%2Fjobs%2Fmine",
        aliases: "招聘 授权投递 在招 候选人",
      },
      {
        id: "enterprise-demo",
        label: "企业对照示例",
        group: "公开",
        href: "/demo/enterprise-scenario",
        aliases: "公开对照 双人对照",
      },
      { ...demo, label: "示例材料库", group: "公开" },
    ];
  if (role === "enterprise")
    return [
      jobs,
      managedJobs,
      {
        id: "new",
        label: "发布岗位",
        group: "岗位",
        href: "/jobs/new",
        aliases: "新建 招聘 发布",
      },
      {
        id: "applications",
        label: "岗位投递",
        group: "投递",
        href: "/jobs/mine",
        aliases: "候选人 投递 筛选 核验",
      },
    ];
  if (role === "admin")
    return [
      jobs,
      { ...managedJobs, id: "manage" },
      {
        id: "reports",
        label: "匹配报告",
        group: "报告",
        href: "/reports",
        aliases: "报告 证据 匹配",
      },
    ];
  return [
    {
      id: "portfolio",
      label: "我的材料",
      group: "材料",
      href: "/portfolio",
      aliases: "材料库 简历 项目 上传 补证",
    },
    jobs,
    {
      id: "reports",
      label: "我的报告",
      group: "报告",
      href: "/reports",
      aliases: report
        ? "报告 匹配 证据"
        : "报告 匹配 来源 A/B 证据 引用 文件 版本 报告材料来源 要求 判断 岗位对照 报告岗位对照 版本对比 对比 报告版本对比 A/B 补充项目证明 补证 缺口 上传新版 材料 投递授权 授权 企业 分享",
    },
    {
      id: "applications",
      label: "求职工作台",
      group: "投递",
      href: "/applications",
      aliases: "我的投递 求职概览 投递 分享 授权",
    },
    {
      id: "messages",
      label: "消息",
      group: "投递",
      href: "/applications?messages=1",
      aliases: "通知中心 通知 消息 未读",
    },
    {
      id: "skills",
      label: "技能全景",
      group: "报告",
      href: "/skills",
      aliases: "技能 技能全景 技能版图 材料支持",
    },
    {
      id: "interview",
      label: "模拟面试",
      group: "报告",
      href: "/interview",
      aliases: "模拟面试 面试 面试练习",
    },
    demo,
    ...(report
      ? [
          {
            id: "supplement",
            label: "本报告 · 补充项目证明",
            group: "报告",
            href: `/reports/${report}#report-supplement`,
            aliases: "补证 缺口 上传新版 材料",
          },
          {
            id: "sharing",
            label: "本报告 · 投递授权",
            group: "投递",
            href: `/reports/${report}#report-sharing`,
            aliases: "投递 授权 企业 分享",
          },
          {
            id: "sources",
            label: "本报告 · 材料来源",
            group: "报告",
            href: `/reports/${report}#report-materials`,
            aliases: "来源 文件 版本 引用",
          },
          {
            id: "evidence",
            label: "本报告 · 岗位对照",
            group: "报告",
            href: `/reports/${report}#report-matching`,
            aliases: "证据 判断 引用 要求",
          },
          {
            id: "compare",
            label: "本报告 · 版本对比 A/B",
            group: "报告",
            href: `/reports/${report}#report-comparison`,
            aliases: "对比 版本 A B 报告",
          },
        ]
      : []),
  ];
}

export function matchingCommands(commands: AssistantCommand[], query: string) {
  const term = query
    .replace(/^\s*\//, "")
    .trim()
    .toLowerCase();
  return commands.filter((command) =>
    `${command.label} ${command.group} ${command.aliases}`
      .toLowerCase()
      .includes(term),
  );
}

export function assistantPage(pathname: string, role?: UserRole) {
  if (isAssistantGuest(role))
    return {
      title: "职证助手",
      greeting: "访客可以看公开岗位和示例。管理岗位、查看获授权的投递，请先登录企业账号。",
      prompts: ["企业如何管理岗位？", "去哪里找岗位？", "怎么看公开示例？"],
      placeholder: "问公开岗位、示例或登录入口",
    };
  if (role === "enterprise")
    return {
      title: "企业核验助手",
      greeting: applicationBoardPath.test(pathname)
        ? "正在看这个岗位的投递吗？我可以带你查候选人证据或做双人对照。"
        : "我可以带你找到在招岗位、授权投递和候选人对照入口。",
      prompts: [
        "如何核对候选人的证据？",
        "如何做双人对照？",
        "查看我的在招岗位",
      ],
      placeholder: "问岗位、候选人或核验流程",
    };
  if (role === "admin")
    return {
      title: "职证助手",
      greeting: "我可以带你查看匹配报告和岗位管理。",
      prompts: ["如何查看匹配报告？", "打开岗位管理"],
      placeholder: "问岗位或报告",
    };
  const inReport = role === "student" && reportPath.test(pathname);
  const inMaterials =
    pathname === "/portfolio" || pathname.startsWith("/materials/");
  return {
    title: "职证助手",
    greeting: inReport
      ? "我可以帮你看这份报告缺什么材料，也能带你打开对应的要求和原文。"
      : inMaterials
        ? "我可以带你上传简历和项目，或用已完成的材料做岗位对照。"
        : "我可以帮你找岗位、查报告，或带你找到上传材料和查看投递的入口。",
    prompts: [
      inReport ? "这份报告还缺哪些材料？" : "怎么上传简历和项目？",
      inReport
        ? "这份报告引用了哪些材料？"
        : inMaterials
          ? "怎样用材料做岗位对照？"
          : "去哪里找岗位？",
      "帮我跳到求职工作台",
    ],
    placeholder: inReport ? "问这份报告" : "问材料、岗位或报告",
  };
}

export async function answerAssistant(
  question: string,
  {
    pathname,
    role,
    previousReportId,
    readReport,
    searchSources,
  }: {
    pathname: string;
    role?: UserRole;
    previousReportId?: string;
    readReport: (id: string) => Promise<ReportReading>;
    searchSources: (question: string, reportId: string, materials: MatchReport["materials"]) => Promise<AssistantReply>;
  },
): Promise<AssistantReply> {
  const reportId =
    role === "student"
      ? (pathname.match(reportPath)?.[1] ?? previousReportId)
      : undefined;
  const commands = assistantCommands(
    reportId ? `/reports/${reportId}` : pathname,
    role,
  );
  const actions = (...ids: string[]) =>
    ids.flatMap((id) => commands.filter((command) => command.id === id));

  if (isAssistantGuest(role)) {
    if (/企业|招聘|管理岗位|候选人/.test(question))
      return {
        text: "登录企业账号后，可管理本企业的岗位并核对获授权的投递。也可以先看公开对照示例。",
        actions: actions("enterprise-login", "enterprise-demo"),
      };
    if (/示例|对照|材料库/.test(question))
      return {
        text: "公开示例无需登录，可以查看示例材料或体验企业对照。",
        actions: actions("demo", "enterprise-demo"),
      };
    if (personalPage.test(question) || /材料|报告|原文|上传|投递/.test(question))
      return { text: `${personalLoginHint}也可以先看公开示例。`, actions: actions("demo") };
    return {
      text: "职证把项目和岗位要求逐项对照，学生能找出还要补的材料，企业能核对获授权的作品。可以先看公开示例。",
      actions: actions("jobs", "demo"),
    };
  }

  if (role === "enterprise") {
    if (/候选人|核对|核验|双人|a\/b|对照/i.test(question)) {
      const onBoard = applicationBoardPath.test(pathname);
      const entry = onBoard
        ? {
            ...actions("applications")[0],
            href: pathname,
            actionLabel: "核对本岗位投递",
          }
        : actions("applications")[0];
      return {
        text: /双人|a\/b|对照/i.test(question)
          ? "在同一岗位的候选人总览选中两位已授权的候选人，再点「双人对照」。按相同的岗位要求逐项比对，点证据可查看报告依据。"
          : "先在岗位投递打开「候选人总览」，按岗位要求查看哪些人材料里有依据。需要细看时，进入「单人核对」或选两位做对照，再打开对应原文。",
        actions: [entry],
      };
    }
    if (/在招|我的岗位|已发布.*岗位/.test(question))
      return {
        text: "在「岗位管理」可以查看你已发布的岗位。打开对应岗位的投递记录，就能看已授权的报告。",
        actions: actions("mine"),
      };
  } else {
    const asksGaps = /补证|怎么补|先补|缺口|缺.*(材料|证据)|补.*材料/.test(
      question,
    );
    const asksSources = /来源|原文|引用|材料版本/.test(question);
    const asksForPassage = /为什么|为何|会怎样|会怎么|会如何|会发生|会.{0,12}吗|断言|用例|哪[一几]行|哪[段条份].*(?:代码|依据|记录)|状态码|报错|怎么处理|如何处理|返回|运行记录|跑(?:过|了|通)|\btest_\w+/i.test(question);
    if (role === "student" && reportPath.test(pathname) && reportId && asksForPassage && !asksGaps) {
      const { materials } = await readReport(reportId);
      return searchSources(question, reportId, materials);
    }
    if (asksGaps || asksSources) {
      if (!reportId)
        return {
          text: "从报告列表打开要核对的报告。需要补哪些证明在「补充项目证明」，引用的固定版本在「材料来源」。",
          actions: actions("reports"),
        };
      const reading = await readReport(reportId);
      if (asksSources && !asksGaps) {
        const versions = reading.materials
          .slice(0, 3)
          .map(
            ({ title, id, versionNumber }) =>
              `「${displayMaterialTitle(title, id)} v${versionNumber}」`,
          );
        return {
          text: versions.length
            ? `这份报告记录了 ${reading.materials.length} 份材料版本，包括${versions.join("、")}。在「材料来源」可核对固定版本，在「岗位对照」可按要求查看引用原文。`
            : "这份报告没有记录材料版本。可以在「岗位对照」逐项查看已保存的判断。",
          actions: actions("sources", "evidence"),
          reportId,
        };
      }
      const { supported, gaps, other } = reading;
      const total = supported.length + gaps.length + other.length;
      const counts = `${total} 项要求中，${supported.length} 项项目里有依据，${gaps.length} 项待补充（含简历写过，缺少项目经验）${other.length ? `，另有 ${other.length} 项未覆盖或需复核` : ""}。`;
      const first = gaps[0];
      const priority = gaps
        .slice(0, 3)
        .map((item) => `「${displayFixtureText(item.requirementTitle)}」`)
        .join("、");
      return {
        text: first
          ? `${counts}\n按报告的优先顺序，先看${priority}。在「补充项目证明」可看还缺哪些证明和可补的材料。`
          : total
            ? `${counts}可以打开岗位对照逐项核对。`
            : "这份报告暂时没有逐项要求可供核对。",
        actions: first
          ? [
              { ...actions("supplement")[0], actionLabel: "去补充证明" },
              {
                id: `requirement-${first.requirementId}`,
                label: "优先补充项",
                group: "报告",
                href: `/reports/${reportId}#requirement-${encodeURIComponent(first.requirementId)}`,
                aliases: "",
                actionLabel: "查看这项要求",
              },
            ]
          : actions("evidence"),
        reportId,
      };
    }
    if (
      role !== "admin" &&
      /上传|添加材料/.test(question) &&
      /简历|项目|材料/.test(question)
    )
      return {
        text: "打开「我的材料」，点「添加材料」，再选「上传简历」或「上传项目」。材料处理完成后，就可以从岗位页选用它做对照。",
        actions: actions("portfolio"),
      };
    if (
      role !== "admin" &&
      /做.*岗位对照|怎样.*对照|怎么.*生成报告/.test(question)
    )
      return {
        text: "材料处理完成后，从「发现岗位」打开目标岗位，选择已上传的简历和项目做对照。生成的结果会保存在「我的报告」。",
        actions: actions("jobs", "reports"),
      };
    if (/怎么.*报告|如何.*报告|报告.*证据/.test(question))
      return {
        text: "打开报告后，点「岗位对照」里的要求卡可以查看判断和原文。需要核对报告使用的版本时，打开「材料来源」。",
        actions: actions(reportId ? "evidence" : "reports"),
      };
  }

  const target = question
    .replace(
      /^(?:请|帮我|请帮我)?\s*(?:跳转到|跳到|带我去|前往|进入|打开|查看)/,
      "",
    )
    .replace(/[。！？!?\s]+$/u, "");
  const destination =
    commands.find((command) => command.label === target) ??
    (target !== question && target
      ? matchingCommands(commands, target)[0]
      : undefined);
  if (destination)
    return {
      text: `从这里打开「${destination.label}」。`,
      actions: [destination],
    };
  if (/找岗位|查岗位|找工作|搜岗位/.test(question))
    return {
      text: "打开「发现岗位」，可以按关键词、城市或方向找岗位。",
      actions: actions("jobs"),
    };
  if ([...question].length > 500) return { text: "请把问题缩短到 500 字以内。" };
  return {
    text: "仅发送这条问题，不附带材料或聊天记录。会使用 AI 额度。",
    askDeepSeek: true,
  };
}
