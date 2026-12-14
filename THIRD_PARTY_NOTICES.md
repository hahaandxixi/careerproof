# CareerProof 第三方依赖清单

更新日期：2026-11-26。

版本来自当前 `backend/pyproject.toml`、锁定运行环境元数据与 `jianli/package-lock.json`，
以下只列直接依赖；许可证标识来自对应包元数据与官方发行声明，分发构建时随包保留各自完整许可证文本。

## 后端生产依赖

| 依赖 | 锁定版本 | 许可证标识 |
| --- | --- | --- |
| fastapi | 0.143.0 | MIT |
| starlette | 1.3.1 | BSD-3-Clause |
| uvicorn[standard] | 0.35.0 | BSD-3-Clause |
| pydantic | 2.11.7 | MIT |
| pydantic-settings | 2.10.1 | MIT |
| sqlalchemy[asyncio] | 2.0.43 | MIT |
| alembic | 1.16.5 | MIT |
| Mako | 1.4.2 | MIT |
| asyncpg | 0.30.0 | Apache-2.0 |
| pgvector | 0.4.1 | MIT |
| PyJWT | 2.15.0 | MIT |
| pwdlib[argon2] | 0.2.1 | MIT |
| python-multipart | 0.0.31 | Apache-2.0 |
| email-validator | 2.2.0 | Unlicense |
| httpx | 0.28.1 | BSD-3-Clause |
| pypdf | 7.2.0 | BSD-3-Clause |
| pypdfium2 | 5.15.2 | Apache-2.0 / BSD-3-Clause（随包附带 PDFium 及捆绑依赖许可文本） |
| python-docx | 1.2.0 | MIT |
| rapidocr | 3.9.2 | Apache-2.0 |
| onnxruntime | 1.30.0 | MIT License |
| Pillow | 12.3.0 | MIT-CMU |
| fastembed | 0.8.1 | Apache-2.0 |

## 后端可选 MCP 依赖

| 依赖 | 锁定版本 | 许可证标识 |
| --- | --- | --- |
| mcp | 1.30.0 | MIT |
| sse-starlette | 3.0.3 | BSD-3-Clause |
| starlette | 1.3.1 | BSD-3-Clause |

## 后端开发依赖

| 依赖 | 锁定版本 | 许可证标识 |
| --- | --- | --- |
| aiosqlite | 0.21.0 | MIT |
| pytest | 9.0.3 | MIT |
| pytest-asyncio | 1.4.0 | Apache-2.0 |
| pip | 26.2.1 | MIT |
| ruff | 0.12.12 | MIT |

## 前端直接依赖

| 依赖 | 锁定版本 | 许可证标识 |
| --- | --- | --- |
| next | 15.5.27 | MIT |
| react | 19.0.0 | MIT |
| react-dom | 19.0.0 | MIT |
| @types/node | 22.20.1 | MIT |
| @types/react | 19.2.18 | MIT |
| @types/react-dom | 19.2.5 | MIT |
| autoprefixer | 10.5.4 | MIT |
| postcss | 8.5.26 | MIT |
| tailwindcss | 3.4.19 | MIT |
| typescript | 5.9.3 | Apache-2.0 |

## 许可与合规状态

- 本仓库根目录已配置 `LICENSE`（MIT License，版权归属 `Team jz (CareerProof)`）。
- 后端 PDF 解析与扫描件栅格化已彻底移除 AGPL-3.0 协议的 PDF 解析组件，统一替换为宽松许可组合：
  - `pypdf==7.2.0`（BSD-3-Clause）：负责 PDF 打开、加密检测与原生页面文本提取；
  - `pypdfium2==5.15.2`（Apache-2.0 / BSD-3-Clause，随发行包保留 PDFium 及相关第三方构建许可文本）：负责无文本扫描页的光栅化渲染。
- 根据 [pypdfium2 官方许可与线程说明](https://pypdfium2.readthedocs.io/en/stable/python_api.html#incompatibility-with-threading)，PDFium 不支持多线程并发调用；系统在 `backend/app/tools/document_parser.py` 中通过独立单线程子进程隔离执行 `pypdfium2` 渲染，并在 `app.services.task_runner` 中延续进程级解析隔离，避免线程安全问题，同时在二进制/源码包分发时随 `pypdfium2` 保留附带许可文件。
