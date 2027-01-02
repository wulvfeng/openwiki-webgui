/**
 * OpenWiki management surface — wraps the official OpenWiki CLI's operational
 * subcommands (cron, integrations, visualize --export) and reads its on-disk
 * state directly (connector configs, wiki-workspaces registry, personal brain).
 *
 * Design notes:
 *  - Only reads spawn the CLI (list); mutations run the exact official command
 *    (`cron pause all`, `integrations install <host>`, ...) and return its raw
 *    output, so behaviour always matches the CLI itself.
 *  - Connector/workspace state is read from files under the OpenWiki home
 *    (`~/.openwiki`, honor `OPENWIKI_CONFIG_DIR`) — no subprocess needed.
 *  - CLI discovery reuses `resolveOpenWikiCommand` from jobs.mjs.
 *
 * Zero dependencies (Node built-ins only).
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { resolveOpenWikiCommand } from './jobs.mjs'
import { countWikiPages, readLastUpdate, readRunState, resolveOpenWikiHome } from './openwiki-state.mjs'

const DEFAULT_TIMEOUT_MS = 45000
const INSTALL_TIMEOUT_MS = 240000
const EXPORT_TIMEOUT_MS = 240000

export const INTEGRATION_HOSTS = ['bob', 'codex', 'claude', 'opencode', 'cursor', 'kiro', 'omp', 'antigravity', 'copilot']

function jobError(status, message, extra) {
  const error = new Error(message)
  error.status = status
  Object.assign(error, extra || {})
  return error
}

function isDirectory(target) {
  try {
    return fs.statSync(target).isDirectory()
  } catch {
    return false
  }
}

function readJsonSafe(file, maxBytes = 512 * 1024) {
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size > maxBytes) return null
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/**
 * Create the management facade.
 *
 * @param {{ openwikiCommand?: string, cwd?: string, logger?: {info?, warn?, error?} }} [options]
 */
export function createOpenwikiManage(options = {}) {
  const runCwd = options.cwd || undefined
  const logger = options.logger || console
  let cliCache = null
  let cliCacheAt = 0

  // Cached CLI-backed list reads: `cron list` / `integrations list` each spawn
  // the openwiki CLI (≈2s on Windows), which made the manage panel block on
  // every open. Successful read results are cached briefly; mutations below
  // invalidate the matching cache entry immediately. `listVersion` guards the
  // write-back: a read that started before a mutation must never overwrite the
  // cache with pre-mutation data when its slow response finally lands.
  const LIST_CACHE_TTL_MS = 30000
  let listVersion = 0
  let cronCache = null
  let cronCacheAt = 0
  let integrationsCache = null
  let integrationsCacheAt = 0

  function getCli(refresh = false) {
    const now = Date.now()
    if (!refresh && cliCacheAt && now - cliCacheAt < 10000) return cliCache
    cliCache = resolveOpenWikiCommand(options.openwikiCommand || '')
    cliCacheAt = now
    return cliCache
  }

  function requireCli() {
    const cli = getCli(true)
    if (!cli) throw jobError(409, '未找到 openwiki CLI：请先执行 npm install -g openwiki，或设置 OPENWIKI_WEBGUI_OPENWIKI 后重启服务')
    return cli
  }

  /** Run one CLI subcommand, capturing stdout/stderr. Never throws on exit code. */
  function run(args, { timeoutMs = DEFAULT_TIMEOUT_MS, cwd } = {}) {
    const cli = requireCli()
    return new Promise((resolve) => {
      let stdout = ''
      let stderr = ''
      let child
      let timedOut = false
      try {
        child = spawn(cli.program, [...cli.args, ...args], {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
          ...(cwd || runCwd ? { cwd: cwd || runCwd } : {}),
        })
      } catch (error) {
        resolve({ ok: false, code: -1, stdout, stderr: String(error && error.message ? error.message : error), timedOut: false, args })
        return
      }
      const timer = setTimeout(() => {
        timedOut = true
        try { child.kill() } catch {}
      }, timeoutMs)
      child.stdout?.setEncoding('utf8')
      child.stdout?.on('data', (chunk) => { stdout += chunk })
      child.stderr?.setEncoding('utf8')
      child.stderr?.on('data', (chunk) => { stderr += chunk })
      child.on('error', (error) => {
        clearTimeout(timer)
        resolve({ ok: false, code: -1, stdout, stderr: String(error && error.message ? error.message : error), timedOut, args })
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        resolve({ ok: !timedOut && code === 0, code, stdout, stderr, timedOut, args })
      })
    })
  }

  // ------------------------------------------------------------------ cron

  /** Parse `openwiki cron list` output into schedule blocks. */
  function parseCronList(text) {
    const schedules = []
    const macWake = { configured: false, raw: '' }
    let current = null
    let inMacWake = false
    let count = 0
    for (const rawLine of String(text || '').split(/\r?\n/)) {
      const line = rawLine.trim()
      const countMatch = /^(\d+) connector schedules? configured$/.exec(line)
      if (countMatch) count = Number(countMatch[1])
      if (line === 'Mac Wake Window') { inMacWake = true; continue }
      const field = /^([A-Za-z][A-Za-z ]{1,20})\s*:\s*(.*)$/.exec(line)
      if (!field) continue
      const [, rawKey, rawValue] = field
      const key = rawKey.trim()
      const value = rawValue.trim()
      if (inMacWake) {
        macWake.raw = macWake.raw ? `${macWake.raw}; ${key}: ${value}` : `${key}: ${value}`
        if (/^status$/i.test(key)) macWake.configured = !/^not configured$/i.test(value)
        else if (/^(days|wake|sleep)$/i.test(key)) macWake[key.toLowerCase()] = value
        continue
      }
      if (/^source$/i.test(key)) {
        current = { label: value, connectorId: '', description: '', expression: '', launchd: '', pausedAt: '', updatedAt: '', warning: '' }
        schedules.push(current)
        continue
      }
      if (!current) continue
      if (/^connector$/i.test(key)) current.connectorId = value
      else if (/^schedule$/i.test(key)) current.description = value
      else if (/^cron$/i.test(key)) current.expression = value
      else if (/^launchd$/i.test(key)) current.launchd = value
      else if (/^paused$/i.test(key)) current.pausedAt = value
      else if (/^updated$/i.test(key)) current.updatedAt = value
      else if (/^warning$/i.test(key)) current.warning = value
    }
    return { count, schedules, macWake }
  }

  async function cronList() {
    const now = Date.now()
    if (cronCache && now - cronCacheAt < LIST_CACHE_TTL_MS) return cronCache
    const versionAtStart = listVersion
    const result = await run(['cron', 'list'])
    const value = {
      ok: result.ok,
      ...parseCronList(result.stdout),
      raw: `${result.stdout || ''}${result.stderr || ''}`.trim(),
      error: result.ok ? '' : (result.timedOut ? '命令超时' : (result.stderr || result.stdout || `退出码 ${result.code}`).trim()),
    }
    // Only cache successful reads (transient CLI failures stay retryable) and
    // only when no mutation happened while the CLI subprocess was running.
    if (value.ok && versionAtStart === listVersion) {
      cronCache = value
      cronCacheAt = now
    }
    return value
  }

  async function cronAction(action) {
    if (!['pause', 'resume', 'delete'].includes(action)) throw jobError(400, '不支持的 cron 操作')
    const result = await run(['cron', action, 'all'], { timeoutMs: 60000 })
    listVersion += 1
    cronCache = null
    cronCacheAt = 0
    return {
      ok: result.ok,
      action,
      output: `${result.stdout || ''}${result.stderr || ''}`.trim(),
      error: result.ok ? '' : (result.timedOut ? '命令超时' : (result.stderr || `退出码 ${result.code}`).trim()),
    }
  }

  // ----------------------------------------------------------- integrations

  /** Parse `openwiki integrations list` TSV output. */
  function parseIntegrationsList(text) {
    const rows = []
    for (const rawLine of String(text || '').split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line || !line.includes('\t')) continue
      const [host, status, label] = line.split('\t').map((part) => part.trim())
      if (!host || !host.match(/^[\w-]+$/)) continue
      rows.push({ host, status: status || 'unknown', label: label || host })
    }
    return rows
  }

  async function integrationsList() {
    const now = Date.now()
    if (integrationsCache && now - integrationsCacheAt < LIST_CACHE_TTL_MS) return integrationsCache
    const versionAtStart = listVersion
    const result = await run(['integrations', 'list'])
    const value = {
      ok: result.ok,
      integrations: parseIntegrationsList(result.stdout),
      raw: `${result.stdout || ''}${result.stderr || ''}`.trim(),
      error: result.ok ? '' : (result.timedOut ? '命令超时' : (result.stderr || `退出码 ${result.code}`).trim()),
    }
    // Only cache successful reads (transient CLI failures stay retryable) and
    // only when no mutation happened while the CLI subprocess was running.
    if (value.ok && versionAtStart === listVersion) {
      integrationsCache = value
      integrationsCacheAt = now
    }
    return value
  }

  async function integrationAction(action, host) {
    if (!['install', 'uninstall'].includes(action)) throw jobError(400, '不支持的集成操作')
    if (!INTEGRATION_HOSTS.includes(host)) throw jobError(400, `不支持的宿主：${host}（可选：${INTEGRATION_HOSTS.join(', ')}）`)
    const result = await run(['integrations', action, host], { timeoutMs: INSTALL_TIMEOUT_MS })
    listVersion += 1
    integrationsCache = null
    integrationsCacheAt = 0
    return {
      ok: result.ok,
      action,
      host,
      output: `${result.stdout || ''}${result.stderr || ''}`.trim(),
      error: result.ok ? '' : (result.timedOut ? '命令超时' : (result.stderr || result.stdout || `退出码 ${result.code}`).trim()),
    }
  }

  // ----------------------------------------------------------------- export

  /** Export a wiki as a static site via `openwiki visualize --export`. */
  async function exportWiki({ wikiDir, name, home }) {
    const cli = requireCli()
    const safeName = String(name || 'wiki').replace(/[^\w.-]+/g, '-').slice(0, 60) || 'wiki'
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    // Allocate an exclusive output directory atomically: mkdirSync (without
    // `recursive`) fails with EEXIST when the name is taken, so two exports
    // — even in the same second, with the same cleaned name — never share a
    // directory and a failed run can only ever clean up its own folder.
    const exportsRoot = path.join(home, 'exports')
    fs.mkdirSync(exportsRoot, { recursive: true })
    let outDir = ''
    for (let attempt = 0; attempt < 1000 && !outDir; attempt += 1) {
      const candidate = path.join(exportsRoot, `${safeName}-${stamp}${attempt ? `-${attempt + 1}` : ''}`)
      try {
        fs.mkdirSync(candidate)
        outDir = candidate
      } catch (error) {
        if (error && error.code === 'EEXIST') continue
        throw error
      }
    }
    if (!outDir) throw jobError(500, '无法创建导出目录：同名导出过多')
    // Real OpenWiki 0.11.0 rejects `--export` combined with `--port` or
    // `--no-open`; the plain form is the supported invocation.
    const result = await run(['visualize', wikiDir, '--export', outDir], { timeoutMs: EXPORT_TIMEOUT_MS })
    let files = 0
    if (result.ok) {
      const count = (dir) => {
        for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
          if (dirent.isDirectory()) count(path.join(dir, dirent.name))
          else files += 1
        }
      }
      try { count(outDir) } catch {}
    } else {
      try { fs.rmSync(outDir, { recursive: true, force: true }) } catch {}
    }
    return {
      ok: result.ok,
      outDir: result.ok ? outDir : '',
      files,
      output: `${result.stdout || ''}${result.stderr || ''}`.trim().slice(0, 4000),
      error: result.ok ? '' : (result.timedOut ? '命令超时' : (result.stderr || result.stdout || `退出码 ${result.code}`).trim()),
    }
  }

  // ----------------------------------------------------------- file status

  /**
   * Read OpenWiki on-disk state: connector configs, wiki-workspaces registry
   * and personal-brain summary. Pure file reads — cheap on every call.
   */
  function status() {
    const home = resolveOpenWikiHome()
    const cli = getCli(false)
    const personalWikiDir = path.join(home, 'wiki')
    const personalExists = isDirectory(personalWikiDir)

    const connectorsDir = path.join(home, 'connectors')
    const connectors = []
    try {
      for (const dirent of fs.readdirSync(connectorsDir, { withFileTypes: true })) {
        if (!dirent.isDirectory()) continue
        const dir = path.join(connectorsDir, dirent.name)
        const config = readJsonSafe(path.join(dir, 'config.json'))
        const state = readJsonSafe(path.join(dir, 'state.json'))
        connectors.push({
          id: dirent.name,
          hasConfig: config !== null,
          hasState: state !== null,
          status: state && typeof state.status === 'string' ? state.status : '',
          updatedAt: state && typeof state.updatedAt === 'string' ? state.updatedAt : '',
        })
      }
    } catch {}
    connectors.sort((a, b) => a.id.localeCompare(b.id))

    const registry = readJsonSafe(path.join(home, 'wiki-workspaces.json'))
    const workspaces = {
      available: registry !== null,
      active: Array.isArray(registry?.active) ? registry.active : [],
      wikis: Array.isArray(registry?.wikis)
        ? registry.wikis.map((wiki) => ({ id: wiki?.id || '', name: wiki?.name || '', root: wiki?.root || '', wikiDirectory: wiki?.wikiDirectory || wiki?.root || '' }))
        : [],
      workspaces: Array.isArray(registry?.workspaces)
        ? registry.workspaces.map((workspace) => ({
            id: workspace?.id || '',
            name: workspace?.name || '',
            wikiIds: Array.isArray(workspace?.wikiIds) ? workspace.wikiIds : [],
          }))
        : [],
    }

    const envExists = fs.existsSync(path.join(home, '.env'))
    return {
      ok: true,
      home,
      homeExists: isDirectory(home),
      envExists,
      cli: cli
        ? { available: true, label: cli.label, version: cli.version || '', source: cli.source }
        : { available: false, label: '', version: '', source: 'none', hint: '未找到 openwiki CLI' },
      personal: {
        dir: personalWikiDir,
        exists: personalExists,
        pageCount: personalExists ? countWikiPages(personalWikiDir) : 0,
        lastUpdate: personalExists ? readLastUpdate(personalWikiDir) : null,
        runState: personalExists ? readRunState(personalWikiDir) : null,
      },
      connectors,
      workspaces,
    }
  }

  return {
    status,
    cronList,
    cronAction,
    integrationsList,
    integrationAction,
    exportWiki,
  }
}
