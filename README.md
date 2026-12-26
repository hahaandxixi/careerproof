# 智能捷聘

第九届传智杯 · AI WEB网页开发挑战赛 · 全国总决赛

一笔订单分两次退款，算月留存时该怎么处理？面试官在候选人画像的“岗位对照”里点开 SQL，可以找到简历里关联订单和退款记录的那句话，再顺着这句话追问。面试后，AI 根据用人部门和 HR 的两份评价起草报告。HR 核对原话、确认归档，再把结果发给求职者。

[在线体验](https://39.96.28.228/) · [公开岗位](https://39.96.28.228/jobs/90c3e311-f191-4b1e-b11b-4511bd195f12) · [国赛视频](https://www.bilibili.com/video/BV14eS3zpE4s/)

**在线体验**　从《00-评委体验指南》任选一组，可以对照两份简历、查看推荐理由和面试日程。为保留三组记录，评审账号不能投递、下载简历或发邀请。完整招聘过程见国赛视频。

**本地运行**　克隆[代码仓库](https://github.com/hahaandxixi/careerproof)或解压《02-项目源码》，按下文从空库启动。用自己创建的普通账号可以走完投递、约面、评价和归档。评审站另有账号权限和模型费用限制，区别见 [部署说明](deployment/README.md)。

## 团队与版本

广州软件学院 · B 组 · jz 团队。团队成员为江博、郑振南，指导教师为杨斌。《智能捷聘》从团队省赛作品《职证 CareerProof》继续开发，部分模块、配置键和数据库名沿用 CareerProof。[《职证》早期公开版](https://github.com/hahaandxixi/careerproof/tree/78d84777e99c86b363eac6425684e81fe48c6f36)保留在仓库历史中。代码许可见 [LICENSE](LICENSE)，第三方资料见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

国赛版基于 927 次开发提交。[最后一次应用提交](https://github.com/hahaandxixi/careerproof/commit/46cb726204ec22e391376921e632223711db8dcf)对应原编号 `16d4a0e1`。为保护开发者隐私，新增的 61 次提交隐藏了本机邮箱和两处开发目录，保留作者署名、时间、说明及提交关系。[提交对照表](COMMIT_INDEX.tsv)末列是 GitHub 上的编号。

[交付清单](SOURCE_MANIFEST.json)记录源码包中各文件的来源、大小和 SHA-256。GitHub 仓库另保留历次开发记录。评审账号见完整作品里的《00-评委体验指南》，与源码分开提供。

## 环境与结构

| 目录或文件 | 用途 |
| --- | --- |
| `jianli/src/app`、`src/components`、`src/lib`（均在 jianli 下） | Next.js 15、React 19、TypeScript 前端。通过同源路径 `/backend/api/v1` 访问后端 |
| `backend/app/api`、`services`、`agents`（均在 backend/app 下） | FastAPI 接口、授权与业务处理、模型调用和引文校验 |
| `backend/alembic`、`docker-compose.yml`（均在 backend 下） | 数据库版本迁移、PostgreSQL 17 与 pgvector。材料文件按版本保存在独立目录 |
| `contracts`、`backend/app/tests`、`backend/evals`、`jianli/tests` | 接口约定、业务测试、离线评测与前端测试 |
| `demo`、`docs/evidence`、`scripts` | 固定输入、测试所需的历史样本与辅助脚本，不会自动导入评审站 |
| `deployment` | 评审站的模型费用限制、账号权限及配套测试，标准安装无需应用补丁 |

推荐 Windows 10/11、PowerShell、Python 3.12、Node.js 22.23.1、npm 10 和已启动的 Docker Desktop（Linux 容器）。依赖版本见 [后端清单](backend/pyproject.toml)、[前端清单](jianli/package.json) 及 [前端锁文件](jianli/package-lock.json)。首次安装需下载依赖及数据库镜像。选择短路径解压，以下两个终端都从含本文件的源码根目录开始。

### 1. 准备隔离数据库和 Python 环境

确认本机 5432、8000、3001 端口空闲，项目名 `jiepinreview` 未被已有应用使用。本地示例库仅绑定回环地址。如自行提供 PostgreSQL，应选择独立的新库，安装 vector 扩展所需组件，并同步调整 `DATABASE_URL`。现有数据库无需执行这些步骤。

~~~powershell
Set-Location backend
docker compose -p jiepinreview up -d --wait postgres
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -e ".[dev,mcp]"
if (!(Test-Path -LiteralPath .env)) { Copy-Item -LiteralPath .env.example -Destination .env }
.\.venv\Scripts\python.exe -c "import secrets; print(secrets.token_urlsafe(48))"
~~~

用最后一条命令在本机生成的随机值替换 `backend/.env` 的 `JWT_SECRET`，该值只保存在本地。配置模板见 [backend/.env.example](backend/.env.example)。

| 变量 | 本地取值和用途 |
| --- | --- |
| `DATABASE_URL`、`STORAGE_BASE_DIR` | 新建上述容器时沿用模板连接串，文件目录设为 `./storage`。切换环境时同时隔离库与材料目录 |
| `APP_ENV`、`DEBUG`、`FRONTEND_ORIGINS` | 本地用 `development`，`DEBUG=false`，保留模板中的 3001 来源列表 |
| `AI_PROVIDER`、`DEEPSEEK_MODEL` | 评审配置分别为 `deepseek`、`deepseek-flash`。模板已含接口地址、超时与调用上限 |
| `AI_EXTERNAL_ENABLED`、`DEEPSEEK_API_KEY` | 需要联网推理时填入自己的服务端密钥并设为 `true`，按供应商计费。只浏览或做离线测试时设为 `false` 并留空密钥 |
| `OCR_ENABLED`、`SEMANTIC_RETRIEVAL_ENABLED` | 本次流程均设为 `false`，使用在线填写或有文字层的简历，无需预下载本地模型 |
| `AI_PER_REPORT_INPUT_TOKEN_LIMIT`、`AI_PER_REPORT_OUTPUT_TOKEN_LIMIT`、`AI_DAILY_*` | 沿用模板中的单份报告输入估算、输出与每日额度。独立安装的实际开销由所用密钥的持有人承担 |

### 2. 启动接口

在上一步的 `backend` 目录执行。迁移只指向刚准备的新库。用浏览器打开 [就绪检查](http://127.0.0.1:8000/api/v1/ready)，确认 `status` 为 `ready`，数据库和任务调度均就绪。

~~~powershell
.\.venv\Scripts\python.exe -m alembic upgrade head
.\.venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8000
~~~

### 3. 构建并启动网站

打开第二个终端。前端模板见 [jianli/.env.example](jianli/.env.example)。如修改后端地址，先设置 `BACKEND_ORIGIN` 再重新构建，前端无需模型密钥。

~~~powershell
Set-Location jianli
$env:BACKEND_ORIGIN = 'http://127.0.0.1:8000'
$env:NEXT_TELEMETRY_DISABLED = '1'
npm.cmd ci --no-audit --no-fund
npm.cmd run build
npm.cmd run start -- --hostname 127.0.0.1 --port 3001
~~~

访问 [本机入口](http://127.0.0.1:3001/)。关闭时在两个终端分别按 Ctrl+C，然后在 `backend` 运行 `docker compose -p jiepinreview stop postgres`。再次运行可复用本机数据。根目录另存有原开发环境启动脚本，使用上述手动流程即可。

## 从空库走完一次招聘

建议三个角色分别使用独立的浏览器配置文件，或退出当前账号再换人。只使用自备的、可授权的练习材料。

1. **HR 建立团队并发布岗位。** 注册企业账号并创建企业，保存本人的身份密钥。在团队管理中设置用人部门，生成该部门的加入码。部门同事注册并凭加入码加入，保存自己的身份密钥。加入码用于建立成员关系，个人密钥用于后续登录。HR 选择该部门，填写广州的“数据分析实习生”，提取并复核要求后发布。
2. **求职者获得推荐。** 注册求职者，填写专业和简历，在“岗位中心”打开“推荐岗位”，输入意向和城市。选择“AI 推荐”，按提示核对外发范围。检查推荐理由能否在简历中找到原句。也可通过“留存”搜索岗位。个人找岗不会产生投递。
3. **投递和同岗排序。** 选择简历直投时核对本次材料，作品可选。另一条路径是先生成匹配报告，再按报告实际引用的版本投递。两种投递都先交给用人部门初筛。可用多个求职者投同一岗位，按材料覆盖度查看前几名，同分时先投递的排在前面。无有效分析分的候选人单列在“待人工核对”。
4. **查看画像并约面。** 部门打开个人档案、岗位对照、面试评价和作品材料，对照原句完成初筛。HR 接手后在同一份授权材料上安排面试，求职者从投递记录回应邀请。
5. **分项评价和报告。** 完成面试后，部门填写专业分，HR 选择综合等级。各选多个标签生成评语，核对并提交。双方完成后，查看 AI 归纳的优势、待核实点及对应引文，按企业版式预览。
6. **归档和反馈。** HR 确认报告，本轮资料随之归档，可打印或保存为 PDF。HR 另行发送结果，求职者核对公开反馈。HR 再归档整次招聘，重开记录查看本轮材料。

可直接用于本地新岗位的描述

> 用 SQL 关联订单和退款记录，按渠道统计月留存，解释去重规则。用 Python 清洗缺失值，核对汇总结果。

可用于对应简历的经历片段

> 我用 SQL 关联订单和退款表，按订单编号去重后，按渠道计算每月留存。用 Python 清理缺失值并核对清洗前后的行数。

AI 只参与获得授权的分析。外部服务不可用、未授权或额度不足时，按页面状态使用站内匹配、人工核对或稍后重试。无有效分析分的候选人不计为零分。模型不会直接发布岗位、改变评分、决定录用或下发通知。

## 六项功能的代码入口

以下 Python 路径相对于 `backend/app/services/`，前端组件相对于 `jianli/src/components/`。

| 业务 | 主要文件 | 可复核行为 |
| --- | --- | --- |
| 个性化推荐 | `job_drafting.py`、`recommendation_ai.py` | 核对岗位原文和简历引句，限制返回岗位范围，暂停岗位退出推荐 |
| 同岗初筛 | `resume_screening.py`、`application_verification.py` | 简历可独立分析，按已确认要求加权，缺少有效分时保留人工入口 |
| 共享画像 | `application_scope.py`、`application_materials.py`、`RecruitmentDesk.tsx` | 以授权版本为依据，交接前限制 HR 读写，交接后按角色共享 |
| 独立双评 | `rating_comments.py`、`recruitment.py` | 标签组合生成可修改评语，专业分与综合等级分别记录 |
| 企业面试报告 | `round_reports.py`、`RoundReport.tsx` | 基于双方评价起草报告，复查引文，确认后可打印 |
| 资料归档 | `round_reports.py`、`recruitment_result.py`、`recruitment_feedback.py` | 已完成面试须先确认对应报告，分开处理轮次、反馈和整次归档 |

## 验证

在前端目录运行 `npm.cmd run typecheck` 和 `npm.cmd test`。较新版本 Node 若在帮助命令的标准错误中写出实验代理警告，可仅在离线测试终端设置 `$env:NODE_USE_ENV_PROXY='0'`。在后端目录用已安装依赖的虚拟环境执行下方命令，须保持本地配置独立、外部 AI 关闭且未设置 `CAREERPROOF_TEST_DATABASE_URL`。SQLite 跳过需 PostgreSQL 行锁的用例。并发专项只应在一次性测试库中运行。

~~~powershell
$env:AI_EXTERNAL_ENABLED='false'
$env:APP_ENV='test'
.\.venv\Scripts\python.exe -m pytest -q -rs app/tests/test_jobs_api.py app/tests/test_job_draft_coordinates.py app/tests/test_recommendation_contract_v25.py app/tests/test_recommendation_preview_v25.py app/tests/test_sql_order_recommendation.py app/tests/test_resume_screening.py app/tests/test_rating_comments.py app/tests/test_recruitment_v3.py app/tests/test_recruitment_result.py app/tests/test_recruitment_access.py app/tests/test_recruitment_feedback.py app/tests/test_interview_receipts.py app/tests/test_application_resubmission.py app/tests/test_application_verification.py app/tests/test_verification_workspace.py
~~~

确认真实模型工作时，恢复本地 DeepSeek 设置并重启后端。经授权后，检查返回的推荐理由、材料原句和报告记录，并区分站内规则与有模型回执的结果。前端构建、离线测试和真实推理分别验证。

## 交付范围与署名

开发过程中使用 Codex、CodeBuddy、ZCode、Hermes、Antigravity 和 DeepSeek Harness 辅助需求整理、实现与审阅。团队负责业务规则、取舍和结果复核。推理服务使用 DeepSeek，程序不附带模型权重或密钥。视频使用剪映的曼波配音。

本次交付附上[评审站费用控制与账号限制](deployment/README.md)，本地安装无需评审名单。开发机上的实验路径改为通用目录，相关模块默认关闭。交付时按仓库规则整理了 Python 代码排版和导入顺序，从现有接口重新导出了 OpenAPI 说明，并为当前源码保留了一份单独的离线回归输入。此前的样本和使用额度均未改动。
