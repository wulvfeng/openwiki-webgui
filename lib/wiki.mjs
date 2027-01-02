/**
 * OpenWiki wiki model: scan a wiki directory, build the page graph and search.
 *
 * The graph shape follows `openwiki visualize` (`root`, `generatedAt`, `types`,
 * `nodes`, `edges` with `links`/`backlinks` on every node) so the data model
 * stays compatible with the official visualizer and static exports.
 *
 * Zero dependencies (Node built-ins only).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { splitFrontmatter } from './frontmatter.mjs'

/** Files OpenWiki treats as scaffolding rather than wiki pages. */
export const EXCLUDED_FILES = new Set(['INSTRUCTIONS.md', 'log.md'])

/** Relative markdown link pointing at another page (optionally with an anchor). */
const MARKDOWN_LINK = /\]\(([^)\s]+\.md)(?:#[^)]*)?\)/g

function toPosix(value) {
  return value.split(path.sep).join('/')
}

function asString(value) {
  return typeof value === 'string' ? value : ''
}

function asStringList(value) {
  if (Array.isArray(value)) return value.filter((item) => typeof item === 'string')
  if (typeof value === 'string' && value.trim()) return [value.trim()]
  return []
}

/**
 * First markdown H1 in a body, if any.
 *
 * @param {string} body
 * @returns {string|undefined}
 */
export function firstHeading(body) {
  const match = /^#\s+(.+)$/m.exec(body)
  return match ? match[1].trim() : undefined
}

/**
 * Section title for an index page: its directory name, capitalized, or "Home"
 * for the wiki root index.
 *
 * @param {string} file absolute path of the index page
 * @param {string} wikiRoot absolute path of the wiki directory
 * @returns {string}
 */
export function sectionTitle(file, wikiRoot) {
  const dir = path.dirname(file)
  const name = path.resolve(dir) === path.resolve(wikiRoot) ? 'Home' : path.basename(dir)
  return name.charAt(0).toUpperCase() + name.slice(1)
}

/**
 * Stable node id: wiki-relative path without the `.md` extension, POSIX style.
 *
 * @param {string} wikiRoot
 * @param {string} fullPath
 * @returns {string}
 */
export function toId(wikiRoot, fullPath) {
  return toPosix(path.relative(wikiRoot, fullPath)).replace(/\.md$/, '')
}

/**
 * Collect markdown files under `dir`, staying inside `wikiRoot`. Symlinks are
 * neither `isDirectory()` nor `isFile()` dirents, so they are never followed.
 *
 * @param {string} dir
 * @param {string} wikiRoot
 * @param {string[]} [out]
 * @returns {string[]}
 */
export function collectMarkdown(dir, wikiRoot, out = []) {
  const rootResolved = path.resolve(wikiRoot)
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = path.resolve(dir, entry.name)
    if (full !== rootResolved && !full.startsWith(rootResolved + path.sep)) continue
    if (entry.isDirectory()) {
      collectMarkdown(full, wikiRoot, out)
    } else if (entry.isFile() && entry.name.endsWith('.md') && !EXCLUDED_FILES.has(entry.name)) {
      out.push(full)
    }
  }
  return out
}

/**
 * Extract the selected OKF metadata from a raw frontmatter map.
 *
 * @param {Record<string, unknown>} raw
 */
function readMeta(raw) {
  const meta = {}
  for (const key of ['type', 'title', 'description', 'okf_version', 'generated', 'verified', 'sources']) {
    if (raw[key] !== undefined && raw[key] !== null && raw[key] !== '') meta[key] = raw[key]
  }
  meta.tags = asStringList(raw.tags)
  return meta
}

/**
 * Read one markdown file into an unlinked node.
 *
 * @param {string} file
 * @param {string} wikiRoot
 */
function readNode(file, wikiRoot) {
  const raw = readFileSync(file, 'utf8')
  const { meta: rawMeta, body } = splitFrontmatter(raw)
  const meta = readMeta(rawMeta)
  const base = path.basename(file)
  const isIndex = base === 'index.md'
  const title =
    asString(rawMeta.title) ||
    (isIndex ? sectionTitle(file, wikiRoot) : firstHeading(body)) ||
    path.basename(file, '.md')
  const id = toId(wikiRoot, file)
  const slash = id.lastIndexOf('/')
  return {
    node: {
      id,
      title,
      type: asString(rawMeta.type) || (isIndex ? 'Section' : 'Reference'),
      description: asString(rawMeta.description),
      tags: meta.tags,
      size: body.length,
      links: [],
      backlinks: [],
    },
    body,
    meta,
    section: slash === -1 ? '' : id.slice(0, slash),
  }
}

function markdownLinks(body) {
  const links = []
  for (const match of body.matchAll(MARKDOWN_LINK)) links.push(match[1])
  return links
}

/**
 * Resolve every node's markdown links into directed edges. Self links, links
 * to unknown pages and duplicates are dropped.
 *
 * @param {Array<{id: string, body: string, links: string[]}>} nodes
 * @param {string} wikiRoot
 */
function linkNodes(nodes, wikiRoot) {
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const edges = []
  const seen = new Set()
  for (const node of nodes) {
    const fileDir = path.dirname(path.join(wikiRoot, `${node.id}.md`))
    for (const link of markdownLinks(node.body)) {
      let decoded = link
      try {
        decoded = decodeURIComponent(link)
      } catch {
        // Keep literal percent sequences; the target must still exist.
      }
      const target = toId(wikiRoot, path.resolve(fileDir, decoded))
      const targetNode = byId.get(target)
      const key = `${node.id}\n${target}`
      if (!targetNode || target === node.id || seen.has(key)) continue
      seen.add(key)
      edges.push({ source: node.id, target })
      node.links.push(target)
      targetNode.backlinks.push(node.id)
    }
  }
  return edges
}

/**
 * Build the full in-memory graph (with bodies) from a wiki directory.
 *
 * @param {string} wikiRoot absolute path to the wiki directory (e.g. `<repo>/openwiki`)
 * @returns {{root: string, generatedAt: string, types: string[], nodes: object[], edges: object[], bodies: Map<string, string>, metas: Map<string, object>, sections: Map<string, string>}}
 */
export function loadWiki(wikiRoot) {
  const files = collectMarkdown(wikiRoot, wikiRoot).sort()
  const nodes = []
  const bodies = new Map()
  const metas = new Map()
  const sections = new Map()
  for (const file of files) {
    let entry
    try {
      entry = readNode(file, wikiRoot)
    } catch {
      continue
    }
    const node = { ...entry.node, body: entry.body }
    nodes.push(node)
    bodies.set(node.id, entry.body)
    metas.set(node.id, entry.meta)
    sections.set(node.id, entry.section)
  }
  const edges = linkNodes(nodes, wikiRoot)
  return {
    root: path.basename(path.resolve(wikiRoot)),
    generatedAt: new Date().toISOString(),
    types: [...new Set(nodes.map((node) => node.type))].sort(),
    nodes,
    edges,
    bodies,
    metas,
    sections,
  }
}

/**
 * Public (body-less) graph payload sent to the browser / returned by the API.
 *
 * @param {ReturnType<typeof loadWiki>} wiki
 */
export function publicGraph(wiki) {
  return {
    root: wiki.root,
    generatedAt: wiki.generatedAt,
    types: wiki.types,
    nodes: wiki.nodes.map(({ body, ...rest }) => ({ ...rest, section: wiki.sections.get(rest.id) || '' })),
    edges: wiki.edges,
  }
}

/**
 * Detail payload for one page id.
 *
 * @param {ReturnType<typeof loadWiki>} wiki
 * @param {string} id page id (wiki-relative path without `.md`)
 */
export function publicPage(wiki, id) {
  const node = wiki.nodes.find((candidate) => candidate.id === id)
  if (!node) return null
  return {
    ...node,
    body: wiki.bodies.get(id) || '',
    meta: wiki.metas.get(id) || {},
    section: wiki.sections.get(id) || '',
    path: `${id}.md`,
  }
}

function plainText(markdown) {
  return String(markdown)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_>~|-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function snippetAround(text, index, length) {
  const start = Math.max(0, index - 40)
  const end = Math.min(text.length, index + length + 80)
  return `${start > 0 ? '…' : ''}${text.slice(start, end).trim()}${end < text.length ? '…' : ''}`
}

/**
 * Full-text search over the graph. Every whitespace-separated token must
 * appear somewhere (title, tags, description, body); ranking prefers title and
 * tag hits.
 *
 * @param {ReturnType<typeof loadWiki>} wiki
 * @param {string} query
 * @param {{ limit?: number }} [options]
 */
export function searchWiki(wiki, query, options = {}) {
  const limit = Math.max(1, Math.min(100, Number(options.limit) || 20))
  const tokens = String(query || '')
    .toLowerCase()
    .split(/\s+/)
    .map((token) => token.trim())
    .filter(Boolean)
  if (!tokens.length) return []
  const results = []
  for (const node of wiki.nodes) {
    const body = wiki.bodies.get(node.id) || ''
    const bodyLower = body.toLowerCase()
    const titleLower = node.title.toLowerCase()
    const descLower = node.description.toLowerCase()
    const tagsLower = node.tags.map((tag) => tag.toLowerCase())
    let score = 0
    let matchedAll = true
    let firstBodyIndex = -1
    for (const token of tokens) {
      let tokenScore = 0
      if (titleLower.includes(token)) tokenScore += 10
      if (tagsLower.some((tag) => tag.includes(token))) tokenScore += 5
      if (descLower.includes(token)) tokenScore += 3
      const inBody = bodyLower.indexOf(token)
      if (inBody !== -1) {
        tokenScore += 1
        if (firstBodyIndex === -1) firstBodyIndex = inBody
        const occurrences = bodyLower.split(token).length - 1
        tokenScore += Math.min(3, occurrences - 1)
      }
      if (tokenScore === 0) {
        matchedAll = false
        break
      }
      score += tokenScore
    }
    if (!matchedAll) continue
    let snippet
    if (firstBodyIndex !== -1) {
      // firstBodyIndex is a position in the FULL body — take the limited
      // context window around the real hit. (Slicing the body to its first
      // 20000 characters first made matches beyond that prefix produce an
      // empty "…" snippet for long pages.)
      snippet = snippetAround(body, firstBodyIndex, tokens[0].length)
    } else if (node.description) {
      snippet = node.description
    } else {
      snippet = plainText(body).slice(0, 140)
    }
    results.push({
      id: node.id,
      title: node.title,
      type: node.type,
      tags: node.tags,
      score,
      snippet: plainText(snippet).slice(0, 200),
    })
  }
  results.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
  return results.slice(0, limit)
}

/**
 * Cheap structural check: does this directory look like an OpenWiki wiki?
 * True when it has an `index.md` and either `INSTRUCTIONS.md` or at least one
 * page carrying OKF frontmatter (`---` ... `type:`).
 *
 * @param {string} dir
 * @returns {boolean}
 */
export function looksLikeWiki(dir) {
  try {
    if (!statSync(dir).isDirectory()) return false
    const entries = readdirSync(dir, { withFileTypes: true })
    const index = entries.find((entry) => entry.isFile() && entry.name === 'index.md')
    if (!index) return false
    if (entries.some((entry) => entry.isFile() && entry.name === 'INSTRUCTIONS.md')) return true
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.md') || entry.name === 'index.md') continue
      try {
        const head = readFileSync(path.join(dir, entry.name), 'utf8').slice(0, 600)
        if (head.startsWith('---') && /^type:\s*\S+/m.test(head)) return true
      } catch {
        // Unreadable candidate page: keep scanning.
      }
    }
    return false
  } catch {
    return false
  }
}
