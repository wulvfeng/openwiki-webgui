/**
 * OpenWiki job runner.
 *
 * Runs the real OpenWiki CLI non-interactively (`openwiki --print --init` or
 * `openwiki --print --update`) in a project directory and turns its output plus
 * the durable `.run.json` checkpoint into live progress:
 *
 *   - stdout lifecycle lines (`Planning repository wiki`,
 *     `Documenting page 3 of 12 · concepts/foo.md`, `Finalizing repository wiki`)
 *   - `.run.json` polling for the persisted page queue (works even when the CLI
 *     prints nothing, e.g. a resumed run)
 *   - stderr captured as logs; the first error line becomes the failure reason
 *
 * Progress snapshots are emitted as `update` events (throttled) and a final
 * `finished` event; the hub broadcasts them as SSE `job` frames.
 *
 * Zero dependencies (Node built-ins only).
 */
import { EventEmitter } from 'node:events'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { countWikiPages, readLastUpdate, readRunState, resolveOpenWikiHome } from './openwiki-state.mjs'

export { resolveOpenWikiHome } from './openwiki-state.mjs'

export const JOB_KINDS = ['init', 'update', 'ingest']
export const JOB_STATUSES = ['running', 'succeeded', 'failed', 'cancelled', 'interrupted']
export const JOB_PHASES = ['preparing', 'planning', 'generating', 'finalizing', 'done']

/**
 * Validate and normalise optional CLI parameters (`--modelId`, `--language`,
 * `--wiki-dir`, ingest `--target`). Throws a jobError(400, …) on invalid
 * values; only present keys are kept.
 *
 * @param {object} [options]
 * @returns {object} normalised options
 */
export function validateJobOptions(options = {}) {
  const clean = {}
  if (options.target !== undefined && options.target !== null && String(options.target).trim()) {
    const target = String(options.target).trim()
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(target)) throw jobError(400, '摄取目标只能是连接器/源实例 id 或 all')
    clean.target = target
  }
  if (options.wikiDir !== undefined && options.wikiDir !== null && String(options.wikiDir).trim()) {
    const dir = String(options.wikiDir).trim()
    if (path.isAbsolute(dir) || !/^[\w][\w .\\/ -]{0,120}$/.test(dir)) throw jobError(400, '--wiki-dir 只支持仓库内的相对目录')
    clean.wikiDir = dir
  }
  if (options.modelId !== undefined && options.modelId !== null && String(options.modelId).trim()) {
    const modelId = String(options.modelId).trim()
    if (!/^[\w.:/@-]{1,120}$/.test(modelId)) throw jobError(400, 'modelId 含非法字符')
    clean.modelId = modelId
  }
  if (options.language !== undefined && options.language !== null && String(options.language).trim()) {
    const language = String(options.language).trim()
    if (!/^[a-zA-Z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(language)) throw jobError(400, '语言格式应为 BCP-47，例如 zh-CN')
    clean.language = language
  }
  return clean
}

const HISTORY_LIMIT = 20
const DISK_LOG_LIMIT = 150
const MAX_LOGS = 400
const MAX_LINE_CHARS = 600
const MAX_OUTPUT_CHARS = 6000
const POLL_INTERVAL_MS = 600
const EMIT_THROTTLE_MS = 260
const CLI_CACHE_MS = 10000
const KILL_FALLBACK_MS = 5000
const ANSI_PATTERN = /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g

function stripAnsi(text) {
  return String(text).replace(ANSI_PATTERN, '').replace(/\r/g, '')
}

function truncate(text, max) {
  const value = String(text)
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

function jobError(status, message, extra = {}) {
  const error = new Error(message)
  error.status = status
  error.extra = extra
  return error
}

function snapshot(job) {
  return JSON.parse(JSON.stringify(job))
}

// ---------------------------------------------------------------------------
// OpenWiki CLI discovery
// ---------------------------------------------------------------------------

function findOnPath(command) {
  const finder = process.platform === 'win32' ? 'where' : 'which'
  try {
    const result = spawnSync(finder, [command], { encoding: 'utf8', timeout: 5000, windowsHide: true })
    if (result.status !== 0 || !result.stdout) return []
    return result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
  } catch {
    return []
  }
}

function readOpenWikiVersion(scriptPath) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(scriptPath, '..', '..', 'package.json'), 'utf8'))
    return typeof pkg.version === 'string' ? pkg.version : ''
  } catch {
    return ''
  }
}

/**
 * Extract the real CLI script from an npm `.cmd` / `.bat` shim:
 * npm cmd-shim writes `"%dp0%\node_modules\openwiki\dist\cli\cli.js" %*`.
 */
function resolveScriptFromShim(shimPath) {
  if (!/\.(cmd|bat)$/i.test(shimPath)) return ''
  let text
  try {
    text = fs.readFileSync(shimPath, 'utf8')
  } catch {
    return ''
  }
  const match = /([^\s"']*node_modules[\\/]openwiki[\\/]dist[\\/]cli[\\/]cli\.js)/i.exec(text)
  if (!match) return ''
  let token = match[1]
  const shimDir = path.dirname(shimPath)
  token = token.replace(/%~?dp0%?/gi, `${shimDir}${path.sep}`)
  if (!path.isAbsolute(token)) return ''
  return path.resolve(token)
}

/**
 * Locate the OpenWiki CLI. Prefers an explicit path / `OPENWIKI_WEBGUI_OPENWIKI`
 * (a `.js`/`.mjs` script runs under the current Node runtime, an executable is
 * spawned directly), otherwise searches PATH (`where`/`which openwiki`).
 *
 * @param {string} [explicit]
 * @returns {{ program: string, args: string[], label: string, version: string, source: string }|null}
 */
export function resolveOpenWikiCommand(explicit) {
  const candidates = []
  if (explicit && String(explicit).trim()) candidates.push(String(explicit).trim())
  else if (process.env.OPENWIKI_WEBGUI_OPENWIKI && process.env.OPENWIKI_WEBGUI_OPENWIKI.trim()) {
    candidates.push(process.env.OPENWIKI_WEBGUI_OPENWIKI.trim())
  }
  if (!candidates.length) candidates.push(...findOnPath('openwiki'))

  for (const raw of candidates) {
    const value = raw.replace(/^["']|["']$/g, '')
    if (!value) continue
    if (/\.(mjs|cjs|js)$/i.test(value)) {
      const script = path.resolve(value)
      if (!fs.existsSync(script)) continue
      return {
        program: process.execPath,
        args: [script],
        label: `openwiki (${script})`,
        version: readOpenWikiVersion(script),
        source: 'script',
      }
    }
    if (/\.(cmd|bat)$/i.test(value) && fs.existsSync(value)) {
      const script = resolveScriptFromShim(value)
      if (script && fs.existsSync(script)) {
        return {
          program: process.execPath,
          args: [script],
          label: `openwiki (${script})`,
          version: readOpenWikiVersion(script),
          source: 'shim',
        }
      }
      continue
    }
    const isAbsolute = path.isAbsolute(value)
    if (isAbsolute && !fs.existsSync(value)) continue
    return {
      program: value,
      args: [],
      label: `openwiki (${value})`,
      version: '',
      source: isAbsolute ? 'bin' : 'path',
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Job manager
// ---------------------------------------------------------------------------

function newProgress() {
  return {
    pageIndex: null,
    pageCount: null,
    completedCount: null,
    currentPage: '',
    inFlight: [],
    resumed: false,
    noChanges: false,
    pages: [],
    message: '',
  }
}

function recomputePercent(job) {
  if (job.status === 'succeeded') {
    job.percent = 100
    return
  }
  const progress = job.progress
  const runState = job.runState
  let percent = 2
  switch (job.phase) {
    case 'planning':
      percent = progress.resumed ? 6 : 8
      break
    case 'generating': {
      const total = (runState && runState.hasPlan && runState.pageTotal) || progress.pageCount || 0
      let done = null
      if (progress.completedCount !== null && progress.completedCount !== undefined) done = progress.completedCount
      else if (progress.pageIndex) done = Math.max(0, progress.pageIndex - 1)
      else if (runState && runState.hasPlan) done = runState.pageComplete + runState.pageSkipped
      if (total > 0 && done !== null) percent = 12 + Math.round((80 * Math.min(1, done / total)))
      else percent = 15
      break
    }
    case 'finalizing':
      percent = 94
      break
    case 'done':
      percent = 100
      break
    default:
      percent = 2
  }
  job.percent = Math.max(0, Math.min(100, percent))
}

function normalizePagePath(value) {
  return String(value || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
    .replace(/^openwiki\//, '')
}

function deriveError(handle) {
  const ignored = /^(How to fix|Error Diagnostics|For full detail|Your provider rejected)/i
  for (const raw of handle.stderrLines) {
    const line = raw.trim()
    if (!line || ignored.test(line) || /^\d+\.\s/.test(line)) continue
    return truncate(line, 400)
  }
  return ''
}

/**
 * @param {object} options
 * @param {string} options.home state directory (jobs.json lives here)
 * @param {any} options.store store returned by createStore()
 * @param {string} [options.command] explicit OpenWiki CLI path (script or executable)
 * @param {number} [options.maxConcurrent] how many jobs may run at once (default 1)
 * @param {{info?: Function, warn?: Function}} [options.logger]
 */
export function createJobManager(options = {}) {
  const home = path.resolve(options.home || '.')
  const store = options.store
  const logger = options.logger || console
  const explicitCommand = options.command || ''
  const maxConcurrent = Number.isInteger(options.maxConcurrent) && options.maxConcurrent > 0 ? options.maxConcurrent : 1
  /** Optional provider of global default job options (hub generation settings). */
  const getDefaults = typeof options.getDefaults === 'function' ? options.getDefaults : null
  const historyFile = path.join(home, 'jobs.json')
  const emitter = new EventEmitter()

  /** @type {Map<string, any>} jobId -> public job state */
  const jobs = new Map()
  /** @type {string[]} newest first */
  const order = []
  /** @type {Map<string, any>} jobId -> live handle */
  const active = new Map()

  let cliCache = null
  let cliCacheAt = 0

  loadHistory()

  function getCli(refresh = false) {
    const now = Date.now()
    if (!refresh && cliCacheAt && now - cliCacheAt < CLI_CACHE_MS) return cliCache
    cliCache = resolveOpenWikiCommand(explicitCommand)
    cliCacheAt = now
    return cliCache
  }

  function cliInfo() {
    const cli = getCli(false)
    if (cli) {
      return {
        available: true,
        label: cli.label,
        version: cli.version || '',
        source: cli.source,
      }
    }
    return {
      available: false,
      label: '',
      version: '',
      source: 'none',
      hint: '未找到 openwiki CLI：请先在终端执行 npm install -g openwiki，或设置环境变量 OPENWIKI_WEBGUI_OPENWIKI 指向可执行入口后重启服务',
    }
  }

  function loadHistory() {
    let raw
    try {
      raw = JSON.parse(fs.readFileSync(historyFile, 'utf8'))
    } catch {
      return
    }
    if (!raw || !Array.isArray(raw.jobs)) return
    for (const saved of raw.jobs) {
      if (!saved || typeof saved.id !== 'string') continue
      const job = {
        id: saved.id,
        kind: JOB_KINDS.includes(saved.kind) ? saved.kind : 'init',
        wikiId: typeof saved.wikiId === 'string' ? saved.wikiId : '',
        project: typeof saved.project === 'string' ? saved.project : '',
        root: typeof saved.root === 'string' ? saved.root : '',
        wikiDir: typeof saved.wikiDir === 'string' ? saved.wikiDir : '',
        status: JOB_STATUSES.includes(saved.status) ? saved.status : 'failed',
        phase: JOB_PHASES.includes(saved.phase) ? saved.phase : 'preparing',
        percent: Number.isFinite(saved.percent) ? saved.percent : 0,
        progress: Object.assign(newProgress(), saved.progress || {}),
        output: typeof saved.output === 'string' ? saved.output : '',
        error: typeof saved.error === 'string' ? saved.error : '',
        logs: Array.isArray(saved.logs) ? saved.logs.slice(-MAX_LOGS) : [],
        pid: Number(saved.pid) || 0,
        startedAt: typeof saved.startedAt === 'string' ? saved.startedAt : new Date().toISOString(),
        endedAt: typeof saved.endedAt === 'string' ? saved.endedAt : null,
        durationMs: Number.isFinite(saved.durationMs) ? saved.durationMs : null,
        exitCode: saved.exitCode === null || saved.exitCode === undefined ? null : saved.exitCode,
        runState: saved.runState || null,
        result: saved.result || null,
      }
      if (job.status === 'running') {
        // The process that owned this job is gone after a restart.
        job.status = 'interrupted'
        job.error = '服务重启导致任务中断，可重新发起增量更新继续'
        job.progress.inFlight = []
        job.endedAt = job.endedAt || new Date().toISOString()
        job.durationMs = job.durationMs === null ? Math.max(0, Date.parse(job.endedAt) - Date.parse(job.startedAt) || 0) : job.durationMs
      }
      jobs.set(job.id, job)
      order.push(job.id)
    }
    order.sort((a, b) => String((jobs.get(b) || {}).startedAt || '').localeCompare(String((jobs.get(a) || {}).startedAt || '')))
  }

  function saveHistory() {
    try {
      fs.mkdirSync(home, { recursive: true })
      const list = order
        .map((id) => jobs.get(id))
        .filter(Boolean)
        .map((job) => ({ ...job, logs: job.logs.slice(-DISK_LOG_LIMIT), pid: 0 }))
      const file = `${historyFile}.${process.pid}.tmp`
      fs.writeFileSync(file, `${JSON.stringify({ version: 1, jobs: list }, null, 2)}\n`, 'utf8')
      fs.renameSync(file, historyFile)
    } catch (error) {
      logger.warn?.(`openwiki-webgui: 保存任务历史失败：${error && error.message ? error.message : error}`)
    }
  }

  function pruneHistory() {
    while (order.length > HISTORY_LIMIT) {
      let removed = false
      for (let index = order.length - 1; index >= 0; index--) {
        const id = order[index]
        const job = jobs.get(id)
        if (!job || job.status === 'running') continue
        jobs.delete(id)
        order.splice(index, 1)
        removed = true
        break
      }
      if (!removed) break
    }
  }

  function addLog(job, stream, text) {
    job.logs.push({ t: Date.now(), stream, text: truncate(text, MAX_LINE_CHARS) })
    if (job.logs.length > MAX_LOGS) job.logs.splice(0, job.logs.length - MAX_LOGS)
  }

  function appendOutput(job, line) {
    job.output = `${job.output}${line}\n`.slice(-MAX_OUTPUT_CHARS)
  }

  function emit(handle, force = false) {
    if (handle.finished) return
    const now = Date.now()
    const wait = EMIT_THROTTLE_MS - (now - handle.lastEmitAt)
    if (force || wait <= 0) {
      if (handle.emitTimer) {
        clearTimeout(handle.emitTimer)
        handle.emitTimer = null
      }
      handle.lastEmitAt = now
      emitter.emit('update', snapshot(handle.job))
      return
    }
    if (!handle.emitTimer) {
      handle.emitTimer = setTimeout(() => {
        handle.emitTimer = null
        if (handle.finished) return
        handle.lastEmitAt = Date.now()
        emitter.emit('update', snapshot(handle.job))
      }, wait)
    }
  }

  // ------------------------------------------------------------------ output parsing

  function processLine(handle, stream, rawLine) {
    const job = handle.job
    const line = stripAnsi(rawLine).trim()
    if (!line) return
    addLog(job, stream, line)

    if (stream === 'stderr') {
      if (handle.stderrLines.length < 40) handle.stderrLines.push(line)
      return
    }

    const progress = job.progress
    let matched = true
    let pageMatch

    if (/^Planning repository wiki$/i.test(line)) {
      job.phase = 'planning'
      job.stage = '规划页面'
      progress.resumed = false
      progress.message = '正在分析仓库并规划页面清单…'
      progress.currentPage = ''
      progress.inFlight = []
    } else if (/^Resuming repository wiki planning$/i.test(line)) {
      job.phase = 'planning'
      job.stage = '续跑上次规划'
      progress.resumed = true
      progress.message = '检测到未完成的运行，正在继续上次的规划…'
    } else if (/^Repository changed during generation/i.test(line)) {
      job.phase = 'planning'
      job.stage = '重新规划'
      progress.message = '生成期间仓库发生变化，正在重新规划页面清单…'
    } else if ((pageMatch = /^Documenting page (\d+) of (\d+) · (.+)$/.exec(line))) {
      job.phase = 'generating'
      job.stage = '生成页面'
      progress.pageIndex = Number(pageMatch[1])
      progress.pageCount = Number(pageMatch[2])
      progress.currentPage = pageMatch[3].trim()
      progress.inFlight = [progress.currentPage]
      if (progress.completedCount === null || progress.completedCount < progress.pageIndex - 1) {
        progress.completedCount = Math.max(0, progress.pageIndex - 1)
      }
      progress.message = `正在生成第 ${pageMatch[1]} / ${pageMatch[2]} 页：${progress.currentPage}`
    } else if ((pageMatch = /^Documenting (\d+) of (\d+) · (\d+) in flight: (.+)$/.exec(line))) {
      job.phase = 'generating'
      job.stage = '生成页面'
      progress.completedCount = Number(pageMatch[1])
      progress.pageCount = Number(pageMatch[2])
      progress.inFlight = pageMatch[4].split(/\s*,\s*/).filter(Boolean)
      progress.currentPage = progress.inFlight[0] || ''
      progress.message = `已完成 ${pageMatch[1]} / ${pageMatch[2]} 页，${pageMatch[3]} 个页面并行生成中`
    } else if ((pageMatch = /^Documenting (.+)$/.exec(line))) {
      job.phase = 'generating'
      job.stage = '生成页面'
      progress.currentPage = pageMatch[1].trim()
      progress.inFlight = [progress.currentPage]
      progress.message = `正在生成：${progress.currentPage}`
    } else if (/^Finalizing repository wiki$/i.test(line)) {
      job.phase = 'finalizing'
      job.stage = '收尾写入'
      progress.currentPage = ''
      progress.inFlight = []
      progress.message = '正在写入索引、校验链接并生成元数据…'
      // Sync the last page completions before the CLI removes `.run.json`.
      pollRunState(handle)
    } else if (/^Repository wiki is already current$/i.test(line) || /^Repository wiki needs no changes$/i.test(line)) {
      job.phase = 'finalizing'
      job.stage = '收尾写入'
      progress.noChanges = true
      progress.currentPage = ''
      progress.inFlight = []
      progress.message = line
    } else {
      matched = false
      appendOutput(job, line)
    }

    recomputePercent(job)
    emit(handle, matched || job.phase === 'finalizing')
  }

  function flushLines(handle) {
    for (const stream of ['stdout', 'stderr']) {
      const buffer = handle.lineBuffers[stream]
      if (buffer && buffer.trim()) {
        handle.lineBuffers[stream] = ''
        processLine(handle, stream, buffer)
      }
    }
  }

  // ------------------------------------------------------------------ .run.json polling

  function pollRunState(handle) {
    const job = handle.job
    if (handle.finished) return
    const runState = readRunState(job.wikiDir)
    if (!runState) return
    const signature = `${runState.phase}|${runState.hasPlan ? runState.pageTotal : ''}|${runState.pageComplete}|${runState.pageSkipped}|${runState.runId}`
    if (signature === handle.lastRunSignature) return
    handle.lastRunSignature = signature

    job.runState = {
      phase: runState.phase,
      mode: runState.mode,
      startedAt: runState.startedAt,
      hasPlan: runState.hasPlan,
      pageTotal: runState.pageTotal,
      pageComplete: runState.pageComplete,
      pageSkipped: runState.pageSkipped,
    }
    if (runState.hasPlan) {
      job.progress.pages = runState.pages
      job.progress.pageCount = runState.pageTotal
      job.progress.completedCount = runState.pageComplete + runState.pageSkipped
      if (job.phase === 'preparing' || job.phase === 'planning') {
        job.phase = runState.phase === 'generating' ? 'generating' : 'planning'
        job.stage = job.phase === 'generating' ? '生成页面' : '规划页面'
      }
      if (job.phase === 'generating' && !job.progress.message) {
        job.progress.message = `已完成 ${job.progress.completedCount} / ${runState.pageTotal} 页`
      }
    } else if (runState.phase === 'planning' && job.phase === 'preparing') {
      job.phase = 'planning'
      job.stage = '规划页面'
    }
    recomputePercent(job)
    emit(handle, true)
  }

  // ------------------------------------------------------------------ process lifecycle

  function readJobResult(job) {
    const lastUpdate = readLastUpdate(job.wikiDir)
    return {
      updatedAt: lastUpdate && lastUpdate.updatedAt ? lastUpdate.updatedAt : '',
      model: lastUpdate && lastUpdate.model ? lastUpdate.model : '',
      gitHead: lastUpdate && lastUpdate.gitHead ? lastUpdate.gitHead : '',
      status: lastUpdate && lastUpdate.status ? lastUpdate.status : '',
      pageCount: countWikiPages(job.wikiDir),
    }
  }

  function killTree(handle) {
    const pid = handle.child && handle.child.pid
    if (!pid) return
    if (process.platform === 'win32') {
      try {
        spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      } catch {
        // Fall through to child.kill below.
      }
      try {
        handle.child.kill()
      } catch {
        // Already gone.
      }
    } else {
      try {
        process.kill(-pid, 'SIGTERM')
      } catch {
        try {
          handle.child.kill('SIGTERM')
        } catch {
          // Already gone.
        }
      }
    }
  }

  function finalize(handle, status, extra = {}) {
    if (handle.finished) return
    handle.finished = true
    const job = handle.job
    if (handle.pollTimer) clearInterval(handle.pollTimer)
    if (handle.emitTimer) clearTimeout(handle.emitTimer)
    if (handle.killTimer) clearTimeout(handle.killTimer)
    handle.pollTimer = null
    handle.emitTimer = null
    handle.killTimer = null
    flushLines(handle)
    active.delete(job.id)

    job.endedAt = new Date().toISOString()
    job.durationMs = Math.max(0, Date.now() - handle.startedAtMs)
    if (extra.exitCode !== undefined) job.exitCode = extra.exitCode

    if (status === 'cancelled') {
      job.status = 'cancelled'
      job.stage = '已取消'
      job.error = extra.error || '已取消'
      job.progress.message = extra.error || '任务已取消'
      job.progress.inFlight = []
    } else if (status === 'succeeded') {
      job.status = 'succeeded'
      job.phase = 'done'
      job.stage = '完成'
      job.percent = 100
      job.error = ''
      job.progress.inFlight = []
      job.progress.currentPage = ''
      if (job.progress.pageCount) job.progress.completedCount = job.progress.pageCount
      if (Array.isArray(job.progress.pages) && job.progress.pages.length) {
        job.progress.pages = job.progress.pages.map((page) => (page.status === 'pending' ? { ...page, status: 'complete' } : page))
      }
      if (!job.progress.message || !job.progress.noChanges) job.progress.message = 'OpenWiki 已就绪'
      job.runState = null
      job.result = readJobResult(job)
    } else {
      job.status = 'failed'
      job.stage = '失败'
      job.progress.inFlight = []
      job.error = extra.error || deriveError(handle) || (job.exitCode !== null && job.exitCode !== undefined ? `openwiki 退出码 ${job.exitCode}` : 'openwiki 运行失败')
      job.progress.message = ''
    }

    saveHistory()
    emitter.emit('update', snapshot(job))
    emitter.emit('finished', snapshot(job))
  }

  // ------------------------------------------------------------------ public API

  function activeJob() {
    for (const job of jobs.values()) {
      if (job.status === 'running') return snapshot(job)
    }
    return null
  }

  function list() {
    return order.map((id) => jobs.get(id)).filter(Boolean).map(snapshot)
  }

  function get(jobId) {
    const job = jobs.get(jobId)
    return job ? snapshot(job) : null
  }

  /**
   * Start a job: `init`/`update` for one project entry (supports personal-brain
   * entries), or a global `ingest` run over configured connector sources.
   *
   * @param {{ wikiId?: string, project?: string, kind: 'init'|'update'|'ingest', options?: { target?: string, modelId?: string, language?: string, wikiDir?: string } }} input
   * @returns {object} job snapshot
   */
  function start(input) {
    const kind = input && input.kind
    const wikiId = input && (input.wikiId || input.project)
    if (!JOB_KINDS.includes(kind)) throw jobError(400, '不支持的任务类型（仅支持 init、update 或 ingest）')

    let entry = null
    let projectLabel = ''
    let cwd = ''
    let cliArgs = null

    const defaults = typeof getDefaults === 'function' ? getDefaults() || {} : {}
    const options = validateJobOptions({ ...defaults, ...(input && input.options ? input.options : {}) })

    if (kind === 'ingest') {
      const target = options.target || 'all'
      projectLabel = `OpenWiki 摄取（${target}）`
      cwd = resolveOpenWikiHome()
      cliArgs = ['ingest', target, '--print']
    } else {
      entry = store.findEntry(wikiId)
      if (!entry) throw jobError(404, '未找到该项目')
      const isPersonal = entry.source === 'personal'
      const wikiDirExists = fs.existsSync(entry.wikiDir)
      const initialized = wikiDirExists && (countWikiPages(entry.wikiDir) > 0 || fs.existsSync(path.join(entry.wikiDir, '.last-update.json')))
      const kindFlag = kind === 'init' ? '--init' : '--update'
      if (kind === 'init' && initialized) throw jobError(409, '该项目已有 OpenWiki，请使用增量更新')
      if (kind === 'update' && (!wikiDirExists || !initialized)) throw jobError(409, '该项目尚未初始化 OpenWiki，请先初始化')
      if (isPersonal) {
        // The personal brain lives in ~/.openwiki/wiki and is managed by
        // `openwiki personal --init/--update`; it needs no Git repository.
        cwd = entry.root
        cliArgs = ['personal', '--print', kindFlag]
      } else {
        if (path.resolve(entry.root) === path.resolve(entry.wikiDir)) {
          throw jobError(409, '请把 Git 仓库的项目根目录（包含 .git 的目录）加入列表，而不是直接加入 openwiki 目录')
        }
        if (!fs.existsSync(path.join(entry.root, '.git'))) {
          throw jobError(409, 'OpenWiki 需要 Git 仓库：当前项目目录不是 Git 仓库（未找到 .git）')
        }
        cwd = entry.root
        cliArgs = ['--print', kindFlag]
        if (options.wikiDir) cliArgs.push('--wiki-dir', options.wikiDir)
      }
      if (options.modelId) cliArgs.push('--modelId', options.modelId)
      if (options.language) cliArgs.push('--language', options.language)
      projectLabel = entry.name
    }

    const running = [...jobs.values()].find((job) => job.status === 'running')
    if (running) {
      const runningLabel = running.kind === 'init' ? '初始化' : running.kind === 'update' ? '增量更新' : '摄取'
      if (entry && running.wikiId === entry.id) throw jobError(409, `该项目已有任务正在运行（${runningLabel}）`, { job: snapshot(running) })
      if (active.size >= maxConcurrent) throw jobError(409, `已有任务正在运行（${running.project} · ${runningLabel}），请等待完成`, { job: snapshot(running) })
    }
    const cli = getCli(true)
    if (!cli) throw jobError(409, '未找到 openwiki CLI：请先执行 npm install -g openwiki，或设置 OPENWIKI_WEBGUI_OPENWIKI 后重启服务')

    const id = `job_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`
    const homeDir = resolveOpenWikiHome()
    const job = {
      id,
      kind,
      wikiId: entry ? entry.id : '',
      project: projectLabel,
      root: entry ? entry.root : homeDir,
      wikiDir: entry ? entry.wikiDir : path.join(homeDir, 'wiki'),
      status: 'running',
      phase: 'preparing',
      stage: '准备环境',
      percent: 2,
      progress: Object.assign(newProgress(), { message: `正在启动 openwiki ${cliArgs.join(' ')}…` }),
      output: '',
      error: '',
      logs: [],
      pid: 0,
      startedAt: new Date().toISOString(),
      endedAt: null,
      durationMs: null,
      exitCode: null,
      runState: null,
      result: null,
    }
    jobs.set(id, job)
    order.unshift(id)
    pruneHistory()
    saveHistory()

    const args = [...cli.args, ...cliArgs]
    let child
    try {
      child = spawn(cli.program, args, {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
        env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
      })
    } catch (error) {
      finalize({ job, finished: false, child: null, stderrLines: [], lineBuffers: { stdout: '', stderr: '' }, startedAtMs: Date.now() }, 'failed', { error: `无法启动 openwiki：${error && error.message ? error.message : error}` })
      const failed = jobs.get(id)
      const err = jobError(500, failed.error, { job: snapshot(failed) })
      throw err
    }

    job.pid = child.pid || 0
    const handle = {
      job,
      child,
      finished: false,
      cancelRequested: false,
      startedAtMs: Date.now(),
      lineBuffers: { stdout: '', stderr: '' },
      stderrLines: [],
      pollTimer: null,
      emitTimer: null,
      killTimer: null,
      lastEmitAt: 0,
      lastRunSignature: '',
    }
    active.set(id, handle)

    if (child.stdout) {
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk) => {
        const combined = handle.lineBuffers.stdout + chunk
        const parts = combined.split('\n')
        handle.lineBuffers.stdout = parts.pop() || ''
        for (const part of parts) processLine(handle, 'stdout', part)
      })
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk) => {
        const combined = handle.lineBuffers.stderr + chunk
        const parts = combined.split('\n')
        handle.lineBuffers.stderr = parts.pop() || ''
        for (const part of parts) processLine(handle, 'stderr', part)
      })
    }
    child.on('error', (error) => {
      finalize(handle, 'failed', { error: `无法启动 openwiki：${error && error.message ? error.message : error}` })
    })
    child.on('close', (code, signal) => {
      if (handle.finished) return
      const status = handle.cancelRequested ? 'cancelled' : code === 0 ? 'succeeded' : 'failed'
      if (status === 'failed' && code === null && signal) job.stage = '失败'
      finalize(handle, status, { exitCode: code, error: status === 'cancelled' ? '已取消' : status === 'failed' && code === null && signal ? `openwiki 被信号 ${signal} 终止` : undefined })
    })

    handle.pollTimer = setInterval(() => pollRunState(handle), POLL_INTERVAL_MS)
    if (typeof handle.pollTimer.unref === 'function') handle.pollTimer.unref()
    pollRunState(handle)
    recomputePercent(job)
    emit(handle, true)
    logger.info?.(`openwiki-webgui: 已开始${kind === 'init' ? '初始化' : '增量更新'} ${entry.name}（job ${id}）`)
    return snapshot(job)
  }

  function cancel(jobId) {
    const job = jobs.get(jobId)
    if (!job) throw jobError(404, '任务不存在')
    const handle = active.get(jobId)
    if (!handle || handle.finished || job.status !== 'running') throw jobError(409, '任务已结束，无法取消')
    if (handle.cancelRequested) return snapshot(job)
    handle.cancelRequested = true
    job.progress.message = '正在取消任务…'
    emit(handle, true)
    killTree(handle)
    handle.killTimer = setTimeout(() => {
      if (handle.finished) return
      try {
        handle.child.kill('SIGKILL')
      } catch {
        // Process may already be gone.
      }
      finalize(handle, 'cancelled', { error: '已取消' })
    }, KILL_FALLBACK_MS)
    if (typeof handle.killTimer.unref === 'function') handle.killTimer.unref()
    return snapshot(job)
  }

  /** Stop every running process and persist history (called when the hub stops). */
  function dispose() {
    for (const handle of [...active.values()]) {
      handle.cancelRequested = true
      killTree(handle)
      finalize(handle, 'cancelled', { error: '服务停止，任务已取消' })
    }
    saveHistory()
    emitter.removeAllListeners()
  }

  function onUpdate(listener) {
    emitter.on('update', listener)
    return () => emitter.off('update', listener)
  }

  function onFinished(listener) {
    emitter.on('finished', listener)
    return () => emitter.off('finished', listener)
  }

  return {
    maxConcurrent,
    historyFile,
    start,
    cancel,
    get,
    list,
    activeJob,
    cliInfo,
    onUpdate,
    onFinished,
    dispose,
    resolveCli: getCli,
  }
}
