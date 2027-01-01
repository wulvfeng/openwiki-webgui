/**
 * Read-only helpers for OpenWiki repository state.
 *
 * Everything here reads plain files (Git metadata, `.last-update.json`,
 * `.run.json`) without spawning `git` or `openwiki`, so project status can be
 * refreshed cheaply on every API call.
 *
 * Zero dependencies.
 */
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

function resolveGitDir(repoRoot) {
  const dotGit = path.join(repoRoot, '.git')
  try {
    const stat = fs.statSync(dotGit)
    if (stat.isDirectory()) return dotGit
    if (stat.isFile()) {
      const text = fs.readFileSync(dotGit, 'utf8')
      const match = /^gitdir:\s*(.+)$/im.exec(text)
      if (match) {
        const target = path.resolve(repoRoot, match[1].trim())
        if (fs.existsSync(target)) return target
      }
    }
  } catch {
    // Not a Git repository (or unreadable metadata).
  }
  return null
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
 *
 * @param {string} repoRoot
 * @returns {{ isRepo: boolean, head: string, short: string, branch: string }}
 */
export function readGitInfo(repoRoot) {
  if (!repoRoot) return { isRepo: false, head: '', short: '', branch: '' }
  const gitDir = resolveGitDir(repoRoot)
  if (!gitDir) return { isRepo: false, head: '', short: '', branch: '' }
  let head = ''
  let branch = ''
  try {
    const raw = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim()
    if (raw.startsWith('ref:')) {
      const ref = raw.slice(4).trim()
      branch = ref.replace(/^refs\/heads\//, '')
      try {
        head = fs.readFileSync(path.join(gitDir, ref), 'utf8').trim()
      } catch {
        head = readPackedRef(gitDir, ref)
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

/**
 * Derive the wiki freshness status used by the UI.
 *
 * @param {{ exists: boolean, git?: { isRepo: boolean, head: string }, lastUpdate?: object|null, runState?: object|null }} input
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
    return { status: 'outdated', needsUpdate: true, updateReason: 'new-commits' }
  }
  return { status: 'ready', needsUpdate: false, updateReason: '' }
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
