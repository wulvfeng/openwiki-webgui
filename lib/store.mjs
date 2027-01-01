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
import { deriveWikiStatus, readGitInfo, readLastUpdate, readRunState, resolveOpenWikiHome } from './openwiki-state.mjs'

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

function normalizeForCompare(value) {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function wikiId(wikiDir) {
  return createHash('sha1').update(normalizeForCompare(wikiDir)).digest('hex').slice(0, 10)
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
 * @param {{info?: Function, warn?: Function}} [options.logger]
 */
export function createStore(options = {}) {
  const home = path.resolve(options.home || defaultHome())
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

  function loadConfig() {
    try {
      const raw = fs.readFileSync(configPath, 'utf8')
      const parsed = JSON.parse(raw)
      if (parsed && Array.isArray(parsed.roots)) {
        for (const root of parsed.roots) {
          if (typeof root === 'string' && root.trim()) addRootToList(savedRoots, root)
        }
      }
      if (parsed && Array.isArray(parsed.dshIgnore)) {
        for (const root of parsed.dshIgnore) {
          if (typeof root === 'string' && root.trim()) addRootToList(dshIgnored, root)
        }
      }
    } catch (error) {
      if (error && error.code !== 'ENOENT') {
        logger.warn?.(`openwiki-webgui: ignoring unreadable config ${configPath}: ${error.message}`)
      }
    }
  }

  function persist() {
    try {
      fs.mkdirSync(home, { recursive: true })
      const payload = { version: 1, roots: savedRoots, dshIgnore: dshIgnored }
      const tmp = `${configPath}.${process.pid}.tmp`
      fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
      fs.renameSync(tmp, configPath)
    } catch (error) {
      logger.warn?.(`openwiki-webgui: failed to persist config ${configPath}: ${error.message}`)
    }
  }

  function addRootToList(list, root) {
    const resolved = path.resolve(String(root).trim().replace(/^["']|["']$/g, ''))
    const key = normalizeForCompare(resolved)
    if (!list.some((item) => normalizeForCompare(item) === key)) list.push(resolved)
    return resolved
  }

  function removeRootFromList(list, root) {
    const key = normalizeForCompare(root)
    const index = list.findIndex((item) => normalizeForCompare(item) === key)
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
      const key = normalizeForCompare(root)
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
  function discoverRoot(root, info = {}) {
    const base = path.basename(root)
    const source = info.source || 'manual'
    const title = info.title || ''
    if (!isDirectory(root)) {
      return [entryFor(root, path.join(root, 'openwiki'), base, false, 'missing-root', source, title)]
    }
    const nested = path.join(root, 'openwiki')
    if (isDirectory(nested)) {
      return [entryFor(root, nested, base, true, '', source, title)]
    }
    if (looksLikeWiki(root)) {
      const parent = path.dirname(root)
      const name = base.toLowerCase() === 'openwiki' ? path.basename(parent) : base
      const projectRoot = base.toLowerCase() === 'openwiki' ? parent : root
      return [entryFor(projectRoot, root, name, true, '', source, title)]
    }
    // A workspace-style root: immediate children that are project wikis.
    const children = []
    let dirents = []
    try {
      dirents = fs.readdirSync(root, { withFileTypes: true })
    } catch {
      dirents = []
    }
    for (const dirent of dirents) {
      if (!dirent.isDirectory()) continue
      const child = path.join(root, dirent.name)
      const childNested = path.join(child, 'openwiki')
      if (isDirectory(childNested)) {
        children.push(entryFor(child, childNested, dirent.name, true, '', source, title))
      } else if (looksLikeWiki(child)) {
        children.push(entryFor(child, child, dirent.name, true, '', source, title))
      }
    }
    if (children.length) return children
    return [entryFor(root, nested, base, false, 'no-wiki', source, title)]
  }

  function entryFor(projectRoot, wikiDir, name, exists, reason, source, title) {
    return {
      id: wikiId(wikiDir),
      name,
      root: projectRoot,
      wikiDir,
      exists,
      source: source || 'manual',
      ...(title ? { title } : {}),
      ...(reason ? { reason } : {}),
    }
  }

  function discoverAll() {
    const found = []
    const seen = new Set()
    for (const info of rootInfos()) {
      for (const entry of discoverRoot(info.root, info)) {
        const key = normalizeForCompare(entry.wikiDir)
        if (seen.has(key)) continue
        seen.add(key)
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
      if (!seen.has(key)) {
        seen.add(key)
        const exists = isDirectory(wikiDir)
        found.push({
          id: wikiId(wikiDir),
          name: 'personal',
          title: '个人大脑',
          root: owHome,
          wikiDir,
          exists,
          source: 'personal',
          ...(exists ? {} : { reason: 'no-wiki' }),
        })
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
    try {
      const next = discoverAll()
      const alive = new Set(next.filter((entry) => entry.exists).map((entry) => entry.id))
      for (const id of [...watchers.keys()]) {
        if (!alive.has(id)) closeWatcher(id)
      }
      for (const id of [...graphCache.keys()]) {
        if (!alive.has(id)) graphCache.delete(id)
      }
      for (const entry of next) {
        if (entry.exists) ensureWatcher(entry)
      }
      entries = next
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
      // `initialized` means the wiki has real content (pages or OpenWiki
      // metadata). A directory created by an interrupted init is not yet a
      // usable wiki, so the UI keeps offering the init action.
      const initialized = entry.exists && (pageCount > 0 || Boolean(lastUpdate))
      const derived = deriveWikiStatus({ exists: initialized, git, lastUpdate, runState })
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
    const key = normalizeForCompare(resolved)
    // Only manual lists count for the dedup: re-adding an auto-discovered DSH
    // project pins it locally (it survives "ignore" and DSH-side changes).
    const existing = [...savedRoots, ...extraRoots].some((root) => normalizeForCompare(root) === key)
    if (!existing) {
      savedRoots.push(resolved)
      persist()
    }
    notifyRootsChanged()
    return { path: resolved, added: !existing }
  }

  function removeRoot(input) {
    const raw = String(input ?? '').trim()
    if (!raw) return false
    // Accept either a root path or the id of a discovered wiki entry.
    const entry = findEntry(raw)
    const candidates = [raw]
    if (entry) {
      candidates.push(entry.root)
    }
    let removed = false
    for (const candidate of candidates) {
      const resolved = path.resolve(candidate.replace(/^["']|["']$/g, ''))
      if (removeRootFromList(savedRoots, resolved)) removed = true
      if (removeRootFromList(extraRoots, resolved)) removed = true
    }
    if (!removed && enableDshWorkspaces) {
      // An auto-discovered DSH project cannot be "removed" (DeepSeek Harness
      // owns the list); remember it as ignored so it stops showing up.
      const dsh = readDshProjects()
      for (const candidate of candidates) {
        const resolved = path.resolve(candidate.replace(/^["']|["']$/g, ''))
        if (dsh.some((project) => normalizeForCompare(project.path) === normalizeForCompare(resolved))) {
          if (addRootToList(dshIgnored, resolved)) removed = true
        }
      }
    }
    if (removed) {
      persist()
      notifyRootsChanged()
    }
    return removed
  }

  function notifyRootsChanged() {
    entries = []
    refresh(true)
    emitter.emit('reload', { wiki: '*' })
  }

  function onReload(listener) {
    emitter.on('reload', listener)
    return () => emitter.off('reload', listener)
  }

  function startPolling() {
    if (!enableWatch || pollTimer) return
    pollTimer = setInterval(() => {
      if (closed) return
      try {
        const before = new Map(entries.map((entry) => [entry.id, entry.exists ? 1 : 0]))
        const refreshed = refresh(true)
        const after = new Set(refreshed.map((entry) => entry.id))
        let structuralChange = before.size !== after.size || [...after].some((id) => !before.has(id))
        // A root appearing or disappearing (path moved/deleted) changes no id,
        // but the UI must re-render its grey "missing" hints immediately.
        for (const entry of refreshed) {
          if ((before.get(entry.id) ?? -1) !== (entry.exists ? 1 : 0)) structuralChange = true
        }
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
        if (structuralChange) emitter.emit('reload', { wiki: '*' })
      } catch (error) {
        logger.warn?.(`openwiki-webgui: poll failed: ${error.message}`)
      }
    }, POLL_INTERVAL_MS)
    if (typeof pollTimer.unref === 'function') pollTimer.unref()
  }

  refresh(true)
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
    invalidate,
    onReload,
    close,
    rawRoots: allRoots,
    manualRoots,
  }
}
