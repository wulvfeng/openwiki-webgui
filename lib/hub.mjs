/**
 * OpenWiki WebGUI HTTP service.
 *
 * One request handler powers both access paths:
 *   1. Standalone: `openwiki-webgui serve` listens on http://127.0.0.1:<port>/.
 *   2. DSH plugin: the same handler is mounted on the DSH web server under a
 *      prefix (default `/openwiki`) and also listened on loopback so the
 *      workbench stays reachable in a normal browser tab.
 *
 * API (JSON, relative to the mount point):
 *   GET  /api/health
 *   GET  /api/wikis
 *   POST /api/roots                { path }
 *   POST /api/roots/remove         { path }
 *   GET  /api/wikis/:id/graph
 *   GET  /api/wikis/:id/page?id=<pageId>
 *   GET  /api/wikis/:id/search?q=<query>&limit=<n>
 *   GET  /api/events               (SSE: `hello`, `reload`)
 *
 * Zero dependencies.
 */
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createStore, defaultHome } from './store.mjs'
import { createJobManager, validateJobOptions } from './jobs.mjs'
import { createOpenwikiManage } from './openwiki-manage.mjs'
import { readDshModels } from './dsh-models.mjs'

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.join(MODULE_DIR, 'web')

function readVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(MODULE_DIR, '..', 'package.json'), 'utf8'))
    return String(pkg.version || '0.0.0')
  } catch {
    return '0.0.0'
  }
}

export const VERSION = readVersion()

const MAX_BODY_BYTES = 64 * 1024
const SSE_HEARTBEAT_MS = 20000
const PORT_ATTEMPTS = 20

const STATIC_FILES = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/resume.mjs': { file: 'resume.mjs', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
  '/favicon.svg': { file: 'favicon.svg', type: 'image/svg+xml' },
}

const HTML_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ')

function isLoopbackHostHeader(hostHeader) {
  if (!hostHeader) return false
  const name = String(hostHeader).trim().toLowerCase()
  const bare = name.startsWith('[') ? name.slice(0, name.indexOf(']') + 1) : name.split(':')[0]
  return bare === '127.0.0.1' || bare === 'localhost' || bare === '[::1]' || bare === '::1'
}

function normalizeBasePath(value) {
  let base = String(value || '').trim()
  if (!base || base === '/') return ''
  if (!base.startsWith('/')) base = `/${base}`
  return base.replace(/\/+$/, '')
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}

function sendText(res, status, text) {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(text)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) return resolve({})
      try {
        const parsed = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(new Error('JSON body must be an object'))
        }
        resolve(parsed)
      } catch {
        reject(new Error('invalid JSON body'))
      }
    })
    req.on('error', reject)
  })
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/**
 * Create a hub instance. Nothing is listened until `start()` is called;
 * `handleRequest` is usable immediately (for an in-process mount).
 *
 * @param {object} [options]
 * @param {string} [options.home] state directory (default `~/.openwiki-webgui`)
 * @param {string[]} [options.roots] extra project roots for this run
 * @param {number} [options.port] preferred loopback port (default 4399)
 * @param {string} [options.basePath] mount prefix, e.g. `/openwiki`
 * @param {'standalone'|'plugin'} [options.mode]
 * @param {boolean} [options.watch] watch wiki files for live reload
 * @param {boolean} [options.strictHost] require a loopback Host header on every request
 * @param {{info?: Function, warn?: Function}} [options.logger]
 */
export function createHub(options = {}) {
  const logger = options.logger || console
  const home = options.home ? path.resolve(options.home) : defaultHome()
  const basePath = normalizeBasePath(options.basePath)
  const mode = options.mode === 'plugin' ? 'plugin' : 'standalone'
  const preferredPort = Number.isFinite(Number(options.port)) && Number(options.port) > 0 ? Number(options.port) : 4399
  const strictHost = options.strictHost !== false
  const startedAt = new Date().toISOString()
  // Generation settings (including the global wikiDir default) are read by
  // both store discovery and the job runner — define the path before either.
  const settingsFile = path.join(home, 'settings.json')

  const store = createStore({
    home,
    roots: options.roots || [],
    watch: options.watch !== false,
    defaultWikiDir: () => readGenerationSettings().defaults.wikiDir || '',
    ...(options.dshWorkspaces === undefined ? {} : { dshWorkspaces: options.dshWorkspaces }),
    ...(options.dshWorkspaceFile === undefined ? {} : { dshWorkspaceFile: options.dshWorkspaceFile }),
    logger,
  })

  /** @type {Set<import('node:http').ServerResponse>} */
  const sseClients = new Set()
  const heartbeat = setInterval(() => {
    for (const client of sseClients) {
      try {
        client.write(': ping\n\n')
      } catch {
        sseClients.delete(client)
      }
    }
  }, SSE_HEARTBEAT_MS)
  if (typeof heartbeat.unref === 'function') heartbeat.unref()

  const offReload = store.onReload(({ wiki }) => {
    broadcastReload(wiki || '*')
  })

  const jobs = createJobManager({
    home,
    store,
    command: options.openwikiCommand,
    maxConcurrent: options.maxConcurrentJobs,
    getDefaults: () => readGenerationSettings().defaults,
    logger,
  })
  const manage = createOpenwikiManage({ openwikiCommand: options.openwikiCommand, logger })

  // --- generation settings (persisted defaults for openwiki CLI runs) ---

  function readGenerationSettings() {
    try {
      const parsed = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
      const defaults = parsed && typeof parsed === 'object' ? parsed.defaults || {} : {}
      return { defaults: validateJobOptions(defaults) }
    } catch {
      return { defaults: {} }
    }
  }

  function writeGenerationSettings(defaults) {
    fs.mkdirSync(home, { recursive: true })
    const payload = { version: 1, defaults }
    const tmp = `${settingsFile}.${process.pid}.tmp`
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    fs.renameSync(tmp, settingsFile)
  }
  const offJobUpdate = jobs.onUpdate((job) => broadcastEvent('job', job))
  const offJobFinished = jobs.onFinished((job) => {
    try {
      // Re-read wiki pages and freshness metadata once the CLI process exits.
      store.invalidate(job.wikiId)
    } catch (error) {
      logger.warn?.(`openwiki-webgui: failed to refresh project after job ${job.id}: ${error && error.message ? error.message : error}`)
    }
  })

  let server = null
  let actualPort = 0
  let listenUrl = ''
  let stopping = null
  const stateFile = path.join(home, 'runtime.json')

  function broadcastEvent(event, payload) {
    const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`
    for (const client of sseClients) {
      try {
        client.write(frame)
      } catch {
        sseClients.delete(client)
      }
    }
  }

  function broadcastReload(wiki) {
    broadcastEvent('reload', { wiki })
  }

  function writeStateFile() {
    try {
      fs.mkdirSync(home, { recursive: true })
      const payload = {
        pid: process.pid,
        port: actualPort,
        url: listenUrl,
        basePath,
        mode,
        version: VERSION,
        startedAt,
      }
      fs.writeFileSync(stateFile, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    } catch (error) {
      logger.warn?.(`openwiki-webgui: failed to write runtime state ${stateFile}: ${error.message}`)
    }
  }

  function removeStateFile() {
    try {
      const current = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
      if (current && current.pid === process.pid) fs.rmSync(stateFile, { force: true })
    } catch {
      // Missing or unreadable state file needs no cleanup.
    }
  }

  function serveStatic(req, res, pathname) {
    const entry = STATIC_FILES[pathname]
    if (!entry) return false
    try {
      const content = fs.readFileSync(path.join(WEB_DIR, entry.file))
      const headers = {
        'content-type': entry.type,
        'cache-control': 'no-cache',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      }
      if (entry.file.endsWith('.html')) headers['content-security-policy'] = HTML_CSP
      res.writeHead(200, headers)
      if (String(req.method || 'GET').toUpperCase() === 'HEAD') res.end()
      else res.end(content)
      return true
    } catch (error) {
      logger.warn?.(`openwiki-webgui: static asset missing ${entry.file}: ${error.message}`)
      sendText(res, 500, 'Internal Error')
      return true
    }
  }

  function openEventStream(req, res) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'x-content-type-options': 'nosniff',
    })
    res.write('retry: 3000\n\n')
    res.write(`event: hello\ndata: ${JSON.stringify({ version: VERSION, basePath, activeJob: jobs.activeJob() })}\n\n`)
    sseClients.add(res)
    req.on('close', () => sseClients.delete(res))
    req.on('error', () => sseClients.delete(res))
  }

  async function handleApi(req, res, method, routePath, url) {
    if (routePath === '/api/health' && (method === 'GET' || method === 'HEAD')) {
      return sendJson(res, 200, {
        ok: true,
        name: 'openwiki-webgui',
        version: VERSION,
        pid: process.pid,
        startedAt,
        mode,
        basePath,
        port: actualPort,
        url: listenUrl,
      })
    }

    if (routePath === '/api/wikis' && (method === 'GET' || method === 'HEAD')) {
      if (typeof store.syncConfig === 'function') store.syncConfig()
      return sendJson(res, 200, {
        ok: true,
        version: VERSION,
        basePath,
        wikis: store.listWikis(),
      })
    }

    if (routePath === '/api/roots' && (method === 'GET' || method === 'HEAD')) {
      if (typeof store.syncConfig === 'function') store.syncConfig()
      return sendJson(res, 200, { ok: true, roots: store.manualRoots ? store.manualRoots() : store.rawRoots(), wikis: store.listWikis() })
    }

    if (routePath === '/api/roots' && method === 'POST') {
      const body = await readBody(req)
      if (typeof body.path !== 'string' || !body.path.trim()) {
        return sendJson(res, 400, { ok: false, error: '缺少 path' })
      }
      try {
        const result = store.addRoot(body.path)
        return sendJson(res, 200, { ok: true, ...result, wikis: store.listWikis() })
      } catch (error) {
        const status = Number.isInteger(error && error.status) ? error.status : 500
        return sendJson(res, status, { ok: false, error: error && error.message ? error.message : String(error) })
      }
    }

    if (routePath === '/api/roots/remove' && method === 'POST') {
      const body = await readBody(req)
      if (typeof body.path !== 'string' || !body.path.trim()) {
        return sendJson(res, 400, { ok: false, error: '缺少 path' })
      }
      try {
        const removed = store.removeRoot(body.path)
        return sendJson(res, 200, { ok: true, removed, wikis: store.listWikis() })
      } catch (error) {
        const status = Number.isInteger(error && error.status) ? error.status : 500
        return sendJson(res, status, { ok: false, error: error && error.message ? error.message : String(error) })
      }
    }

    // --- OpenWiki management surface: cron / integrations / connectors /
    //     workspaces / personal brain / static export ---

    if (routePath === '/api/openwiki/status' && (method === 'GET' || method === 'HEAD')) {
      return sendJson(res, 200, manage.status())
    }

    if (routePath === '/api/settings' && (method === 'GET' || method === 'HEAD')) {
      return sendJson(res, 200, { ok: true, ...readGenerationSettings(), dsh: readDshModels() })
    }

    if (routePath === '/api/settings' && method === 'POST') {
      const body = await readBody(req)
      try {
        // Partial-update semantics: only submitted keys change; unsubmitted
        // defaults (e.g. wikiDir) are preserved. An explicitly empty/null key
        // clears that setting. `replace: true` keeps the full-replace form
        // available for callers that really want a clean slate.
        const current = readGenerationSettings().defaults
        const defaults = body && body.replace === true ? {} : { ...current }
        if (body && body.defaults !== undefined) {
          if (!body.defaults || typeof body.defaults !== 'object' || Array.isArray(body.defaults)) {
            return sendJson(res, 400, { ok: false, error: 'defaults 必须是对象' })
          }
          const patch = validateJobOptions(body.defaults)
          for (const key of ['wikiDir', 'modelId', 'language', 'target']) {
            if (!Object.prototype.hasOwnProperty.call(body.defaults, key)) continue
            const raw = body.defaults[key]
            if (raw === '' || raw === null || raw === undefined || patch[key] === undefined) delete defaults[key]
            else defaults[key] = patch[key]
          }
        }
        writeGenerationSettings(defaults)
        // A changed global wikiDir affects discovery and status immediately.
        store.refresh(true)
        broadcastReload('*')
        return sendJson(res, 200, { ok: true, defaults, dsh: readDshModels() })
      } catch (error) {
        return sendJson(res, error.status || 500, { ok: false, error: error.message })
      }
    }

    if (routePath === '/api/cron' && (method === 'GET' || method === 'HEAD')) {
      const result = await manage.cronList()
      return sendJson(res, 200, { ok: true, ...result })
    }

    if (routePath === '/api/cron' && method === 'POST') {
      const body = await readBody(req)
      try {
        const result = await manage.cronAction(String(body.action || ''))
        return sendJson(res, 200, { ok: result.ok, ...result })
      } catch (error) {
        return sendJson(res, error.status || 500, { ok: false, error: error.message })
      }
    }

    if (routePath === '/api/integrations' && (method === 'GET' || method === 'HEAD')) {
      const result = await manage.integrationsList()
      return sendJson(res, 200, { ok: true, ...result })
    }

    if (routePath === '/api/integrations' && method === 'POST') {
      const body = await readBody(req)
      try {
        const result = await manage.integrationAction(String(body.action || ''), String(body.host || ''))
        return sendJson(res, 200, { ok: result.ok, ...result })
      } catch (error) {
        return sendJson(res, error.status || 500, { ok: false, error: error.message })
      }
    }

    if (routePath === '/api/export' && method === 'POST') {
      const body = await readBody(req)
      const entry = store.findEntry(String(body.wikiId || ''))
      if (!entry || !entry.exists) return sendJson(res, 404, { ok: false, error: '项目不存在或还没有 Wiki' })
      try {
        const result = await manage.exportWiki({ wikiDir: entry.wikiDir, name: entry.name, home })
        return sendJson(res, 200, { ok: result.ok, ...result })
      } catch (error) {
        return sendJson(res, error.status || 500, { ok: false, error: error.message })
      }
    }

    if (routePath === '/api/events' && method === 'GET') {
      openEventStream(req, res)
      return undefined
    }

    if (routePath === '/api/jobs' && (method === 'GET' || method === 'HEAD')) {
      return sendJson(res, 200, {
        ok: true,
        jobs: jobs.list(),
        active: jobs.activeJob(),
        cli: jobs.cliInfo(),
        limits: { maxConcurrent: jobs.maxConcurrent },
      })
    }

    if (routePath === '/api/jobs' && method === 'POST') {
      const body = await readBody(req)
      const project = typeof body.project === 'string' ? body.project.trim() : ''
      const kind = typeof body.kind === 'string' ? body.kind.trim() : ''
      if (!kind) return sendJson(res, 400, { ok: false, error: '缺少 kind（init、update 或 ingest）' })
      // Only project jobs (init/update) need a project; ingest is global.
      if (kind !== 'ingest' && !project) return sendJson(res, 400, { ok: false, error: '缺少 project' })
      try {
        // Strictly validate options before start(): an invalid container
        // (array, string, null) or invalid target must return 400 and must
        // never fall back to a default `ingest all` run.
        const options = validateJobOptions(body.options === undefined ? {} : body.options, { strict: true, kind })
        const job = jobs.start({ wikiId: project, kind, options })
        return sendJson(res, 202, { ok: true, job })
      } catch (error) {
        const status = Number.isInteger(error && error.status) ? error.status : 500
        return sendJson(res, status, { ok: false, error: error && error.message ? error.message : String(error), ...((error && error.extra) || {}) })
      }
    }

    const jobMatch = /^\/api\/jobs\/([^/]+)(?:\/(cancel|pause))?$/.exec(routePath)
    if (jobMatch) {
      const jobId = safeDecode(jobMatch[1])
      if ((jobMatch[2] === 'cancel' || jobMatch[2] === 'pause') && method === 'POST') {
        try {
          const job = jobMatch[2] === 'cancel' ? jobs.cancel(jobId) : jobs.pause(jobId)
          return sendJson(res, 200, { ok: true, job })
        } catch (error) {
          const status = Number.isInteger(error && error.status) ? error.status : 500
          return sendJson(res, status, { ok: false, error: error && error.message ? error.message : String(error), ...((error && error.extra) || {}) })
        }
      }
      if (!jobMatch[2] && (method === 'GET' || method === 'HEAD')) {
        const job = jobs.get(jobId)
        if (!job) return sendJson(res, 404, { ok: false, error: '任务不存在' })
        return sendJson(res, 200, { ok: true, job })
      }
    }

    const wikiMatch = /^\/api\/wikis\/([^/]+)\/(graph|page|search)$/.exec(routePath)
    if (wikiMatch && (method === 'GET' || method === 'HEAD')) {
      const id = safeDecode(wikiMatch[1])
      const action = wikiMatch[2]
      if (action === 'graph') {
        const found = store.getGraph(id)
        if (!found) return sendJson(res, 404, { ok: false, error: '未找到该项目 Wiki' })
        return sendJson(res, 200, { ok: true, wiki: found.wiki, graph: found.graph })
      }
      if (action === 'page') {
        const pageId = url.searchParams.get('id') || ''
        const found = store.getPage(id, pageId)
        if (!found) {
          const entry = store.findEntry(id)
          if (!entry) return sendJson(res, 404, { ok: false, error: '未找到该项目 Wiki' })
          if (!entry.exists) return sendJson(res, 409, { ok: false, error: '该项目尚未生成 OpenWiki', wiki: entry })
          return sendJson(res, 404, { ok: false, error: '页面不存在', wiki: entry })
        }
        return sendJson(res, 200, { ok: true, wiki: found.wiki, page: found.page })
      }
      const query = url.searchParams.get('q') || ''
      const limit = Number(url.searchParams.get('limit')) || 20
      const found = store.search(id, query, limit)
      if (!found.wiki) return sendJson(res, 404, { ok: false, error: '未找到该项目 Wiki' })
      return sendJson(res, 200, { ok: true, wiki: found.wiki, query, results: found.results })
    }

    return sendJson(res, 404, { ok: false, error: '接口不存在' })
  }

  /**
   * HTTP request handler shared by the standalone listener and DSH routes.
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function handleRequest(req, res) {
    try {
      const method = String(req.method || 'GET').toUpperCase()
      const rawUrl = req.url || '/'

      if (strictHost && !isLoopbackHostHeader(req.headers && req.headers.host)) {
        return sendText(res, 403, 'Forbidden host')
      }

      const url = new URL(rawUrl, 'http://127.0.0.1')
      let pathname = url.pathname

      // Cross-origin state-changing requests are refused (CSRF guard). Same-origin
      // requests from the DSH page or this workbench carry a matching Origin.
      if (method !== 'GET' && method !== 'HEAD') {
        const origin = req.headers && req.headers.origin
        if (origin) {
          let originHost = ''
          try {
            originHost = new URL(origin).host
          } catch {
            originHost = ''
          }
          if (originHost !== String((req.headers && req.headers.host) || '')) {
            return sendJson(res, 403, { ok: false, error: '拒绝跨站请求' })
          }
        }
      }

      let routePath = pathname
      if (basePath) {
        if (pathname === basePath) {
          res.writeHead(302, { location: `${basePath}/${url.search}` })
          res.end()
          return undefined
        }
        if (!pathname.startsWith(`${basePath}/`)) {
          return sendText(res, 404, 'Not Found')
        }
        routePath = pathname.slice(basePath.length) || '/'
      }

      if (routePath.startsWith('/api/')) {
        return await handleApi(req, res, method, routePath, url)
      }

      if (method === 'GET' || method === 'HEAD') {
        if (serveStatic(req, res, routePath)) return undefined
        if (!basePath && routePath !== '/' && !routePath.includes('.') && !routePath.startsWith('/api/')) {
          // Friendly fallback for in-app hash routes typed without the `#`.
          return serveStatic(req, res, '/')
        }
        return sendText(res, 404, 'Not Found')
      }

      return sendText(res, 405, 'Method Not Allowed')
    } catch (error) {
      logger.warn?.(`openwiki-webgui: request failed: ${error && error.message ? error.message : error}`)
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: String(error && error.message ? error.message : error) })
      else {
        try {
          res.end()
        } catch {
          // Response already finished.
        }
      }
      return undefined
    }
  }

  function listenOn(candidate) {
    return new Promise((resolve, reject) => {
      const candidateServer = http.createServer((req, res) => {
        void handleRequest(req, res)
      })
      const onError = (error) => {
        candidateServer.removeListener('listening', onListening)
        reject(error)
      }
      const onListening = () => {
        candidateServer.removeListener('error', onError)
        resolve(candidateServer)
      }
      candidateServer.once('error', onError)
      candidateServer.once('listening', onListening)
      candidateServer.listen(candidate, '127.0.0.1')
    })
  }

  /**
   * Start listening on a loopback port, incrementing on conflict.
   * @returns {Promise<{port: number, url: string, basePath: string}>}
   */
  async function start() {
    if (server) return { port: actualPort, url: listenUrl, basePath }
    for (let attempt = 0; attempt < PORT_ATTEMPTS; attempt++) {
      const candidate = preferredPort + attempt
      try {
        const candidateServer = await listenOn(candidate)
        server = candidateServer
        actualPort = candidate
        listenUrl = `http://127.0.0.1:${candidate}`
        writeStateFile()
        logger.info?.(`openwiki-webgui: listening on ${listenUrl}${basePath}/ (home: ${home})`)
        return { port: actualPort, url: listenUrl, basePath }
      } catch (error) {
        if (error && error.code === 'EADDRINUSE' && attempt < PORT_ATTEMPTS - 1) continue
        throw error
      }
    }
    throw new Error('no free port available')
  }

  function closeServer() {
    return new Promise((resolve) => {
      if (!server) return resolve()
      const target = server
      server = null
      for (const client of sseClients) {
        try {
          client.end()
        } catch {
          // Client already gone.
        }
      }
      sseClients.clear()
      try {
        target.close(() => resolve())
      } catch {
        resolve()
      }
      // Do not wait forever for keep-alive connections.
      if (typeof target.closeAllConnections === 'function') {
        try {
          target.closeAllConnections()
        } catch {
          // Older Node: connections close on their own.
        }
      }
    })
  }

  async function stop() {
    if (stopping) return stopping
    stopping = (async () => {
      clearInterval(heartbeat)
      offReload()
      offJobUpdate()
      offJobFinished()
      try {
        jobs.dispose()
      } catch (error) {
        logger.warn?.(`openwiki-webgui: failed to stop jobs: ${error && error.message ? error.message : error}`)
      }
      await closeServer()
      store.close()
      removeStateFile()
      actualPort = 0
      listenUrl = ''
    })()
    await stopping
    stopping = null
  }

  /**
   * Resolve a wiki entry for agent tools: explicit ref wins; otherwise match
   * the session cwd against a project root; otherwise a sole existing wiki.
   *
   * @param {string} [ref]
   * @param {string} [cwd]
   */
  function resolveWiki(ref, cwd) {
    store.refresh()
    const raw = ref === undefined || ref === null ? '' : String(ref).trim()
    if (raw) return store.findEntry(raw)
    const wikis = store.listWikis().filter((entry) => entry.exists)
    if (cwd) {
      const normalizedCwd = path.resolve(String(cwd))
      const lowered = process.platform === 'win32' ? normalizedCwd.toLowerCase() : normalizedCwd
      let best = null
      for (const entry of wikis) {
        const root = process.platform === 'win32' ? entry.root.toLowerCase() : entry.root
        const wikiDir = process.platform === 'win32' ? entry.wikiDir.toLowerCase() : entry.wikiDir
        if (lowered === root || lowered.startsWith(`${root}${path.sep}`) || lowered === wikiDir || lowered.startsWith(`${wikiDir}${path.sep}`)) {
          if (!best || entry.root.length > best.root.length) best = entry
        }
      }
      if (best) return best
    }
    if (wikis.length === 1) return wikis[0]
    return null
  }

  /** Search across one or all projects (used by the DSH agent tool). */
  function searchAll(query, options = {}) {
    const cwd = options.cwd
    const limit = Math.max(1, Math.min(50, Number(options.limit) || 15))
    const explicit = options.project ? store.findEntry(options.project) : null
    const targets = explicit
      ? [explicit]
      : store.listWikis().filter((entry) => entry.exists)
    const merged = []
    for (const entry of targets) {
      if (!entry.exists) continue
      const { results } = store.search(entry.id, query, limit)
      for (const result of results) {
        merged.push({
          project: entry.name,
          projectId: entry.id,
          ...result,
        })
      }
    }
    merged.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
    return merged.slice(0, limit)
  }

  return {
    home,
    basePath,
    version: VERSION,
    store,
    jobs,
    handleRequest,
    start,
    stop,
    broadcastReload,
    resolveWiki,
    searchAll,
    get port() {
      return actualPort
    },
    get url() {
      return listenUrl
    },
    get listening() {
      return Boolean(server)
    },
    stateFile,
  }
}
