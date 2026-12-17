# Parallax

[![CI](https://github.com/rillnn40-del/parallax/actions/workflows/ci.yml/badge.svg)](https://github.com/rillnn40-del/parallax/actions/workflows/ci.yml)
![Node.js >= 22.19](https://img.shields.io/badge/node-%3E%3D22.19-339933?logo=node.js&logoColor=white)
![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)

本地优先的**分支式角色扮演（RP）与个人智能体工作台**。以同一套 `Pi 1.8.0` 运行时统一承载沉浸式角色扮演、角色助手与通用对话，在保留树形分支隔离、大世界书混合检索与 SillyTavern 资产兼容的同时，安全扩展受控 MCP 工具、只读本地工作区与右侧阅读工作台。

## 设计取向（Why Parallax）

传统聊天与 RP 前端在长对话、超大设定集或引入外部工具时，往往面临四类问题：跨分支上下文串味、动态塞入设定破坏 KV 缓存、角色“读心”看到玩家独处秘密，以及外部工具权限失控。Parallax 围绕四条底线构建：

- **分支严格隔离**：全部 Prompt 编译、记忆召回、工具摘要与行内引用严格限定在 `root -> active_leaf_id` 单条祖先链，兄弟分支（Swipe / Fork / Loop-Fork）互不泄漏。
- **字节稳定前缀与按需查档**：小体量世界书自动锁定进静态前缀；大体量世界书仅写入精简目录或清单，常规对话保持零额外检索延迟并最大化 KV Prefix Caching 命中，需要时由模型通过只读工具按需查档。
- **权限不等于批准**：导入角色卡绝不能自动获得工具或文件权限；工具与目录访问按会话显式授权，提供三档审批策略与独立于消息树的执行记录台账，回切旧分支后的首次现实副作用始终要求人工确认。
- **本地优先与安全基线**：默认仅监听 `127.0.0.1`，提供 Host 白名单、同源写保护、出站 SSRF 防护、密钥全链路脱敏与生产单进程严格 CSP。

## 核心能力

- **三模式统一工作台与树形叙事**
  - **三种会话预设**：沉浸式角色扮演、角色助手（保留角色设定与世界书，去除 RP 叙事尾缀）、通用对话（不绑定角色卡与 RP 世界书），共用同一套流式运行时。
  - **完整树形分支编辑**：支持 Swipe、Fork、Loop-Fork（跨轮回记忆继承）、编辑、续写、帮写与精确中断回滚。仅可续写当前分支末尾且没有后续消息的助手回复。自动分流原生推理字段与 `<think>` 标签并分别计量。
  - **Token 用量**：在「工坊 → 模型连接 → 用量」查看今天、近 7 天或近 30 天的趋势及模型、会话明细。点击助手回复旁的用量可查看本次生成及续写记录。服务商未返回的用量以 `≈` 标注。统计从升级后开始，删除会话会一并清除其用量记录。
  - **零闪烁主界面与 3D 隔离**：`/app` 主工作台静态直引零加载闪烁；`/` 3D 展示页与记忆 3D 星图完全隔离在惰性分包内，不影响首屏加载。
- **SillyTavern 兼容、大世界书混合检索与认知隔离记忆**
  - **无损资产兼容**：支持 SillyTavern V1/V2/V3 角色卡（PNG / JSON）、世界书 JSON、用户人设（Persona）与带版本乐观锁（`412`）的 Prompt 预设编排；完整保留 `constant`、主次关键词、正则（`re2js`）、`sticky`、一跳递归与 `at_depth` 规则。
  - **减少单字误触发**：在世界书词条的「高级触发规则 → 忽略词组」填入容易误触发的词组。主关键词为“黑”时，填入“黑色，漆黑”可跳过颜色描写，同句单独提到“黑”仍能触发。仅对按字面匹配的单个汉字主关键词生效，清空即可恢复。小书若需严格按关键词触发，可将整本书设为「仅按需触发」。导出时使用 Parallax 扩展字段，其他客户端可能忽略此设置。
  - **超大世界书混合检索**：内置无外部词典依赖的多字段 BM25F（支持 ICU 中文分词与双字词面兜底）+ 精确余弦向量 + 统计尾部门控与连续融合排序，可选接 `/v1/rerank` 重排模型与保守拒答降噪；支持短码目录直读、必含词过滤、分段续读与增量向量重建。
  - **认知隔离记忆与图联想**：追加式祖先链记忆支持 `fact` / `belief` / `lie`、`holders` 防“读心”隔离、分支内覆写与受控图联想召回；回合确认后在后台异步抽取持久记忆与阶段剧情摘要。
- **MCP 服务接入与三档审批**
  - **本地与远程 MCP**：支持本地 `stdio` 程序与远程 Streamable HTTP 服务，具备版本绑定信任审阅、按需连接/断开、可选启动自动连接、自定义写只读请求头、压缩响应与显式代理支持。
  - **精细权限与三档审批**：按工具定义指纹单独授权，支持「请求批准（逐次确认）/ 自动批准（安全只读与用户显式标记的本机只读工具免确认）/ 完全访问（授权范围内自动执行）」，新会话与分叉默认回归「请求批准」。
  - **独立执行台账**：执行记录独立于消息树持久化，不因消息回滚篡改现实动作记录，并自动拦截失联或未知结果的盲目重试。
- **本地工作区与指定程序**
  - **严格路径边界**：支持登记本机目录并按会话授权只读浏览、元信息查看、片段读取与全文检索；统一拦截根目录、系统/用户敏感子目录、符号链接与 Windows NTFS 联接、隐藏点文件、密钥/数据库文件及超大二进制文件，不向对话历史或导出文件泄露宿主绝对路径。
  - **按需核验、不落盘原文**：文件引用仅保存元数据与内容指纹，重新打开时实时复核当前分支可见性、目录授权与磁盘变更提示。
  - **受控文本修改**：目录默认只读，可逐目录开启写入并按会话单独授权；模型只能新建、修改或替换文本（不删除文件），每次修改先生成差异预览、经批准后校验基线指纹与路径再落盘，并留存变更记录。
  - **指定程序**：仅能启动用户登记并确认信任的程序（固定路径、工作目录与参数，模型不能传入命令或额外参数），区分「已发出启动请求」与托管运行的退出码、受限输出及超时，结果留存为只读运行记录。
- **右侧分栏工作台与行内引用**
  - **多标签阅读器**：自动留存 MCP 受限展示结果并支持收藏、检索与删除；对结构化 JSON 自动解包为可读 Markdown 正文与安全外链列表（原文保留在独立标签）；支持懒加载代码语法高亮、一键复制与本地数学公式渲染。
  - **行内语义引用胶囊**：模型回复中的可信引用自动渲染为紧凑行内胶囊（本地文件显示文件名/行号，工具结果显示来源短名），点击直达右侧工作台对应片段。

## 系统概览

```mermaid
flowchart LR
    A["消息树分支 (root -> active_leaf)"] --> B["确定性 Prompt 编译 (静态前缀锁 + ST 规则 + 祖先记忆)"]
    B --> C["统一流式运行时 (Pi 1.8.0)"]
    C -.->|"按需查档"| D["世界书混合检索 (BM25F + 向量 + 可选 Rerank)"]
    C -.->|"审批门禁"| E["MCP 工具 / 本地工作区 / 指定程序"]
    E -.->|"行内引用 & 本地留存"| F["右侧分栏阅读工作台"]
    C --> G["回合落库 + 异步记忆整理与阶段摘要"]
```

### 仓库结构

- `packages/shared`（`@parallax/shared`）：Valibot 共享契约、SSE 帧定义、工具与工作区 DTO。
- `apps/server`（`@parallax/server`）：Hono 服务端、SQLite WAL 迁移（`0001–0031`）、Prompt 编译、世界书混合检索、记忆系统、MCP 运行时、本地工作区（只读与受控文本修改）、指定程序与 `pi-agent-core` / `pi-ai` 执行管道。
- `apps/web`（`@parallax/web`）：React 19 + Vite 8 + TanStack Router / Query + Tailwind CSS v4 暗色工作台，以及惰性隔离的 Three.js 3D 视图。

## 技术栈

- **运行时**：Node.js `>= 22.19.0`（见 `.nvmrc`）与 `pnpm@10.34.9`
- **后端**：Hono、SQLite WAL（`better-sqlite3` + `sqlite-vec`）、Valibot、`re2js`、`@modelcontextprotocol/client`、`@earendil-works/pi-agent-core@1.8.0` & `@earendil-works/pi-ai@1.8.0`
- **前端**：React 19、TypeScript、Vite 8、TanStack Router、TanStack Query、Tailwind CSS v4、Three.js（仅限惰性 3D 路由/标签）

## 快速开始

### 1. 下载便携包直接运行（Windows / Linux，免装 Node.js）

从 [GitHub Releases](https://github.com/rillnn40-del/parallax/releases)（或在 Actions 的 `Release Portable Bundles` 产物中）下载对应平台的便携包，**已内置官方 Node 22 运行时、前后端生产产物与预编译 SQLite 扩展**，解压即用：

- **Windows（`parallax-v*-win-x64.zip`）**：解压后双击 `start-parallax.bat` 启动，就绪后自动打开 `http://127.0.0.1:3001/app`（也支持 PowerShell 传参 `.\start-parallax.ps1 -Port 3101 -NoBrowser`）。
- **Linux（`parallax-v*-linux-x64.tar.gz`）**：解压后运行 `./start-parallax.sh`，浏览器访问 `http://127.0.0.1:3001/app`。

> 便携版数据默认保存在解压目录的 `data/parallax.db`（可复制 `.env.example` 为 `.env` 自定义端口或 `PARALLAX_DATA_DIR`）。后续升级时，**只需保留 `data/` 与 `.env`，替换其余程序文件即可**。

### 2. 从源码本地运行（单进程内嵌生产构建）

构建完成后，服务端会自动托管 `apps/web/dist` 并启用严格 CSP，只需运行单个 Node 进程：

```bash
# 可选：复制配置模板（启动时自动读取 .env，不覆盖显式环境变量）
cp .env.example .env

# 安装依赖（better-sqlite3 与 sqlite-vec 均使用预编译二进制，无需本机 C++ 编译器）
pnpm install

# 构建前后端产物
pnpm build

# 启动单进程服务
pnpm start
```

启动后访问工作台 `http://127.0.0.1:3001/app`（`/` 为 3D 展示页；日常使用建议在 `.env` 中通过 `PARALLAX_DATA_DIR` 将数据库存放在仓库之外）。如需在本地自行打包便携版，可执行 `pnpm build:portable`（输出至 `dist-portable/` 并自动执行洁净室冒烟校验）。

### 3. 开发模式（前后端热重载）

```bash
pnpm install
pnpm dev
```

开发模式下 Vite 运行在 `http://127.0.0.1:5173/app`，自动将 `/api` 与 `/media` 代理至后端（`127.0.0.1:3001`）。

### 环境变量（见 [.env.example](./.env.example)）

服务端启动时按 **显式环境变量 > `apps/server/.env` > 仓库根目录 `.env`** 优先级自动加载：

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `PARALLAX_HOST` | `127.0.0.1` | 监听地址（推荐保持回环地址） |
| `PARALLAX_PORT` | `3001` | 监听端口 |
| `PARALLAX_DATA_DIR` | `./data` | SQLite 数据库目录（源码启动时默认位于 `apps/server/data`，已排除出 Git） |
| `PARALLAX_OUTBOUND_PROXY` | 未设置 | 可选服务端专用出站代理 URL（前端仅暴露开关，代理地址不回传客户端） |
| `PARALLAX_WEB_DIST_DIR` | `apps/web/dist` | 可选生产静态资源目录覆盖 |

## 首次配置指南

### 1. 绑定模型槽位（供应商页面）

| 槽位 | UI 名称 | 必需 | 用途 |
| :--- | :--- | :---: | :--- |
| `chat` | 主对话 | **必需** | 角色扮演、助手对话、工具调用、续写与重掷 |
| `memory` | 记忆整理 | 可选 | 回合后异步记忆抽取与阶段摘要；未绑定时跟随主对话 |
| `director` | 离线索引 | 可选 | 世界书「重建索引」时的摘要与别名提炼；未绑定时顺延至 `memory -> chat` |
| `embedding` | 语义向量 | 可选 | OpenAI 兼容 / Google 向量接口；驱动世界书语义检索、记忆召回与 3D 记忆星图 |
| `rerank` | 重排模型 | 可选 | OpenAI 兼容 `/v1/rerank` 端点；对大世界书查档候选做二次精排 |
| `image` | 场景插画 | 预留 | 预留扩展槽位 |

### 2. 世界书检索模式

导入世界书后，若计划启用目录或语义查档，在世界书详情页点击 **「重建索引」** 即可离线生成增量摘要、别名与向量。会话上下文参数页提供四种检索模式：

| UI 选项 | 适用场景 | 特点 |
| :--- | :--- | :--- |
| **关键词规则**（默认） | 中小世界书、零工具开销 | 确定性 ST 关键词/正则/粘性触发，不调用工具 |
| **精简目录直读** | 中型世界书、已开启 Prefix Caching | 将精简短码目录写入静态前缀，按需一步精读 |
| **特征重写检索** | 超大世界书或紧凑上下文预算 | 静态前缀仅放极简主题清单，由混合检索 + 可选重排按需查档 |
| **目录与检索组合** | 跨百条中大型世界书且支持 Prefix Caching | 静态前缀承载前段目录，溢出条目由混合检索接管 |

### 3. 可选扩展：MCP 工具、本地工作区与指定程序

- **MCP 服务**：在工坊「工具」页登记本地程序或远程 HTTP 服务 → 审阅配置并确认信任 → 连接发现工具 → 按需开启全局或当前会话开关。
- **本地工作区**：在工坊「工具 → 工作区」页校验并登记本机目录（默认只读，可选开启写入）→ 确认受控文本去向说明 → 在需要的会话中单独开启对应目录及写入。
- **指定程序**：在工坊「工具 → 指定程序」页登记程序路径、工作目录与参数 → 审阅并确认信任 → 在需要的会话中单独开启。

## 验证命令与持续集成（CI）

本地跨平台（Linux / Windows / macOS）完整验证：

```bash
pnpm typecheck
pnpm lint
pnpm test
pnpm build
pnpm check:build
```

其中 `pnpm check:build` 会执行 3D 源码边界与首屏零 Three.js 分包校验，并在临时数据目录启动内嵌生产服务，实测 `/api/healthz` 与 `/app` 严格 CSP 响应。Windows PowerShell 5.1 下也可运行一键本地验证脚本：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "scripts/verify.ps1"
```

GitHub Actions 提供两条双平台（`ubuntu-latest` + `windows-latest`）自动化流水线：

- **持续集成**（[.github/workflows/ci.yml](./.github/workflows/ci.yml)）：推送 `main` 或发起 PR 时自动执行全仓类型检查、零警告 Lint、800+ 项单元与集成测试、前后端构建、3D 分包隔离校验与内嵌生产服务冒烟检查。
- **双端便携发版**（[.github/workflows/release.yml](./.github/workflows/release.yml)）：推送 `v*` 版本标签或在 Actions 页面手动触发时，并行构建 Linux 与 Windows 免环境便携包、执行洁净室冒烟验证，并在标签推送时自动发布 GitHub Release 与 `SHA256SUMS.txt`。

## 文档导航

- [ARCHITECTURE.md](./ARCHITECTURE.md) — 工作区目录、SQLite 单写者表归属、回合流水线、MCP/工作区机制与 API/SSE 契约
- [AGENTS.md](./AGENTS.md) — 运行环境要求与工程开发守则

## License

基于 [MIT License](./LICENSE) 开源。
