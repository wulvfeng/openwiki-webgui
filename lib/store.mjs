/**
 * Wiki registry: configured project roots, discovered OpenWiki directories,
 * cached graphs, file watchers and reload events.
 *
 * A "root" added by the user is a project directory (the wiki lives in
 * `<root>/openwiki`), a wiki directory itself, or a parent directory whose
 * immediate children are projects with wikis. Paths that do not have a wiki
 * yet are still listed so the UI can tell the user how to generate one.
 *
 * Zero dependencies.
 */
import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadWiki, looksLikeWiki, publicGraph, publicPage, searchWiki } from './wiki.mjs'
import { deriveWikiStatus, isGitRepository, normalizeForCompare, readGitInfo, readLastUpdate, readRunState, resolveOpenWikiHome, resolveWikiDir, validateWikiTarget } from './openwiki-state.mjs'

const WATCH_DEBOUNCE_MS = 180
const POLL_INTERVAL_MS = 4000

/**
 * Default state directory. The DSH plugin passes `$DSH_HOME/openwiki-webgui`
 * explicitly; standalone users get `~/.openwiki-webgui`.
 *
 * @returns {string}
 */
export function defaultHome() {
  if (process.env.OPENWIKI_WEBGUI_HOME) return path.resolve(process.env.OPENWIKI_WEBGUI_HOME)
  return path.join(os.homedir(), '.openwiki-webgui')
}

/**
 * DeepSeek Harness keeps the projects a user opened as workspaces in
 * `$DSH_HOME/storages/workspace.json`. Projects discovered there are offered
 * automatically (no manual add needed). Returns '' when disabled through
 * `OPENWIKI_WEBGUI_DSH_WORKSPACES=0|off|false`, or the override path when the
 * variable names one.
 *
 * @returns {string}
 */
export function defaultDshWorkspaceFile() {
  const override = process.env.OPENWIKI_WEBGUI_DSH_WORKSPACES
  if (override === '0' || override === 'off' || override === 'false') return ''
  if (override && override.trim()) return path.resolve(override.trim())
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(dshHome, 'storages', 'workspace.json')
}

/** Legacy lexical key: used for identity hashing and root-list bookkeeping so
 * existing project IDs and user-supplied display paths stay byte-compatible.
 * Physical comparisons (dedup, mutex, overrides) use normalizeForCompare(). */
function legacyCompareKey(value) {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function wikiIdFromKey(key) {
  return createHash('sha1').update(String(key)).digest('hex').slice(0, 10)
}

function wikiId(wikiDir) {
  return wikiIdFromKey(legacyCompareKey(wikiDir))
}

function parseRootsEnv(value) {
  if (!value) return []
  return String(value)
    .split(/[;\n]/)
    .flatMap((chunk) => chunk.split(path.delimiter))
    .map((chunk) => chunk.trim())
    .filter(Boolean)
}

function isDirectory(target) {
  try {
    return fs.statSync(target).isDirectory()
  } catch {
    return false
  }
}

/**
 * @param {object} [options]
 * @param {string} [options.home]
 * @param {string[]} [options.roots] additional roots from the caller (not persisted)
 * @param {boolean} [options.watch] watch the filesystem for live reload
 * @param {string|(() => string)} [options.defaultWikiDir] global default wiki directory (hub generation settings)
 * @param {{info?: Function, warn?: Function}} [options.logger]
 */
export function createStore(options = {}) {
  const home = path.resolve(options.home || defaultHome())
  const getDefaultWikiDir = typeof options.defaultWikiDir === 'function'
    ? options.defaultWikiDir
    : () => (typeof options.defaultWikiDir === 'string' ? options.defaultWikiDir : '')
  const logger = options.logger || console
  const enableWatch = options.watch !== false
  const enableDshWorkspaces = options.dshWorkspaces !== false
  const dshWorkspaceFile = options.dshWorkspaceFile !== undefined
    ? (options.dshWorkspaceFile ? path.resolve(options.dshWorkspaceFile) : '')
    : defaultDshWorkspaceFile()
  const configPath = path.join(home, 'config.json')
  const emitter = new EventEmitter()

  /** @type {string[]} roots persisted in config.json */
  let savedRoots = []
  /** @type {string[]} roots from options / env (session only) */
  let extraRoots = []
  /** @type {string[]} DSH workspace projects the user chose to hide */
  let dshIgnored = []
  /** @type {Map<string, string>} physical project-root key -> relative wikiDir override (persisted) */
  const wikiDirOverrides = new Map()
  /**
   * Stable project identity registry (persisted): physical project-root key ->
   * project id. Identity is frozen on first sight so later directory/content
   * changes (new child repo, new wiki files, hub junction aliases, ...) can
   * never change an existing project's ID or hand its old ID to another project.
   * @type {Map<string, string>}
   */
  const projectIdentities = new Map()
  let identitiesDirty = false
  /** Normalized snapshot of config.json the in-memory state derives from. */
  let configBase = emptyConfigState()

  loadConfig()
  for (const root of [...(options.roots || []), ...parseRootsEnv(process.env.OPENWIKI_WEBGUI_ROOTS)]) {
    addRootToList(extraRoots, root)
  }

  /** @type {Map<string, {wiki: any, builtAt: number}>} wikiId -> cached wiki */
  const graphCache = new Map()
  /** @type {Map<string, {watcher: fs.FSWatcher, timer: NodeJS.Timeout|null, signature: string}>} */
  const watchers = new Map()
  /** @type {Array<object>} */
  let entries = []
  let pollTimer = null
  let closed = false
  let refreshing = false

  function emptyConfigState() {
    return { roots: [], dshIgnore: [], wikiDirs: new Map(), identities: new Map() }
  }

  /**
   * Parse config.json content into normalized state. Map keys (wikiDirs /
   * identities) are canonicalized to physical paths so aliases and legacy
   * lexical keys resolve to the same project.
   */
  function stateFromParsed(parsed) {
    const state = emptyConfigState()
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return state
    if (Array.isArray(parsed.roots)) {
      for (const root of parsed.roots) {
        if (typeof root === 'string' && root.trim()) addRootToList(state.roots, root)
      }
    }
    if (Array.isArray(parsed.dshIgnore)) {
      for (const root of parsed.dshIgnore) {
        if (typeof root === 'string' && root.trim()) addRootToList(state.dshIgnore, root)
      }
    }
    if (parsed.wikiDirs && typeof parsed.wikiDirs === 'object' && !Array.isArray(parsed.wikiDirs)) {
      for (const [root, dir] of Object.entries(parsed.wikiDirs)) {
        if (typeof root === 'string' && root.trim() && typeof dir === 'string' && dir.trim()) {
          state.wikiDirs.set(normalizeForCompare(root), dir.trim())
        }
      }
    }
    if (parsed.identities && typeof parsed.identities === 'object' && !Array.isArray(parsed.identities)) {
      for (const [root, id] of Object.entries(parsed.identities)) {
        if (typeof root === 'string' && root.trim() && typeof id === 'string' && /^[0-9a-f]{10}$/i.test(id)) {
          state.identities.set(normalizeForCompare(root), id.toLowerCase())
        }
      }
    }
    return state
  }

  /**
   * Read config.json without mutating memory. A missing file is an empty base;
   * unreadable / malformed content is reported as an error so automatic
   * persistence never overwrites a file it could not understand.
   */
  function readConfigFile() {
    let raw
    try {
      raw = fs.readFileSync(configPath, 'utf8')
    } catch (error) {
      if (error && error.code === 'ENOENT') return { ok: true, exists: false, state: emptyConfigState() }
      return { ok: false, error }
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      return { ok: false, error }
    }
    return { ok: true, exists: true, state: stateFromParsed(parsed) }
  }

  function loadConfig() {
    const disk = readConfigFile()
    if (!disk.ok) {
      configBase = emptyConfigState()
      logger.warn?.(`openwiki-webgui: ignoring unreadable config ${configPath}: ${disk.error && disk.error.message ? disk.error.message : disk.error}`)
      return
    }
    configBase = disk.state
    savedRoots = [...disk.state.roots]
    dshIgnored = [...disk.state.dshIgnore]
    wikiDirOverrides.clear()
    for (const [key, value] of disk.state.wikiDirs) wikiDirOverrides.set(key, value)
    projectIdentities.clear()
    for (const [key, value] of disk.state.identities) projectIdentities.set(key, value)
  }

  /**
   * Serialize read-modify-write cycles between processes sharing the same home
   * (long-running hub + independent `openwiki-webgui add/remove` CLI). Atomic
   * rename alone only protects a single replacement, not the merge base.
   * Returns a structured failure instead of throwing so callers can report a
   * clear reason (lock timeout vs unreadable config vs write failure).
   */
  function withConfigLock(run) {
    const lockPath = `${configPath}.lock`
    const deadline = Date.now() + 1500
    let fd = null
    for (;;) {
      try {
        fs.mkdirSync(home, { recursive: true })
        fd = fs.openSync(lockPath, 'wx')
        break
      } catch (error) {
        if (error && error.code !== 'EEXIST') {
          return { ok: false, code: 'lock-error', error: `无法创建配置锁 ${lockPath}：${error && error.message ? error.message : error}` }
        }
        try {
          const stat = fs.statSync(lockPath)
          if (Date.now() - stat.mtimeMs > 10000) {
            try {
              fs.unlinkSync(lockPath)
            } catch {}
            continue
          }
        } catch {}
        if (Date.now() > deadline) {
          return { ok: false, code: 'lock-timeout', error: `配置锁被占用，等待超时：${lockPath}` }
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
      }
    }
    try {
      return run()
    } finally {
      try {
        fs.closeSync(fd)
      } catch {}
      try {
        fs.unlinkSync(lockPath)
      } catch {}
    }
  }

  function memoryConfigState() {
    return {
      roots: [...savedRoots],
      dshIgnore: [...dshIgnored],
      wikiDirs: new Map(wikiDirOverrides),
      identities: new Map(projectIdentities),
    }
  }

  function cloneConfigState(state) {
    return {
      roots: [...state.roots],
      dshIgnore: [...state.dshIgnore],
      wikiDirs: new Map(state.wikiDirs),
      identities: new Map(state.identities),
    }
  }

  function configStateSignature(state) {
    return JSON.stringify([
      state.roots.map((root) => legacyCompareKey(root)),
      state.dshIgnore.map((root) => legacyCompareKey(root)),
      [...state.wikiDirs.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      [...state.identities.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ])
  }

  function adoptConfigState(state) {
    savedRoots = [...state.roots]
    dshIgnored = [...state.dshIgnore]
    wikiDirOverrides.clear()
    for (const [key, value] of state.wikiDirs) wikiDirOverrides.set(key, value)
    projectIdentities.clear()
    for (const [key, value] of state.identities) projectIdentities.set(key, value)
  }

  /**
   * Pull external config.json changes into memory (used by polling and before
   * user mutations) without writing the file. Remote additions/removals adopt
   * the disk state while any local pending changes stay merged on top.
   */
  function syncConfigFromDisk() {
    const disk = readConfigFile()
    if (!disk.ok) {
      logger.warn?.(`openwiki-webgui: 配置文件读取失败，暂不同步 ${configPath}: ${disk.error && disk.error.message ? disk.error.message : disk.error}`)
      return { ok: false, changed: false, error: disk.error && disk.error.message ? disk.error.message : String(disk.error) }
    }
    const mem = memoryConfigState()
    const merged = {
      roots: mergeRootLists(configBase.roots, mem.roots, disk.state.roots),
      dshIgnore: mergeRootLists(configBase.dshIgnore, mem.dshIgnore, disk.state.dshIgnore),
      wikiDirs: mergeConfigMap(configBase.wikiDirs, mem.wikiDirs, disk.state.wikiDirs),
      identities: mergeConfigMap(configBase.identities, mem.identities, disk.state.identities),
    }
    const changed = configStateSignature(mem) !== configStateSignature(merged)
    if (changed) adoptConfigState(merged)
    configBase = cloneConfigState(disk.state)
    return { ok: true, changed }
  }

  function configSaveError(result) {
    const error = new Error(`保存配置失败：${result && result.error ? result.error : '未知错误'}`)
    error.code = (result && result.code) || 'config-save-failed'
    error.status = 500
    return error
  }

  /**
   * Three-way merge for ordered path lists: local additions are appended,
   * local removals are tombstones, untouched entries follow the latest disk
   * state (so a removal by another process is respected and never resurrected).
   */
  function mergeRootLists(baseList, memList, diskList) {
    const baseKeys = new Set(baseList.map(legacyCompareKey))
    const memKeys = new Set(memList.map(legacyCompareKey))
    const deleted = new Set([...baseKeys].filter((key) => !memKeys.has(key)))
    const result = []
    for (const root of diskList) {
      if (deleted.has(legacyCompareKey(root))) continue
      addRootToList(result, root)
    }
    for (const root of memList) {
      const key = legacyCompareKey(root)
      if (baseKeys.has(key)) continue
      addRootToList(result, root)
    }
    return result
  }

  /** Three-way merge for string maps (wikiDirs / identities). */
  function mergeConfigMap(baseMap, memMap, diskMap) {
    const keys = new Set([...baseMap.keys(), ...memMap.keys(), ...diskMap.keys()])
    const out = new Map()
    for (const key of keys) {
      const baseHas = baseMap.has(key)
      const memHas = memMap.has(key)
      const baseVal = baseMap.get(key)
      const memVal = memMap.get(key)
      const localTouched = baseHas !== memHas || memVal !== baseVal
      if (localTouched) {
        if (memHas && memVal !== undefined) out.set(key, memVal)
      } else if (diskMap.has(key)) {
        out.set(key, diskMap.get(key))
      }
    }
    return out
  }

  function persist() {
    return withConfigLock(() => {
      const disk = readConfigFile()
      if (!disk.ok) {
        const detail = disk.error && disk.error.message ? disk.error.message : String(disk.error)
        logger.warn?.(`openwiki-webgui: 配置文件读取失败，跳过写入以避免覆盖 ${configPath}: ${detail}`)
        return { ok: false, code: 'config-unreadable', error: `配置文件无法读取或解析（${detail}），已保留原文件未覆盖` }
      }
      const mem = memoryConfigState()
      const merged = {
        roots: mergeRootLists(configBase.roots, mem.roots, disk.state.roots),
        dshIgnore: mergeRootLists(configBase.dshIgnore, mem.dshIgnore, disk.state.dshIgnore),
        wikiDirs: mergeConfigMap(configBase.wikiDirs, mem.wikiDirs, disk.state.wikiDirs),
        identities: mergeConfigMap(configBase.identities, mem.identities, disk.state.identities),
      }
      const payload = {
        version: 1,
        roots: merged.roots,
        dshIgnore: merged.dshIgnore,
        wikiDirs: Object.fromEntries(merged.wikiDirs),
        identities: Object.fromEntries(merged.identities),
      }
      try {
        fs.mkdirSync(home, { recursive: true })
        const tmp = `${configPath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
        fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
        fs.renameSync(tmp, configPath)
      } catch (error) {
        const detail = error && error.message ? error.message : String(error)
        logger.warn?.(`openwiki-webgui: failed to persist config ${configPath}: ${detail}`)
        return { ok: false, code: 'write-failed', error: `写入配置文件失败：${detail}` }
      }
      // Adopt the merged state so remote additions become visible in this process.
      adoptConfigState(merged)
      configBase = cloneConfigState(merged)
      identitiesDirty = false
      return { ok: true }
    })
  }

  function addRootToList(list, root) {
    const resolved = path.resolve(String(root).trim().replace(/^["']|["']$/g, ''))
    const key = legacyCompareKey(resolved)
    if (!list.some((item) => legacyCompareKey(item) === key)) list.push(resolved)
    return resolved
  }

  function removeRootFromList(list, root) {
    const key = legacyCompareKey(root)
    const index = list.findIndex((item) => legacyCompareKey(item) === key)
    if (index !== -1) list.splice(index, 1)
    return index !== -1
  }

  /** Cached parse of the DSH workspace file (re-read when it changes on disk). */
  let dshCache = { file: '', key: '', projects: [] }

  /**
   * Read the projects DeepSeek Harness knows about: every directory resource of
   * its workspace environments, titled by the workspace that defaults to it.
   * Cached per (mtime, size) so the 4s poll does not re-parse the file.
   *
   * @returns {Array<{path: string, title: string}>}
   */
  function readDshProjects() {
    if (!enableDshWorkspaces || !dshWorkspaceFile) return []
    let stat = null
    try {
      stat = fs.statSync(dshWorkspaceFile)
    } catch {
      return []
    }
    const key = `${stat.mtimeMs}:${stat.size}`
    if (dshCache.file === dshWorkspaceFile && dshCache.key === key) return dshCache.projects
    let projects = []
    try {
      const data = JSON.parse(fs.readFileSync(dshWorkspaceFile, 'utf8'))
      const environments = (data && data.tables && data.tables.environments) || {}
      const workspaces = (data && data.tables && data.tables.workspaces) || {}
      const titleByEnv = new Map()
      for (const workspace of Object.values(workspaces)) {
        if (!workspace || typeof workspace !== 'object') continue
        if (typeof workspace.defaultEnvironmentId === 'string' && typeof workspace.title === 'string' && workspace.title.trim()) {
          if (!titleByEnv.has(workspace.defaultEnvironmentId)) titleByEnv.set(workspace.defaultEnvironmentId, workspace.title.trim())
        }
      }
      const seen = new Set()
      for (const [envId, env] of Object.entries(environments)) {
        if (!env || typeof env !== 'object' || !Array.isArray(env.resources)) continue
        for (const resource of env.resources) {
          if (!resource || resource.kind !== 'dir' || typeof resource.path !== 'string' || !resource.path.trim()) continue
          const resolved = path.resolve(resource.path.trim())
          const compare = normalizeForCompare(resolved)
          if (seen.has(compare)) continue
          seen.add(compare)
          projects.push({ path: resolved, title: titleByEnv.get(envId) || '' })
        }
      }
    } catch (error) {
      logger.warn?.(`openwiki-webgui: ignoring unreadable DSH workspace file ${dshWorkspaceFile}: ${error.message}`)
      projects = []
    }
    dshCache = { file: dshWorkspaceFile, key, projects }
    return projects
  }

  /**
   * All monitored roots with their source, in priority order: manually added
   * (persisted), caller-provided (session only), then auto-discovered DSH
   * workspace projects. Later duplicates of an already seen path are dropped.
   *
   * @returns {Array<{root: string, source: 'manual'|'option'|'dsh', title: string}>}
   */
  function rootInfos() {
    const merged = []
    const seen = new Set()
    const push = (root, source, title) => {
      const key = legacyCompareKey(root)
      if (seen.has(key)) return
      seen.add(key)
      merged.push({ root, source, title: title || '' })
    }
    for (const root of savedRoots) push(root, 'manual', '')
    for (const root of extraRoots) push(root, 'option', '')
    if (enableDshWorkspaces) {
      const ignored = new Set(dshIgnored.map((item) => normalizeForCompare(item)))
      for (const project of readDshProjects()) {
        if (ignored.has(normalizeForCompare(project.path))) continue
        push(project.path, 'dsh', project.title)
      }
    }
    return merged
  }

  function allRoots() {
    return rootInfos().map((info) => info.root)
  }

  /** Roots the user (or caller) configured explicitly — not the DSH-discovered ones. */
  function manualRoots() {
    const merged = []
    for (const root of [...savedRoots, ...extraRoots]) addRootToList(merged, root)
    return merged
  }

  /**
   * Discover wiki entries for one configured root.
   * @param {string} root
   * @param {{source?: string, title?: string}} [info]
   */
  /** Global default wikiDir from hub generation settings (or ''). */
  function getGlobalWikiDir() {
    try {
      return String(getDefaultWikiDir() || '').trim()
    } catch {
      return ''
    }
  }

  /** Physical directory of the OpenWiki personal brain (~/.openwiki/wiki). */
  function personalWikiDir() {
    return path.join(resolveOpenWikiHome(), 'wiki')
  }

  function isPersonalWikiPath(dir) {
    return Boolean(dir) && normalizeForCompare(dir) === normalizeForCompare(personalWikiDir())
  }

  /**
   * Whether `<root>/openwiki` is a usable wiki directory of this project.
   * A nested Git repository (e.g. a child project literally named `openwiki`)
   * is NOT this project's wiki directory.
   */
  function hasNestedWikiDir(projectRoot) {
    const nested = path.join(projectRoot, 'openwiki')
    return isDirectory(nested) && !isGitRepository(nested)
  }

  /**
   * Classify a registered root that is itself a wiki directory rather than a
   * project root or workspace container. Returns the project root it belongs
   * to plus the directly registered wiki directory.
   *
   * A directory that is itself a Git repository (including a repository whose
   * own name is `openwiki` / `OpenWiki`) is always a project root, never a
   * wiki directory inside its parent. Git detection uses the shared helper so
   * linked worktrees and `--separate-git-dir` repositories (`.git` file) work.
   *
   * @param {string} root absolute path
   * @returns {{ projectRoot: string, wikiDir: string }|null}
   */
  function classifyDirectWikiRoot(root) {
    const resolved = path.resolve(root)
    if (isPersonalWikiPath(resolved)) return { projectRoot: resolved, wikiDir: resolved }
    // The directory itself owns a Git repository: it is a project root.
    if (isGitRepository(resolved)) return null
    const baseName = path.basename(resolved).toLowerCase()
    const parent = path.dirname(resolved)
    if (baseName === 'openwiki' && parent && parent !== resolved) {
      // A directory named openwiki that contains its own nested wiki
      // (`openwiki/openwiki`) is a non-git project root, not the parent's wiki.
      if (hasNestedWikiDir(resolved)) return null
      return { projectRoot: parent, wikiDir: resolved }
    }
    if (looksLikeWiki(resolved)) {
      const parentNested = path.join(parent, 'openwiki')
      const parentIsProject =
        parent && parent !== resolved
          ? isGitRepository(parent) ||
            (isDirectory(parentNested) && !isGitRepository(parentNested)) ||
            Boolean(wikiDirOverrides.get(normalizeForCompare(parent)))
          : false
      // A wiki directory registered directly inside a project shares that
      // project's identity (same id as registering the project root).
      if (parentIsProject && !isPersonalWikiPath(parent)) {
        return { projectRoot: parent, wikiDir: resolved }
      }
      // Standalone wiki directory: its own identity, as before.
      return { projectRoot: resolved, wikiDir: resolved }
    }
    return null
  }

  /**
   * Build one ephemeral discovery/resolution snapshot: the ordered root list,
   * the classification of each registered root and the direct wiki pins built
   * from it. Built once per refresh/discovery pass (or per standalone
   * effectiveWikiDirFor call) so no long-lived cache can go stale.
   */
  function buildDiscoveryContext() {
    const infos = rootInfos()
    const pins = new Map()
    const directByRoot = new Map()
    for (const info of infos) {
      const key = normalizeForCompare(info.root)
      let direct = null
      if (isDirectory(info.root) && !isPersonalWikiPath(info.root)) {
        direct = classifyDirectWikiRoot(info.root)
        if (direct) {
          const pinKey = normalizeForCompare(direct.projectRoot)
          if (!pins.has(pinKey)) pins.set(pinKey, direct)
        }
      }
      directByRoot.set(key, direct)
    }
    return { infos, pins, directByRoot }
  }

  /**
   * Resolve the effective wiki directory both discovery and jobs must use.
   *
   * Priority:
   *   1. explicit per-run option (`--wiki-dir` on that job)
   *   2. persisted per-project override (saved after a successful custom init)
   *   3. direct wiki-directory registration (project/openwiki, project/docs)
   *   4. global default wikiDir from generation settings
   *   5. `<root>/openwiki` (resolveWikiDir protects existing content)
   *
   * Pass a discovery context to reuse the current snapshot; standalone calls
   * build a fresh snapshot so configuration/root changes are always visible.
   */
  /**
   * Resolve the effective wiki directory both discovery and jobs must use.
   *
   * Priority:
   *   1. explicit per-run option (`--wiki-dir` on that job)
   *   2. persisted per-project override (saved after a successful custom init)
   *   3. direct wiki-directory registration (project/openwiki, project/docs)
   *   4. root-wiki default (read-only root, unless a nested openwiki/ exists)
   *   5. global default wikiDir from generation settings
   *   6. `<root>/openwiki` (resolveWikiDir protects this project's own content)
   */
  function effectiveWikiDirFor(root, explicit = '', context = null) {
    const resolvedRoot = path.resolve(root)
    if (isPersonalWikiPath(resolvedRoot)) return personalWikiDir()
    const explicitValue = String(explicit || '').trim()
    if (explicitValue) return resolveWikiDir(resolvedRoot, explicitValue)
    const override = wikiDirOverrides.get(normalizeForCompare(resolvedRoot))
    if (override) return resolveWikiDir(resolvedRoot, override)
    const ctx = context || buildDiscoveryContext()
    const pin = ctx.pins.get(normalizeForCompare(resolvedRoot))
    if (pin) return pin.wikiDir
    // A project whose root itself is the wiki (and has no nested openwiki/
    // wiki) is a read-only root-wiki by default. Global defaults must not
    // silently redirect it; explicit/override/direct-pin choices above win.
    if (!hasNestedWikiDir(resolvedRoot) && looksLikeWiki(resolvedRoot)) return resolvedRoot
    return resolveWikiDir(resolvedRoot, getGlobalWikiDir())
  }

  /**
   * Discover the single project entry a directory represents, using the same
   * effective-directory resolution for directly registered roots, directly
   * registered wiki directories and children discovered inside a workspace
   * root. Returns null when the directory is not itself a project wiki (e.g.
   * a workspace container).
   */
  function discoverProjectEntry(projectRoot, fallbackName, source, title, context = null) {
    const base = fallbackName || path.basename(projectRoot)
    const resolvedRoot = path.resolve(projectRoot)
    // The physical personal-brain directory is always a personal project, even
    // when it is empty / not initialised and lacks index.md or INSTRUCTIONS.md.
    if (isPersonalWikiPath(resolvedRoot)) {
      return entryFor(resolvedRoot, resolvedRoot, base, true, '', source, title)
    }
    const ctx = context || buildDiscoveryContext()
    const override = wikiDirOverrides.get(normalizeForCompare(resolvedRoot))
    const pin = ctx.pins.get(normalizeForCompare(resolvedRoot))
    const customDir = effectiveWikiDirFor(resolvedRoot, '', ctx)
    const defaultDir = path.join(resolvedRoot, 'openwiki')
    const hasNested = hasNestedWikiDir(resolvedRoot)
    if (pin) {
      const exists = isDirectory(customDir)
      return entryFor(resolvedRoot, customDir, base, exists, exists ? '' : 'no-wiki', source, title)
    }
    // A persisted per-project override, or a configured directory that already
    // exists on disk, selects an explicit wiki directory for this project.
    if (
      normalizeForCompare(customDir) !== normalizeForCompare(defaultDir) &&
      (override || isDirectory(customDir) || hasNested)
    ) {
      return isDirectory(customDir)
        ? entryFor(resolvedRoot, customDir, base, true, '', source, title)
        : entryFor(resolvedRoot, customDir, base, false, 'no-wiki', source, title)
    }
    if (hasNested) {
      return entryFor(resolvedRoot, defaultDir, base, true, '', source, title)
    }
    if (looksLikeWiki(resolvedRoot)) {
      // A directory that owns its own Git repository keeps that identity even
      // when it is named `openwiki`; never re-attribute it to its parent.
      if (isGitRepository(resolvedRoot)) {
        return entryFor(resolvedRoot, resolvedRoot, base, true, '', source, title)
      }
      const parent = path.dirname(resolvedRoot)
      const name = base.toLowerCase() === 'openwiki' ? path.basename(parent) : base
      const root = base.toLowerCase() === 'openwiki' ? parent : resolvedRoot
      return entryFor(root, resolvedRoot, name, true, '', source, title)
    }
    return null
  }

  function discoverRoot(root, info = {}, context = null) {
    const base = path.basename(root)
    const source = info.source || 'manual'
    const title = info.title || ''
    const resolvedRoot = path.resolve(root)
    const ctx = context || buildDiscoveryContext()
    if (!isDirectory(resolvedRoot)) {
      return [entryFor(resolvedRoot, effectiveWikiDirFor(resolvedRoot, '', ctx), base, false, 'missing-root', source, title)]
    }
    // 0) The personal brain directory registered directly (empty or not).
    if (isPersonalWikiPath(resolvedRoot)) {
      return [entryFor(resolvedRoot, resolvedRoot, base, true, '', source, title)]
    }
    // 1) A directly registered wiki directory (project/openwiki, project/docs,
    //    or a standalone wiki dir) maps to its project root and resolves via
    //    the same rule as a directly registered project root.
    const rootKey = normalizeForCompare(resolvedRoot)
    const directRoot = ctx.directByRoot.has(rootKey)
      ? ctx.directByRoot.get(rootKey)
      : classifyDirectWikiRoot(resolvedRoot)
    if (directRoot) {
      const name =
        normalizeForCompare(directRoot.projectRoot) === normalizeForCompare(resolvedRoot)
          ? base
          : path.basename(directRoot.projectRoot)
      return [discoverProjectEntry(directRoot.projectRoot, name, source, title, ctx)]
    }
    // 2) The root is itself a project (configured dir, openwiki/ or a wiki root).
    const direct = discoverProjectEntry(resolvedRoot, base, source, title, ctx)
    if (direct) return [direct]
    // 3) A workspace-style root: immediate children are projects. Each child
    //    goes through the SAME resolution as a directly registered root, so a
    //    child reached via its parent workspace and the same child registered
    //    directly resolve to the same effective wikiDir and project identity.
    const children = []
    let dirents = []
    try {
      dirents = fs.readdirSync(resolvedRoot, { withFileTypes: true })
    } catch {
      dirents = []
    }
    for (const dirent of dirents) {
      if (!dirent.isDirectory()) continue
      const child = path.join(resolvedRoot, dirent.name)
      const childEntry = discoverProjectEntry(child, dirent.name, source, title, ctx)
      if (childEntry) children.push(childEntry)
    }
    if (children.length) return children
    return [entryFor(resolvedRoot, effectiveWikiDirFor(resolvedRoot, '', ctx), base, false, 'no-wiki', source, title)]
  }

  /**
   * Stable project identity, decoupled from the current wiki directory and
   * directory structure. The first time a project root is seen its legacy
   * compatible id is derived and persisted; later structural/content changes
   * reuse the stored id. Root-wiki projects anchored at `.../openwiki` use a
   * dedicated namespace so they can never collide with a parent project's
   * canonical `<parent>/openwiki` identity.
   */
  function stableProjectId(projectRoot, wikiDir) {
    const key = normalizeForCompare(projectRoot)
    const existing = projectIdentities.get(key)
    if (existing) return existing
    // Legacy identity derivation mirrors v0.5.0 discovery order so upgrading a
    // config without an `identities` registry keeps existing ids/links/jobs:
    // a nested `<root>/openwiki` wiki wins even when the root also contains
    // wiki pages; otherwise a root-level wiki hashes the root, and ordinary
    // projects hash `<root>/openwiki`.
    const nested = path.join(projectRoot, 'openwiki')
    let idKey
    if (isDirectory(nested)) {
      idKey = legacyCompareKey(nested)
    } else if (looksLikeWiki(projectRoot)) {
      idKey =
        path.basename(projectRoot).toLowerCase() === 'openwiki'
          ? `root-wiki|${legacyCompareKey(projectRoot)}`
          : legacyCompareKey(projectRoot)
    } else if (
      normalizeForCompare(wikiDir) !== normalizeForCompare(projectRoot) &&
      normalizeForCompare(wikiDir) !== normalizeForCompare(nested) &&
      [...savedRoots, ...extraRoots].some((root) => normalizeForCompare(root) === normalizeForCompare(wikiDir))
    ) {
      // Directly registered custom wiki subdirectory (e.g. the old version had
      // `repo/docs` in config.roots): it hashed the wiki directory itself, so
      // keep that legacy identity. A global/switch-selected custom directory
      // for an ordinary registered project root must keep the project's
      // `<root>/openwiki` identity instead (r9-1 determinism).
      idKey = legacyCompareKey(wikiDir)
    } else if (normalizeForCompare(projectRoot) === normalizeForCompare(wikiDir)) {
      idKey = legacyCompareKey(wikiDir)
    } else {
      idKey = legacyCompareKey(nested)
    }
    let id = wikiIdFromKey(idKey)
    const taken = new Set(projectIdentities.values())
    if (taken.has(id)) id = wikiIdFromKey(`project-root|${legacyCompareKey(projectRoot)}`)
    projectIdentities.set(key, id)
    identitiesDirty = true
    return id
  }

  function entryFor(projectRoot, wikiDir, name, exists, reason, source, title) {
    // Identity check: the personal brain is identified by its physical
    // directory too (manual / option registrations keep their original source
    // but still count as personal). Both the resolved wikiDir and the project
    // root are checked so an empty, not-yet-initialised manual registration of
    // ~/.openwiki/wiki is still recognised as the personal brain.
    const personalWikiDir = path.join(resolveOpenWikiHome(), 'wiki')
    const isPersonal =
      source === 'personal' ||
      isPersonalWikiPath(wikiDir) ||
      isPersonalWikiPath(projectRoot)
    const id = isPersonal ? wikiId(personalWikiDir) : stableProjectId(projectRoot, wikiDir)
    const targetCheck = isPersonal ? { ok: true } : validateWikiTarget(projectRoot, wikiDir)
    return {
      id,
      name,
      root: projectRoot,
      wikiDir,
      exists,
      source: source || 'manual',
      isPersonal,
      ...(targetCheck.ok ? {} : { wikiTargetError: targetCheck.error }),
      ...(title ? { title } : {}),
      ...(reason ? { reason } : {}),
    }
  }

  function discoverAll() {
    // One root snapshot + classification + direct-pin map per discovery pass.
    const ctx = buildDiscoveryContext()
    const found = []
    const seen = new Set()
    const seenIds = new Set()
    for (const info of ctx.infos) {
      for (const entry of discoverRoot(info.root, info, ctx)) {
        const key = normalizeForCompare(entry.wikiDir)
        // One entry per physical wiki directory AND per project identity:
        // the first registration (manual > option > dsh, by rootInfos order)
        // wins, so a workspace child and a directly registered child never
        // appear twice.
        if (seen.has(key) || seenIds.has(entry.id)) continue
        seen.add(key)
        seenIds.add(entry.id)
        found.push(entry)
      }
    }
    // The OpenWiki personal brain (~/.openwiki/wiki) is always offered as a
    // built-in project, so `openwiki personal --init/--update` is reachable
    // from the same UI. It shares the dedup set with regular roots: manually
    // adding ~/.openwiki as a root wins.
    if (options.personalWiki !== false) {
      const owHome = resolveOpenWikiHome()
      const wikiDir = path.join(owHome, 'wiki')
      const key = normalizeForCompare(wikiDir)
      const personalId = wikiId(wikiDir)
      if (!seen.has(key) && !seenIds.has(personalId)) {
        seen.add(key)
        seenIds.add(personalId)
        const exists = isDirectory(wikiDir)
        found.push({
          id: personalId,
          name: 'personal',
          title: '个人大脑',
          root: owHome,
          wikiDir,
          exists,
          source: 'personal',
          isPersonal: true,
          ...(exists ? {} : { reason: 'no-wiki' }),
        })
      }
    }
    if (identitiesDirty) {
      const saved = persist()
      if (!saved.ok) {
        logger.warn?.(`openwiki-webgui: 自动保存项目身份失败：${saved.error || '未知错误'}`)
      }
    }
    return found
  }

  function signatureOf(wikiDir) {
    const parts = []
    const walk = (dir) => {
      let dirents = []
      try {
        dirents = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const dirent of dirents) {
        const full = path.join(dir, dirent.name)
        if (dirent.isDirectory()) {
          walk(full)
        } else if (dirent.isFile() && dirent.name.endsWith('.md')) {
          try {
            const stat = fs.statSync(full)
            parts.push(`${path.relative(wikiDir, full)}:${stat.mtimeMs}:${stat.size}`)
          } catch {
            // File vanished while scanning; the next refresh will settle it.
          }
        }
      }
    }
    walk(wikiDir)
    parts.sort()
    return createHash('sha1').update(parts.join('|')).digest('hex')
  }

  function invalidateWiki(id) {
    graphCache.delete(id)
  }

  function closeWatcher(id) {
    const record = watchers.get(id)
    if (!record) return
    if (record.timer) clearTimeout(record.timer)
    try {
      record.watcher.close()
    } catch {
      // Already closed.
    }
    watchers.delete(id)
  }

  function ensureWatcher(entry) {
    if (!enableWatch || watchers.has(entry.id) || !entry.exists) return
    try {
      const record = {
        watcher: null,
        timer: null,
        signature: signatureOf(entry.wikiDir),
      }
      record.watcher = fs.watch(entry.wikiDir, { recursive: true }, () => {
        if (closed) return
        if (record.timer) clearTimeout(record.timer)
        record.timer = setTimeout(() => {
          record.timer = null
          invalidateWiki(entry.id)
          emitter.emit('reload', { wiki: entry.id })
        }, WATCH_DEBOUNCE_MS)
      })
      record.watcher.on('error', () => {
        // The directory may have been removed; polling will clean it up.
        closeWatcher(entry.id)
      })
      watchers.set(entry.id, record)
    } catch (error) {
      // Unsupported or permission denied: polling below still compares signatures.
      logger.warn?.(`openwiki-webgui: file watch unavailable for ${entry.wikiDir}: ${error.message}`)
      watchers.set(entry.id, { watcher: null, timer: null, signature: signatureOf(entry.wikiDir) })
    }
  }

  function refresh(force = false) {
    if (closed) return entries
    if (refreshing && !force) return entries
    refreshing = true
    // Project ids are anchored to `<root>/openwiki` for stability, so a
    // global default / persisted override switching the effective wikiDir
    // keeps the same id. Detect actual directory changes here and rebuild the
    // graph cache and filesystem watcher for the new directory.
    const previousDirs = new Map(entries.map((entry) => [entry.id, entry.wikiDir]))
    const moved = []
    try {
      const next = discoverAll()
      const alive = new Set(next.filter((entry) => entry.exists).map((entry) => entry.id))
      const currentDirs = new Map(next.map((entry) => [entry.id, entry.wikiDir]))
      for (const [id, prevDir] of previousDirs) {
        const nowDir = currentDirs.get(id)
        if (!nowDir || normalizeForCompare(prevDir) !== normalizeForCompare(nowDir)) moved.push(id)
      }
      for (const id of [...watchers.keys()]) {
        if (!alive.has(id) || moved.includes(id)) closeWatcher(id)
      }
      for (const id of [...graphCache.keys()]) {
        if (!alive.has(id) || moved.includes(id)) graphCache.delete(id)
      }
      for (const entry of next) {
        if (entry.exists) ensureWatcher(entry)
      }
      entries = next
      // Tell listeners (including the web UI) that the wiki behind this id
      // changed so stale graph/page/search results are discarded.
      for (const id of moved) {
        if (alive.has(id)) emitter.emit('reload', { wiki: id })
      }
    } finally {
      refreshing = false
    }
    return entries
  }

  function ensureGraph(entry) {
    const cached = graphCache.get(entry.id)
    if (cached) return cached.wiki
    const wiki = loadWiki(entry.wikiDir)
    graphCache.set(entry.id, { wiki, builtAt: Date.now() })
    return wiki
  }

  /**
   * List wikis with a light summary (page counts, types).
   */
  function listWikis() {
    refresh()
    return entries.map((entry) => {
      let pageCount = 0
      let types = []
      let updatedAt = 0
      let lastUpdate = null
      let runState = null
      if (entry.exists) {
        try {
          const wiki = ensureGraph(entry)
          pageCount = wiki.nodes.length
          types = wiki.types
          try {
            updatedAt = fs.statSync(entry.wikiDir).mtimeMs
          } catch {
            updatedAt = 0
          }
          lastUpdate = readLastUpdate(entry.wikiDir)
          const fullRunState = readRunState(entry.wikiDir)
          if (fullRunState) {
            const { pages: _pages, ...summary } = fullRunState
            runState = summary
          }
        } catch (error) {
          logger.warn?.(`openwiki-webgui: failed to load wiki ${entry.wikiDir}: ${error.message}`)
        }
      }
      const git = readGitInfo(entry.root)
      // `initialized` means the wiki has real content (pages or valid OpenWiki
      // metadata) — the same predicate the job layer uses before init/update,
      // so a corrupted `.last-update.json` or a bare empty directory (even one
      // holding an interrupted checkpoint but no page content) can never make
      // the two layers disagree. Pages are always protected by `pageCount`.
      const initialized = entry.exists && (pageCount > 0 || Boolean(lastUpdate))
      const derived = deriveWikiStatus({ exists: initialized, git, lastUpdate, runState, repoRoot: entry.root, wikiDir: entry.wikiDir })
      return {
        ...entry,
        initialized,
        pageCount,
        types,
        updatedAt,
        git,
        lastUpdate,
        runState,
        status: derived.status,
        needsUpdate: derived.needsUpdate,
        updateReason: derived.updateReason,
      }
    })
  }

  /**
   * Drop cached graphs and metadata for one wiki, re-read state from disk and
   * notify listeners (used when an init/update job finishes).
   *
   * @param {string} id
   */
  function invalidate(id) {
    if (!id) return
    graphCache.delete(id)
    refresh(true)
    emitter.emit('reload', { wiki: id })
  }

  function findEntry(ref) {
    refresh()
    if (ref === undefined || ref === null || ref === '') return null
    const needle = String(ref).trim()
    if (!needle) return null
    let match = entries.find((entry) => entry.id === needle)
    if (match) return match
    const lower = needle.toLowerCase()
    match = entries.find((entry) => entry.name.toLowerCase() === lower)
    if (match) return match
    match = entries.find((entry) => normalizeForCompare(entry.root) === normalizeForCompare(needle))
    if (match) return match
    match = entries.find((entry) => entry.name.toLowerCase().includes(lower))
    return match || null
  }

  function getGraph(ref) {
    const entry = findEntry(ref)
    if (!entry) return null
    if (!entry.exists) return { wiki: entry, graph: null }
    return { wiki: entry, graph: publicGraph(ensureGraph(entry)) }
  }

  function getPage(ref, pageId) {
    const entry = findEntry(ref)
    if (!entry || !entry.exists) return null
    const page = publicPage(ensureGraph(entry), String(pageId || ''))
    return page ? { wiki: entry, page } : null
  }

  function search(ref, query, limit) {
    const entry = findEntry(ref)
    if (!entry || !entry.exists) return { wiki: entry, results: [] }
    const wiki = ensureGraph(entry)
    return { wiki: entry, results: searchWiki(wiki, query, { limit }) }
  }

  function addRoot(input) {
    const raw = String(input ?? '').trim().replace(/^["']|["']$/g, '')
    if (!raw) throw new Error('目录路径不能为空')
    const resolved = path.resolve(raw)
    if (!isDirectory(resolved)) throw new Error(`目录不存在：${resolved}`)
    // Pick up any external CLI/config changes before deciding whether this is
    // a duplicate and before writing our own update.
    syncConfigFromDisk()
    const key = legacyCompareKey(resolved)
    // Only manual lists count for the dedup: re-adding an auto-discovered DSH
    // project pins it locally (it survives "ignore" and DSH-side changes).
    const existing = [...savedRoots, ...extraRoots].some((root) => legacyCompareKey(root) === key)
    if (!existing) {
      const previousRoots = [...savedRoots]
      savedRoots.push(resolved)
      const saved = persist()
      if (!saved.ok) {
        // Roll back the in-memory change so the API/CLI never reports a fake success.
        savedRoots = previousRoots
        throw configSaveError(saved)
      }
    }
    notifyRootsChanged()
    return { path: resolved, added: !existing }
  }

  function removeRoot(input) {
    const raw = String(input ?? '').trim()
    if (!raw) return false
    // Refresh from disk before mutating so external add/remove cycles are
    // respected (e.g. a root removed by CLI is not silently kept).
    syncConfigFromDisk()
    const resolvedRaw = path.resolve(raw.replace(/^["']|["']$/g, ''))
    const previous = { saved: [...savedRoots], extra: [...extraRoots], ignored: [...dshIgnored] }
    let removed = false

    // 1) An exact registered path removes ONLY that registration record.
    //    A physical alias that was never registered must not remove its target
    //    (and two registered aliases are independent entries in config.roots).
    if (removeRootFromList(savedRoots, resolvedRaw)) removed = true
    if (removeRootFromList(extraRoots, resolvedRaw)) removed = true

    // 2) Otherwise an exact project id removes all registration sources of
    //    that project (including aliases/direct wiki-dir registrations).
    if (!removed) {
      refresh(true)
      const lower = raw.toLowerCase()
      const entry = entries.find((item) => String(item.id).toLowerCase() === lower)
      if (entry) {
        const rootPhysical = normalizeForCompare(entry.root)
        const wikiPhysical = normalizeForCompare(entry.wikiDir)
        const belongsToProject = (root) => {
          const rootKey = normalizeForCompare(root)
          return (
            rootKey === rootPhysical ||
            rootKey === wikiPhysical ||
            normalizeForCompare(path.join(root, 'openwiki')) === wikiPhysical
          )
        }
        for (const list of [savedRoots, extraRoots]) {
          for (let index = list.length - 1; index >= 0; index -= 1) {
            if (belongsToProject(list[index])) {
              list.splice(index, 1)
              removed = true
            }
          }
        }
      }
    }

    // 3) Auto-discovered DSH project: remember it as ignored so it stops showing.
    if (!removed && enableDshWorkspaces) {
      const dsh = readDshProjects()
      if (dsh.some((project) => normalizeForCompare(project.path) === normalizeForCompare(resolvedRaw))) {
        if (addRootToList(dshIgnored, resolvedRaw)) removed = true
      }
    }

    if (!removed) return false
    const saved = persist()
    if (!saved.ok) {
      savedRoots = previous.saved
      extraRoots = previous.extra
      dshIgnored = previous.ignored
      throw configSaveError(saved)
    }
    notifyRootsChanged()
    return true
  }

  function notifyRootsChanged() {
    // Keep the previous entries when refreshing: refresh() compares them
    // against the new discovery to detect projects whose effective wikiDir
    // changed (closing their old watcher, dropping stale graph caches and
    // creating a watcher for the new directory). Clearing `entries` first
    // disabled that detection.
    refresh(true)
    emitter.emit('reload', { wiki: '*' })
  }

  function onReload(listener) {
    emitter.on('reload', listener)
    return () => emitter.off('reload', listener)
  }

  /**
   * Persist a per-project wiki directory override (e.g. after a successful
   * `--wiki-dir docs` init) so discovery uses the same effective directory.
   * @param {string} root project root
   * @param {string} wikiDir repository-relative wiki directory
   */
  function setWikiDir(root, wikiDir) {
    const dir = String(wikiDir || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (!root || !dir) return false
    syncConfigFromDisk()
    const key = normalizeForCompare(path.resolve(root))
    const hadPrevious = wikiDirOverrides.has(key)
    const previous = wikiDirOverrides.get(key)
    wikiDirOverrides.set(key, dir)
    const saved = persist()
    if (!saved.ok) {
      if (hadPrevious) wikiDirOverrides.set(key, previous)
      else wikiDirOverrides.delete(key)
      throw configSaveError(saved)
    }
    notifyRootsChanged()
    return true
  }

  /** Stored repository-relative wikiDir override for a project root (or ''). */
  function getWikiDir(root) {
    if (!root) return ''
    return wikiDirOverrides.get(normalizeForCompare(path.resolve(root))) || ''
  }

  /**
   * Light per-entry change signature: existence, discovery reason, the Git
   * HEAD, the wiki metadata timestamp and the run checkpoint. Comparing this
   * with the snapshot saved by the PREVIOUS poll (not with a second disk read
   * inside the same poll) lets the poller notice changes that happened between
   * poll ticks — including HEAD-only commits and wiki-less path moves.
   */
  function entrySignature(entry) {
      let gitHead = ''
      try {
        gitHead = readGitInfo(entry.root).head || ''
      } catch {}
      let updatedAt = ''
      try {
        const lastUpdate = readLastUpdate(entry.wikiDir)
        updatedAt = lastUpdate ? lastUpdate.updatedAt : ''
      } catch {}
      let checkpoint = ''
      try {
        checkpoint = readRunState(entry.wikiDir) ? 'run' : ''
      } catch {}
    return `${entry.exists ? 1 : 0}|${entry.reason || ''}|${gitHead}|${updatedAt}|${checkpoint}`
  }

  function snapshotSignatures(list) {
    return new Map(list.map((entry) => [entry.id, entrySignature(entry)]))
  }

  let previousSignatures = null

  function startPolling() {
    if (!enableWatch || pollTimer) return
    pollTimer = setInterval(() => {
      if (closed) return
      try {
        // Adopt configuration changes written by other processes (CLI add /
        // remove / settings) before re-discovering projects and relaying SSE.
        const configSync = syncConfigFromDisk()
        const refreshed = refresh(true)
        const current = snapshotSignatures(refreshed)
        // For directories a watcher could not cover, compare content signatures.
        for (const entry of refreshed) {
          if (!entry.exists) continue
          const record = watchers.get(entry.id)
          if (!record) continue
          const signature = signatureOf(entry.wikiDir)
          if (signature !== record.signature) {
            const previous = record.signature
            record.signature = signature
            // A real fs.watch may also report this change; only broadcast here
            // when the watcher handle is absent (fallback mode).
            if (!record.watcher && previous) {
              invalidateWiki(entry.id)
              emitter.emit('reload', { wiki: entry.id })
            }
          }
        }
        const before = previousSignatures
        previousSignatures = current
        if (!before) return
        // Compare against the previous poll's saved snapshot: any change that
        // happened between polls (HEAD-only, no-wiki -> missing-root, path
        // recovery, a root appearing/disappearing) is now visible.
        const structuralChange =
          configSync.changed ||
          before.size !== current.size ||
          [...current].some(([id, sig]) => before.get(id) !== sig)
        if (structuralChange) emitter.emit('reload', { wiki: '*' })
      } catch (error) {
        logger.warn?.(`openwiki-webgui: poll failed: ${error.message}`)
      }
    }, POLL_INTERVAL_MS)
    if (typeof pollTimer.unref === 'function') pollTimer.unref()
  }

  refresh(true)
  previousSignatures = snapshotSignatures(entries)
  startPolling()

  function close() {
    closed = true
    if (pollTimer) clearInterval(pollTimer)
    pollTimer = null
    for (const id of [...watchers.keys()]) closeWatcher(id)
    emitter.removeAllListeners()
  }

  return {
    home,
    configPath,
    listWikis,
    refresh,
    findEntry,
    getGraph,
    getPage,
    search,
    addRoot,
    removeRoot,
    setWikiDir,
    getWikiDir,
    getGlobalWikiDir,
    effectiveWikiDirFor,
    syncConfig: syncConfigFromDisk,
    invalidate,
    onReload,
    close,
    rawRoots: allRoots,
    manualRoots,
  }
}
