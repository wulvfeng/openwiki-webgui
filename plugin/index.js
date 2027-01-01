/**
 * openwiki-webgui — DeepSeek Harness host plugin.
 *
 * What it does when DeepSeek Harness starts:
 *   1. Starts the OpenWiki WebGUI core in-process and listens on a loopback port
 *      (default http://127.0.0.1:4399/) so the same workbench is reachable in
 *      any browser tab even while DSH runs.
 *   2. Mounts the same request handler on the DSH web server under `/openwiki`
 *      (same-origin route, guarded to loopback hosts) so it is reachable from
 *      the DSH web UI — the bundled web client opens it in a sidebar panel.
 *   3. Registers `openwiki_*` tools so the agent can list projects, search and
 *      read wiki pages without scraping files.
 *
 * Everything is released on plugin unload via `ctx.effect`. When DSH is not
 * running, `openwiki-webgui serve` (bin/openwiki-webgui.mjs) exposes the very same
 * workbench as a standalone service.
 */
import os from 'node:os'
import path from 'node:path'
import { createHub } from '../lib/hub.mjs'

export const name = 'openwiki-webgui'

// Tools are the only required capability. The web route is optional (injected
// with ctx.inject) so the plugin also works in profiles without a web server.
export const inject = ['tools']

const DEFAULT_PORT = 4399
const DEFAULT_ROUTE = '/openwiki'

function normalizeRoute(value) {
  let route = String(value || DEFAULT_ROUTE).trim()
  if (!route.startsWith('/')) route = `/${route}`
  route = route.replace(/\/+$/, '')
  return route
}

/**
 * Validate and normalize plugin config. Exported as a Standard Schema (v1)
 * object so Cordis can validate `cordis.yml` config without pulling in
 * `@deepseek-ai/schemastery` (keeps the bundle dependency-free for linked
 * checkouts and local `--patch` overlays).
 */
export const Config = {
  '~standard': {
    version: 1,
    vendor: 'openwiki-webgui',
    validate(value) {
      const raw = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
      const config = {
        port: raw.port === undefined ? DEFAULT_PORT : raw.port,
        home: raw.home === undefined || raw.home === null || raw.home === '' ? undefined : raw.home,
        roots: raw.roots === undefined ? [] : raw.roots,
        route: raw.route === undefined ? DEFAULT_ROUTE : raw.route,
        tools: raw.tools === undefined ? true : raw.tools,
        listen: raw.listen === undefined ? true : raw.listen,
        watch: raw.watch === undefined ? true : raw.watch,
      }
      const issues = []
      if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) {
        issues.push({ message: 'port 必须是 1-65535 的整数', path: ['port'] })
      }
      if (config.home !== undefined && typeof config.home !== 'string') {
        issues.push({ message: 'home 必须是字符串路径', path: ['home'] })
      }
      if (!Array.isArray(config.roots) || config.roots.some((root) => typeof root !== 'string')) {
        issues.push({ message: 'roots 必须是字符串数组', path: ['roots'] })
      }
      if (typeof config.route !== 'string' || !/^\/[A-Za-z0-9._~\-/]*$/.test(config.route)) {
        issues.push({ message: 'route 必须是以 / 开头的路径（例如 /openwiki）', path: ['route'] })
      } else if (normalizeRoute(config.route) === '') {
        issues.push({ message: 'route 不能是根路径 /', path: ['route'] })
      }
      for (const key of ['tools', 'listen', 'watch']) {
        if (typeof config[key] !== 'boolean') issues.push({ message: `${key} 必须是布尔值`, path: [key] })
      }
      if (issues.length) return { issues }
      config.route = normalizeRoute(config.route)
      return { value: config }
    },
  },
}

function isLoopbackAuthority(hostHeader) {
  if (!hostHeader) return false
  const name = String(hostHeader).trim().toLowerCase()
  const bare = name.startsWith('[') ? name.slice(0, name.indexOf(']') + 1) : name.split(':')[0]
  return bare === '127.0.0.1' || bare === 'localhost' || bare === '[::1]' || bare === '::1'
}

/**
 * DSH route admission selector: admit anonymous requests coming from the local
 * machine (same policy as the other local-only panels); refuse foreign Host
 * headers (DNS rebinding).
 */
export function isLoopbackRequest(request) {
  const headers = request && request.headers
  if (!headers) return false
  const host = typeof headers.get === 'function' ? headers.get('host') : headers.host
  return isLoopbackAuthority(host)
}

function createLogger(ctxLogger) {
  const wrap = (level) => {
    const fn = ctxLogger && typeof ctxLogger[level] === 'function' ? ctxLogger[level].bind(ctxLogger) : null
    if (fn) return (...args) => fn(...args)
    return level === 'warn' || level === 'error' ? (...args) => console.error(...args) : (...args) => console.log(...args)
  }
  return { info: wrap('info'), warn: wrap('warn'), debug: wrap('debug') }
}

function toolTextOutput() {
  return {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
  }
}

function toolCwd(exec) {
  const agent = exec && exec.agent
  const header = agent && agent.session && agent.session.header
  return header && typeof header.cwd === 'string' ? header.cwd : ''
}

function registerTools(ctx, hub, logger) {
  const register = (definition) => {
    try {
      ctx.tools.register(definition)
    } catch (error) {
      logger.warn(`openwiki-webgui: tool ${definition.name} registration failed: ${error && error.message ? error.message : error}`)
    }
  }

  register({
    name: 'openwiki_list_projects',
    description:
      'List OpenWiki documentation projects available in the local OpenWiki WebGUI: each entry has the project id, name, root directory, whether an OpenWiki exists, page count and page types.',
    parameters: { type: 'object', properties: {} },
    output: toolTextOutput(),
    execute: async () => {
      const wikis = hub.store.listWikis().map((wiki) => ({
        id: wiki.id,
        name: wiki.name,
        root: wiki.root,
        exists: wiki.exists,
        pageCount: wiki.pageCount,
        types: wiki.types,
        ...(wiki.reason ? { reason: wiki.reason } : {}),
      }))
      return JSON.stringify({ projects: wikis })
    },
  })

  register({
    name: 'openwiki_search',
    description:
      'Search the OpenWiki documentation of one project (or all projects) by keywords. Searches page titles, tags, descriptions and bodies, and returns ranked snippets with page ids that can be passed to openwiki_read_page.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keywords or phrase to search for.' },
        project: { type: 'string', description: 'Project id, name or root path. Omit to search all projects.' },
        limit: { type: 'integer', description: 'Maximum number of results (1-50, default 12).' },
      },
      required: ['query'],
    },
    output: toolTextOutput(),
    execute: async (args, exec) => {
      const query = typeof args.query === 'string' ? args.query.trim() : ''
      if (!query) return JSON.stringify({ error: 'query 不能为空' })
      const limit = Number.isFinite(Number(args.limit)) ? Number(args.limit) : 12
      const project = typeof args.project === 'string' ? args.project.trim() : ''
      if (project) {
        const entry = hub.store.findEntry(project)
        if (!entry) return JSON.stringify({ error: `未找到项目：${project}`, hint: '先调用 openwiki_list_projects 查看可用项目' })
        if (!entry.exists) return JSON.stringify({ error: `项目 ${entry.name} 还没有生成 OpenWiki`, hint: '在项目根目录运行 openwiki --init' })
        const { results } = hub.store.search(entry.id, query, limit)
        return JSON.stringify({ project: { id: entry.id, name: entry.name }, query, results })
      }
      const results = hub.searchAll(query, { cwd: toolCwd(exec), limit })
      return JSON.stringify({ query, results })
    },
  })

  register({
    name: 'openwiki_read_page',
    description:
      'Read one OpenWiki page (markdown body plus OKF metadata such as type, tags, verified and sources). Use openwiki_list_projects / openwiki_search first to find a project and page id.',
    parameters: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project id, name or root path. Defaults to the project matching the current session working directory.' },
        page: { type: 'string', description: 'Page id (wiki-relative path without .md, e.g. "index", "quickstart" or "concepts/foo").' },
      },
      required: ['page'],
    },
    output: toolTextOutput(),
    execute: async (args, exec) => {
      const rawPage = typeof args.page === 'string' ? args.page.trim().replace(/^\/+/, '').replace(/\.md$/i, '') : ''
      if (!rawPage) return JSON.stringify({ error: 'page 不能为空' })
      const project = typeof args.project === 'string' ? args.project.trim() : ''
      const entry = hub.resolveWiki(project, toolCwd(exec))
      if (!entry) {
        return JSON.stringify({
          error: project ? `未找到项目：${project}` : '无法确定项目：请传入 project，或先在项目根目录的会话中调用',
          hint: '先调用 openwiki_list_projects 查看可用项目',
        })
      }
      if (!entry.exists) return JSON.stringify({ error: `项目 ${entry.name} 还没有生成 OpenWiki`, hint: '在项目根目录运行 openwiki --init' })
      const found = hub.store.getPage(entry.id, rawPage)
      if (!found) {
        const graph = hub.store.getGraph(entry.id)
        const available = graph && graph.graph ? graph.graph.nodes.map((node) => node.id) : []
        return JSON.stringify({ error: `页面不存在：${rawPage}`, project: { id: entry.id, name: entry.name }, available })
      }
      const page = found.page
      return JSON.stringify({
        project: { id: entry.id, name: entry.name },
        id: page.id,
        title: page.title,
        type: page.type,
        tags: page.tags,
        description: page.description,
        meta: page.meta,
        body: page.body,
        links: page.links,
        backlinks: page.backlinks,
      })
    },
  })
}

/**
 * @param {any} ctx Cordis plugin context
 * @param {object} [config] validated by `Config`
 */
export function apply(ctx, config = {}) {
  const normalized = Config['~standard'].validate(config)
  const settings = normalized && normalized.value ? normalized.value : { port: DEFAULT_PORT, roots: [], route: DEFAULT_ROUTE, tools: true, listen: true, watch: true }
  const logger = createLogger(ctx.logger)
  const home = settings.home || process.env.OPENWIKI_WEBGUI_HOME || path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'openwiki-webgui')
  const route = normalizeRoute(settings.route)

  const hub = createHub({
    home,
    roots: settings.roots,
    port: settings.port,
    basePath: route,
    mode: 'plugin',
    watch: settings.watch,
    strictHost: true,
    logger,
  })

  let stopped = false
  const stopHub = () => {
    if (stopped) return
    stopped = true
    hub.stop().catch((error) => logger.warn(`openwiki-webgui: 停止服务失败：${error && error.message ? error.message : error}`))
  }

  // Own the hub lifecycle: started when the plugin loads, stopped on unload.
  ctx.effect(() => {
    if (settings.listen) {
      hub
        .start()
        .then((info) => {
          if (stopped) {
            // Plugin unloaded while the listener was still starting up.
            hub.stop().catch(() => {})
            return
          }
          logger.info(`openwiki-webgui: OpenWiki 工作台已启动 ${info.url}${info.basePath}/（DSH 内路由 ${info.basePath}/）`)
        })
        .catch((error) => {
          logger.warn(`openwiki-webgui: 本机端口监听失败（仍可通过 DSH 路由 ${route}/ 访问）：${error && error.message ? error.message : error}`)
        })
    }
    return stopHub
  }, 'openwiki-webgui: hub lifecycle')

  // Same-origin route on the DSH web server (no-op in profiles without one).
  ctx.inject(['webServer'], (scope) => {
    scope.effect(
      () =>
        scope.webServer.register({
          kind: 'prefix',
          path: route,
          auth: (request) => (isLoopbackRequest(request) ? 'anonymous' : 'deny'),
          handler: (req, res) => {
            Promise.resolve(hub.handleRequest(req, res)).catch((error) => {
              logger.warn(`openwiki-webgui: web route failed: ${error && error.message ? error.message : error}`)
              try {
                if (!res.headersSent) {
                  res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
                  res.end('OpenWiki WebGUI error')
                } else if (!res.writableEnded) {
                  res.end()
                }
              } catch {
                // Response is already gone.
              }
            })
          },
        }),
      'openwiki-webgui: web route',
    )
  })

  if (settings.tools) registerTools(ctx, hub, logger)

  return hub
}

export default { name, inject, Config, apply }
