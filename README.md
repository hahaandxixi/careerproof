# 职证 CareerProof V3

求职者上传一份简历或项目，先看哪些岗位用得上这些材料。选定岗位后，可以逐条核对项目原文、补充新版，再决定把哪些内容交给企业。

## 先走完一次投递

1. 用人部门先发布一个有明确要求的岗位。HR 用独立账号接受该企业的邀请。
2. 求职者从首页点「上传材料，查看匹配岗位」。登录后选简历或项目。先传项目也能看岗位，点进详情后可以补传简历，解析完成会回到刚才的岗位。
3. 核对材料版本，点「生成岗位匹配报告」。站内规则处理完会自动打开报告。展开要求可以看到引用的文件和行号，点「补充项目证明」可以提交新版。新旧报告分别保存。
4. 在「投递授权」核对企业、材料和下载范围。只分享项目时，企业无法下载简历，也看不到完整报告和评分。确认后才会投递。
5. 用人部门核对后转交 HR。HR 在招聘管理里预约、评分、发站内结果和归档。求职者在「投递记录」看结果或撤回授权。撤回只能阻止后续访问，收不回已经下载的文件。

## 使用说明

- [新机安装和启动](#本地启动)与[账号、材料和常见问题](docs/guides/使用与启动.md)
- [三角色操作与验收](docs/guides/功能演示.md)和[交付检查](docs/guides/比赛交付.md)
- [全部文档](docs/README.md)、[当前接力](https://github.com/hahaandxixi/careerproof/blob/main/docs/当前接力.md)和[任务清单](https://github.com/hahaandxixi/careerproof/blob/main/docs/任务清单.md)。后两个开发入口不随源码包分发。

## 当前实现与边界

- **推荐**说明材料和哪些要求相关。只传项目时可以预览，尚未生成逐项报告。默认上传和匹配在站内完成。
- **报告**固定当时的岗位要求和材料版本。代码片段能定位到某个实现，不能证明实际运行效果或作者身份。未识别的项目还需人工核对。
- **AI 解读**由求职者在报告中另行确认。页面说明发给 DeepSeek 的内容，参考历史报告默认关闭。解读单独保存，不能替用户提交实测记录。调用失败时原报告仍可查阅。
- **招聘**按投递授权范围工作。转交前 HR 无权读取该投递，转交不会扩大原授权。站内结果与企业内部评分分开。
- **使用统计**只记录流程编号、材料类别、步骤与时间。管理员可查看汇总。测试数据不能说明真实注册流失率，上传仍要登录。

详细边界见[证据与产品能力](docs/guides/证据与产品能力.md)和[AI 与数据边界](docs/guides/AI与数据边界.md)。

## 架构

- **前端** `jianli/`：Next.js 15 App Router + React 19 + TypeScript（strict）+ Tailwind。页面只做展示与交互，产品判断一律来自后端返回的结构化结果。
- **接口层** `backend/app/api/v1/`：FastAPI 路由与请求校验，统一 `ApiResponse` 封装与分页契约。
- **业务层** `backend/app/services/`：匹配、投递、补证、通知、报告等业务规则；异步分析任务用数据库租约（CAS + `run_token`）保证同一任务只有一个执行者，进度经 SSE 推送。
- **数据层** `backend/app/repositories/`：SQLAlchemy 2.0 异步仓储；PostgreSQL 17 + pgvector 存放证据向量，结构变更走 Alembic 迁移。
- **Agent 层** `backend/app/agents/`：证据工作流、受控模型调用（`provider`）、统一请求预算（`input_budget`）、缺口文案守卫（`evidence_scope`）。
- **工具层** `backend/app/tools/`：规则匹配、代码分析、静态与混合检索、规则叙述生成。
- **离线验证** `backend/evals/`：证据复核、预算对账、源码等价、源码包构建等只读校验脚本，可脱离网站单独运行。

材料解析后，推荐清单与岗位详情共用选定版本。匹配任务先保存站内报告。另行同意的解读经过引用和内容校验，结果不覆盖旧报告。企业仅读取投递时明确授权的内容。

## 本地启动

新电脑请用 Windows、Python 3.12、Node.js 22.23.1 和已启动的 Docker Desktop。建议把项目放在较短的目录下。第一次使用时，从仓库根目录打开 PowerShell，完成以下准备。

~~~powershell
Set-Location backend
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -e ".[dev,mcp]"
if (!(Test-Path .env)) { Copy-Item .env.example .env }
Set-Location ..\jianli
npm ci
Set-Location ..
~~~

按[后端配置说明](backend/README.md)核对本机数据库、存储路径和密钥设置。每台电脑单独配置，勿将配置文件提交到仓库。先看规则报告时可在本机配置中设 `AI_EXTERNAL_ENABLED=false`，无需填写外部模型密钥。确认数据库为本次使用的实例后运行 **Start-Local.cmd**，等待就绪后打开[职证首页](http://127.0.0.1:3000)。后端使用 8000 端口。用完运行 **Stop-Local.cmd**。

首次体验可先查看[示例报告](http://127.0.0.1:3000/demo/enterprise-scenario)。需要使用外部模型时，在本机配置后端密钥并确认本次材料外发范围。开发和测试请使用虚构材料。

已有 V1 本机环境使用独立的 3140 和 8140 端口。仅在保留原配置、原数据库和已选择构建的电脑上按[旧环境说明](docs/guides/使用与启动.md#本机-v1-日常入口)操作。

## 团队

- 学校：广州软件学院
- 组别：B 组
- 团队成员：江博、郑振南
- 指导教师：杨斌

联系方式以报名系统收录为准，不写入仓库。开发过程中使用了 Codex、CodeBuddy、ZCode、Antigravity 和 DeepSeek Harness 等工具，辅助需求整理、实现与审阅。参赛成员负责理解代码、复核结果及完成原创性披露。

## 开发与比赛交付

- [前端开发说明](jianli/README.md)、[后端开发说明](backend/README.md)。
- [赛前验收与提交资料](docs/guides/比赛交付.md)。
- [AI 用量与隐私](docs/guides/AI与数据边界.md)、[第三方依赖](THIRD_PARTY_NOTICES.md)。
- [技术文档与演示视频的生成、交付位置](docs/guides/比赛交付.md)。PDF、MP4单独交付，不随源码包附送。

本仓库已公开，评审可直接在 GitHub 查看源码，无需申请访问权限。参赛版本以比赛提交表中的源码包为准。

源码许可见 [LICENSE](LICENSE)，第三方依赖见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。现有PDF是历史候选稿，最终需与冻结提交同步并由成员确认。在线部署为可选项。独立语义复核、独立检索标注与全鼠标点击验收仍须按当前矩阵完成，不用程序校验替代。

仓库从 2026-09-17 的真实基线开始保留提交历史，不回填记录。不得提交 `.env`、凭据、真实简历、上传目录或未经确认的外部评估报告。
