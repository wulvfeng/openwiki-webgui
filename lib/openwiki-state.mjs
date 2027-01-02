/**
 * Read-only helpers for OpenWiki repository state.
 *
 * Everything here reads plain files (Git metadata, `.last-update.json`,
 * `.run.json`) without spawning `git` or `openwiki`, so project status can be
 * refreshed cheaply on every API call.
 *
 * Zero dependencies.
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const MAX_JSON_BYTES = 512 * 1024
const MAX_PAGES_KEPT = 400

const EXCLUDED_MARKDOWN = new Set(['INSTRUCTIONS.md', 'log.md'])

/**
 * Resolve the OpenWiki home directory (`~/.openwiki` unless
 * `OPENWIKI_CONFIG_DIR` overrides it) — the personal-brain wiki, connector
 * configs and the wiki-workspaces registry live there.
 *
 * @returns {string}
 */
export function resolveOpenWikiHome() {
  const configured = process.env.OPENWIKI_CONFIG_DIR
  if (configured && configured.trim()) return path.resolve(configured.trim())
  return path.join(os.homedir(), '.openwiki')
}

/**
 * Read and parse a JSON file without throwing. Oversized files are ignored.
 *
 * @param {string} file
 * @param {number} [maxBytes]
 * @returns {any|null}
 */
export function readJsonSafe(file, maxBytes = MAX_JSON_BYTES) {
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size > maxBytes) return null
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/**
 * Resolve a repository's git directory. Returns the worktree-specific gitdir
 * (HEAD lives there) plus the common dir (shared branch refs and packed-refs
 * live there). For a normal repository both point at `<root>/.git`; for a
 * linked worktree (`.git` file with `gitdir: …`) the worktree gitdir is
 * `<main>/.git/worktrees/<name>` and `commondir` points back at `<main>/.git`.
 */
function resolveGitDir(repoRoot) {
  const dotGit = path.join(repoRoot, '.git')
  try {
    const stat = fs.statSync(dotGit)
    if (stat.isDirectory()) return { dir: dotGit, commonDir: dotGit }
    if (stat.isFile()) {
      const text = fs.readFileSync(dotGit, 'utf8')
      const match = /^gitdir:\s*(.+)$/im.exec(text)
      if (match) {
        const target = path.resolve(repoRoot, match[1].trim())
        if (fs.existsSync(target)) {
          let commonDir = target
          try {
            const raw = fs.readFileSync(path.join(target, 'commondir'), 'utf8').trim()
            if (raw) commonDir = path.resolve(target, raw)
          } catch {
            // No commondir file: this gitdir is its own common dir.
          }
          return { dir: target, commonDir }
        }
      }
    }
  } catch {
    // Not a Git repository (or unreadable metadata).
  }
  return null
}

/**
 * Lightweight Git repository check shared by discovery and job validation.
 * Accepts normal repositories (`.git` directory), linked worktrees and
 * `--separate-git-dir` repositories (`.git` file pointing at the gitdir).
 *
 * @param {string} repoRoot
 * @returns {boolean}
 */
export function isGitRepository(repoRoot) {
  if (!repoRoot) return false
  return Boolean(resolveGitDir(repoRoot))
}

/** Consistent conflict messages shared by discovery, jobs and the UI. */
export const NESTED_GIT_REPO_TARGET_ERROR = '目标 Wiki 目录属于独立 Git 仓库，不能作为当前项目的知识库执行初始化或更新；请单独注册该仓库'
export const ROOT_WIKI_TARGET_ERROR = '当前仓库根目录直接包含 Wiki 内容，仅支持浏览，无法通过此界面执行初始化或更新'

/**
 * Find an independent Git repository between `projectRoot` (exclusive) and
 * `targetDir` (inclusive). Returns that repository root, or '' when the target
 * belongs to the project repository itself or is outside the project root.
 *
 * @param {string} projectRoot
 * @param {string} targetDir
 * @returns {string}
 */
export function findNestedGitRepository(projectRoot, targetDir) {
  if (!projectRoot || !targetDir) return ''
  const root = canonicalPath(projectRoot)
  const target = canonicalPath(targetDir)
  if (normalizeForCompare(root) === normalizeForCompare(target)) return ''
  let current = target
  for (let depth = 0; depth < 64; depth += 1) {
    if (normalizeForCompare(current) === normalizeForCompare(root)) return ''
    const inside =
      process.platform === 'win32'
        ? path.relative(root.toLowerCase(), current.toLowerCase())
        : path.relative(root, current)
    if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) return ''
    if (isGitRepository(current)) return current
    const parent = path.dirname(current)
    if (parent === current) return ''
    current = parent
  }
  return ''
}

/**
 * Unified legality check for a project's effective wiki target directory.
 * Rejects targets inside an independent nested Git repository as well as a
 * repository root that is itself the wiki directory (browse-only).
 *
 * @param {string} projectRoot
 * @param {string} targetDir
 * @returns {{ ok: boolean, code: string, nestedRepo: string, error: string }}
 */
export function validateWikiTarget(projectRoot, targetDir) {
  const root = path.resolve(projectRoot)
  const target = path.resolve(targetDir)
  const nestedRepo = findNestedGitRepository(root, target)
  if (nestedRepo) {
    return { ok: false, code: 'nested-git-repo', nestedRepo, error: NESTED_GIT_REPO_TARGET_ERROR }
  }
  if (normalizeForCompare(root) === normalizeForCompare(target)) {
    return { ok: false, code: 'root-wiki', nestedRepo: '', error: ROOT_WIKI_TARGET_ERROR }
  }
  return { ok: true, code: '', nestedRepo: '', error: '' }
}

function readPackedRef(gitDir, ref) {
  try {
    const packed = fs.readFileSync(path.join(gitDir, 'packed-refs'), 'utf8')
    for (const line of packed.split(/\r?\n/)) {
      const text = line.trim()
      if (!text || text.startsWith('#') || text.startsWith('^')) continue
      const [sha, name] = text.split(/\s+/)
      if (name === ref && /^[0-9a-f]{40}$/i.test(sha || '')) return sha
    }
  } catch {
    // No packed-refs file.
  }
  return ''
}

/**
 * Read lightweight Git information without invoking the `git` binary.
 * Works for normal repositories, linked worktrees (`.git` file) and
 * repositories with an external gitdir; detached HEAD is reported as-is.
 *
 * @param {string} repoRoot
 * @returns {{ isRepo: boolean, head: string, short: string, branch: string }}
 */
export function readGitInfo(repoRoot) {
  if (!repoRoot) return { isRepo: false, head: '', short: '', branch: '' }
  const resolved = resolveGitDir(repoRoot)
  if (!resolved) return { isRepo: false, head: '', short: '', branch: '' }
  const { dir: gitDir, commonDir } = resolved
  let head = ''
  let branch = ''
  try {
    const raw = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim()
    if (raw.startsWith('ref:')) {
      const ref = raw.slice(4).trim()
      branch = ref.replace(/^refs\/heads\//, '')
      // Loose refs live in the common dir for linked worktrees; try the
      // worktree gitdir first (worktree-specific refs), then the common dir.
      for (const dir of [gitDir, commonDir]) {
        if (head) break
        try {
          const value = fs.readFileSync(path.join(dir, ref), 'utf8').trim()
          if (/^[0-9a-f]{40}$/i.test(value)) head = value
        } catch {
          // No loose ref here.
        }
      }
      if (!head) {
        // packed-refs is shared: check the common dir first, then the gitdir.
        head = readPackedRef(commonDir, ref) || readPackedRef(gitDir, ref)
      }
    } else if (/^[0-9a-f]{40}$/i.test(raw)) {
      head = raw
    }
  } catch {
    // HEAD unreadable: still report isRepo so the UI does not claim "not a repo".
  }
  return { isRepo: true, head, short: head ? head.slice(0, 7) : '', branch }
}

/**
 * Parse `<wikiDir>/.last-update.json` written by OpenWiki.
 *
 * @param {string} wikiDir
 * @returns {{ updatedAt: string, command: string, gitHead: string, model: string, status: string, language: string }|null}
 */
export function readLastUpdate(wikiDir) {
  const raw = readJsonSafe(path.join(wikiDir, '.last-update.json'))
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  return {
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
    command: raw.command === 'init' || raw.command === 'update' ? raw.command : '',
    gitHead: typeof raw.gitHead === 'string' ? raw.gitHead : '',
    model: typeof raw.model === 'string' ? raw.model : '',
    status: raw.status === 'complete' || raw.status === 'interrupted' ? raw.status : '',
    language: typeof raw.language === 'string' ? raw.language : '',
  }
}

/**
 * Parse OpenWiki's durable run checkpoint `<wikiDir>/.run.json`.
 * A present checkpoint means a run was started and not finished (OpenWiki
 * removes the file as the last step of a successful run).
 *
 * @param {string} wikiDir
 * @returns {object|null}
 */
export function readRunState(wikiDir) {
  const raw = readJsonSafe(path.join(wikiDir, '.run.json'))
  if (!raw || typeof raw !== 'object' || raw.schemaVersion !== 1) return null
  if (raw.phase !== 'planning' && raw.phase !== 'generating') return null
  const rawPages = raw.plan && Array.isArray(raw.plan.pages) ? raw.plan.pages : []
  const pages = []
  let complete = 0
  let skipped = 0
  for (const page of rawPages) {
    if (!page || typeof page.path !== 'string') continue
    const status = page.status === 'complete' ? 'complete' : page.status === 'skipped' ? 'skipped' : 'pending'
    if (status === 'complete') complete += 1
    else if (status === 'skipped') skipped += 1
    if (pages.length < MAX_PAGES_KEPT) {
      pages.push({
        path: page.path,
        title: typeof page.title === 'string' ? page.title : '',
        status,
      })
    }
  }
  return {
    runId: typeof raw.runId === 'string' ? raw.runId : '',
    mode: raw.mode === 'update' ? 'update' : 'init',
    phase: raw.phase,
    startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : '',
    hasPlan: rawPages.length > 0,
    pageTotal: rawPages.length,
    pageComplete: complete,
    pageSkipped: skipped,
    pages,
    targetGitHead: typeof raw.targetGitHead === 'string' ? raw.targetGitHead : '',
  }
}

const COMMIT_FRESHNESS_CACHE = new Map()

function isPathInsideWiki(relPath, wikiRel) {
  if (!wikiRel) return false
  const normalized = String(relPath).replace(/\\/g, '/').replace(/^\.\//, '')
  return normalized === wikiRel || normalized.startsWith(`${wikiRel}/`)
}

/**
 * Decide whether commits between `baseHead` (the HEAD recorded in
 * `.last-update.json`) and `head` only contain changes already reflected by
 * that update. Committing the generated Wiki itself, or committing source
 * edits that were already present in the working tree when the update ran,
 * must not flip a freshly updated project back to "outdated".
 *
 * A changed path outside the wiki directory counts as already covered when
 * its current file mtime is not newer than `updatedAt` (the update happened
 * after that file was last modified). Deletions or unverifiable git state
 * fall back to the conservative "outdated" result.
 */
function commitsCoveredByUpdate(repoRoot, wikiDir, baseHead, head, updatedAt) {
  if (!repoRoot || !wikiDir || !baseHead || !head) return false
  const resolvedRoot = path.resolve(repoRoot)
  let wikiRel = path.relative(resolvedRoot, path.resolve(wikiDir)).replace(/\\/g, '/')
  if (!wikiRel || wikiRel.startsWith('..') || path.isAbsolute(wikiRel)) wikiRel = ''
  const key = `${normalizeForCompare(resolvedRoot)}|${baseHead}|${head}|${wikiRel}|${updatedAt || ''}`
  if (COMMIT_FRESHNESS_CACHE.has(key)) return COMMIT_FRESHNESS_CACHE.get(key)
  let covered = false
  try {
    const diff = spawnSync('git', ['-C', resolvedRoot, 'diff', '--name-only', '-z', `${baseHead}..${head}`], {
      encoding: 'utf8',
      timeout: 4000,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    })
    if (!diff.error && diff.status === 0) {
      const files = String(diff.stdout || '').split('\0').filter(Boolean)
      const updatedMs = Date.parse(updatedAt || '')
      covered = true
      for (const rel of files) {
        if (isPathInsideWiki(rel, wikiRel)) continue
        if (!Number.isFinite(updatedMs)) {
          covered = false
          break
        }
        try {
          const stat = fs.statSync(path.join(resolvedRoot, rel))
          if (!stat.isFile() || stat.mtimeMs > updatedMs) {
            covered = false
            break
          }
        } catch {
          // Deleted or unreadable path: cannot prove it was covered.
          covered = false
          break
        }
      }
    }
  } catch {
    covered = false
  }
  if (COMMIT_FRESHNESS_CACHE.size > 300) {
    const firstKey = COMMIT_FRESHNESS_CACHE.keys().next().value
    COMMIT_FRESHNESS_CACHE.delete(firstKey)
  }
  COMMIT_FRESHNESS_CACHE.set(key, covered)
  return covered
}

/**
 * Derive the wiki freshness status used by the UI.
 *
 * @param {{ exists: boolean, git?: { isRepo: boolean, head: string }, lastUpdate?: object|null, runState?: object|null, repoRoot?: string, wikiDir?: string }} input
 * @returns {{ status: 'missing'|'ready'|'outdated'|'interrupted', needsUpdate: boolean, updateReason: string }}
 */
export function deriveWikiStatus(input) {
  const { exists } = input
  const git = input.git || { isRepo: false, head: '' }
  const lastUpdate = input.lastUpdate || null
  const runState = input.runState || null
  if (!exists && !runState && !(lastUpdate && lastUpdate.status === 'interrupted')) {
    return { status: 'missing', needsUpdate: false, updateReason: '' }
  }
  if (runState || (lastUpdate && lastUpdate.status === 'interrupted')) {
    return { status: 'interrupted', needsUpdate: true, updateReason: 'interrupted' }
  }
  if (!exists) return { status: 'missing', needsUpdate: false, updateReason: '' }
  if (lastUpdate && lastUpdate.gitHead && git.isRepo && git.head && lastUpdate.gitHead !== git.head) {
    const covered =
      input.repoRoot && input.wikiDir
        ? commitsCoveredByUpdate(input.repoRoot, input.wikiDir, lastUpdate.gitHead, git.head, lastUpdate.updatedAt)
        : false
    if (!covered) {
      return { status: 'outdated', needsUpdate: true, updateReason: 'new-commits' }
    }
  }
  return { status: 'ready', needsUpdate: false, updateReason: '' }
}

/**
 * Unified "this directory holds a usable OpenWiki" predicate used by both the
 * UI listing and the job runner: real pages or valid OpenWiki metadata count;
 * a bare directory, a corrupted `.last-update.json`, or an interrupted run
 * checkpoint without page content does not.
 *
 * @param {string} wikiDir
 * @returns {boolean}
 */
export function hasWikiContent(wikiDir) {
  return countWikiPages(wikiDir) > 0 || Boolean(readLastUpdate(wikiDir))
}

let fsRealpath = null
function realPath(value) {
  try {
    if (!fsRealpath) fsRealpath = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native : fs.realpathSync
    return fsRealpath(value)
  } catch {
    return ''
  }
}

/**
 * Resolve a path to its physical location without requiring the path itself
 * to exist yet: the nearest existing ancestor is resolved through symlinks /
 * Windows junctions and the remaining segments are appended. Falls back to the
 * lexically resolved path when nothing can be resolved.
 *
 * @param {string} value
 * @returns {string}
 */
export function canonicalPath(value) {
  if (!value) return ''
  const resolved = path.resolve(String(value))
  const direct = realPath(resolved)
  if (direct) return direct
  let current = resolved
  const tail = []
  for (let depth = 0; depth < 64; depth += 1) {
    const parent = path.dirname(current)
    if (parent === current) break
    tail.unshift(path.basename(current))
    current = parent
    const real = realPath(current)
    if (real) return path.join(real, ...tail)
  }
  return resolved
}

/**
 * Normalized physical key for path equality, deduplication and task mutexes:
 * resolves symlinks / Windows junctions and lowercases on Windows.
 *
 * @param {string} value
 * @returns {string}
 */
export function normalizeForCompare(value) {
  const canonical = canonicalPath(value)
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical
}

/**
 * Resolve the effective wiki directory for a project root. `configured` may
 * come from an explicit `--wiki-dir` option, a persisted per-project override,
 * or the global generation default. When the configured directory has no
 * usable wiki content yet but `<root>/openwiki` already does, keep using the
 * existing `<root>/openwiki` so a newly configured default never hides an
 * existing knowledge base or routes updates to an empty directory.
 *
 * @param {string} root project root
 * @param {string} [configured] repository-relative directory
 * @returns {string} absolute effective wiki directory
 */
export function resolveWikiDir(root, configured = '') {
  const defaultDir = path.join(root, 'openwiki')
  const value = String(configured || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
  if (!value) return defaultDir
  const candidate = path.resolve(root, value)
  const rel = path.relative(path.resolve(root), candidate)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return defaultDir
  // Never silently fall back to another directory when the configured target
  // lies inside an independent nested Git repository: keep the requested
  // candidate so discovery/jobs reject it with an explicit boundary error.
  if (findNestedGitRepository(root, candidate)) return candidate
  // The default `<root>/openwiki` only protects an existing knowledge base
  // when that directory actually belongs to this project; a nested independent
  // Git repository (even one containing README.md) is not this project's wiki
  // and must never pull the target away from a legitimate custom directory.
  if (
    normalizeForCompare(candidate) !== normalizeForCompare(defaultDir) &&
    !hasWikiContent(candidate) &&
    !findNestedGitRepository(root, defaultDir) &&
    hasWikiContent(defaultDir)
  ) {
    return defaultDir
  }
  return candidate
}

/**
 * Count markdown pages in a wiki directory (excluding scaffolding files).
 *
 * @param {string} wikiDir
 * @returns {number}
 */
export function countWikiPages(wikiDir) {
  let count = 0
  const walk = (dir) => {
    let entries = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isDirectory()) walk(path.join(dir, entry.name))
      else if (entry.isFile() && entry.name.endsWith('.md') && !EXCLUDED_MARKDOWN.has(entry.name)) count += 1
    }
  }
  walk(wikiDir)
  return count
}
