# Changelog

## 0.5.0 — 2027-01-02

- **生成设置移入管理面板**：模型 / 语言不再是任务启动时的表单，改在「管理 → 生成设置」中配置并持久化（`<home>/settings.json`）。留空 = 直接使用本机 openwiki 的全局配置（`~/.openwiki/.env`）。
- **可选 DSH 已配置的模型**：自动解析 `$DSH_HOME/settings.yaml` 的 `llm-pi-ai.providers`（`lib/dsh-models.mjs`，缩进感知轻量扫描 + mtime 缓存），设置下拉里按「DSH · Provider」分组列出模型与显示名；也支持手动输入模型 id。任务启动时全局默认与每次调用参数合并（调用参数优先），由后端统一校验（`validateJobOptions`）。
- **进度可视化重做**：任务抽屉改为大号渐变百分比数字 + 蓝紫渐变进度条（流光动画、不确定态滑动动画）+ 阶段步骤条（当前步骤呼吸光晕）+ 页面方格（进行中闪烁）+ **预计剩余时间**估算；任务卡类型标签支持「摄取」。
- 启动任务的按钮恢复为**一键直接运行**（不再弹参数表单）。

## 0.4.0 — 2027-01-01

- **OpenWiki 管理面板**（顶栏「管理」）：把 OpenWiki 官方 CLI 的运营能力图形化——
  - **定时调度（cron）**：解析 `cron list`（计划块 + Mac Wake Window），展示暂停状态与 cron 表达式，一键暂停/恢复/删除全部，附原始输出；
  - **摄取（ingest）**：`openwiki ingest <target>` 作为新任务类型接入任务抽屉（进度/日志/取消复用）；
  - **集成（integrations）**：解析 `integrations list` TSV，9 个宿主（codex/claude/cursor…）安装状态矩阵 + 一键安装/卸载；
  - **个人大脑**：`~/.openwiki/wiki` 作为内置项目自动出现（source `personal`），init/update 走 `openwiki personal --init/--update`（无需 Git 仓库）；连接器（`connectors/<id>` 配置/状态）只读展示；
  - **Wiki 工作区**：直接读取 `wiki-workspaces.json`（`openwiki link` 的注册表），展示命名工作区与成员；
  - **静态导出**：`openwiki visualize --export` 包装成按钮，产物写入 OpenWiki 主目录 `exports/`。
- **启动参数表单**：初始化/增量更新前弹出参数确认（`--modelId` / `--language` / `--wiki-dir`），记忆上次输入；CLI 参数白名单校验。
- `lib/openwiki-manage.mjs`：CLI 包装（cron/integrations/export）+ OpenWiki 主目录文件状态读取（连接器/工作区注册表/个人大脑），新增 `/api/openwiki/status`、`/api/cron`、`/api/integrations`、`/api/export` 路由（写操作沿用 Origin/Host CSRF 防护）。

## 0.3.1 — 2027-01-01

- **修复「浏览器打开」**：DSH 面板与嵌入页的「新窗口打开」原本指向 DSH 同源路由，该地址受 DSH 本机令牌保护，系统浏览器打开会得到 401 页。现在按钮改为解析插件自身的回环独立服务地址（`http://127.0.0.1:<port>/openwiki/`，通过 `/api/health` 获取），点击即在系统浏览器中打开完整工作台，无需 DSH 登录；独立服务未启用（`listen: false`）时回退为原同源地址。按钮文案改为「浏览器打开 ↗」。

## 0.3.0 — 2027-01-01

- **DSH 工作区自动发现**：自动读取 `$DSH_HOME/storages/workspace.json`（环境/工作区表），把 DeepSeek Harness 中打开过的项目自动加入项目列表，带工作区标题与「DSH 自动」徽标；手动添加仍持久化在 `config.json`，两者按来源分组展示。
- **忽略 DSH 项目**：对自动发现的项目可「忽略」（写入 `config.json` 的 `dshIgnore`）；`OPENWIKI_WEBGUI_DSH_WORKSPACES` 可禁用自动发现或指定其他工作区文件路径。
- **路径失效自动检查与灰显**：轮询复查项目路径，路径不存在时在项目栏/下拉框/项目目录中灰显并提示「路径不存在」，恢复后自动恢复；失效项目的初始化/更新按钮给出明确拦截原因。
- `store` 新增 `rootInfos()/manualRoots()`（来源与去重：手动 > 会话参数 > DSH 自动），`/api/roots` 只返回手动目录；`bin` 的 `list` 分别列出手动目录与 DSH 自动项目。

## 0.2.0 — 2027-01-01

OpenWiki 状态监控 + 初始化 / 增量更新 + 可视化实时进度。

- 新增 `lib/openwiki-state.mjs`：无需 `git` 命令即可读取 Git HEAD（支持 loose ref、`packed-refs` 与 worktree 的 `.git` 文件指针），解析 OpenWiki 的 `.last-update.json` 与 `.run.json`（页面级队列），派生项目状态：`未初始化 / 已是最新 / 有新提交待更新 / 上次未完成`。
- 新增 `lib/jobs.mjs` 任务管理器：以 `openwiki --print --init` / `openwiki --print --update` 运行官方 CLI；自动发现 CLI（`OPENWIKI_WEBGUI_OPENWIKI`、PATH 上的 `.exe`、npm `.cmd` shim 解析）；合并 stdout 生命周期行与 `.run.json` 轮询得到阶段（准备/规划/生成/收尾）、百分比、完成页数、当前页面、页面方格状态；支持取消（杀进程树）、并发保护（默认同时 1 个）、失败原因提取、任务历史持久化（`jobs.json`，最多 20 条，重启后运行中任务标记为已中断）。
- 新增任务 API 与 SSE：`GET/POST /api/jobs`、`GET /api/jobs/:id`、`POST /api/jobs/:id/cancel`；`/api/events` 新增 `job` 事件（进度与最终状态）与 `hello.activeJob`；任务结束后自动失效项目缓存并广播 `reload`。
- 新增网页界面：项目状态栏（状态徽标、页数/HEAD/模型/更新时间、初始化或增量更新按钮、运行中进度胶囊与取消）；右侧任务抽屉（5 步阶段条、百分比进度条、页面进度与当前页面、页面方格、成功结果、失败原因、可展开实时日志、历史任务）；未初始化/空 Wiki 卡片内直接提供初始化入口与手动命令折叠区；状态自动刷新（任务完成、文件监听、SSE）。
- 新增 `tests/fake-openwiki.mjs` 假 CLI 与 3 组自测（状态派生、初始化/更新全流程与 SSE、失败/取消/并发/历史恢复），自测总数 11 → 14 组。
- 新增环境变量 `OPENWIKI_WEBGUI_OPENWIKI` 指定 OpenWiki CLI 入口（脚本路径或可执行文件）。

## 0.1.0 — 2027-01-01

首个版本：OpenWiki 网页工作台 + DeepSeek Harness 插件。

- 新增零依赖 Node 内核：OKF frontmatter 解析、Wiki 页面图谱（links / backlinks）、全文搜索、目录注册表与文件监听。
- 新增离线网页工作台：多项目切换、页面目录树与筛选、Markdown 阅读器（OKF 元信息、链接/反链）、搜索下拉、Canvas 力导向图谱、浅色/深色主题、SSE 热更新、项目目录管理。
- 新增独立服务 CLI：`serve / add / remove / list / status`，Windows 启动器（GBK + CRLF）与双击启动脚本。
- 新增 DeepSeek Harness 组合包插件：`plugin/index.js`（Config 校验、随 DSH 启动 hub、挂载 `/openwiki` 同源路由、注册 `openwiki_list_projects` / `openwiki_search` / `openwiki_read_page` 工具、卸载清理）与 `plugin/client.cjs`（侧边栏「OpenWiki」入口 + iframe 面板）。
- 新增 11 组零依赖自测（`tests/selftest.mjs`）。
- 已在 Windows + Node 22.23.4 + DSH 0.4.0-rc.2 上完成：独立服务启动、浏览器页面验证（阅读/搜索/图谱/深色/嵌入）、`dsh plugin add` 组合包安装与 `--patch` 覆盖层加载、DSH 侧栏入口与面板加载验证。
