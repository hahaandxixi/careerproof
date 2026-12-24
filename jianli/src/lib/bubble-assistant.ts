import type { UserRole } from "./api/client";
import type { Enterprise, MatchReport, ReportItem, ReportSummary } from "./api/domain";
import {
  displayFixtureText,
  displayJobTitle,
  displayMaterialTitle,
} from "./demo-display-identity.js";

export type AssistantMembership = Pick<Enterprise, "id" | "role">;
type Access = AssistantMembership["role"];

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

export function assistantNoMatch(query: string, role?: UserRole, access?: Access) {
  if (role === "enterprise") {
    if (!access) return "请先确认企业身份，再查找工作入口。";
    return `当前身份没有匹配的入口。试试 /${access === "owner" ? "成员" : access === "reviewer" ? "核验" : "候选人"}。`;
  }
  if (personalPage.test(query)) {
    if (isAssistantGuest(role)) return `${personalLoginHint}输入 /示例 可先看公开示例。`;
  }
  return "没有匹配的入口。试试 /岗位，或切到「问助手」。";
}

export function assistantCommands(
  pathname: string,
  role?: UserRole,
  access?: Access,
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
  if (role === "enterprise") {
    if (access === "owner") return [
      { id: "team", label: "团队成员与分工", group: "管理", href: "/hr-team", aliases: "部门 岗位分工 权限" },
      { id: "invite", label: "成员邀请", group: "管理", href: "/hr-team#invite", aliases: "邀请链接 邀请成员" },
      jobs,
    ];
    if (access === "reviewer") return [
      { id: "review", label: "候选人核验", group: "技术核验", href: "/", aliases: "部门待办 认领 候选人" },
      { id: "mine-review", label: "我负责的", group: "技术核验", href: "/#mine", aliases: "约面 查看材料" },
      { id: "interviews", label: "面试安排", group: "技术核验", href: "/#interviews", aliases: "确认结束 约面" },
      { id: "rating", label: "面试评分", group: "技术核验", href: "/#rating", aliases: "待评分 打分 评分草稿" },
      { ...managedJobs, label: "全部岗位", href: "/", aliases: "负责的岗位 岗位投递" },
      jobs,
    ];
    if (access !== "hr") return [
      { id: "workspace", label: "确认企业身份", group: "企业", href: "/?switch=1", aliases: "切换身份 企业空间" },
      jobs,
    ];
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
      { id: "schedule", label: "面试预约", group: "招聘", href: "/recruitment?queue=all#schedule", aliases: "约面 认领 发邀请" },
      { id: "score", label: "面试评分", group: "招聘", href: "/recruitment#score", aliases: "打分 评分草稿" },
      { id: "results", label: "结果与反馈", group: "招聘", href: "/recruitment#results", aliases: "反馈 留言 发结果" },
      { id: "archive", label: "归档查询", group: "招聘", href: "/recruitment#archive", aliases: "已归档" },
    ];
  }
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
    { id: "tracking", label: "投递记录", group: "投递", href: "/applications?tab=tracking", aliases: "面试邀请 改期 回执 结果 反馈 撤回" },
    {
      id: "skills",
      label: "技能全景",
      group: "报告",
      href: "/skills",
      aliases: "技能 技能全景 技能版图 材料支持",
    },
    {
      id: "interview",
      label: "面试练习",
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

export function assistantPage(pathname: string, role?: UserRole, access?: Access) {
  if (isAssistantGuest(role))
    return {
      title: "智能捷聘助手",
      greeting: "访客可以看公开岗位和示例。管理岗位、查看获授权的投递，请先登录企业账号。",
      prompts: ["企业如何管理岗位？", "去哪里找岗位？", "怎么看公开示例？"],
      placeholder: "问公开岗位、示例或登录入口",
    };
  if (role === "enterprise" && access === "owner") return {
    title: "企业管理助手",
    greeting: "我可以带你邀请成员、分配部门和岗位。",
    prompts: ["如何邀请成员？", "怎么分配岗位？"],
    placeholder: "问成员、部门或岗位分工",
  };
  if (role === "enterprise" && access === "reviewer") return {
    title: "技术核验助手",
    greeting: "我可以带你认领候选人、看项目原文或填写评分。",
    prompts: ["如何核对候选人的证据？", "如何发起约面？", "怎么保存评分草稿？"],
    placeholder: "问核验、约面或评分",
  };
  if (role === "enterprise" && access !== "hr") return {
    title: "企业助手",
    greeting: "先确认你在哪家企业、负责哪项工作。",
    prompts: ["确认企业身份"],
    placeholder: "问企业身份或公开岗位",
  };
  if (role === "enterprise")
    return {
      title: "企业核验助手",
      greeting: applicationBoardPath.test(pathname)
        ? "正在看这个岗位的投递吗？我可以带你查候选人证据或做双人对照。"
        : "我可以带你安排面试、填写评分、发送结果。",
      prompts: applicationBoardPath.test(pathname)
        ? ["如何核对候选人的证据？", "如何做双人对照？", "查看我的在招岗位"]
        : ["如何安排面试？", "怎么保存评分草稿？", "如何发送结果？"],
      placeholder: "问岗位、候选人或核验流程",
    };
  if (role === "admin")
    return {
      title: "智能捷聘助手",
      greeting: "我可以带你查看匹配报告和岗位管理。",
      prompts: ["如何查看匹配报告？", "打开岗位管理"],
      placeholder: "问岗位或报告",
    };
  const inReport = role === "student" && reportPath.test(pathname);
  const inMaterials =
    pathname === "/portfolio" || pathname.startsWith("/materials/");
  return {
    title: "智能捷聘助手",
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

function savedComparison(reportId: string): AssistantCommand {
  return {id: "evidence", group: "报告", label: "查看岗位对照", aliases: "", href: `/reports/${reportId}#report-matching`};
}

export async function answerAssistant(
  question: string,
  {
    pathname,
    role,
    access,
    previousReportId,
    lastPlan,
    latestReport,
    readReport,
    searchSources,
  }: {
    pathname: string;
    role?: UserRole;
    access?: Access;
    previousReportId?: string;
    lastPlan: () => Promise<string | null>;
    latestReport: (jobId?: string) => Promise<Pick<ReportSummary, "id" | "jobTitle" | "jobId"> | undefined>;
    readReport: (id: string) => Promise<ReportReading>;
    searchSources: (question: string, reportId: string, materials: MatchReport["materials"]) => Promise<AssistantReply>;
  },
): Promise<AssistantReply> {
  const currentReport = role === "student" ? pathname.match(reportPath)?.[1] : undefined;
  const jobId = role === "student" ? pathname.match(/^\/jobs\/([0-9a-f-]{36})$/i)?.[1] : undefined;
  let reportId = currentReport ?? (role === "student" && !jobId ? previousReportId : undefined);
  const commands = assistantCommands(reportId ? `/reports/${reportId}` : pathname, role, access);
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
      text: "智能捷聘把项目和岗位要求逐项对照，学生能找出还要补的材料，企业能核对获授权的作品。可以先看公开示例。",
      actions: actions("jobs", "demo"),
    };
  }

  // Match whole navigation requests only. An extra name, outcome or code question
  // must not turn a personal or technical question into a generic how-to.
  const operation = question.trim().replace(/[？?！!。]+$/u, "").replace(/\s+/g, "")
    .replace(/^(?:请问|请告诉我|麻烦问一下)/, "").replace(/^(?:我想|我要|我该|我(?=怎|如何|在哪))/, "")
    .replace(/(?:要?怎么(?:样)?|怎样|如何|在哪[里儿]?|去哪里|哪里)/, "")
    .replace(/(?:呢|呀|啊)$/, "");
  const scheduling = /^(?:(?:安排|发起|申请|认领|处理|预约)(?:一次)?(?:面试|约面|约面请求)|约面|面试预约|约面待办|(?:给候选人)?(?:发送|发|发出)(?:面试)?邀请|面试邀请(?:发|发送))$/.test(operation);
  const scoring = /^(?:(?:填写|提交|保存|修改|查看)?(?:面试|技术|HR)?(?:评分|打分)(?:草稿|保存|提交)?|给候选人打分|保存草稿|面试后打分|完成面试|确认结束|确认面试完成)$/i.test(operation);
  const results = /^(?:(?:确认|发|发送|写|填写|给候选人发|给求职者发)?(?:最终|面试|招聘|企业)?(?:结果|反馈|留言)(?:发|发送)?|结果与反馈|通知候选人)$/.test(operation);
  const archive = /^(?:(?:查看|查询|查找)?(?:已)?归档(?:记录|查询|投递|候选人)?|把候选人归档)$/.test(operation);
  const verify = /^(?:核对|核验|查看|看|认领)(?:候选人|投递)(?:的)?(?:证据|项目|原文|材料)?$/.test(operation);
  const compare = /^(?:做|进行|打开|查看)?(?:双人|a\/b)对照$/i.test(operation);
  if (role === "enterprise") {
    if (access === "owner") {
      if (/^(?:邀请成员|添加成员|(?:生成|创建|复制)邀请链接|成员邀请|邀请HR|邀请技术部)$/i.test(operation))
        return { text: "打开「成员邀请」，先邀请 HR。核对分工后，把一次性邀请链接发给同事。", actions: actions("invite") };
      if (/^(?:岗位分工|分配岗位|分配部门|给岗位分配部门|岗位分配)$/.test(operation))
        return { text: "在「团队成员与分工」找到岗位，选择负责核验的部门，点「保存分工」。", actions: actions("team") };
    }
    if (access === "reviewer") {
      if (scoring) return {
        text: operation.includes("草稿")
          ? "在「面试评分」打开本轮，填写分数后点「保存草稿」。双方提交后才能互看。"
          : "在「面试安排」点「查看面试」。面试后任一方点「确认结束」，双方即可独立评分。按岗位要求打分，双方提交后才能互看。",
        actions: actions(operation.includes("草稿") ? "rating" : "interviews"),
      };
      if (scheduling) return {
        text: "在「我负责的」打开已认领的投递，核对项目后向 HR 提交约面请求。由 HR 向候选人发邀请。",
        actions: actions("mine-review"),
      };
      if (verify) return {
        text: "先在「待认领」认领，再从「我负责的」打开投递。点有材料依据的技能，查看对应原文。",
        actions: actions("review", "mine-review"),
      };
    }
    if (access === "hr") {
      if (/^(?:发布|新建|创建)(?:新)?岗位$/.test(operation)) return {
        text: "在「岗位列表」点「发布新岗位」。填好岗位信息和要求，发布后再核对部门分工。",
        actions: actions("new"),
      };
      if (/^(?:认领候选人|认领投递|认领反馈)$/.test(operation)) return {
        text: "用人部门发起的约面可在「面试预约」认领。需要直接回复的投递，在「结果与反馈」查看待认领反馈。",
        actions: actions("schedule", "results"),
      };
      if (scheduling) return {
        text: "在「面试预约」查看用人部门的请求。待认领的先认领，核对时间和地点，再确认发送邀请。",
        actions: actions("schedule"),
      };
      if (scoring) return {
        text: "面试后任一方确认结束，就能在「面试评分」评价沟通、应变、学习和责任感。可以先存草稿，双方提交后才能互看。",
        actions: actions("score"),
      };
      if (results) return {
        text: "在「结果与反馈」选择你负责的投递，核对结果和选填留言，点「预览并发送结果」。只发送结果和留言，发出后不能修改。",
        actions: actions("results"),
      };
      if (archive) return {
        text: "在「结果与反馈」核对已发送的结果，再确认归档。已归档的投递可在「归档查询」查看。",
        actions: actions("archive", "results"),
      };
    }
    if (access !== "hr" && (scheduling || scoring || results || archive || verify || compare || operation === "发布岗位")) {
      if (!access) return { text: "请先确认企业身份，再查看你能处理的任务。", actions: actions("workspace") };
      return access === "owner"
        ? { text: "请由负责招聘的同事处理。企业管理员可在「团队成员与分工」核对分工。", actions: actions("team") }
        : { text: "这项操作由 HR 负责。你可以在候选人核验查看自己的任务。", actions: actions("review") };
    }
    if (access === "hr" && (verify || compare)) {
      const onBoard = applicationBoardPath.test(pathname);
      const entry = onBoard
        ? {
            ...actions("applications")[0],
            href: pathname,
            actionLabel: "核对本岗位投递",
          }
        : actions("applications")[0];
      return {
        text: compare
          ? "在同一岗位的投递中选择两位已授权的候选人，再点「双人对照」。需要两份你有权查看的材料。"
          : "从岗位列表点「查看投递」，打开你负责的候选人，按要求核对原文。团队进度不能代替材料授权。",
        actions: [entry],
      };
    }
    if (access === "hr" && /^(?:查看|看)?(?:我的)?(?:在招|已发布的?)?岗位$/.test(operation))
      return {
        text: "在「岗位列表」打开对应岗位，点「查看投递」。只有你有权查看的投递才能打开授权材料。",
        actions: actions("mine"),
      };
  } else {
    let savedTitle = "";
    const resultRequest = operation
      .replace(/^请?(?:帮我|给我)?(?:看一?下|查看|打开|看看|生成(?:一份)?|做一份|提供|找出|找)?(?:我的)?/, "");
    const wantsGaps = /^(?:(?:最近|最新|上次|这份|我的)(?:的)?(?:报告)?|报告)?(?:的)?(?:补证(?:建议|内容|清单)|补充材料建议|缺口|(?:我)?还?(?:需要|应该|要|先|优先)?(?:补|补充|缺)(?:什么|哪些)(?:材料|证明|证据)?)$/.test(resultRequest);
    if (role === "student") {
      if (/^(?:(?:上次|最新|有效|之前|已有)的?)?(?:AI)?(?:职业规划|职业方向|学习计划|学习优先级|(?:我)?适合什么(?:岗位|方向)|(?:我)?(?:该|应该)?(?:优先|先)学什么)(?:结果|建议)?$/i.test(resultRequest)) {
        const plan = {id: "career", label: "职业规划", group: "求职", aliases: "", href: "/recommendations?plan=1"};
        try {
          const id = await lastPlan();
          if (id) return {
            text: "已保存一份有效的职业规划。点开可以看适合的方向、推荐理由和学习重点。",
            actions: [{...plan, actionLabel: "查看上次有效规划", href: `/recommendations?returnPlan=${encodeURIComponent(id)}`}],
          };
          return {text: "还没有可查看的职业规划。选好材料并确认发送范围后，就能生成。", actions: [plan]};
        } catch {
          return {text: "暂时查不到上次的规划。请打开职业规划再试。", actions: [plan]};
        }
      }
      const wantsReport = /^(?:(?:最近|最新|上次|这份|已有)的?)?(?:岗位|匹配|岗位匹配|求职)?报告(?:证据|结果)?$/.test(resultRequest);
      const thisReport = resultRequest.startsWith("这份");
      if ((wantsReport || wantsGaps) && (reportId || !thisReport)) {
        const latest = /^(?:最近|最新|上次)/.test(resultRequest);
        if (latest || !reportId || (wantsReport && !currentReport && !thisReport)) {
          const saved = await latestReport(jobId);
          if (!saved) return {
            text: jobId ? "这个岗位还没有报告。选好材料后，可以在本页做岗位对照。" :
              "还没有可查看的报告。先选一个岗位，用简历和项目做对照。",
            actions: jobId ? actions("reports") : actions("jobs"),
          };
          reportId = saved.id;
          savedTitle = `最近的「${displayJobTitle(saved.jobTitle, saved.jobId)}」报告`;
        }
        if (wantsReport && reportId) return {
          text: `${savedTitle || "这份报告"}已保存，用的是当时选的材料。可以直接查看岗位要求和材料依据。`,
          actions: [savedComparison(reportId), ...actions("reports")],
          reportId,
        };
      }
      if (/^(?:补充?|补交|补传|上传补充)(?:项目)?(?:材料|证据|证明|证)$|^(?:项目)?材料补充?$/.test(operation)) return {
        text: "打开对应报告的「补充项目证明」，找到要补的技能，在这项要求旁上传材料。已投递的材料不会自动替换。",
        actions: actions(reportId ? "supplement" : "reports"),
      };
      if (/^(?:授权投递|投递授权|投递(?:简历|岗位)?|授权(?:给企业)?|查看授权|申请岗位|投简历)$/.test(operation)) return {
        text: "打开目标岗位的报告，点「投递授权」。先核对企业、全部材料和下载范围，确认后再投递。已投递的报告可点「查看授权」。",
        actions: actions(reportId ? "sharing" : "reports"),
      };
      if (/^(?:撤回|取消)(?:投递|授权|投递授权)$|^投递撤回$/.test(operation)) return {
        text: "在「投递记录」打开对应岗位，查看撤回提示后再确认。未完成的面试会取消，已下载的副本无法收回。",
        actions: actions("tracking"),
      };
      if (/^(?:(?:回|回复|答复|回应|接受|拒绝|确认|查看|处理)(?:企业)?(?:面试|约面)(?:邀请|安排)?|(?:面试|约面)(?:邀请)?(?:回|回复|答复|改期|申请改期|确认)|申请(?:面试)?改期|确认参加|放弃面试|改期|回执)$/.test(operation)) return {
        text: "在「投递记录」打开对应邀请，可确认参加、申请改期或放弃面试。放弃只取消本轮，投递仍保留。",
        actions: actions("tracking"),
      };
      if (/^(?:看|查看|查|查询|找)?(?:企业|招聘|面试|投递|求职)?(?:反馈|结果|进度|记录|留言|回复)(?:看|查看|查|查询)?$/.test(operation) || operation === "查看我的投递记录") return {
        text: "打开「投递记录」，选择对应岗位。企业发来的邀请、结果和留言都可以在这里查看。",
        actions: actions("tracking"),
      };
      if (/^(?:开始|做|练习|参加|进入|打开|继续|查看)?(?:AI)?(?:模拟面试|面试练习|练习|练习记录|面试点评|练习结果|模拟面试结果)(?:开始|练习)?$/i.test(operation)) return {
        text: "在「面试练习」选岗位和要求，点「开始练习」，确认发送范围后再出题。已完成的点评在「我的练习」里，练习不会发给企业。",
        actions: actions("interview"),
      };
    }
    const asksGaps = wantsGaps || /补证|怎么补|先补|缺口|缺.*(材料|证据)|补.*材料/.test(
      question,
    );
    const asksSources = /来源|原文|引用|材料版本/.test(question);
    const explicitLine = /哪[一几]?行|哪[段条份].*(?:代码|依据|记录)|第\s*\d+\s*行/.test(question);
    const asksForPassage = /为什么|为何|会怎样|会怎么|会如何|会发生|会.{0,12}吗|断言|用例|状态码|报错|怎么处理|如何处理|返回|运行记录|跑(?:过|了|通)|\btest_\w+/i.test(question);
    if (role === "student" && reportPath.test(pathname) && reportId && (explicitLine || (asksForPassage && !asksGaps))) {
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
      const counts = `${savedTitle ? savedTitle + "\n" : ""}${total} 项要求中，${supported.length} 项有项目依据，${gaps.length} 项待补充${other.length ? `，另有 ${other.length} 项未覆盖或需复核` : ""}。`;
      const first = gaps[0];
      const priority = first && displayFixtureText(first.skill || first.requirementTitle).replace(/[。！]$/, "");
      return {
        text: first
          ? `${counts}\n先看「${priority}」。${first.verdict === "claimed_only" ? "简历提过这项，项目材料里还缺证明。" : ""}`
          : total
            ? `${counts}可以打开岗位对照逐项核对。`
            : "这份报告暂时没有逐项要求可供核对。",
        actions: first
          ? [
              { id: "supplement", label: "补充项目证明", group: "报告", aliases: "", actionLabel: "去补充证明",
                href: `/reports/${reportId}#supplement-${encodeURIComponent(first.requirementId)}` },
              {
                id: `requirement-${first.requirementId}`,
                label: "优先补充项",
                group: "报告",
                href: `/reports/${reportId}#requirement-${encodeURIComponent(first.requirementId)}`,
                aliases: "",
                actionLabel: "查看这项要求",
              },
            ]
          : [savedComparison(reportId)],
        reportId,
      };
    }
    if (
      role !== "admin" &&
      /^(?:上传|添加)(?:简历和项目|简历|项目|材料)$/.test(operation)
    )
      return {
        text: "打开「我的材料」，点「添加材料」，再选「上传简历」或「上传项目」。材料处理完成后，就可以从岗位页选用它做对照。",
        actions: actions("portfolio"),
      };
    if (
      role !== "admin" &&
      /^(?:用材料)?(?:做岗位对照|生成(?:岗位|匹配)?报告)$/.test(operation)
    )
      return {
        text: "材料处理完成后，从「发现岗位」打开目标岗位，选择已上传的简历和项目做对照。生成的结果会保存在「我的报告」。",
        actions: actions("jobs", "reports"),
      };
    if (/^(?:看|查看|打开)?(?:我的|岗位|匹配)?报告(?:证据)?$/.test(operation))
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
