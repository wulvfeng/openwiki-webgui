# openwiki-webgui

> **OpenWiki 网页工作台 + DeepSeek Harness（DSH）插件。**
> 把仓库里的 `openwiki/` 知识库变成可浏览、可搜索、可看关系图谱的网页；同时**监控各项目的 OpenWiki 状态**——没有的可以一键**初始化**，已有的可以一键**增量更新**，两种任务都有**可视化实时进度**。**DSH 开启时随插件自动启动**，**DSH 不开启时用一条命令作为独立服务启动**——两种形态共用同一套内核与同一个网页。

---

## 为什么是两种形态

| 形态 | 启动方式 | 访问地址 | 适用场景 |
|---|---|---|---|
| **独立服务** | `openwiki-webgui serve` | `http://127.0.0.1:4399/` | 没开 DSH，或只想单独看 Wiki |
| **DSH 插件** | 随 DeepSeek Harness 加载 | `http://127.0.0.1:<DSH端口>/openwiki/`（DSH 侧栏「OpenWiki」面板）<br>`http://127.0.0.1:4399/openwiki/`（独立端口同样可开） | 在 DSH 里工作时顺手查知识库，并让 Agent 通过工具检索 Wiki |

两种形态不是两套代码：`lib/hub.mjs` 的 HTTP 请求处理器既被 `bin/openwiki-webgui.mjs` 直接监听，也被 `plugin/index.js` 挂到 DSH Web 服务器的 `/openwiki` 前缀路由上；`lib/web/` 下是同一份离线前端。**不启用 DSH 时完全不依赖 DSH 的任何包或进程。**

## 功能

- **多项目 Wiki 管理**：一个目录可以是项目根目录（含 `openwiki/`）、OpenWiki 目录本身（`openwiki/`），或包含多个项目的工作区目录（自动发现一级子目录）；尚未生成 Wiki 的项目也会列出并给出生成命令。
- **DSH 工作区自动发现**：自动读取 DeepSeek Harness 的工作区文件（`$DSH_HOME/storages/workspace.json`），把你在 DSH 中打开过的项目自动列入列表（带「DSH 自动」徽标和工作区标题），无需手动添加；手动添加的项目仍保存在本机 `config.json`，两类来源在「项目目录」中分组展示。不想显示某个 DSH 项目可以「忽略」（记录在 `config.json` 的 `dshIgnore`，可用 `OPENWIKI_WEBGUI_DSH_WORKSPACES=off` 关闭自动发现，或指定另一个工作区文件路径）。
- **路径失效自动检查**：每次刷新与后台轮询（4 秒）都会复查每个项目路径；路径已不存在（被移动/重命名/删除）的项目在列表、下拉框和项目栏中**灰显**并提示「路径不存在」，可一键忽略或移除，路径恢复后自动恢复显示。
- **OpenWiki 管理面板**（顶栏「管理」）：官方 CLI 运营能力的图形化入口——**定时调度 cron**（列表/暂停/恢复/删除）、**摄取 ingest**（作为任务接入进度抽屉）、**集成 integrations**（9 个宿主的安装状态矩阵 + 一键安装/卸载）、**个人大脑 personal**（内置项目，init/update 无需 Git 仓库）与连接器状态、**Wiki 工作区**（`openwiki link` 注册表展示）、**静态导出**（`visualize --export` 一键导出可部署目录）。
- **启动参数表单**：初始化/增量更新前可填 `--modelId` / `--language` / `--wiki-dir`（记忆上次输入，白名单校验），任务进度照常走抽屉。
- **Markdown 阅读器**：完整渲染 OpenWiki 的 OKF 页面（标题、列表、表格、引用、代码块、任务列表、链接），展示 `type` / `tags` / `description` / `verified` / `sources` 元信息；相对 `.md` 链接自动解析为页内跳转，页尾列出「链接到」与「被引用」。
- **全文搜索**：按标题、标签、描述、正文打分排序，带上下文摘要；按 `/` 聚焦搜索框，方向键选择，回车打开。
- **关系图谱**：Canvas 力导向图（按页面 `type` 着色），可拖动节点、滚轮缩放、拖空白平移、点击节点打开页面。
- **实时热更新**：监听 Wiki 目录变化（`fs.watch`，不可用时退回轮询签名比对），通过 SSE 通知页面自动刷新；无需手动刷新。
- **项目状态监控**：读取 Git HEAD（不调用 `git` 命令，兼容 `packed-refs` 与 worktree 的 `.git` 文件）、`.last-update.json`、`.run.json`，为每个项目标出 **未初始化 / 已是最新 / 有新提交待更新 / 上次未完成 / 任务运行中**，并展示页数、更新模型、更新时间与 HEAD 短提交。
- **一键初始化与增量更新**：未初始化的项目点「初始化 OpenWiki」运行 `openwiki --print --init`；已有 Wiki 的项目点「增量更新」运行 `openwiki --print --update`（有新提交或上次中断时按钮高亮为「增量更新（推荐）」）。自动校验 Git 仓库、CLI 可用性与任务互斥，运行中可随时取消（杀进程树）。
- **可视化实时进度**：右侧任务抽屉展示 5 步阶段条（准备 → 规划/检查变更 → 生成/更新页面 → 写入索引/重建链接 → 完成）、百分比进度条、`已完成/总页数`、当前正在生成的页面、页面级方格（完成/跳过/生成中/待生成）、成功结果或失败原因、可展开的实时日志与历史任务；项目栏与顶栏同步显示进度胶囊；通过 SSE 实时推送，页面内容随文件写入自动刷新。
- **主题**：跟随系统 / 浅色 / 深色三态切换，记忆在 `localStorage`。
- **离线可用**：前端零第三方库、无 CDN、无构建步骤；后端仅用 Node 内置模块。
- **DSH 集成**：内置侧栏「OpenWiki」面板（iframe 嵌入同源工作台，带刷新 / 新窗口打开），并注册 3 个 Agent 工具（见下文）。

## 架构

```
E:/.../openwiki-webgui
├── lib/                      # 零依赖 Node 内核（独立服务与插件共用）
│   ├── frontmatter.mjs       #   OKF YAML frontmatter 子集解析（嵌套映射/列表/行内集合）
│   ├── wiki.mjs              #   扫描页面、构建节点/边图谱、搜索、标题规则
│   ├── openwiki-state.mjs    #   Git HEAD / .last-update.json / .run.json 读取与新鲜度派生
│   ├── jobs.mjs              #   OpenWiki CLI 解析与任务管理（init/update、进度解析、取消、历史）
│   ├── store.mjs             #   项目目录注册表、Wiki 发现、图谱缓存、文件监听、reload 事件
│   ├── hub.mjs               #   HTTP 服务（API + 静态资源 + SSE + Host/Origin 校验 + 端口顺延）
│   └── web/                  #   离线前端：index.html / style.css / app.js / favicon.svg
├── plugin/                   # DSH 0.4 插件（组合包）
│   ├── index.js              #   宿主半部：Config 校验、启动 hub、挂载 DSH 路由、注册工具、生命周期
│   ├── client.cjs            #   Web 客户端半部：侧栏入口 + 主面板（iframe）
│   └── cordis.patch.yml      #   组合包层：插入插件行
├── bin/
│   ├── openwiki-webgui.mjs   # 独立服务 CLI：serve / add / remove / list / status
│   └── openwiki-webgui.cmd   # Windows 启动器（GBK + CRLF）
├── start-standalone.cmd      # Windows 双击启动独立服务并打开浏览器
├── tests/                    # 自测：selftest.mjs / helpers.mjs / fake-openwiki.mjs
├── package.json              # 组合包清单（dsh.bundle.patch / dsh.client.platform=web / exports）
├── README.md / CHANGELOG.md / LICENSE
```

数据流：

```
  浏览器 / DSH 面板 ──点击 初始化/增量更新──▶ jobs.mjs ──spawn──▶ openwiki --print --init|--update
                                                 │  stdout 阶段行 + 轮询 .run.json
                                                 ▼
 openwiki CLI  ──写入──▶  <项目>/openwiki/*.md + .last-update.json + .run.json
                                  │  fs.watch / 任务结束 invalidate
                                  ▼
   store.mjs（目录注册表 + 图谱缓存 + 搜索 + 状态派生）──▶ hub.mjs
                                                              │
              ┌───────────────────────────────────────────────┼────────────────────────────┐
              ▼                                               ▼                            ▼
   独立监听 127.0.0.1:4399                        DSH webServer 前缀 /openwiki       Agent 工具（进程内直接调用）
              │                                               │                            │
              └──────────────▶ 浏览器打开同一份 lib/web 前端  ◀── DSH 侧栏 iframe ──┘
                                        ▲
                          SSE: reload / job 进度事件
```

## 快速开始

环境要求：**Node.js ≥ 20**（本机验证环境 Node v22.23.4、DSH 0.4.0-rc.2）。无 npm 依赖，无需 `npm install`。

初始化 / 增量更新功能还需要：

- 全局安装 OpenWiki CLI（支持 `--print --init/--update`，本机验证 v0.11.0）：`npm install -g openwiki`，并已通过 `openwiki --init` 完成过一次 provider / 模型配置（`~/.openwiki/.env`）。找不到 CLI 时会自动尝试 `OPENWIKI_WEBGUI_OPENWIKI` 指定的路径；仍找不到时界面会禁用按钮并提示，同时保留手动命令复制。
- 项目目录是一个 Git 仓库（存在 `.git`，包含 `openwiki --init` 所需的提交历史）。非 Git 目录只能浏览（若已手动生成 Wiki），不能从界面触发初始化/更新。

### 方式一：独立服务（不启动 DSH）

```powershell
cd E:\Desktop\testdjangoskills\openwiki-webgui

# 启动本地网页服务（默认 http://127.0.0.1:4399/），--open 自动打开浏览器
node .\bin\openwiki-webgui.mjs serve --open

# 或者直接双击 start-standalone.cmd
```

常用命令：

```powershell
node .\bin\openwiki-webgui.mjs serve --port 4500 --root E:\projects\my-app   # 指定端口 + 临时项目目录（不写入配置）
node .\bin\openwiki-webgui.mjs add E:\projects\my-app                       # 把项目目录加入已保存列表
node .\bin\openwiki-webgui.mjs list                                         # 查看已保存目录与发现的 Wiki
node .\bin\openwiki-webgui.mjs remove E:\projects\my-app                    # 移除目录
node .\bin\openwiki-webgui.mjs status                                       # 查看运行中的服务（runtime.json + /api/health）
node .\bin\openwiki-webgui.mjs --help
```

打开网页后，在右上角「项目目录」里添加项目路径即可浏览（也支持直接在欢迎页添加）。支持三种路径：项目根目录（Wiki 位于 `<项目>/openwiki`）、Wiki 目录本身、包含多个项目的工作区目录。

**监控、初始化与增量更新（界面操作）**

1. 选中项目后，主区域顶部会出现**项目状态栏**：状态徽标（`未初始化` / `已是最新` / `有新提交待更新` / `上次未完成` / `初始化中` / `增量更新中`）、项目名、页数、`HEAD` 短提交、上次更新时间与模型。
2. **未初始化**（没有 `openwiki/` 或只有空的/中断的初始化目录）：点「**初始化 OpenWiki**」→ 运行 `openwiki --print --init`。右侧弹出任务抽屉实时展示进度；生成过程中已写入的页面会自动出现在阅读区；完成后状态栏变为「已是最新」。
3. **已有 Wiki**：点「**增量更新**」→ 运行 `openwiki --print --update`；当检测到 Git 新提交、上次更新被中断（`.run.json` 残留或 `.last-update.json` 的 `status: interrupted`）时，状态栏提示待更新且按钮高亮为「增量更新（推荐）」。
4. 运行中的任务可在状态栏、任务抽屉或卡片内**取消**（终止子进程树，`.run.json` 保留以便下次续跑）；同一时间默认只允许 1 个任务运行。
5. 顶栏「**任务**」按钮随时打开任务抽屉：查看当前任务、最近 20 条历史任务、展开实时日志（stdout/stderr）、查看失败原因或成功结果。

> OpenWiki 通过自己的 `~/.openwiki` 配置调用模型，写入 `openwiki/`、`.claims/`、`AGENTS.md`/`CLAUDE.md` 片段等文件，请确保项目工作区干净或已提交后再触发；所有写入都由官方 CLI 完成，本服务自身不直接改动项目文件。

### 方式二：作为 DeepSeek Harness 插件（随 DSH 启动）

要求：DSH `>= 0.4.0-rc.1`（`package.json` 的 `engines.dsh` 声明为 `^0.4.0-rc.1`）。插件声明了 `dsh.bundle.patch` 与 `dsh.client.platform = "web"`。

**A. 安装为组合包（推荐，本机已验证）**

```powershell
# 路径换成你的 DSH 入口（桌面版为 resources\runtime\cli\bin\dsh.cmd；终端版直接 dsh）
$dsh = "D:\SoftWare\deepseekharness\resources\runtime\cli\bin\dsh.cmd"

& $dsh plugin --profile web add "E:\Desktop\testdjangoskills\openwiki-webgui"
& $dsh --profile web
```

`dsh plugin add` 会把本地目录以 link 方式写入 profile 的 `dependencies` 与 `dsh.profile.bundles`；重启 profile 后插件自动加载。
（如需让桌面版也生效，把 `web` 换成你实际使用的 profile，或在桌面版 profile 中安装。）

**B. 用 `--patch` 覆盖层临时加载（开发调试，本机已验证）**

```yaml
# local-overlay.yml
- insert:
    - id: openwiki-webgui
      name: 'E:/Desktop/testdjangoskills/openwiki-webgui/plugin/index.js'
      config:
        port: 4650
        roots:
          - 'E:/projects/agent-harness'
```

```powershell
& $dsh --patch "E:\...\local-overlay.yml" --profile web
```

注意：`--patch` 是 launcher 选项，必须放在 `--profile web` 之前（放在后面会被当成 web 应用参数）。

**加载成功后的表现**

1. DSH 左侧栏出现 **OpenWiki** 图标入口；点击后主区域打开工作台面板（顶部有「刷新」「新窗口打开 ↗」，内容为 `/openwiki/?embed=1`）。
2. DSH 网页地址 `http://127.0.0.1:<DSH端口>/openwiki/` 可直接访问同一工作台（仅本机 Host）。
3. 插件同时在 `http://127.0.0.1:<port>/openwiki/` 监听（默认 4399，被占用自动顺延），普通浏览器可直接打开。
4. 工作台内同样可以使用**项目状态栏、初始化 / 增量更新与进度抽屉**：任务由 DSH 宿主进程派生 `openwiki` 执行，进度经同一 SSE 推送到 DSH 面板；关闭插件（或卸载/停服）时会终止仍在运行的任务。
5. Agent 获得 3 个工具：

| 工具 | 作用 | 主要参数 |
|---|---|---|
| `openwiki_list_projects` | 列出项目 id / 名称 / 根目录 / 是否有 Wiki / 页数 / 类型 | 无 |
| `openwiki_search` | 跨项目或指定项目全文搜索（标题/标签/描述/正文） | `query`（必填）、`project`、`limit` |
| `openwiki_read_page` | 读取单页正文与 OKF 元信息、链接/反链 | `page`（必填，如 `index`、`concepts/foo`）、`project`（缺省时按会话 `cwd` 匹配，否则取唯一项目） |

**插件配置**（写在 `cordis.yml` 的插件行 `config` 或 profile 的 `cordis.patch.yml`）：

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `port` | 整数 | `4399` | 本机监听首选端口，被占用自动 +1 顺延，最多 20 次 |
| `home` | 字符串 | `$DSH_HOME/openwiki-webgui` | 状态目录（`config.json` / `runtime.json`） |
| `roots` | 字符串数组 | `[]` | 随插件启动加入的项目目录（不写入配置） |
| `route` | 字符串 | `/openwiki` | 挂到 DSH Web 服务器的同源路由前缀 |
| `tools` | 布尔 | `true` | 是否注册 `openwiki_*` 工具 |
| `listen` | 布尔 | `true` | 是否额外监听本机端口（关掉后仅通过 DSH 路由访问） |
| `watch` | 布尔 | `true` | 是否监听文件变化实时刷新 |

> 任务相关环境变量（独立服务与插件通用）：`OPENWIKI_WEBGUI_OPENWIKI` 指定 OpenWiki CLI 入口（`.mjs/.js` 脚本路径或可执行文件，如 `openwiki.exe` / npm shim）；未设置时在 `PATH` 中查找 `openwiki`。`maxConcurrentJobs` 作为 `createHub()` 选项默认 1，界面/插件暂无对应配置项。

**卸载**

```powershell
& $dsh plugin --profile web remove openwiki-webgui
```

## 页面与接口

页面使用 hash 路由，刷新/收藏不依赖服务端回退：

- `#/w/<wikiId>/p/<pageId>` 打开页面（`pageId` 为相对 `openwiki/` 去掉 `.md` 的路径）
- `#/w/<wikiId>/g` 打开关系图谱
- `?embed=1` 嵌入模式（DSH 面板使用；窄屏默认收起侧栏）

HTTP API（独立服务为 `/api/...`，DSH 路由下为 `/openwiki/api/...`）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 服务信息（版本、pid、模式、端口、basePath） |
| GET | `/api/wikis` | 已发现的项目与 Wiki（含 `exists`、`initialized`、`pageCount`、`types`、`git`、`lastUpdate`、`runState`、`status`、`needsUpdate`、`updateReason`） |
| GET | `/api/roots` | 已保存的项目目录列表 + Wiki 列表 |
| POST | `/api/roots` | 添加目录，body `{ "path": "..." }` |
| POST | `/api/roots/remove` | 移除目录，body `{ "path": "..." }` |
| GET | `/api/wikis/:id/graph` | 页面图谱（`nodes` 无正文，`edges` 有向边，`links`/`backlinks`） |
| GET | `/api/wikis/:id/page?id=<pageId>` | 单页详情（`body`、`meta`、`section`、`links`、`backlinks`） |
| GET | `/api/wikis/:id/search?q=&limit=` | 全文搜索 |
| GET | `/api/jobs` | 任务列表（最新在前）、`active` 当前任务、`cli` CLI 可用性、`limits.maxConcurrent` |
| POST | `/api/jobs` | 启动任务，body `{ "project": "<wikiId>", "kind": "init" \| "update" }`；成功返回 `202 { job }`，校验失败 `400/404/409`（已有任务时 `409` 附带 `job`） |
| GET | `/api/jobs/:id` | 单个任务快照（进度、日志、结果/错误） |
| POST | `/api/jobs/:id/cancel` | 取消运行中的任务 |
| GET | `/api/events` | SSE：`hello`（含 `activeJob`）、`reload`（payload `{ wiki }`，`*` 表示全量刷新）、`job`（任务进度与最终状态快照） |

### 任务快照字段（`job`）

| 字段 | 说明 |
|---|---|
| `id` / `kind` / `wikiId` / `project` / `root` | 任务标识与所属项目 |
| `status` | `running` / `succeeded` / `failed` / `cancelled` / `interrupted`（重启遗留） |
| `phase` / `stage` / `percent` | `preparing` / `planning` / `generating` / `finalizing` / `done`；阶段中文名；0–100 进度 |
| `progress` | `pageCount`、`completedCount`、`pageIndex`、`currentPage`、`inFlight[]`、`pages[{path,title,status}]`、`resumed`、`noChanges`、`message` |
| `logs[]` | `{ t, stream: 'stdout'\|'stderr', text }`，最多保留 400 行 |
| `result` | 成功后：`updatedAt`、`model`、`gitHead`、`pageCount` |
| `error` | 失败原因（优先取 stderr 第一条有效错误行）或取消/中断说明 |

## 状态目录与安全

- 默认状态目录：独立服务为 `~/.openwiki-webgui`（可用 `--home` 或 `OPENWIKI_WEBGUI_HOME` 覆盖）；DSH 插件为 `$DSH_HOME/openwiki-webgui`。
  - `config.json`：`{ "version": 1, "roots": ["..."] }`（通过网页/CLI 添加的目录）
  - `runtime.json`：`{ pid, port, url, basePath, mode, version, startedAt }`（启动时写入、停止时清理）
  - `jobs.json`：最近 20 条任务历史（含日志尾部；服务重启时把遗留的 `running` 任务标记为 `interrupted`）
- **浏览只读，写入只经官方 CLI**：浏览、搜索、图谱仅读取 `openwiki/` 下的 Markdown；初始化/增量更新只能由用户显式触发任务，由本机已安装的 `openwiki` 命令行以 `--print --init/--update` 在项目目录内执行，服务自身不直接改写项目文件。运行中取消/停服会终止进程树（Windows `taskkill /T /F`，POSIX 进程组 `SIGTERM`）。
- **仅本机**：监听固定为 `127.0.0.1`；所有请求校验 `Host` 必须是回环地址（防 DNS rebinding，非回环返回 403）；写操作（添加/移除目录、启动/取消任务）额外校验 `Origin` 与 `Host` 一致（防 CSRF）。
- **DSH 路由**：`/openwiki` 路由的 `auth` 选择器只放行回环 Host 的匿名访问，其他来源 `deny`（与本机其它本地面板一致）。
- **HTML 安全**：静态页带 CSP（`default-src 'self'`，无内联脚本）；Markdown 渲染先转义再生成受控标签，链接协议白名单（`http(s)` / `mailto` / 站内 `.md`）。

## 与 OpenWiki 的关系

- 本项目的 Wiki 模型与 [`openwiki visualize`](https://github.com/langchain-ai/openwiki) 兼容（`root / generatedAt / types / nodes / edges / links / backlinks`，同样排除 `INSTRUCTIONS.md` 与 `log.md`，index 页标题取目录名 / `Home`）。
- **生成仍由官方 OpenWiki CLI 完成**：初始化与增量更新直接调用 `openwiki --print --init/--update`，进度来自 CLI 的 stdout 生命周期行和官方 `.run.json` 检查点 / `.last-update.json` 元数据；本项目不替代 CLI，也不修改 OpenWiki 的生成逻辑。
- 相比 `openwiki visualize`：本项目支持**多项目**、**全文搜索**、**离线运行**（不使用 jsDelivr CDN / Google Fonts）、**浅色/深色主题**、**SSE 热更新**、**状态监控与初始化/更新进度**，并且同一份页面既能独立访问也能嵌进 DeepSeek Harness。
- 本插件**不是** `dsh-openwiki`（npm 上另一个第三方包，包名与路由 `/dsh-openwiki/rpc` 不同），两者可共存。

## 开发与测试

```powershell
cd E:\Desktop\testdjangoskills\openwiki-webgui
node .\tests\selftest.mjs        # 或 npm test；14 组自测，零依赖
```

自测覆盖：frontmatter 解析（嵌套列表/行内映射/CRLF/无 frontmatter/EOF 闭合）、图谱构建与反链、搜索、目录发现（项目/工作区/未生成）、根目录持久化、文件监听与缓存失效、OpenWiki 状态派生（Git HEAD / `packed-refs` / worktree `.git` 文件、`.last-update.json`、`.run.json`、新鲜度）、任务全流程（用 `tests/fake-openwiki.mjs` 模拟 CLI：初始化/增量更新的阶段进度、`.run.json` 页面方格、SSE `job` 事件、结果与状态刷新）、失败 stderr 提取、取消、并发保护、重启历史中断、HTTP API + SSE + Host/Origin 校验 + 端口顺延 + 前缀挂载、DSH 宿主插件（配置 schema、工具调用、路由、生命周期，mock Cordis 上下文）、DSH 客户端包（侧栏/面板注册与 iframe）、CLI、清单与 Windows 启动器编码。

## 已知限制

- **新鲜度判断基于 Git HEAD**：仅当 `HEAD` 与 `.last-update.json` 记录的 `gitHead` 不同，或存在未完成的 `.run.json` / `status: interrupted` 时提示「待更新」；未提交的工作区改动不会触发提示。
- **同时只运行 1 个任务**（`maxConcurrentJobs` 默认 1）；同一项目的任务互斥，跨项目也受并发上限约束。
- 界面触发初始化/更新需要本机 `openwiki` CLI 与 Git 仓库；CLI 未安装或 PATH 不可见时按钮禁用，可用 `OPENWIKI_WEBGUI_OPENWIKI` 指定入口后重启服务。
- 任务历史保留最近 20 条；服务重启后遗留的运行中任务会显示为「已中断」，可重新发起增量更新继续（OpenWiki 会按 `.run.json` 续跑）。
- Mermaid 代码块目前展示为源码，不做图形渲染（离线无渲染库）。
- 修改 `route` 配置后，DSH 客户端面板（`plugin/client.cjs` 中的 `ROUTE`）需要同步修改；保持默认 `/openwiki` 即可。
- 仅面向单人本机使用，不含账号体系、权限、多用户并发与远程协作能力；监听固定回环地址。
- `lib/web/app.js` 使用 Unicode 属性转义（`\p{L}`），需要现代浏览器（Chrome 64+/Edge 79+ 等），DSH 桌面/现代浏览器均满足。
- Windows 的 `.cmd` 启动器按本机约定使用 GBK + CRLF；在非中文系统上仅英文提示可见，核心命令仍可运行。

## License

MIT
