/* OpenWiki WebGUI — web workbench (zero dependencies, no CDN, no build step). */

import { pickPausedProjectTarget, pickRunningProjectTarget, pausedProjectJobs, runningProjectJobs } from './resume.mjs'

// ------------------------------------------------------------------ icons

const ICONS = {
  menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.2-3.2"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.3 6.3"/><path d="M20 5v6h-6"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  moon: '<path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z"/>',
  auto: '<circle cx="12" cy="12" r="8.5"/><path d="M12 3.7a8.3 8.3 0 0 1 0 16.6z" fill="currentColor" stroke="none"/>',
  book: '<path d="M4 5.5c2.8-.6 5.5-.2 8 1.3 2.5-1.5 5.2-1.9 8-1.3v13c-2.8-.6-5.5-.2-8 1.3-2.5-1.5-5.2-1.9-8-1.3z"/><path d="M12 6.8v14"/>',
  graph: '<circle cx="6" cy="12" r="2.6"/><circle cx="18" cy="6" r="2.6"/><circle cx="18" cy="18" r="2.6"/><path d="m8.3 10.9 7.4-3.7M8.4 13.1l7.2 3.7"/>',
  external: '<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a1 1 0 0 1 1-1h10"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  trash: '<path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2M6 7l1 12a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-12"/>',
  fit: '<path d="M4 9V5a1 1 0 0 1 1-1h4M15 4h4a1 1 0 0 1 1 1v4M20 15v4a1 1 0 0 1-1 1h-4M9 20H5a1 1 0 0 1-1-1v-4"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  compass: '<circle cx="12" cy="12" r="9"/><path d="m15.5 8.5-2 5-5 2 2-5z"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  play: '<path d="M8 5.5v13l11-6.5z"/>',
  pause: '<rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/>',
  activity: '<path d="M3 12h4l2.5-7 5 14 2.5-7h4"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  alert: '<path d="M12 4 3 20h18z"/><path d="M12 10v4M12 17.5v.5"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3h.1a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.6 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9v.1a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  download: '<path d="M12 3v12M7 10l5 5 5-5M5 21h14"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>',
  plug: '<path d="M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0zM12 17v4"/>',
  brain: '<path d="M9.5 3A2.5 2.5 0 0 0 7 5.5c-1.5.3-2.5 1.5-2.5 3 0 .8.3 1.5.8 2A3 3 0 0 0 5 15.5 3 3 0 0 0 8 18.5h1.5V3z"/><path d="M14.5 3A2.5 2.5 0 0 1 17 5.5c1.5.3 2.5 1.5 2.5 3 0 .8-.3 1.5-.8 2a3 3 0 0 1 .8 5 3 3 0 0 1-3 3H14.5V3z"/><path d="M12 3v18"/>',
}

const SVG_NS = 'http://www.w3.org/2000/svg'

function icon(name, size = 16) {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.8')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  svg.innerHTML = ICONS[name] || ''
  return svg
}

// ------------------------------------------------------------------ helpers

function el(tag, attrs, ...children) {
  const node = document.createElement(tag)
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === null || value === undefined || value === false) continue
      if (key === 'class') node.className = value
      else if (key === 'text') node.textContent = value
      else if (key === 'html') node.innerHTML = value
      else if (key === 'style' && typeof value === 'object') Object.assign(node.style, value)
      else if (key === 'dataset') Object.assign(node.dataset, value)
      else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value)
      else if (value === true) node.setAttribute(key, '')
      else node.setAttribute(key, String(value))
    }
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue
    node.append(child instanceof Node ? child : document.createTextNode(String(child)))
  }
  return node
}

async function api(path, options = {}) {
  const init = { method: options.method || 'GET', headers: {} }
  if (options.body !== undefined) {
    init.headers['content-type'] = 'application/json'
    init.body = JSON.stringify(options.body)
  }
  let response
  try {
    response = await fetch(path, init)
  } catch (error) {
    throw new Error(`网络错误：${error && error.message ? error.message : error}`)
  }
  let data = null
  try {
    data = await response.json()
  } catch {
    data = null
  }
  if (!response.ok || (data && data.ok === false)) {
    const error = new Error((data && data.error) || `请求失败（HTTP ${response.status}）`)
    error.status = response.status
    error.data = data
    throw error
  }
  if (!data) throw new Error('服务返回了无效数据')
  return data
}

async function copyText(text, okMessage = '已复制') {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(String(text))
    } else {
      const area = document.createElement('textarea')
      area.value = String(text)
      area.style.position = 'fixed'
      area.style.opacity = '0'
      document.body.append(area)
      area.select()
      document.execCommand('copy')
      area.remove()
    }
    toast(okMessage)
  } catch {
    toast('复制失败，请手动复制', 'error')
  }
}

function debounce(fn, wait) {
  let timer = null
  return (...args) => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      fn(...args)
    }, wait)
  }
}

// ------------------------------------------------------------------ state

const state = {
  wikis: [],
  roots: [],
  version: '',
  wikiId: '',
  view: 'pages',
  pageId: '',
  lastPageId: '',
  graph: null,
  page: null,
  filter: '',
  query: '',
  searchResults: null,
  searchOpen: false,
  searchActive: 0,
  searchError: '',
  searchSeq: 0,
  searchTimer: null,
  theme: localStorage.getItem('openwiki-webgui-theme') || 'auto',
  embed: new URLSearchParams(location.search).has('embed'),
  loading: { wikis: true },
  error: '',
  modalOpen: false,
  manageOpen: false,
  manage: { status: null, cron: null, integrations: null, settings: null, loaded: false, loading: false, exporting: false, exportTarget: '', ingestTarget: 'all', dirty: {} },
  lastCodeBlocks: [],
  jobs: [],
  activeJob: null,
  cli: { available: true, label: '', version: '', hint: '' },
  jobsLoaded: false,
  jobPanelOpen: false,
  selectedJobId: '',
  logsOpen: false,
}

const graphCache = new Map()
const pageCache = new Map()
const inflightGraphs = new Map()
const inflightPages = new Map()

let appEl = null
let wikiSelect = null
let searchInput = null
let searchBox = null
let searchPanel = null
let liveBtn = null
let themeBtn = null
let side = null
let sideList = null
let filterWrap = null
let filterInput = null
let tabPages = null
let tabGraph = null
let main = null
let mainBody = null
let projectBar = null
let jobDrawer = null
let jobsBtn = null
let modalHost = null
let toastHost = null
let graphView = null
let events = null
let routeSeq = 0

// ------------------------------------------------------------------ theme

const darkMedia = window.matchMedia('(prefers-color-scheme: dark)')

function resolveTheme() {
  if (state.theme === 'auto') return darkMedia.matches ? 'dark' : 'light'
  return state.theme === 'dark' ? 'dark' : 'light'
}

function applyTheme() {
  document.documentElement.dataset.theme = resolveTheme()
  if (themeBtn) {
    themeBtn.innerHTML = ''
    themeBtn.append(icon(state.theme === 'auto' ? 'auto' : state.theme === 'dark' ? 'moon' : 'sun', 16))
    themeBtn.title = `主题：${state.theme === 'auto' ? '跟随系统' : state.theme === 'dark' ? '深色' : '浅色'}（点击切换）`
  }
  if (graphView) graphView.refreshColors()
}

function cycleTheme() {
  state.theme = state.theme === 'auto' ? 'light' : state.theme === 'light' ? 'dark' : 'auto'
  try {
    localStorage.setItem('openwiki-webgui-theme', state.theme)
  } catch {
    // Private mode: theme simply is not persisted.
  }
  applyTheme()
}

darkMedia.addEventListener('change', () => {
  if (state.theme === 'auto') applyTheme()
})

// ------------------------------------------------------------------ markdown

function escapeHtml(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function escapeAttr(value) {
  return escapeHtml(value).replace(/'/g, '&#39;')
}

function decodeEntities(value) {
  return String(value)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
}

function resolvePageLink(href, fromPageId) {
  const target = String(href).split('#')[0]
  if (!/\.md$/i.test(target)) return null
  let decoded = target
  try {
    decoded = decodeURIComponent(target)
  } catch {
    // Keep literal percent sequences.
  }
  const parts = fromPageId.includes('/') ? fromPageId.slice(0, fromPageId.lastIndexOf('/')).split('/') : []
  for (const segment of decoded.replace(/\\/g, '/').split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') parts.pop()
    else parts.push(segment)
  }
  const id = parts.join('/').replace(/\.md$/i, '')
  return id || null
}

function pageHref(wikiId, pageId) {
  return `#/w/${encodeURIComponent(wikiId)}/p/${String(pageId).split('/').map(encodeURIComponent).join('/')}`
}

function renderInline(text, ctx) {
  const codes = []
  let out = escapeHtml(text)
  out = out.replace(/`([^`\n]+)`/g, (_match, code) => {
    codes.push(`<code>${code}</code>`)
    return `\u0001${codes.length - 1}\u0001`
  })
  out = out.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+&quot;[^)]*&quot;)?\)/g, (_match, alt, urlEscaped) => {
    const url = decodeEntities(urlEscaped)
    if (/^https?:\/\//i.test(url)) return `<img src="${escapeAttr(url)}" alt="${alt}" loading="lazy" />`
    return alt || ''
  })
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+&quot;[^)]*&quot;)?\)/g, (_match, label, urlEscaped) => {
    const url = decodeEntities(urlEscaped)
    if (url.startsWith('#')) {
      return `<a href="#" class="anchor-link" data-anchor="${escapeAttr(url.slice(1))}">${label}</a>`
    }
    if (/^(https?:|mailto:)/i.test(url)) {
      return `<a href="${escapeAttr(url)}" target="_blank" rel="noopener noreferrer">${label}</a>`
    }
    if (url.startsWith('//')) {
      return `<a href="https:${escapeAttr(url)}" target="_blank" rel="noopener noreferrer">${label}</a>`
    }
    if (/\.md$/i.test(url.split('#')[0])) {
      const targetId = resolvePageLink(url, ctx.pageId)
      if (targetId) {
        return `<a href="${pageHref(ctx.wikiId, targetId)}" data-page="${escapeAttr(targetId)}">${label}</a>`
      }
      return `<span class="dead-link" title="页面不存在：${escapeAttr(url)}">${label}</span>`
    }
    return `<span class="dead-link" title="${escapeAttr(url)}">${label}</span>`
  })
  out = out.replace(/\*\*([^*]+(?:\*[^*]+)*)\*\*/g, '<strong>$1</strong>')
  out = out.replace(/__([^_]+(?:_[^_]+)*)__/g, '<strong>$1</strong>')
  out = out.replace(/~~([^~]+)~~/g, '<del>$1</del>')
  out = out.replace(/(^|[^\w*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
  out = out.replace(/(^|[^\w_])_([^_\n]+)_(?!\w)/g, '$1<em>$2</em>')
  out = out.replace(/\u0001(\d+)\u0001/g, (_match, index) => codes[Number(index)] ?? '')
  return out
}

function plainInline(text) {
  return String(text)
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_~]/g, '')
    .trim()
}

function slugify(text) {
  const slug = String(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .trim()
    .replace(/\s+/g, '-')
  return slug || 'section'
}

function uniqueSlug(text, used) {
  const base = slugify(text)
  const count = used.get(base) || 0
  used.set(base, count + 1)
  return count === 0 ? base : `${base}-${count}`
}

function splitTableRow(line) {
  let text = line.trim()
  if (text.startsWith('|')) text = text.slice(1)
  if (text.endsWith('|')) text = text.slice(0, -1)
  return text.split('|').map((cell) => cell.trim())
}

// A list marker does not interrupt a running paragraph: OpenWiki wraps long
// paragraphs at arbitrary columns, so a continuation line can legitimately
// start with "+", "-" or "1." without being a list.
function startsBlockLine(line) {
  return (
    /^\s{0,3}(#{1,6})\s+/.test(line) ||
    /^\s{0,3}(`{3,}|~{3,})/.test(line) ||
    /^\s{0,3}>/.test(line) ||
    /^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)
  )
}

function smartJoinParagraph(text) {
  const cjk = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/
  return text.replace(/\n/g, (_match, offset, whole) => {
    const before = whole[offset - 1] || ''
    const after = whole[offset + 1] || ''
    return cjk.test(before) || cjk.test(after) ? '' : ' '
  })
}

function renderListChildren(items, ctx) {
  if (!items.length) return ''
  const tag = items[0].ordered ? 'ol' : 'ul'
  let html = `<${tag}>`
  for (const item of items) {
    let text = item.text
    let cls = ''
    let prefix = ''
    const task = /^\[([ xX])\]\s+(.*)$/.exec(text)
    if (task) {
      cls = ' class="task-item"'
      prefix = `<input type="checkbox" disabled${task[1].toLowerCase() === 'x' ? ' checked' : ''} class="task-check" />`
      text = task[2]
    }
    html += `<li${cls}>${prefix}${renderInline(text, ctx)}${renderListChildren(item.children, ctx)}</li>`
  }
  return `${html}</${tag}>`
}

function renderListTree(lines, ctx) {
  const root = { children: [] }
  const stack = [{ indent: -1, item: root }]
  for (const line of lines) {
    const match = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line)
    if (!match) continue
    const indent = match[1].replace(/\t/g, '    ').length
    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop()
    const parent = stack[stack.length - 1].item
    const item = { ordered: /\d/.test(match[2]), text: match[3], children: [] }
    parent.children.push(item)
    stack.push({ indent, item })
  }
  return renderListChildren(root.children, ctx)
}

/**
 * Render an OpenWiki markdown body to safe HTML.
 *
 * @param {string} markdown
 * @param {{ wikiId: string, pageId: string, title: string, codeBlocks: string[], headingIds: Map<string, number> }} ctx
 */
function renderMarkdown(markdown, ctx) {
  const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n')
  const html = []
  let i = 0
  let firstBlock = true
  while (i < lines.length) {
    const line = lines[i]
    if (/^\s*$/.test(line)) {
      i++
      continue
    }
    const fence = /^\s{0,3}(`{3,}|~{3,})\s*([\w#+.-]*)\s*$/.exec(line)
    if (fence) {
      const marker = fence[1]
      const lang = fence[2] || ''
      i++
      const buffer = []
      while (i < lines.length) {
        const close = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(lines[i])
        if (close && close[1][0] === marker[0] && close[1].length >= marker.length) {
          i++
          break
        }
        buffer.push(lines[i])
        i++
      }
      const code = buffer.join('\n')
      const index = ctx.codeBlocks.length
      ctx.codeBlocks.push(code)
      const label = lang === 'mermaid' ? 'mermaid（源码）' : lang || 'text'
      html.push(
        `<div class="code-block"><div class="code-head"><span class="code-lang">${escapeHtml(label)}</span>` +
          `<button type="button" class="code-copy" data-code-index="${index}">复制</button></div>` +
          `<pre><code${lang ? ` class="language-${escapeAttr(lang)}"` : ''}>${escapeHtml(code)}</code></pre></div>`,
      )
      firstBlock = false
      continue
    }
    const heading = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line)
    if (heading) {
      const level = heading[1].length
      const rawText = heading[2]
      const plain = plainInline(rawText)
      if (firstBlock && level === 1 && ctx.title && plain.toLowerCase() === String(ctx.title).trim().toLowerCase()) {
        firstBlock = false
        i++
        continue
      }
      firstBlock = false
      const id = uniqueSlug(plain, ctx.headingIds)
      html.push(`<h${level} id="${escapeAttr(id)}">${renderInline(rawText, ctx)}</h${level}>`)
      i++
      continue
    }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
      html.push('<hr />')
      i++
      continue
    }
    if (/^\s{0,3}>/.test(line)) {
      const buffer = []
      while (i < lines.length && /^\s{0,3}>/.test(lines[i])) {
        buffer.push(lines[i].replace(/^\s{0,3}>\s?/, ''))
        i++
      }
      html.push(`<blockquote>${renderMarkdown(buffer.join('\n'), { ...ctx, title: '', codeBlocks: ctx.codeBlocks, headingIds: new Map() })}</blockquote>`)
      firstBlock = false
      continue
    }
    if (
      /^\s{0,3}\|.*\|\s*$/.test(line) &&
      i + 1 < lines.length &&
      /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(lines[i + 1])
    ) {
      const headerCells = splitTableRow(line)
      i += 2
      const rows = []
      while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
        rows.push(splitTableRow(lines[i]))
        i++
      }
      const head = headerCells.map((cell) => `<th>${renderInline(cell, ctx)}</th>`).join('')
      const body = rows
        .map((row) => `<tr>${headerCells.map((_cell, index) => `<td>${renderInline(row[index] || '', ctx)}</td>`).join('')}</tr>`)
        .join('')
      html.push(`<div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`)
      firstBlock = false
      continue
    }
    if (/^\s{0,12}([-*+]|\d+[.)])\s+/.test(line)) {
      const listLines = []
      while (i < lines.length && /^\s{0,12}([-*+]|\d+[.)])\s+/.test(lines[i])) {
        listLines.push(lines[i])
        i++
      }
      html.push(renderListTree(listLines, ctx))
      firstBlock = false
      continue
    }
    const paragraph = []
    while (i < lines.length && lines[i].trim() !== '' && !startsBlockLine(lines[i])) {
      paragraph.push(lines[i].trim())
      i++
    }
    if (paragraph.length) {
      const joined = smartJoinParagraph(paragraph.join('\n'))
      html.push(`<p>${renderInline(joined, ctx)}</p>`)
      firstBlock = false
      continue
    }
    // Defensive: unrecognized line, consume it as text so the loop always advances.
    html.push(`<p>${renderInline(line.trim(), ctx)}</p>`)
    firstBlock = false
    i++
  }
  return html.join('\n')
}

// ------------------------------------------------------------------ graph view

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim()
}

function readGraphColors() {
  const palette = []
  for (let i = 1; i <= 10; i++) palette.push(cssVar(`--node-${i}`) || '#2563eb')
  return {
    edge: cssVar('--graph-edge') || '#c3cad6',
    label: cssVar('--graph-label') || '#3c4757',
    halo: cssVar('--graph-halo') || '#f6f8fb',
    active: cssVar('--graph-active') || '#111827',
    surface: cssVar('--surface') || '#ffffff',
    palette,
  }
}

function typeColorFor(type) {
  const types = state.graph && state.graph.types ? state.graph.types : []
  const index = Math.max(0, types.indexOf(type))
  return `var(--node-${(index % 10) + 1})`
}

function createGraphController(wrap, graph, options = {}) {
  const canvas = document.createElement('canvas')
  canvas.setAttribute('aria-label', 'Wiki 关系图谱')
  wrap.append(canvas)
  const tip = el('div', { class: 'graph-tip hidden' })
  wrap.append(tip)
  const ctx2d = canvas.getContext('2d')

  const typeIndex = new Map((graph.types || []).map((type, index) => [type, index]))
  const nodes = (graph.nodes || []).map((node) => {
    const degree = (node.links ? node.links.length : 0) + (node.backlinks ? node.backlinks.length : 0)
    return {
      id: node.id,
      title: node.title,
      type: node.type,
      description: node.description || '',
      tags: node.tags || [],
      degree,
      radius: 5 + Math.min(6, degree * 0.9),
      x: 0,
      y: 0,
      vx: 0,
      vy: 0,
      sx: undefined,
      sy: undefined,
      sr: 0,
    }
  })
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const edges = (graph.edges || [])
    .map((edge) => ({ source: byId.get(edge.source), target: byId.get(edge.target) }))
    .filter((edge) => edge.source && edge.target)

  let colors = readGraphColors()
  let view = { k: 1, tx: 0, ty: 0 }
  let activeId = options.activeId || ''
  let hovered = null
  let drag = null
  let matches = new Set()
  let sized = false
  let pendingFrame = false
  let destroyed = false

  layout()

  function layout() {
    const count = nodes.length
    if (!count) return
    const goldenAngle = Math.PI * (3 - Math.sqrt(5))
    for (let i = 0; i < count; i++) {
      const angle = i * goldenAngle
      const radius = 26 * Math.sqrt(i + 0.6)
      nodes[i].x = Math.cos(angle) * radius
      nodes[i].y = Math.sin(angle) * radius
    }
    if (count > 260) return
    const iterations = count > 120 ? 120 : 220
    for (let iter = 0; iter < iterations; iter++) {
      const alpha = 1 - iter / iterations
      for (let a = 0; a < count; a++) {
        const na = nodes[a]
        for (let b = a + 1; b < count; b++) {
          const nb = nodes[b]
          let dx = na.x - nb.x
          let dy = na.y - nb.y
          let d2 = dx * dx + dy * dy
          if (d2 < 0.01) {
            dx = 0.05
            dy = 0.05
            d2 = 0.005
          }
          if (d2 > 120000) continue
          const d = Math.sqrt(d2)
          const force = (1300 * alpha) / d2
          const fx = (dx / d) * force
          const fy = (dy / d) * force
          na.vx += fx
          na.vy += fy
          nb.vx -= fx
          nb.vy -= fy
        }
      }
      for (const edge of edges) {
        const dx = edge.target.x - edge.source.x
        const dy = edge.target.y - edge.source.y
        const d = Math.sqrt(dx * dx + dy * dy) || 0.01
        const force = (d - 95) * 0.035 * alpha
        const fx = (dx / d) * force
        const fy = (dy / d) * force
        edge.source.vx += fx
        edge.source.vy += fy
        edge.target.vx -= fx
        edge.target.vy -= fy
      }
      for (const node of nodes) {
        node.vx -= node.x * 0.008 * alpha
        node.vy -= node.y * 0.008 * alpha
        node.vx *= 0.82
        node.vy *= 0.82
        node.x += node.vx
        node.y += node.vy
      }
    }
  }

  function fit() {
    const width = canvas.clientWidth || wrap.clientWidth || 800
    const height = canvas.clientHeight || wrap.clientHeight || 600
    if (!nodes.length) {
      view = { k: 1, tx: width / 2, ty: height / 2 }
      return
    }
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const node of nodes) {
      minX = Math.min(minX, node.x - 18)
      maxX = Math.max(maxX, node.x + 18)
      minY = Math.min(minY, node.y - 12)
      maxY = Math.max(maxY, node.y + 12)
    }
    const pad = 42
    const bw = Math.max(1, maxX - minX)
    const bh = Math.max(1, maxY - minY)
    const k = Math.min(2.2, Math.max(0.12, Math.min((width - pad * 2) / bw, (height - pad * 2) / bh)))
    view = { k, tx: width / 2 - ((minX + maxX) / 2) * k, ty: height / 2 - ((minY + maxY) / 2) * k }
  }

  function scheduleDraw() {
    if (pendingFrame || destroyed) return
    pendingFrame = true
    requestAnimationFrame(() => {
      pendingFrame = false
      if (!destroyed) draw()
    })
  }

  function draw() {
    const width = canvas.clientWidth
    const height = canvas.clientHeight
    if (!width || !height) return
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    const targetW = Math.round(width * dpr)
    const targetH = Math.round(height * dpr)
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW
      canvas.height = targetH
    }
    ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx2d.clearRect(0, 0, width, height)

    const activeNeighbors = new Set()
    if (activeId) {
      const activeNode = byId.get(activeId)
      if (activeNode) {
        for (const id of activeNode.links || []) activeNeighbors.add(id)
        for (const id of activeNode.backlinks || []) activeNeighbors.add(id)
      }
    }

    // edges
    ctx2d.lineWidth = Math.max(1, Math.min(2, view.k * 1.1))
    for (const edge of edges) {
      const s = edge.source
      const t = edge.target
      const sx = s.x * view.k + view.tx
      const sy = s.y * view.k + view.ty
      const tx = t.x * view.k + view.tx
      const ty = t.y * view.k + view.ty
      const highlighted = (hovered && (s === hovered || t === hovered)) || (activeId && (s.id === activeId || t.id === activeId))
      ctx2d.strokeStyle = highlighted ? colors.palette[(typeIndex.get((s.id === activeId ? t : s).type) ?? 0) % colors.palette.length] : colors.edge
      ctx2d.globalAlpha = highlighted ? 0.85 : 0.55
      ctx2d.beginPath()
      ctx2d.moveTo(sx, sy)
      ctx2d.lineTo(tx, ty)
      ctx2d.stroke()
    }
    ctx2d.globalAlpha = 1

    // nodes
    for (const node of nodes) {
      const sx = node.x * view.k + view.tx
      const sy = node.y * view.k + view.ty
      if (sx < -60 || sy < -60 || sx > width + 60 || sy > height + 60) {
        node.sx = undefined
        continue
      }
      const r = Math.max(3.4, node.radius * Math.max(0.72, Math.min(1.5, view.k)))
      node.sx = sx
      node.sy = sy
      node.sr = r
      const color = colors.palette[(typeIndex.get(node.type) ?? 0) % colors.palette.length]
      ctx2d.beginPath()
      ctx2d.arc(sx, sy, r, 0, Math.PI * 2)
      ctx2d.fillStyle = color
      ctx2d.fill()
      const special = node.id === activeId || node === hovered || matches.has(node.id)
      if (node.id === activeId) {
        ctx2d.beginPath()
        ctx2d.arc(sx, sy, r + 3.5, 0, Math.PI * 2)
        ctx2d.strokeStyle = colors.active
        ctx2d.lineWidth = 2
        ctx2d.globalAlpha = 0.35
        ctx2d.stroke()
        ctx2d.globalAlpha = 1
      }
      if (node === hovered || matches.has(node.id)) {
        ctx2d.beginPath()
        ctx2d.arc(sx, sy, r + 2, 0, Math.PI * 2)
        ctx2d.strokeStyle = colors.active
        ctx2d.lineWidth = 2
        ctx2d.stroke()
      }
      if (special) node._special = true
      else node._special = false
    }

    // labels
    const showAll = nodes.length <= 90 || view.k > 1.1
    ctx2d.font = '500 11.5px "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif'
    ctx2d.textBaseline = 'middle'
    for (const node of nodes) {
      if (node.sx === undefined) continue
      const isSpecial = node._special
      if (!showAll && !isSpecial && node.degree < 2) continue
      const label = node.title.length > 20 ? `${node.title.slice(0, 19)}…` : node.title
      const lx = node.sx + node.sr + 5
      const ly = node.sy
      if (lx > width - 10) continue
      ctx2d.lineWidth = 3.5
      ctx2d.strokeStyle = colors.halo
      ctx2d.lineJoin = 'round'
      ctx2d.strokeText(label, lx, ly)
      ctx2d.fillStyle = isSpecial ? colors.active : colors.label
      ctx2d.fillText(label, lx, ly)
    }

    // empty note
    if (!nodes.length) {
      ctx2d.fillStyle = colors.label
      ctx2d.font = '13px "Segoe UI", "Microsoft YaHei", sans-serif'
      ctx2d.textAlign = 'center'
      ctx2d.fillText('这个 Wiki 还没有任何页面', width / 2, height / 2)
      ctx2d.textAlign = 'start'
    }
  }

  function hitTest(mx, my) {
    let best = null
    let bestDistance = Infinity
    for (const node of nodes) {
      if (node.sx === undefined) continue
      const distance = Math.hypot(mx - node.sx, my - node.sy)
      const limit = Math.max(node.sr + 5, 13)
      if (distance <= limit && distance < bestDistance) {
        best = node
        bestDistance = distance
      }
    }
    return best
  }

  function localPoint(event) {
    const rect = canvas.getBoundingClientRect()
    return { mx: event.clientX - rect.left, my: event.clientY - rect.top, rect }
  }

  function showTip(node, mx, my) {
    if (!node) {
      tip.classList.add('hidden')
      return
    }
    tip.innerHTML = ''
    tip.append(el('div', { class: 'tip-title', text: node.title }))
    if (node.description) tip.append(el('div', { class: 'tip-desc', text: node.description }))
    tip.append(el('div', { class: 'tip-type', text: `${node.type}${node.degree ? ` · ${node.degree} 条关联` : ''}` }))
    tip.classList.remove('hidden')
    const w = wrap.clientWidth
    const h = wrap.clientHeight
    const tipW = tip.offsetWidth || 220
    const tipH = tip.offsetHeight || 60
    tip.style.left = `${Math.max(8, Math.min(w - tipW - 8, mx + 14))}px`
    tip.style.top = `${Math.max(8, Math.min(h - tipH - 8, my + 14))}px`
  }

  function onMouseDown(event) {
    if (event.button !== 0) return
    const { mx, my } = localPoint(event)
    const hit = hitTest(mx, my)
    if (hit) {
      drag = {
        node: hit,
        startX: mx,
        startY: my,
        moved: 0,
        offsetX: hit.x - (mx - view.tx) / view.k,
        offsetY: hit.y - (my - view.ty) / view.k,
      }
    } else {
      drag = { pan: true, startX: mx, startY: my, tx: view.tx, ty: view.ty, moved: 0 }
    }
    canvas.classList.add('dragging')
    event.preventDefault()
  }

  function onWindowMouseMove(event) {
    if (!drag) return
    const { mx, my } = localPoint(event)
    const dx = mx - drag.startX
    const dy = my - drag.startY
    drag.moved = Math.max(drag.moved, Math.hypot(dx, dy))
    if (drag.node) {
      drag.node.x = (mx - view.tx) / view.k + drag.offsetX
      drag.node.y = (my - view.ty) / view.k + drag.offsetY
    } else if (drag.pan) {
      view.tx = drag.tx + dx
      view.ty = drag.ty + dy
    }
    showTip(null, 0, 0)
    if (hovered) {
      hovered = null
      canvas.style.cursor = ''
    }
    scheduleDraw()
  }

  function onWindowMouseUp() {
    if (!drag) return
    const finished = drag
    drag = null
    canvas.classList.remove('dragging')
    if (finished.node && finished.moved < 5 && typeof options.onOpenPage === 'function') {
      options.onOpenPage(finished.node.id)
    }
  }

  function onHoverMove(event) {
    if (drag) return
    const { mx, my } = localPoint(event)
    const hit = hitTest(mx, my)
    if (hit !== hovered) {
      hovered = hit
      canvas.style.cursor = hit ? 'pointer' : ''
      scheduleDraw()
    }
    if (hit) showTip(hit, mx, my)
    else showTip(null, 0, 0)
  }

  function onMouseLeave() {
    if (drag) return
    hovered = null
    showTip(null, 0, 0)
    canvas.style.cursor = ''
    scheduleDraw()
  }

  function onWheel(event) {
    event.preventDefault()
    const { mx, my } = localPoint(event)
    const factor = Math.exp(-event.deltaY * 0.0012)
    const nextK = Math.max(0.15, Math.min(4, view.k * factor))
    const wx = (mx - view.tx) / view.k
    const wy = (my - view.ty) / view.k
    view = { k: nextK, tx: mx - wx * nextK, ty: my - wy * nextK }
    showTip(null, 0, 0)
    scheduleDraw()
  }

  canvas.addEventListener('mousedown', onMouseDown)
  canvas.addEventListener('mousemove', onHoverMove)
  canvas.addEventListener('mouseleave', onMouseLeave)
  canvas.addEventListener('wheel', onWheel, { passive: false })
  window.addEventListener('mousemove', onWindowMouseMove)
  window.addEventListener('mouseup', onWindowMouseUp)

  let resizeObserver = null
  if (typeof ResizeObserver === 'function') {
    resizeObserver = new ResizeObserver(() => {
      const width = canvas.clientWidth
      const height = canvas.clientHeight
      if (!width || !height) return
      if (!sized) {
        sized = true
        fit()
      }
      scheduleDraw()
    })
    resizeObserver.observe(wrap)
  }
  requestAnimationFrame(() => {
    if (destroyed) return
    if (!sized && canvas.clientWidth) {
      sized = true
      fit()
    }
    scheduleDraw()
  })

  return {
    refit() {
      fit()
      scheduleDraw()
    },
    setActive(id) {
      activeId = id || ''
      scheduleDraw()
    },
    setMatches(ids) {
      matches = new Set(ids || [])
      scheduleDraw()
    },
    refreshColors() {
      colors = readGraphColors()
      scheduleDraw()
    },
    destroy() {
      destroyed = true
      canvas.removeEventListener('mousedown', onMouseDown)
      canvas.removeEventListener('mousemove', onHoverMove)
      canvas.removeEventListener('mouseleave', onMouseLeave)
      canvas.removeEventListener('wheel', onWheel)
      window.removeEventListener('mousemove', onWindowMouseMove)
      window.removeEventListener('mouseup', onWindowMouseUp)
      if (resizeObserver) resizeObserver.disconnect()
      canvas.remove()
      tip.remove()
    },
  }
}

// ------------------------------------------------------------------ data

function currentWiki() {
  return state.wikis.find((wiki) => wiki.id === state.wikiId) || null
}

async function loadWikis() {
  try {
    const data = await api('api/wikis')
    state.wikis = Array.isArray(data.wikis) ? data.wikis : []
    state.version = data.version || ''
    state.loading.wikis = false
    state.error = ''
  } catch (error) {
    state.loading.wikis = false
    state.error = error.message
    toast(`无法连接 OpenWiki WebGUI 服务：${error.message}`, 'error', true)
  }
}

// Generation token guarding the graph/page caches: cache fills from requests
// that started before an invalidation must never land in the fresh cache.
let cacheGeneration = 0

function ensureGraph(wikiId, force = false) {
  if (!force && graphCache.has(wikiId)) return Promise.resolve(graphCache.get(wikiId))
  if (!force && inflightGraphs.has(wikiId)) return inflightGraphs.get(wikiId)
  const generation = cacheGeneration
  const promise = api(`api/wikis/${encodeURIComponent(wikiId)}/graph`)
    .then((data) => {
      if (generation === cacheGeneration) graphCache.set(wikiId, data.graph)
      return data.graph
    })
    .finally(() => {
      inflightGraphs.delete(wikiId)
    })
  inflightGraphs.set(wikiId, promise)
  return promise
}

function ensurePage(wikiId, pageId, force = false) {
  const key = `${wikiId}::${pageId}`
  if (!force && pageCache.has(key)) return Promise.resolve(pageCache.get(key))
  if (!force && inflightPages.has(key)) return inflightPages.get(key)
  const generation = cacheGeneration
  const promise = api(`api/wikis/${encodeURIComponent(wikiId)}/page?id=${encodeURIComponent(pageId)}`)
    .then((data) => {
      if (generation === cacheGeneration) pageCache.set(key, data.page)
      return data.page
    })
    .finally(() => {
      inflightPages.delete(key)
    })
  inflightPages.set(key, promise)
  return promise
}

function invalidateWikiCache(wikiId) {
  cacheGeneration += 1
  graphCache.delete(wikiId)
  inflightGraphs.delete(wikiId)
  for (const key of [...pageCache.keys()]) {
    if (key.startsWith(`${wikiId}::`)) pageCache.delete(key)
  }
  for (const key of [...inflightPages.keys()]) {
    if (key.startsWith(`${wikiId}::`)) inflightPages.delete(key)
  }
}

function clearAllCaches() {
  cacheGeneration += 1
  graphCache.clear()
  pageCache.clear()
  inflightGraphs.clear()
  inflightPages.clear()
}

// ------------------------------------------------------------------ routing

function parseHash() {
  const raw = location.hash.replace(/^#\/?/, '')
  const parts = raw.split('/').filter(Boolean).map((part) => {
    try {
      return decodeURIComponent(part)
    } catch {
      return part
    }
  })
  if (parts[0] === 'w' && parts[1]) {
    if (parts[2] === 'g') return { wikiId: parts[1], view: 'graph', pageId: '' }
    if (parts[2] === 'p' && parts.length > 3) return { wikiId: parts[1], view: 'pages', pageId: parts.slice(3).join('/') }
    return { wikiId: parts[1], view: 'pages', pageId: '' }
  }
  return { wikiId: '', view: 'pages', pageId: '' }
}

function hashFor(wikiId, view, pageId) {
  if (!wikiId) return '#/'
  if (view === 'graph') return `#/w/${encodeURIComponent(wikiId)}/g`
  if (pageId) return `#/w/${encodeURIComponent(wikiId)}/p/${String(pageId).split('/').map(encodeURIComponent).join('/')}`
  return `#/w/${encodeURIComponent(wikiId)}`
}

function replaceHashIfNeeded(hash) {
  if (location.hash !== hash) history.replaceState(null, '', hash)
}

function navigate(target) {
  const next = hashFor(target.wikiId, target.view, target.pageId)
  if (location.hash === next) void applyRoute()
  else location.hash = next
}

function openPage(pageId) {
  if (!pageId || !state.wikiId) return
  closeSearchPanel()
  if (appEl && window.innerWidth <= 860) {
    const shell = appEl.querySelector('.app')
    if (shell) shell.classList.add('side-collapsed')
  }
  navigate({ wikiId: state.wikiId, view: 'pages', pageId })
}

function switchView(view) {
  if (!state.wikiId) return
  const pageId = view === 'pages' ? state.pageId || state.lastPageId || '' : ''
  navigate({ wikiId: state.wikiId, view, pageId })
}

async function applyRoute() {
  const seq = ++routeSeq
  const route = parseHash()
  if (state.loading.wikis && !state.wikis.length) await loadWikis()
  if (seq !== routeSeq) return

  let wiki = state.wikis.find((item) => item.id === route.wikiId) || null
  if (!wiki) wiki = state.wikis.find((item) => item.exists) || state.wikis[0] || null
  if (!wiki) {
    state.wikiId = ''
    state.pageId = ''
    state.view = 'pages'
    state.graph = null
    state.page = null
    state.error = ''
    replaceHashIfNeeded('#/')
    renderAll()
    return
  }

  const view = route.wikiId ? route.view : 'pages'
  const previousWikiId = state.wikiId
  state.wikiId = wiki.id
  state.view = view
  state.pageId = route.pageId || ''
  if (previousWikiId && previousWikiId !== wiki.id) resetSearchState()
  state.error = ''
  state.graph = graphCache.get(wiki.id) || null
  state.page = null

  if (!wiki.exists) {
    state.pageId = ''
    state.graph = null
    replaceHashIfNeeded(hashFor(wiki.id, view, ''))
    renderAll()
    return
  }

  if (!state.graph) {
    renderAll()
    try {
      const graph = await ensureGraph(wiki.id)
      if (seq !== routeSeq) return
      state.graph = graph
      const freshWiki = state.wikis.find((item) => item.id === wiki.id)
      if (freshWiki) {
        freshWiki.pageCount = graph.nodes.length
        freshWiki.types = graph.types
      }
    } catch (error) {
      if (seq !== routeSeq) return
      state.error = error.message
      renderAll()
      return
    }
  }

  if (view === 'graph') {
    state.pageId = ''
    state.page = null
    replaceHashIfNeeded(hashFor(wiki.id, 'graph', ''))
    renderAll()
    return
  }

  let pageId = state.pageId
  if (!pageId) {
    const nodes = state.graph ? state.graph.nodes : []
    pageId = nodes.some((node) => node.id === 'index') ? 'index' : nodes[0] ? nodes[0].id : ''
  }
  state.pageId = pageId
  if (pageId) state.lastPageId = pageId
  replaceHashIfNeeded(hashFor(wiki.id, 'pages', pageId))
  if (!pageId) {
    state.page = null
    renderAll()
    return
  }

  const cached = pageCache.get(`${wiki.id}::${pageId}`)
  if (cached) {
    state.page = cached
    renderAll()
    return
  }
  state.page = null
  renderAll()
  try {
    const page = await ensurePage(wiki.id, pageId)
    if (seq !== routeSeq) return
    state.page = page
    renderAll()
  } catch (error) {
    if (seq !== routeSeq) return
    state.error = error.message
    renderAll()
  }
}

// ------------------------------------------------------------------ rendering

function toast(message, kind = 'info', sticky = false) {
  if (!toastHost) return
  const node = el('div', { class: `toast${kind === 'error' ? ' error' : ''}`, text: message })
  toastHost.append(node)
  if (!sticky) setTimeout(() => node.remove(), 2800)
  else node.title = '点击关闭'
  node.addEventListener('click', () => node.remove())
}

function renderWikiSelect() {
  if (!wikiSelect) return
  wikiSelect.innerHTML = ''
  if (!state.wikis.length) {
    wikiSelect.append(el('option', { value: '', text: '暂无项目' }))
    wikiSelect.disabled = true
    return
  }
  wikiSelect.disabled = false
  for (const wiki of state.wikis) {
    const running = activeJobFor(wiki.id)
    const paused = pausedJobFor(wiki.id)
    let suffix
    if (running) suffix = `${kindLabel(running.kind)}中 ${formatPercent(running.percent)}%`
    else if (paused) suffix = `已暂停 ${formatPercent(paused.percent)}%`
    else if (wiki.reason === 'missing-root') suffix = '路径不存在'
    else if (!wiki.initialized) suffix = '未初始化'
    else suffix = `${wiki.pageCount || 0} 页 · ${wiki.needsUpdate ? '待更新' : '已是最新'}`
    const src = wiki.source === 'dsh' ? ' · DSH' : ''
    wikiSelect.append(el('option', {
      value: wiki.id,
      class: wiki.reason === 'missing-root' ? 'opt-missing' : '',
      text: `${wiki.title || wiki.name}${src} · ${suffix}`,
    }))
  }
  if (state.wikiId) wikiSelect.value = state.wikiId
}

function renderSide() {
  if (!sideList) return
  tabPages.classList.toggle('active', state.view === 'pages')
  tabGraph.classList.toggle('active', state.view === 'graph')
  filterWrap.classList.toggle('hidden', state.view !== 'pages')
  sideList.innerHTML = ''
  const wiki = currentWiki()
  if (!wiki) {
    sideList.append(el('div', { class: 'side-empty', text: '添加项目目录后，这里会列出 Wiki 页面与关系图谱。' }))
    return
  }
  if (!wiki.exists) {
    sideList.append(el('div', { class: 'side-empty', text: '该项目还没有 OpenWiki，右侧卡片里有生成步骤。' }))
    return
  }
  const graph = state.graph
  if (state.view === 'graph') {
    if (!graph) {
      sideList.append(el('div', { class: 'side-empty', text: '图谱加载中…' }))
      return
    }
    const counts = new Map()
    for (const node of graph.nodes) counts.set(node.type, (counts.get(node.type) || 0) + 1)
    sideList.append(
      el('div', { class: 'side-section-title' }, el('span', { text: '节点类型' }), el('span', { class: 'count', text: `${graph.nodes.length} 页 · ${graph.edges.length} 条链接` })),
    )
    const legend = el('div', { class: 'legend-list' })
    for (const [type, count] of [...counts.entries()].sort((a, b) => b[1] - a[1])) {
      legend.append(
        el('span', { class: 'legend-chip' }, el('i', { style: { background: typeColorFor(type) } }), el('span', { text: type }), el('span', { style: { color: 'var(--text-3)' }, text: String(count) })),
      )
    }
    sideList.append(legend)
    sideList.append(el('div', { class: 'graph-hint-card', text: '拖动节点调整位置，滚轮缩放，拖动空白处平移；点击节点打开对应页面。' }))
    return
  }
  if (!graph) {
    sideList.append(el('div', { class: 'side-empty', text: '加载页面列表…' }))
    return
  }
  const filter = state.filter.trim().toLowerCase()
  const nodes = graph.nodes.filter(
    (node) =>
      !filter ||
      node.title.toLowerCase().includes(filter) ||
      node.type.toLowerCase().includes(filter) ||
      (node.tags || []).some((tag) => tag.toLowerCase().includes(filter)) ||
      node.id.toLowerCase().includes(filter),
  )
  if (!nodes.length) {
    sideList.append(el('div', { class: 'side-empty', text: filter ? '没有匹配的页面' : 'Wiki 中还没有页面' }))
    return
  }
  const groups = new Map()
  for (const node of nodes) {
    const key = node.section || (node.id.includes('/') ? node.id.slice(0, node.id.lastIndexOf('/')) : '')
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(node)
  }
  const sorted = [...groups.entries()].sort((a, b) => (a[0] === '' ? -1 : b[0] === '' ? 1 : a[0].localeCompare(b[0])))
  for (const [section, items] of sorted) {
    const group = el('div', { class: 'side-group' })
    group.append(el('div', { class: 'side-section-title' }, el('span', { text: section === '' ? '概览' : section }), el('span', { class: 'count', text: String(items.length) })))
    items.sort((a, b) => {
      const aIndex = a.id === 'index' || a.id.endsWith('/index')
      const bIndex = b.id === 'index' || b.id.endsWith('/index')
      if (aIndex !== bIndex) return aIndex ? -1 : 1
      return a.title.localeCompare(b.title, 'zh-CN')
    })
    for (const node of items) {
      const active = state.view === 'pages' && node.id === state.pageId
      group.append(
        el(
          'button',
          {
            class: `side-item${active ? ' active' : ''}`,
            type: 'button',
            title: node.title,
            onClick: () => openPage(node.id),
          },
          el('span', { class: 'dot', style: { background: typeColorFor(node.type) } }),
          el('span', { class: 'side-item-text', text: node.title }),
        ),
      )
    }
    sideList.append(group)
  }
}

function renderLoading(text) {
  return el('div', { class: 'loading' }, el('span', { class: 'spinner' }), el('span', { text }))
}

function copyCommandRow(command) {
  return el(
    'div',
    { class: 'cmd-row' },
    el('code', { text: command }),
    el('button', { class: 'btn small', type: 'button', title: '复制命令', dataset: { copy: command } }, icon('copy', 13), '复制'),
  )
}

function createAddRootForm(options = {}) {
  const input = el('input', {
    type: 'text',
    placeholder: options.placeholder || '项目目录，例如 E:\\MyProject 或 /home/me/project',
    spellcheck: 'false',
    autocomplete: 'off',
    'aria-label': '项目目录路径',
  })
  const submit = el('button', { class: 'btn primary', type: 'submit' }, icon('plus', 14), options.buttonLabel || '添加目录')
  const form = el('form', { class: 'modal-form', onSubmit: (event) => {
    event.preventDefault()
    const value = input.value.trim()
    if (!value) {
      toast('请输入项目目录路径', 'error')
      return
    }
    submit.disabled = true
    api('api/roots', { method: 'POST', body: { path: value } })
      .then(async (data) => {
        input.value = ''
        state.wikis = Array.isArray(data.wikis) ? data.wikis : state.wikis
        toast(data.added ? `已添加：${data.path}` : '该目录已在列表中')
        if (state.modalOpen) await loadRootsForModal()
        await applyRoute()
      })
      .catch((error) => toast(error.message, 'error'))
      .finally(() => {
        submit.disabled = false
      })
  } }, input, submit)
  return form
}

function renderWelcome() {
  const wrap = el('div', { class: 'state-wrap' })
  const card = el('div', { class: 'state-card' })
  card.append(el('span', { class: 'state-icon' }, icon('compass', 24)))
  card.append(el('h2', { text: 'OpenWiki 工作台' }))
  card.append(
    el('p', {
      text:
        '在浏览器里阅读、检索和浏览由 OpenWiki 生成的代码库 Wiki 图谱。它既可以作为独立服务启动（openwiki-webgui serve），也可以作为 DeepSeek Harness 插件随 DSH 一起启动——两种方式打开的是同一个网页工作台。',
    }),
  )
  if (state.error) {
    card.append(el('p', { style: { color: 'var(--danger)' }, text: `服务连接失败：${state.error}` }))
  }
  if (state.wikis.length) {
    const list = el('div', { class: 'root-status-list' })
    for (const wiki of state.wikis) {
      list.append(
        el(
          'div',
          { class: 'root-status' },
          el('span', { class: `badge ${wiki.exists ? 'ok' : 'warn'}`, text: wiki.exists ? `${wiki.pageCount || 0} 页` : '未生成' }),
          el('div', { class: 'grow' }, el('div', { class: 'name', text: wiki.name }), el('div', { class: 'path', text: wiki.root })),
        ),
      )
    }
    card.append(list)
  } else {
    card.append(el('ol', { class: 'state-steps' },
      el('li', { text: '在要生成文档的项目里运行 OpenWiki（首次会引导配置模型与密钥）：' }),
    ))
    const cmds = el('div', { class: 'cmd-list' },
      copyCommandRow('cd <你的项目目录>'),
      copyCommandRow('openwiki --init'),
    )
    card.append(cmds)
    card.append(el('p', { text: '生成完成后，把该项目目录添加到这里即可浏览。也可以继续用 openwiki --update 增量更新，页面会自动刷新。' }))
  }
  card.append(createAddRootForm({ buttonLabel: '添加项目目录' }))
  card.append(el('div', { class: 'state-actions' },
    el('button', { class: 'btn', type: 'button', onClick: () => openRootsModal() }, icon('folder', 14), '管理目录'),
    el('button', { class: 'btn', type: 'button', onClick: () => refreshAll() }, icon('refresh', 14), '重新扫描'),
  ))
  wrap.append(card)
  return wrap
}

function renderWikiMissing(wiki) {
  const wrap = el('div', { class: 'state-wrap' })
  const card = el('div', { class: 'state-card narrow' })
  card.append(el('span', { class: 'state-icon' }, icon('book', 24)))
  const missingRoot = wiki.reason === 'missing-root'
  const running = activeJobFor(wiki.id)
  card.append(el('h2', { text: missingRoot ? '项目目录不存在' : running ? `${kindLabel(running.kind)}进行中…` : '该项目还没有 OpenWiki' }))
  if (missingRoot) {
    card.append(el('p', { text: '这个项目目录当前无法访问（可能已被移动、重命名或删除）。可以把它从列表中移除，或者重新添加正确路径。' }))
  } else if (running) {
    const progress = running.progress || {}
    card.append(el('p', { text: progress.message || 'OpenWiki 正在初始化知识库，生成完成后页面会自动刷新。' }))
    card.append(el('div', { class: `progress-track${progress.pageCount ? '' : ' indeterminate'}` },
      el('div', { class: 'progress-fill', style: { width: `${Math.max(running.percent, 4)}%` } })))
    card.append(el('div', { class: 'job-progress-row' },
      el('span', { class: 'job-percent', text: `${formatPercent(running.percent)}%` }),
      el('span', { class: 'job-stage-text', text: progress.pageCount ? `页面 ${progress.completedCount ?? Math.max(0, (progress.pageIndex || 1) - 1)} / ${progress.pageCount}` : stageText(running) })))
  } else {
    card.append(el('p', { text: '点击下方「初始化 OpenWiki」，会在本机运行 openwiki --init 生成 openwiki/ 知识库，进度与日志会实时显示在此页面。' }))
  }
  if (!missingRoot) card.append(el('code', { class: 'path-code', text: wiki.root }))
  if (missingRoot) {
    card.append(el('div', { class: 'state-actions' },
      el('button', { class: 'btn primary', type: 'button', onClick: () => refreshAll() }, icon('refresh', 14), '重新扫描'),
      el('button', { class: 'btn', type: 'button', onClick: () => openRootsModal() }, icon('folder', 14), '项目目录'),
      el('button', { class: 'btn danger', type: 'button', onClick: () => removeRoot(wiki.root, wiki.source) }, icon('trash', 14), wiki.source === 'dsh' ? '忽略该目录' : '移除该目录')))
  } else if (running) {
    card.append(el('div', { class: 'state-actions' },
      el('button', { class: 'btn primary', type: 'button', onClick: () => openJobPanel() }, icon('activity', 14), '查看进度'),
      el('button', { class: 'btn', type: 'button', onClick: () => cancelJob(running.id) }, icon('stop', 13), '取消任务')))
  } else {
    const blocker = jobBlocker(wiki, 'init')
    if (blocker) card.append(el('div', { class: 'state-hint' }, icon('alert', 13), el('span', { text: `无法自动初始化：${blocker}` })))
    card.append(el('div', { class: 'state-actions' },
      el('button', { class: 'btn primary', type: 'button', disabled: blocker ? true : null, title: blocker || '运行 openwiki --init', onClick: () => startJob(wiki, 'init') }, icon('play', 14), '初始化 OpenWiki'),
      el('button', { class: 'btn', type: 'button', onClick: () => refreshAll() }, icon('refresh', 14), '重新扫描'),
      el('button', { class: 'btn', type: 'button', onClick: () => openRootsModal() }, icon('folder', 14), '项目目录')))
    const manual = el('details', { class: 'manual-cmds' },
      el('summary', null, '或手动在终端执行'),
      el('div', { class: 'cmd-list' },
        copyCommandRow(`cd "${wiki.root}"`),
        copyCommandRow('openwiki --init'),
        copyCommandRow('openwiki --update')),
      el('p', { style: { fontSize: '12.5px', color: 'var(--text-3)', margin: '8px 0 0' }, text: 'openwiki --init 用于首次生成；已生成过文档时用 openwiki --update 增量更新。生成期间保持本页打开，文件写入后会自动刷新。' }))
    card.append(manual)
  }
  wrap.append(card)
  return wrap
}

function extractVerified(meta) {
  if (!meta || !meta.verified) return ''
  const first = Array.isArray(meta.verified) ? meta.verified[0] : meta.verified
  if (typeof first === 'string') return first
  if (first && typeof first === 'object') {
    const by = first.by || ''
    const at = first.at ? String(first.at).slice(0, 10) : ''
    return [by, at].filter(Boolean).join(' · ')
  }
  return ''
}

function renderArticle(page) {
  const ctx = { wikiId: state.wikiId, pageId: page.id, title: page.title, codeBlocks: [], headingIds: new Map() }
  const html = renderMarkdown(page.body || '', ctx)
  state.lastCodeBlocks = ctx.codeBlocks

  const wrap = el('div', { class: 'article-wrap' })
  const wiki = currentWiki()
  const crumbs = el('div', { class: 'crumbs' })
  crumbs.append(el('button', { type: 'button', onClick: () => openPage(articleDefaultPageId()) }, wiki ? wiki.name : 'Wiki'))
  const segments = page.id.split('/')
  for (let i = 0; i < segments.length; i++) {
    crumbs.append(el('span', { class: 'sep', text: '/' }))
    if (i === segments.length - 1) {
      crumbs.append(el('span', { text: page.title }))
    } else {
      const partial = segments.slice(0, i + 1).join('/')
      crumbs.append(
        el('button', {
          type: 'button',
          onClick: () => {
            const nodes = state.graph ? state.graph.nodes : []
            const target = nodes.find((node) => node.id === `${partial}/index`) || nodes.find((node) => node.id === partial)
            if (target) openPage(target.id)
          },
        }, segments[i]),
      )
    }
  }
  wrap.append(crumbs)

  const article = el('article', { class: 'article' })
  article.append(el('h1', { class: 'page-title', text: page.title }))
  if (page.description) article.append(el('p', { class: 'page-desc', text: page.description }))

  const meta = el('div', { class: 'page-meta' })
  meta.append(el('span', { class: 'badge type', text: page.type }))
  for (const tag of page.tags || []) meta.append(el('span', { class: 'badge tag', text: `# ${tag}` }))
  const verified = extractVerified(page.meta)
  if (verified) meta.append(el('span', { class: 'badge ok', title: '经 OpenWiki 校验' }, icon('check', 11), verified))
  const sources = page.meta && Array.isArray(page.meta.sources) ? page.meta.sources.length : 0
  if (sources) meta.append(el('span', { class: 'badge muted', text: `来源 ${sources}` }))
  const generated = page.meta && page.meta.generated
  if (generated && typeof generated === 'object' && generated.by) {
    meta.append(el('span', { class: 'meta-note', text: `由 ${generated.by} 生成` }))
  }
  article.append(meta)

  const markdown = el('div', { class: 'markdown' })
  markdown.innerHTML = html
  article.append(markdown)

  const footer = buildLinkFooter(page)
  if (footer) article.append(footer)
  wrap.append(article)
  return wrap
}

function titleOfPage(id) {
  const nodes = state.graph ? state.graph.nodes : []
  const node = nodes.find((item) => item.id === id)
  return node ? node : null
}

function buildLinkFooter(page) {
  const node = titleOfPage(page.id)
  if (!node) return null
  const outgoing = (node.links || []).filter((id) => titleOfPage(id))
  const backlinks = (node.backlinks || []).filter((id) => titleOfPage(id))
  if (!outgoing.length && !backlinks.length) return null
  const box = el('div', { class: 'page-links' })
  const addGroup = (title, ids) => {
    if (!ids.length) return
    const group = el('div', { class: 'link-group' })
    group.append(el('h3', { text: `${title}（${ids.length}）` }))
    const chips = el('div', { class: 'link-chips' })
    for (const id of ids) {
      const target = titleOfPage(id)
      if (!target) continue
      chips.append(
        el('button', { class: 'link-chip', type: 'button', title: target.title, onClick: () => openPage(id) },
          el('span', { class: 'dot', style: { background: typeColorFor(target.type) } }),
          el('span', { text: target.title }),
        ),
      )
    }
    group.append(chips)
    box.append(group)
  }
  addGroup('链接到', outgoing)
  addGroup('被引用', backlinks)
  return box
}

function articleDefaultPageId() {
  const nodes = state.graph ? state.graph.nodes : []
  return nodes.some((node) => node.id === 'index') ? 'index' : nodes[0] ? nodes[0].id : ''
}

// ------------------------------------------------------------------ jobs / progress

function kindLabel(kind) {
  return kind === 'ingest' ? '摄取' : kind === 'update' ? '增量更新' : '初始化'
}

function statusLabel(status) {
  switch (status) {
    case 'running':
      return '运行中'
    case 'succeeded':
      return '已完成'
    case 'failed':
      return '失败'
    case 'cancelled':
      return '已取消'
    case 'paused':
      return '已暂停'
    case 'interrupted':
      return '已中断'
    default:
      return String(status || '')
  }
}

function statusBadgeClass(status) {
  switch (status) {
    case 'succeeded':
      return 'ok'
    case 'failed':
      return 'danger'
    case 'running':
    case 'paused':
    case 'interrupted':
      return 'warn'
    default:
      return 'muted'
  }
}

function jobSteps(kind) {
  return kind === 'update' ? ['准备', '检查变更', '更新页面', '重建链接', '完成'] : ['准备', '规划页面', '生成页面', '写入索引', '完成']
}

function stepIndexOf(job) {
  if (job.status === 'succeeded') return 4
  switch (job.phase) {
    case 'preparing':
      return 0
    case 'planning':
      return 1
    case 'generating':
      return 2
    case 'finalizing':
      return 3
    case 'done':
      return 4
    default:
      return 0
  }
}

function formatPercent(value) {
  const num = Number(value)
  if (!Number.isFinite(num)) return '0.00'
  return Math.max(0, Math.min(100, num)).toFixed(2)
}

function stageText(job) {
  if (job.status === 'succeeded') return '已完成'
  if (job.status === 'cancelled') return '已取消'
  if (job.status === 'paused') return '已暂停'
  if (job.status === 'failed') return '失败'
  if (job.status === 'interrupted') return '已中断'
  switch (job.phase) {
    case 'preparing':
      return '准备环境'
    case 'planning':
      return job.progress && job.progress.resumed ? '继续上次规划' : '规划页面'
    case 'generating':
      return '生成页面'
    case 'finalizing':
      return '收尾写入'
    case 'done':
      return '已完成'
    default:
      return '处理中'
  }
}

function pad2(value) {
  return String(value).padStart(2, '0')
}

function formatDateTime(value) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return String(value || '')
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

function formatDuration(ms) {
  const total = Math.max(0, Math.round(Number(ms) / 1000) || 0)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  if (hours > 0) return `${hours} 小时 ${minutes} 分`
  if (minutes > 0) return `${minutes} 分 ${pad2(seconds)} 秒`
  return `${seconds} 秒`
}

function formatRelativeTime(value) {
  const time = new Date(value).getTime()
  if (!Number.isFinite(time)) return ''
  const diff = Date.now() - time
  if (diff < 60000) return '刚刚'
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`
  if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`
  return formatDateTime(value)
}

function activeJobFor(wikiId) {
  return state.jobs.find((job) => job.status === 'running' && job.wikiId === wikiId) || null
}

function latestProjectJobFor(wikiId) {
  return state.jobs.find((job) => job && (job.kind === 'init' || job.kind === 'update') && job.wikiId === wikiId) || null
}

// A paused task only drives the project UI while it is still the newest task
// for that project; once a newer run starts, that run owns the project state.
function pausedJobFor(wikiId) {
  const latest = latestProjectJobFor(wikiId)
  return latest && latest.status === 'paused' ? latest : null
}

function wikiStatusInfo(wiki) {
  const running = activeJobFor(wiki.id)
  if (running) return { cls: 'warn', label: `${kindLabel(running.kind)}中` }
  const paused = pausedJobFor(wiki.id)
  if (paused) return { cls: 'warn', label: '已暂停' }
  if (wiki.reason === 'missing-root') return { cls: 'muted', label: '路径不存在' }
  if (!wiki.initialized) {
    if (wiki.status === 'interrupted') return { cls: 'warn', label: '初始化未完成' }
    return { cls: 'muted', label: '未初始化' }
  }
  if (wiki.status === 'interrupted') return { cls: 'warn', label: '上次未完成' }
  if (wiki.status === 'outdated') return { cls: 'warn', label: '有新提交待更新' }
  return { cls: 'ok', label: '已是最新' }
}

// Unified personal-brain identity: the backend marks the entry with
// `isPersonal` (by physical wiki directory), independent of how it was
// registered (source stays manual/option/dsh/personal for display/filtering).
function isPersonalWiki(wiki) {
  return Boolean(wiki && (wiki.isPersonal === true || wiki.source === 'personal'))
}

function jobBlocker(wiki, kind) {
  if (!wiki) return '未选择项目'
  if (wiki.reason === 'missing-root') return '项目路径不存在（可能已被移动、重命名或删除）'
  if (wiki.wikiTargetError) return wiki.wikiTargetError
  if (!state.cli.available) return '未找到 openwiki CLI：请先执行 npm install -g openwiki（或配置 OPENWIKI_WEBGUI_OPENWIKI）'
  if (!isPersonalWiki(wiki) && !wiki.git?.isRepo) return 'OpenWiki 需要 Git 仓库：当前项目目录不是 Git 仓库（未找到 .git）'
  if (kind === 'init' && wiki.initialized) {
    const paused = pausedJobFor(wiki.id)
    if (!paused || paused.kind !== 'init') return '该项目已有 OpenWiki，请使用增量更新'
  }
  if (kind === 'update' && !wiki.initialized) return '该项目尚未初始化 OpenWiki，请先初始化'
  const running = state.activeJob || state.jobs.find((job) => job.status === 'running')
  if (running) return `已有任务正在运行：${running.project}（${kindLabel(running.kind)}）`
  return ''
}

function shortBlockerText(wiki, kind) {
  if (wiki.reason === 'missing-root') return '路径不存在'
  if (wiki.wikiTargetError) return /独立 Git 仓库/.test(wiki.wikiTargetError) ? '目录属于独立 Git 仓库' : '仅支持浏览'
  if (!state.cli.available) return '未找到 openwiki CLI'
  if (!isPersonalWiki(wiki) && (!wiki.git || !wiki.git.isRepo)) return '非 Git 仓库'
  if (kind === 'init' && wiki.initialized) return '已有 OpenWiki'
  if (kind === 'update' && !wiki.initialized) return '尚未初始化'
  if (state.activeJob || state.jobs.find((job) => job.status === 'running')) return '已有任务运行中'
  return ''
}

function upsertJob(job) {
  if (!job || !job.id) return
  const index = state.jobs.findIndex((item) => item.id === job.id)
  if (index === -1) state.jobs.unshift(job)
  else state.jobs[index] = job
  state.jobs.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))
  if (state.jobs.length > 20) state.jobs.length = 20
  state.activeJob = state.jobs.find((item) => item.status === 'running') || null
  if (!state.selectedJobId) state.selectedJobId = state.activeJob ? state.activeJob.id : job.id
}

function onJobEvent(job) {
  if (!job || !job.id) return
  const previous = state.jobs.find((item) => item.id === job.id) || null
  const becameFinal = job.status !== 'running' && (!previous || previous.status === 'running')
  upsertJob(job)
  if (job.status === 'running') state.selectedJobId = job.id
  if (becameFinal) {
    state.activeJob = null
    if (job.status === 'succeeded') toast(`${kindLabel(job.kind)}完成：${job.project}`)
    else if (job.status === 'cancelled') toast(`已取消${kindLabel(job.kind)}：${job.project}`)
    else if (job.status === 'paused') toast(`已暂停${kindLabel(job.kind)}：${job.project}`)
    else if (job.status === 'failed') toast(`${kindLabel(job.kind)}失败：${job.error || job.project}`, 'error', true)
    window.setTimeout(() => {
      scheduleSoftReload()
      void loadJobs()
    }, 280)
  }
  renderJobUi()
}

async function loadJobs() {
  let loaded = false
  try {
    const data = await api('api/jobs')
    if (data.cli) state.cli = data.cli
    if (Array.isArray(data.jobs)) state.jobs = data.jobs
    state.activeJob = data.active || null
    if (state.activeJob) state.selectedJobId = state.activeJob.id
    loaded = true
  } catch {
    // Keep the last known job list when the service is temporarily offline.
  }
  state.jobsLoaded = true
  renderJobUi()
  return loaded
}

// Re-entry state: when returning to the workbench (first load, tab focus,
// DSH iframe restored), jump to the project of the most recently started
// running init/update job. Browsers fire these events together, so coalesce.
let resumeSyncPromise = null
let resumeSyncAt = 0
let initialRouteReady = false
let viewportCollapsed = false
const RESUME_SYNC_THROTTLE_MS = 800

async function resumeRunningProject({ initial = false } = {}) {
  let target = pickRunningProjectTarget(state.jobs, state.wikis)
  if (!target && initial) target = pickPausedProjectTarget(state.jobs, state.wikis)
  if (!target && (runningProjectJobs(state.jobs).length > 0 || (initial && pausedProjectJobs(state.jobs).length > 0))) {
    // The job may belong to a project registered from another window while
    // this page was hidden; refresh the project list before giving up.
    await loadWikis()
    target = pickRunningProjectTarget(state.jobs, state.wikis)
    if (!target && initial) target = pickPausedProjectTarget(state.jobs, state.wikis)
  }
  if (!target) return false
  if (initial) {
    // Preserve a deep link that already points at the running project.
    const route = parseHash()
    if (route.wikiId !== target.wiki.id) replaceHashIfNeeded(hashFor(target.wiki.id, 'pages', ''))
    return true
  }
  if (state.wikiId === target.wiki.id) return false
  navigate({ wikiId: target.wiki.id, view: 'pages', pageId: '' })
  return true
}

async function handleWorkbenchReentry() {
  if (!initialRouteReady) return
  if (document.visibilityState === 'hidden') return
  if (resumeSyncPromise) return resumeSyncPromise
  const now = Date.now()
  if (now - resumeSyncAt < RESUME_SYNC_THROTTLE_MS) return
  resumeSyncAt = now
  resumeSyncPromise = (async () => {
    try {
      // Fetch first: another window/DSH tab may have started or finished a
      // job while this page was hidden and its event stream was asleep.
      const refreshed = await loadJobs()
      if (refreshed) await resumeRunningProject()
    } finally {
      resumeSyncPromise = null
    }
  })()
  return resumeSyncPromise
}

// A host panel (DSH) may hide an iframe with display:none instead of
// unloading it: the workbench comes back without visibilitychange/focus, but
// its viewport goes 0 -> non-zero and fires resize. Only that collapse/restore
// transition counts as a re-entry; ordinary window resizes are ignored.
function trackViewportVisibility() {
  const visible = window.innerWidth > 0 && window.innerHeight > 0
  if (visible && viewportCollapsed) void handleWorkbenchReentry()
  viewportCollapsed = !visible
}

function renderJobUi() {
  renderProjectBar()
  renderWikiSelect()
  renderJobDrawer()
  updateJobsBadge()
  refreshIdleMainView()
}

// State cards (missing / empty wiki) also reflect the running job, so refresh
// them on job updates without touching a rendered article or graph.
function refreshIdleMainView() {
  const wiki = currentWiki()
  if (!wiki) return
  const idleView = !wiki.exists || !wiki.initialized || (state.graph && state.graph.nodes.length === 0)
  if (!idleView) return
  if (!state.jobsLoaded) return
  renderMain()
}

function updateJobsBadge() {
  if (!jobsBtn) return
  const active = state.activeJob || state.jobs.find((job) => job.status === 'running') || null
  jobsBtn.classList.toggle('has-active', Boolean(active))
  jobsBtn.title = active
    ? `任务进行中：${kindLabel(active.kind)} ${active.project} · ${stageText(active)} ${formatPercent(active.percent)}%`
    : '任务中心（初始化 / 增量更新进度）'
  const label = jobsBtn.querySelector('.jobs-btn-text')
  if (label) label.textContent = active ? `${formatPercent(active.percent)}%` : '任务'
}

async function startJob(wiki, kind, options = {}) {
  const blocker = jobBlocker(wiki, kind)
  if (blocker) {
    toast(blocker, 'error')
    return
  }
  try {
    const data = await api('api/jobs', { method: 'POST', body: { project: wiki.id, kind, options } })
    if (data.job) {
      upsertJob(data.job)
      state.selectedJobId = data.job.id
      if (data.job.status === 'running') state.activeJob = data.job
    }
    state.jobPanelOpen = true
    state.logsOpen = false
    renderJobUi()
    toast(kind === 'init' ? `已开始初始化：${wiki.name}` : `已开始增量更新：${wiki.name}`)
  } catch (error) {
    if (error && error.data && error.data.job) upsertJob(error.data.job)
    renderJobUi()
    toast(error && error.message ? error.message : '无法启动任务', 'error')
  }
}

async function cancelJob(jobId) {
  try {
    const data = await api(`api/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' })
    if (data.job) upsertJob(data.job)
    renderJobUi()
    toast('正在取消任务…')
  } catch (error) {
    toast(error && error.message ? error.message : '取消失败', 'error')
  }
}

async function pauseJob(jobId) {
  try {
    const data = await api(`api/jobs/${encodeURIComponent(jobId)}/pause`, { method: 'POST' })
    if (data.job) upsertJob(data.job)
    renderJobUi()
    toast('正在暂停任务…')
  } catch (error) {
    toast(error && error.message ? error.message : '暂停失败', 'error')
  }
}

function resumePausedJob(job) {
  if (!job) return
  const wiki = state.wikis.find((item) => item.id === job.wikiId)
  if (!wiki) {
    toast('项目已不存在，无法继续该任务', 'error')
    return
  }
  // Keep the original mode: resuming a paused --init run must use --init even
  // when partial pages already mark the project as initialized.
  startJob(wiki, job.kind)
}

function openJobPanel() {
  state.jobPanelOpen = true
  renderJobDrawer()
}

function closeJobPanel() {
  state.jobPanelOpen = false
  renderJobDrawer()
}

function toggleJobPanel() {
  state.jobPanelOpen = !state.jobPanelOpen
  renderJobDrawer()
}

function normalizePageKey(value) {
  return String(value || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
    .replace(/^openwiki\//, '')
}

function renderProjectBar() {
  if (!projectBar) return
  const wiki = currentWiki()
  if (!wiki || state.loading.wikis) {
    projectBar.classList.add('hidden')
    projectBar.innerHTML = ''
    return
  }
  projectBar.classList.remove('hidden')
  projectBar.innerHTML = ''
  if (wiki.reason === 'missing-root') {
    // Greyed-out hint: the path this project pointed at no longer exists.
    projectBar.append(
      el('div', { class: 'pb-left' },
        el('span', { class: 'badge pb-status muted' }, '路径不存在'),
        el('span', { class: 'pb-name', title: wiki.root, text: wiki.title || wiki.name }),
        el('span', { class: 'pb-meta', title: wiki.root, text: `${wiki.root} · 路径已失效，可在「项目目录」中忽略` }),
      ),
      el('div', { class: 'pb-actions' },
        el('button', { class: 'btn small', type: 'button', onClick: () => openRootsModal() }, icon('folder', 13), '项目目录'),
      ),
    )
    return
  }
  const running = activeJobFor(wiki.id)
  const paused = pausedJobFor(wiki.id)
  const info = wikiStatusInfo(wiki)

  const left = el('div', { class: 'pb-left' })
  left.append(el('span', { class: `badge pb-status ${info.cls}` }, running ? el('span', { class: 'pulse-dot' }) : null, info.label))
  left.append(el('span', { class: 'pb-name', title: wiki.root, text: wiki.title || wiki.name }))
  const meta = []
  if (wiki.initialized) meta.push(`${wiki.pageCount || 0} 页`)
  else meta.push('尚未初始化')
  if (wiki.git && wiki.git.isRepo) {
    if (wiki.git.short) meta.push(`HEAD ${wiki.git.short}`)
  } else if (isPersonalWiki(wiki)) {
    meta.push('OpenWiki 个人大脑')
  } else {
    meta.push('非 Git 仓库')
  }
  if (wiki.initialized && wiki.lastUpdate && wiki.lastUpdate.updatedAt) meta.push(`上次更新 ${formatDateTime(wiki.lastUpdate.updatedAt)}`)
  if (wiki.initialized && wiki.lastUpdate && wiki.lastUpdate.model) meta.push(wiki.lastUpdate.model)
  if (wiki.initialized && wiki.status === 'interrupted' && !running && !paused) meta.push('上次运行未完成')
  if (paused) meta.push(`${kindLabel(paused.kind)}已暂停，断点已保留`)
  if (wiki.initialized && wiki.status === 'outdated') meta.push('检测到新提交')
  if (meta.length) left.append(el('span', { class: 'pb-meta', title: meta.join(' · '), text: meta.join(' · ') }))
  projectBar.append(left)

  const right = el('div', { class: 'pb-actions' })
  if (running) {
    const progress = running.progress || {}
    const counts = progress.pageCount
      ? `${progress.completedCount ?? Math.max(0, (progress.pageIndex || 1) - 1)}/${progress.pageCount} 页 · `
      : ''
    const progressButton = el(
      'button',
      { class: 'pb-progress', type: 'button', title: '打开任务进度', onClick: () => openJobPanel() },
      el('span', { class: 'pb-progress-label', text: `${stageText(running)} · ${counts}${formatPercent(running.percent)}%` }),
      el('span', { class: `progress-track small${!progress.pageCount ? ' indeterminate' : ''}` }, el('span', { class: 'progress-fill', style: { width: `${Math.max(running.percent, 4)}%` } })),
    )
    right.append(progressButton)
    right.append(el('button', { class: 'btn small', type: 'button', title: '暂停任务（保留断点，稍后继续）', onClick: () => pauseJob(running.id) }, icon('pause', 12), '暂停'))
    right.append(el('button', { class: 'btn small danger-outline', type: 'button', title: '取消任务', onClick: () => cancelJob(running.id) }, icon('stop', 12), '取消'))
  } else if (paused) {
    const progress = paused.progress || {}
    const counts = progress.pageCount
      ? `${progress.completedCount ?? Math.max(0, (progress.pageIndex || 1) - 1)}/${progress.pageCount} 页 · `
      : ''
    right.append(
      el('button',
        { class: 'pb-progress', type: 'button', title: '打开已暂停任务详情', onClick: () => openJobPanel() },
        el('span', { class: 'pb-progress-label', text: `已暂停 · ${counts}${formatPercent(paused.percent)}%` }),
        el('span', { class: 'progress-track small' }, el('span', { class: 'progress-fill', style: { width: `${Math.max(paused.percent, 4)}%` } })),
      ),
    )
    right.append(
      el('button',
        { class: 'btn primary small', type: 'button', title: '继续上次暂停的任务（从已保存断点恢复）', onClick: () => resumePausedJob(paused) },
        icon('play', 13),
        paused.kind === 'init' ? '继续初始化' : '继续更新',
      ),
    )
  } else if (!wiki.initialized) {
    const blocker = jobBlocker(wiki, 'init')
    right.append(
      el(
        'button',
        { class: 'btn primary small', type: 'button', title: blocker || '在本机运行 openwiki --init 初始化知识库', disabled: blocker ? true : null, onClick: () => startJob(wiki, 'init') },
        icon('play', 13),
        wiki.status === 'interrupted' ? '继续初始化 OpenWiki' : '初始化 OpenWiki',
      ),
    )
    if (blocker) right.append(el('span', { class: 'pb-hint', title: blocker, text: shortBlockerText(wiki, 'init') }))
  } else {
    const blocker = jobBlocker(wiki, 'update')
    right.append(
      el(
        'button',
        { class: `btn small${wiki.needsUpdate ? ' primary' : ''}`, type: 'button', title: blocker || '在本机运行 openwiki --update 增量更新', disabled: blocker ? true : null, onClick: () => startJob(wiki, 'update') },
        icon('refresh', 13),
        wiki.needsUpdate ? '增量更新（推荐）' : '增量更新',
      ),
    )
    if (blocker) right.append(el('span', { class: 'pb-hint', title: blocker, text: shortBlockerText(wiki, 'update') }))
  }
  projectBar.append(right)
}

function renderPageProgress(pages, currentPage, inFlight) {
  const wrap = el('div', { class: 'job-pages' })
  const activeKeys = new Set([currentPage, ...(inFlight || [])].map(normalizePageKey).filter(Boolean))
  const cells = el('div', { class: 'job-page-grid' })
  const limit = 240
  let completed = 0
  let skipped = 0
  for (const page of pages) {
    if (page.status === 'complete') completed += 1
    else if (page.status === 'skipped') skipped += 1
  }
  pages.slice(0, limit).forEach((page) => {
    const key = normalizePageKey(page.path)
    let status = page.status
    if (status === 'pending' && activeKeys.has(key)) status = 'active'
    const label = status === 'complete' ? '已完成' : status === 'skipped' ? '已跳过' : status === 'active' ? '生成中' : '待生成'
    cells.append(el('span', { class: `job-page-cell ${status}`, title: `${key} · ${label}` }))
  })
  wrap.append(cells)
  const legend = el('div', { class: 'job-pages-legend' },
    el('span', { class: 'job-pages-legend-item' }, el('i', { class: 'job-page-cell complete' }), `已完成 ${completed}`),
    skipped ? el('span', { class: 'job-pages-legend-item' }, el('i', { class: 'job-page-cell skipped' }), `已跳过 ${skipped}`) : null,
    el('span', { class: 'job-pages-legend-item' }, el('i', { class: 'job-page-cell pending' }), `待生成 ${Math.max(0, pages.length - completed - skipped)}`),
    pages.length > limit ? el('span', { class: 'job-pages-legend-item', text: `仅显示前 ${limit} 页` }) : null,
  )
  wrap.append(legend)
  return wrap
}

function renderJobDetail(job) {
  const running = job.status === 'running'
  const paused = job.status === 'paused'
  const card = el('div', { class: 'job-card' })

  card.append(
    el('div', { class: 'job-card-head' },
      el('div', { class: 'job-card-title' },
        el('span', { class: `job-kind ${job.kind}`, text: kindLabel(job.kind) }),
        el('span', { class: 'job-project', title: job.root, text: job.project })),
      el('span', { class: `badge ${statusBadgeClass(job.status)}` }, running ? el('span', { class: 'pulse-dot' }) : null, statusLabel(job.status))))

  const startedMs = new Date(job.startedAt).getTime()
  const sub = el('div', { class: 'job-sub' },
    el('span', { text: `开始于 ${formatDateTime(job.startedAt)}` }),
    running
      ? el('span', { class: 'job-elapsed', dataset: { elapsedStart: String(Number.isFinite(startedMs) ? startedMs : Date.now()) }, text: `已用时 ${formatDuration(Date.now() - startedMs)}` })
      : job.durationMs !== null && job.durationMs !== undefined
        ? el('span', { text: `用时 ${formatDuration(job.durationMs)}` })
        : null)
  card.append(sub)

  const percent = job.status === 'succeeded' ? 100 : Math.max(0, Math.min(100, job.percent || 0))
  const indeterminate = running && !(job.progress && job.progress.pageCount) && (job.phase === 'preparing' || job.phase === 'planning' || job.phase === 'generating')

  // Hero row: big percentage, stage, page counts and a simple ETA estimate.
  const progress = job.progress || {}
  const heroDone = progress.pageCount
    ? (progress.completedCount !== null && progress.completedCount !== undefined ? progress.completedCount : Math.max(0, (progress.pageIndex || 1) - 1))
    : null
  let etaText = ''
  if (running && progress.pageCount && heroDone !== null && heroDone > 0 && Number.isFinite(startedMs)) {
    const elapsedMs = Math.max(1, Date.now() - startedMs)
    const remaining = Math.max(0, progress.pageCount - heroDone)
    etaText = `预计剩余 ${formatDuration((elapsedMs / heroDone) * remaining)}`
  }
  card.append(el('div', { class: 'job-hero' },
    el('div', { class: 'job-hero-percent', text: `${formatPercent(percent)}%` }),
    el('div', { class: 'job-hero-meta' },
      el('span', { class: 'job-stage-text', text: stageText(job) }),
      progress.pageCount ? el('span', { text: `页面 ${heroDone}/${progress.pageCount}` }) : null,
      etaText ? el('span', { text: etaText }) : null,
    ),
  ))
  card.append(el('div', { class: `progress-track big${indeterminate ? ' indeterminate' : ''}` },
    el('div', { class: `progress-fill big${job.status === 'failed' || job.status === 'cancelled' ? ' failed' : ''}`, style: { width: indeterminate ? '100%' : `${Math.max(percent, running ? 3 : 0)}%` } })))

  const activeStep = stepIndexOf(job)
  const stepper = el('ol', { class: 'job-steps' })
  jobSteps(job.kind).forEach((label, index) => {
    const done = job.status === 'succeeded' || index < activeStep
    const current = running && index === activeStep
    const failed = !running && !paused && job.status !== 'succeeded' && index === activeStep
    stepper.append(el('li', { class: `job-step${done ? ' done' : ''}${current ? ' current' : ''}${failed ? ' failed' : ''}` },
      el('span', { class: 'job-step-dot' }, done ? icon('check', 10) : String(index + 1)),
      el('span', { class: 'job-step-label', text: label })))
  })
  card.append(stepper)

  const detail = el('div', { class: 'job-detail' })
  if (progress.currentPage) {
    detail.append(el('div', { class: 'job-detail-line' }, el('span', { class: 'job-detail-k', text: '当前页面' }), el('code', { class: 'job-detail-v', text: progress.currentPage })))
  }
  if (progress.inFlight && progress.inFlight.length > 1) {
    detail.append(el('div', { class: 'job-detail-line' }, el('span', { class: 'job-detail-k', text: '并行生成' }), el('span', { class: 'job-detail-v', text: progress.inFlight.join('、') })))
  }
  if (progress.message) detail.append(el('div', { class: 'job-message', text: progress.message }))
  if (detail.childNodes.length) card.append(detail)

  if (progress.pages && progress.pages.length) card.append(renderPageProgress(progress.pages, progress.currentPage, progress.inFlight))

  if (job.error) card.append(el('div', { class: 'job-error' }, icon('alert', 14), el('span', { text: job.error })))
  if (job.status === 'succeeded' && job.result) {
    const result = job.result
    const rows = []
    if (result.pageCount) rows.push(`共 ${result.pageCount} 页`)
    if (result.updatedAt) rows.push(`更新于 ${formatDateTime(result.updatedAt)}`)
    if (result.model) rows.push(`模型 ${result.model}`)
    if (result.gitHead) rows.push(`提交 ${String(result.gitHead).slice(0, 7)}`)
    if (rows.length) card.append(el('div', { class: 'job-result' }, icon('check', 13), el('span', { text: rows.join(' · ') })))
  }

  if (running) {
    card.append(el('div', { class: 'job-actions' },
      el('button', { class: 'btn small', type: 'button', title: '暂停任务并保留断点，稍后继续', onClick: () => pauseJob(job.id) }, icon('pause', 12), '暂停'),
      el('button', { class: 'btn small danger-outline', type: 'button', onClick: () => cancelJob(job.id) }, icon('stop', 12), '取消任务')))
  } else if (paused && (job.kind === 'init' || job.kind === 'update')) {
    card.append(el('div', { class: 'job-actions' },
      el('button', { class: 'btn small primary', type: 'button', title: '从已保存断点继续上次任务', onClick: () => resumePausedJob(job) }, icon('play', 12), job.kind === 'init' ? '继续初始化' : '继续更新')))
  }

  const logs = job.logs || []
  const pre = el('pre', { class: 'job-logs-pre' })
  for (const item of logs.slice(-300)) {
    pre.append(el('div', { class: `job-log-line${item.stream === 'stderr' ? ' stderr' : ''}`, text: `${item.stream === 'stderr' ? '! ' : ''}${item.text}` }))
  }
  card.append(el('details', {
    class: 'job-logs',
    open: state.logsOpen ? true : null,
    onToggle: (event) => {
      state.logsOpen = Boolean(event.target.open)
    },
  }, el('summary', null, `运行日志（${logs.length} 行）`), pre))

  return card
}

function renderJobDrawer() {
  if (!jobDrawer) return
  jobDrawer.classList.toggle('hidden', !state.jobPanelOpen)
  const shell = appEl ? appEl.querySelector('.app') : null
  if (shell) shell.classList.toggle('job-open', state.jobPanelOpen)
  updateJobsBadge()
  if (!state.jobPanelOpen) return

  const previousPre = jobDrawer.querySelector('.job-logs-pre')
  const keepLogBottom = previousPre ? previousPre.scrollHeight - previousPre.scrollTop - previousPre.clientHeight < 36 : true
  const previousScroll = jobDrawer.querySelector('.job-drawer-body')
  const keepScrollTop = previousScroll ? previousScroll.scrollTop : 0

  jobDrawer.innerHTML = ''
  jobDrawer.append(el('div', { class: 'job-drawer-head' },
    el('div', { class: 'job-drawer-title' }, icon('activity', 16), el('span', { text: 'OpenWiki 任务' })),
    el('button', { class: 'icon-btn', type: 'button', title: '关闭', onClick: () => closeJobPanel() }, icon('close', 16))))

  const body = el('div', { class: 'job-drawer-body' })
  jobDrawer.append(body)

  if (state.jobsLoaded && !state.cli.available) {
    body.append(el('div', { class: 'job-cli-warn' }, icon('alert', 14), el('span', { text: state.cli.hint || '未找到 openwiki CLI：请先执行 npm install -g openwiki' })))
  }

  const active = state.activeJob || state.jobs.find((job) => job.status === 'running') || null
  const selected = active || state.jobs.find((job) => job.id === state.selectedJobId) || state.jobs[0] || null
  if (selected) {
    body.append(renderJobDetail(selected))
  } else {
    body.append(el('div', { class: 'job-empty' }, '还没有任务。在项目栏点击「初始化 OpenWiki」或「增量更新」即可开始，进度会实时显示在这里。'))
  }

  const history = state.jobs.filter((job) => !selected || job.id !== selected.id)
  if (history.length) {
    body.append(el('div', { class: 'job-history-title', text: `历史任务（${history.length}）` }))
    const list = el('div', { class: 'job-history' })
    for (const job of history.slice(0, 12)) {
      const key = `${job.startedAt}|${job.status}|${job.percent}`
      list.append(el('button', {
        class: `job-history-row${state.selectedJobId === job.id ? ' active' : ''}`,
        type: 'button',
        key,
        onClick: () => {
          state.selectedJobId = job.id
          renderJobDrawer()
        },
      },
        el('span', { class: `job-dot ${job.status}` }),
        el('span', { class: 'job-history-main' },
          el('span', { class: 'job-history-name', text: `${kindLabel(job.kind)} · ${job.project}` }),
          el('span', { class: 'job-history-sub', text: `${statusLabel(job.status)} · ${formatRelativeTime(job.startedAt)}${job.durationMs !== null && job.durationMs !== undefined ? ` · 用时 ${formatDuration(job.durationMs)}` : ''}` })),
        el('span', { class: 'job-history-chev' }, icon('chevron', 14))))
    }
    body.append(list)
  }

  if (keepScrollTop > 0) body.scrollTop = keepScrollTop
  const pre = jobDrawer.querySelector('.job-logs-pre')
  if (pre && keepLogBottom) pre.scrollTop = pre.scrollHeight
}

function tickElapsedLabels() {
  if (!jobDrawer || jobDrawer.classList.contains('hidden')) return
  for (const node of jobDrawer.querySelectorAll('[data-elapsed-start]')) {
    const start = Number(node.dataset.elapsedStart)
    if (Number.isFinite(start)) node.textContent = `已用时 ${formatDuration(Date.now() - start)}`
  }
}

function renderEmptyWikiState(wiki, running) {
  const wrap = el('div', { class: 'state-wrap' })
  const card = el('div', { class: 'state-card narrow' })
  card.append(el('span', { class: 'state-icon' }, icon('book', 24)))
  if (running) {
    card.append(el('h2', { text: `${kindLabel(running.kind)}进行中…` }))
    card.append(el('p', { text: running.progress && running.progress.message ? running.progress.message : 'OpenWiki 正在生成页面，完成后会自动显示。' }))
    card.append(el('div', { class: 'progress-track' }, el('div', { class: 'progress-fill', style: { width: `${Math.max(running.percent, 4)}%` } })))
    card.append(el('div', { class: 'state-actions' },
      el('button', { class: 'btn primary', type: 'button', onClick: () => openJobPanel() }, icon('activity', 14), '查看进度'),
      el('button', { class: 'btn', type: 'button', onClick: () => pauseJob(running.id) }, icon('pause', 13), '暂停'),
      el('button', { class: 'btn', type: 'button', onClick: () => cancelJob(running.id) }, icon('stop', 13), '取消任务')))
  } else if (pausedJobFor(wiki.id)) {
    const paused = pausedJobFor(wiki.id)
    card.append(el('h2', { text: `${kindLabel(paused.kind)}已暂停` }))
    card.append(el('p', { text: (paused.progress && paused.progress.message) || '任务已暂停，断点已保留，可继续生成。' }))
    card.append(el('div', { class: 'progress-track' }, el('div', { class: 'progress-fill', style: { width: `${Math.max(paused.percent, 4)}%` } })))
    card.append(el('div', { class: 'state-actions' },
      el('button', { class: 'btn primary', type: 'button', onClick: () => resumePausedJob(paused) }, icon('play', 14), paused.kind === 'init' ? '继续初始化' : '继续更新'),
      el('button', { class: 'btn', type: 'button', onClick: () => openJobPanel() }, icon('activity', 14), '查看进度')))
  } else {
    const initialized = Boolean(wiki.initialized)
    const kind = initialized ? 'update' : 'init'
    const blocker = jobBlocker(wiki, kind)
    card.append(el('h2', { text: initialized ? '这个 Wiki 还没有页面' : '初始化尚未完成' }))
    card.append(el('p', {
      text: initialized
        ? 'openwiki/ 目录里暂时没有可浏览的 Markdown 页面。可以运行增量更新来生成页面。'
        : '上次初始化没有生成任何页面。重新运行初始化会继续（或重新开始）生成 Wiki。',
    }))
    card.append(el('div', { class: 'state-actions' },
      el('button', { class: 'btn primary', type: 'button', disabled: blocker ? true : null, title: blocker || '', onClick: () => startJob(wiki, kind) }, icon(kind === 'init' ? 'play' : 'refresh', 14), kind === 'init' ? '重新初始化' : '增量更新'),
      el('button', { class: 'btn', type: 'button', onClick: () => refreshAll() }, icon('refresh', 14), '重新扫描')))
    if (blocker) card.append(el('p', { class: 'state-hint', text: `无法运行：${blocker}` }))
  }
  wrap.append(card)
  return wrap
}

function renderAll() {
  renderWikiSelect()
  renderSide()
  renderMain()
  renderSearchPanel()
  renderJobDrawer()
  updateJobsBadge()
}

function renderMain() {
  if (!main || !mainBody) return
  const wiki = currentWiki()
  const isGraph = Boolean(wiki && wiki.exists && state.view === 'graph')
  const pageKey = state.page ? state.page.id : ''
  const key = `${state.wikiId}|${state.view}|${state.pageId}|${pageKey}|${wiki ? (wiki.exists ? 'ok' : 'missing') : 'none'}|${state.error ? `err:${state.error}` : ''}|${state.wikis.length ? 'has' : 'empty'}|${state.loading.wikis ? 'l' : 'r'}`
  const previousKey = mainBody.dataset.key || ''
  const previousScroll = previousKey === key ? mainBody.scrollTop : 0

  if (graphView) {
    graphView.destroy()
    graphView = null
  }
  mainBody.innerHTML = ''
  main.classList.toggle('graph-mode', isGraph)
  mainBody.dataset.key = key
  renderProjectBar()

  if (state.loading.wikis) {
    mainBody.append(renderLoading('正在加载 Wiki 列表…'))
    return
  }
  if (!state.wikis.length || !wiki) {
    mainBody.append(renderWelcome())
    return
  }
  if (!wiki.exists) {
    mainBody.append(renderWikiMissing(wiki))
    return
  }
  if (isGraph) {
    if (!state.graph) {
      mainBody.append(renderLoading('正在构建关系图谱…'))
      return
    }
    const wrap = el('div', { class: 'graph-wrap' })
    const toolbar = el('div', { class: 'graph-toolbar' },
      el('button', { class: 'btn small', type: 'button', title: '缩放到全部节点', onClick: () => graphView && graphView.refit() }, icon('fit', 14), '适应窗口'),
    )
    const pill = el('div', { class: 'graph-pill', text: '拖动节点调整位置 · 滚轮缩放 · 拖空白处平移 · 点击节点打开页面' })
    wrap.append(toolbar, pill)
    mainBody.append(wrap)
    graphView = createGraphController(wrap, state.graph, {
      activeId: state.lastPageId || state.pageId || '',
      onOpenPage: (id) => openPage(id),
    })
    if (state.query && state.searchResults && state.searchResults.length) {
      graphView.setMatches(state.searchResults.map((hit) => hit.id))
    }
    return
  }
  if (state.error) {
    mainBody.append(renderErrorState(state.error))
    return
  }
  if (state.graph && state.graph.nodes.length === 0) {
    mainBody.append(renderEmptyWikiState(wiki, activeJobFor(wiki.id)))
    return
  }
  if (!state.page) {
    mainBody.append(renderLoading('正在加载页面…'))
    return
  }
  mainBody.append(renderArticle(state.page))
  if (previousScroll) mainBody.scrollTop = previousScroll
}

function renderErrorState(message) {
  const wrap = el('div', { class: 'state-wrap' })
  const card = el('div', { class: 'state-card narrow' })
  card.append(el('span', { class: 'state-icon', style: { background: 'var(--danger-soft)', color: 'var(--danger)' } }, icon('close', 22)))
  card.append(el('h2', { text: '页面加载失败' }))
  card.append(el('p', { text: message }))
  card.append(
    el('div', { class: 'state-actions' },
      el('button', { class: 'btn primary', type: 'button', onClick: () => refreshAll() }, icon('refresh', 14), '重新加载'),
      el('button', { class: 'btn', type: 'button', onClick: () => openPage(articleDefaultPageId()) }, icon('book', 14), '返回首页'),
    ),
  )
  wrap.append(card)
  return wrap
}

// ------------------------------------------------------------------ search

function onSearchInput() {
  state.query = searchInput.value
  if (state.searchTimer) clearTimeout(state.searchTimer)
  if (!state.query.trim()) {
    state.searchResults = null
    state.searchError = ''
    setSearchOpen(false)
    renderSearchPanel()
    if (graphView) graphView.setMatches([])
    return
  }
  state.searchTimer = setTimeout(() => {
    state.searchTimer = null
    void runSearch()
  }, 170)
}

async function runSearch() {
  const query = state.query.trim()
  const wiki = currentWiki()
  if (!query) return
  if (!wiki || !wiki.exists) {
    state.searchResults = []
    state.searchError = ''
    setSearchOpen(true)
    renderSearchPanel()
    return
  }
  const seq = ++state.searchSeq
  const wikiId = wiki.id
  try {
    const data = await api(`api/wikis/${encodeURIComponent(wikiId)}/search?q=${encodeURIComponent(query)}&limit=30`)
    if (seq !== state.searchSeq || wikiId !== state.wikiId) return
    state.searchResults = data.results || []
    state.searchError = ''
    state.searchActive = 0
    setSearchOpen(true)
    renderSearchPanel()
    if (graphView) graphView.setMatches(state.searchResults.map((hit) => hit.id))
  } catch (error) {
    if (seq !== state.searchSeq) return
    state.searchResults = []
    state.searchError = error.message
    setSearchOpen(true)
    renderSearchPanel()
  }
}

function setSearchOpen(open) {
  state.searchOpen = Boolean(open)
}

function closeSearchPanel() {
  if (!state.searchOpen) {
    searchPanel.classList.add('hidden')
    return
  }
  setSearchOpen(false)
  searchPanel.classList.add('hidden')
}

function renderSearchPanel() {
  if (!searchPanel) return
  if (!state.searchOpen || state.query.trim() === '') {
    searchPanel.classList.add('hidden')
    searchPanel.innerHTML = ''
    return
  }
  searchPanel.classList.remove('hidden')
  searchPanel.innerHTML = ''
  if (state.searchError) {
    searchPanel.append(el('div', { class: 'search-empty', text: `搜索失败：${state.searchError}` }))
    return
  }
  const results = state.searchResults || []
  if (!results.length) {
    searchPanel.append(el('div', { class: 'search-empty', text: `没有找到包含「${state.query.trim()}」的页面` }))
    return
  }
  searchPanel.append(el('div', { class: 'search-summary', text: `找到 ${results.length} 个相关页面` }))
  results.forEach((hit, index) => {
    const button = el(
      'button',
      {
        class: `search-hit${index === state.searchActive ? ' active' : ''}`,
        type: 'button',
        onMouseEnter: () => {
          if (state.searchActive !== index) {
            state.searchActive = index
            renderSearchPanel()
          }
        },
        onClick: () => {
          clearSearchInput()
          openPage(hit.id)
        },
      },
      el('div', { class: 'search-hit-title' }, el('span', { text: hit.title }), el('span', { class: 'badge type', text: hit.type })),
      el('div', { class: 'search-hit-snippet', text: hit.snippet || '' }),
    )
    searchPanel.append(button)
  })
}

function resetSearchState() {
  state.query = ''
  state.searchResults = null
  state.searchError = ''
  if (state.searchTimer) clearTimeout(state.searchTimer)
  state.searchTimer = null
  state.searchSeq++
  setSearchOpen(false)
  if (searchInput) searchInput.value = ''
  renderSearchPanel()
  if (graphView) graphView.setMatches([])
}

function clearSearchInput() {
  resetSearchState()
}

function onSearchKeyDown(event) {
  if (event.key === 'Escape') {
    event.preventDefault()
    if (state.searchOpen) closeSearchPanel()
    else clearSearchInput()
    searchInput.blur()
    return
  }
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    const results = state.searchResults || []
    if (!state.searchOpen || !results.length) return
    event.preventDefault()
    const delta = event.key === 'ArrowDown' ? 1 : -1
    state.searchActive = (state.searchActive + delta + results.length) % results.length
    renderSearchPanel()
    const active = searchPanel.querySelector('.search-hit.active')
    if (active) active.scrollIntoView({ block: 'nearest' })
    return
  }
  if (event.key === 'Enter') {
    const results = state.searchResults || []
    if (state.searchOpen && results.length) {
      event.preventDefault()
      const hit = results[Math.max(0, Math.min(results.length - 1, state.searchActive))]
      clearSearchInput()
      openPage(hit.id)
    }
  }
}

// ------------------------------------------------------------------ roots modal

async function loadRootsForModal() {
  try {
    const data = await api('api/roots')
    state.roots = Array.isArray(data.roots) ? data.roots : []
    state.wikis = Array.isArray(data.wikis) ? data.wikis : state.wikis
  } catch (error) {
    toast(error.message, 'error')
  }
}

function openRootsModal() {
  state.modalOpen = true
  void loadRootsForModal().then(() => renderRootsModal())
}

function closeRootsModal() {
  state.modalOpen = false
  modalHost.innerHTML = ''
}

async function removeRoot(path, source) {
  try {
    const data = await api('api/roots/remove', { method: 'POST', body: { path } })
    state.wikis = Array.isArray(data.wikis) ? data.wikis : state.wikis
    clearAllCaches()
    toast(data.removed ? (source === 'dsh' ? '已忽略该 DSH 项目（不再自动显示）' : '已移除该目录') : '未找到该目录')
    if (state.modalOpen) await loadRootsForModal()
    if (state.modalOpen) renderRootsModal()
    await applyRoute()
  } catch (error) {
    toast(error.message, 'error')
  }
}

function renderRootsModal() {
  if (!state.modalOpen) return
  modalHost.innerHTML = ''
  const backdrop = el('div', { class: 'modal-backdrop', onMousedown: (event) => {
    if (event.target === backdrop) closeRootsModal()
  } })
  const modal = el('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': '项目目录' })
  const head = el('div', { class: 'modal-head' },
    el('h2', { text: '项目目录' }),
    el('button', { class: 'icon-btn', type: 'button', title: '关闭', onClick: closeRootsModal }, icon('close', 16)),
  )
  modal.append(head)
  modal.append(el('p', { class: 'modal-desc', text: '手动添加的项目保存在本机；同时在 DeepSeek Harness 中打开过的项目会自动出现（标有「DSH 自动」），无需重复添加。路径失效的项目会灰显提示。' }))
  modal.append(createAddRootForm({ buttonLabel: '添加' }))
  const list = el('div', { class: 'modal-list' })

  const manualRoots = Array.isArray(state.roots) ? state.roots : []
  const manualSet = new Set(manualRoots.map((root) => String(root).toLowerCase()))
  const wikiByRoot = new Map()
  for (const wiki of state.wikis || []) wikiByRoot.set(String(wiki.root).toLowerCase(), wiki)
  const dshItems = []
  const dshSeen = new Set()
  for (const wiki of state.wikis || []) {
    if (wiki.source !== 'dsh') continue
    const key = String(wiki.root).toLowerCase()
    if (dshSeen.has(key) || manualSet.has(key)) continue
    dshSeen.add(key)
    dshItems.push(wiki)
  }

  const rootSubtitle = (wiki) => {
    if (!wiki) return ''
    if (wiki.reason === 'missing-root') return '路径不存在（可能已被移动、重命名或删除）'
    if (!wiki.initialized) return '尚未生成 OpenWiki · 可初始化'
    const bits = [`${wiki.pageCount || 0} 页`]
    if (wiki.status === 'outdated') bits.push('有新提交待更新')
    if (wiki.status === 'interrupted') bits.push('上次运行未完成')
    return bits.join(' · ')
  }

  const rootItem = (root, wiki, source) => el('div', { class: `modal-root${wiki && wiki.reason === 'missing-root' ? ' missing' : ''}` },
    icon('folder', 15),
    el('div', { class: 'root-text' },
      el('code', { text: root }),
      rootSubtitle(wiki) ? el('span', { class: `root-sub${wiki && wiki.reason === 'missing-root' ? ' warn' : ''}`, text: rootSubtitle(wiki) }) : null,
    ),
    source === 'dsh' ? el('span', { class: 'badge muted root-badge', text: 'DSH 自动' }) : null,
    el('button', {
      class: `btn small ${source === 'dsh' ? '' : 'danger'}`,
      type: 'button',
      title: source === 'dsh' ? '不再显示该项目（不影响 DeepSeek Harness）' : '移除该目录',
      onClick: () => removeRoot(root, source),
    }, icon('trash', 13), source === 'dsh' ? '忽略' : '移除'),
  )

  if (!manualRoots.length && !dshItems.length) {
    list.append(el('div', { class: 'modal-empty', text: '还没有任何项目：手动添加目录，或在 DeepSeek Harness 中打开项目后自动出现。' }))
  } else {
    if (manualRoots.length) {
      list.append(el('div', { class: 'root-group-title', text: '手动添加（本地保存）' }))
      for (const root of manualRoots) list.append(rootItem(root, wikiByRoot.get(String(root).toLowerCase()), 'manual'))
    }
    if (dshItems.length) {
      list.append(el('div', { class: 'root-group-title', text: '来自 DeepSeek Harness（自动发现）' }))
      for (const wiki of dshItems) list.append(rootItem(wiki.root, wiki, 'dsh'))
    }
  }
  modal.append(list)
  backdrop.append(modal)
  modalHost.append(backdrop)
  const input = modal.querySelector('.modal-form input')
  if (input) input.focus()
}

// ------------------------------------------------------------------ OpenWiki manage panel

function closeManageModal() {
  state.manageOpen = false
  modalHost.innerHTML = ''
}

// Dirty-track user edits in the manage panel rather than blindly restoring
// whatever was in the DOM before a re-render. Untouched fields always show the
// latest server configuration, while unsaved edits survive background refreshes
// and unrelated actions (export, cron, integrations).
function markManageDirty(field, value) {
  state.manage.dirty[field] = value
}

// Request versions: an outdated refresh must never overwrite a newer save,
// and a save must not clear edits the user made after clicking "保存设置".
let manageRefreshSeq = 0
let manageSaveSeq = 0

async function loadManageData() {
  // Stale-while-revalidate: when data from a previous open is available,
  // render it immediately (openManageModal must never show an empty panel)
  // and refresh silently in the background instead of blocking the panel
  // behind the slow CLI-backed endpoints (cron / integrations).
  const seq = ++manageRefreshSeq
  const hasCached = state.manage.loaded
  if (hasCached) {
    renderManageModal()
  } else {
    state.manage.loading = true
    state.manage.loaded = false
    renderManageModal()
  }
  const swallow = (promise) => promise.catch((error) => ({ ok: false, error: error && error.message ? error.message : String(error) }))
  const [status, cron, integrations, settings] = await Promise.all([
    swallow(api('api/openwiki/status')),
    swallow(api('api/cron')),
    swallow(api('api/integrations')),
    swallow(api('api/settings')),
  ])
  if (seq !== manageRefreshSeq) return
  state.manage.status = status
  state.manage.cron = cron
  state.manage.integrations = integrations
  state.manage.settings = settings
  state.manage.loading = false
  state.manage.loaded = true
  // Default the export target to the current wiki.
  if (!state.manage.exportTarget) {
    const current = currentWiki()
    if (current && current.initialized) state.manage.exportTarget = current.id
  }
  if (!state.manageOpen) return
  // renderManageModal applies dirty edits and fresh server values to their
  // respective fields — no unconditional DOM capture/restore.
  renderManageModal()
}

function openManageModal() {
  state.manageOpen = true
  void loadManageData()
}

async function manageCronAction(action) {
  try {
    const data = await api('api/cron', { method: 'POST', body: { action } })
    toast(data.ok ? `已执行：cron ${action} all` : `cron ${action} 失败：${data.error || '未知错误'}`, data.ok ? 'ok' : 'error')
  } catch (error) {
    toast(error.message, 'error')
  }
  void loadManageData()
}

async function manageIntegrationAction(action, host, button) {
  if (button) { button.disabled = true; button.textContent = action === 'install' ? '安装中…' : '卸载中…' }
  try {
    const data = await api('api/integrations', { method: 'POST', body: { action, host } })
    toast(data.ok ? `已${action === 'install' ? '安装' : '卸载'} ${host}` : `${action} ${host} 失败：${(data.error || '').slice(0, 160)}`, data.ok ? 'ok' : 'error', true)
  } catch (error) {
    toast(error.message, 'error')
  }
  if (state.manageOpen) {
    const swallowed = api('api/integrations').catch(() => null)
    const integrations = await swallowed
    if (integrations) state.manage.integrations = integrations
    renderManageModal()
  }
}

async function manageRunIngest(targetInput) {
  const target = (targetInput && targetInput.value.trim()) || 'all'
  try {
    const data = await api('api/jobs', { method: 'POST', body: { kind: 'ingest', options: { target } } })
    if (data.job) {
      upsertJob(data.job)
      state.selectedJobId = data.job.id
      if (data.job.status === 'running') state.activeJob = data.job
    }
    state.jobPanelOpen = true
    closeManageModal()
    renderJobUi()
    toast(`已启动 OpenWiki 摄取（${target}）`)
  } catch (error) {
    toast(error.message, 'error')
  }
}

async function manageExport() {
  const wikiId = state.manage.exportTarget
  if (!wikiId) {
    toast('请选择要导出的 Wiki', 'error')
    return
  }
  state.manage.exporting = true
  renderManageModal()
  try {
    const data = await api('api/export', { method: 'POST', body: { wikiId } })
    if (data.ok) toast(`已导出 ${data.files} 个文件到 ${data.outDir}`, 'ok', true)
    else toast(`导出失败：${(data.error || '未知错误').slice(0, 200)}`, 'error', true)
  } catch (error) {
    toast(error.message, 'error')
  }
  state.manage.exporting = false
  if (state.manageOpen) renderManageModal()
}

function manageSection(iconName, titleText, bodyChildren) {
  return el('section', { class: 'manage-section' },
    el('h3', { class: 'manage-title' }, icon(iconName, 14), titleText),
    ...bodyChildren,
  )
}

function statusBadge(label, cls = 'muted') {
  return el('span', { class: `badge ${cls}`, text: label })
}

function renderManageModal() {
  if (!state.manageOpen) return
  modalHost.innerHTML = ''
  const backdrop = el('div', { class: 'modal-backdrop', onMousedown: (event) => {
    if (event.target === backdrop) closeManageModal()
  } })
  const modal = el('div', { class: 'modal manage-modal', role: 'dialog', 'aria-modal': 'true' })
  modal.append(
    el('div', { class: 'modal-head' },
      el('h2', { text: 'OpenWiki 管理' }),
      el('button', { class: 'icon-btn', type: 'button', title: '关闭', onClick: closeManageModal }, icon('close', 16)),
    ),
    el('p', { class: 'modal-desc', text: '调度（cron）、集成（integrations）、连接器与个人大脑等 OpenWiki 官方能力的图形化入口；写操作直接调用本机 openwiki CLI。' }),
  )

  if (state.manage.loading || !state.manage.loaded) {
    modal.append(el('div', { class: 'modal-empty' }, state.manage.loading ? '正在读取 OpenWiki 状态…' : ''))
    backdrop.append(modal)
    modalHost.append(backdrop)
    return
  }

  const { status, cron, integrations, settings } = state.manage
  const manageError = (data) => (data && data.error ? el('div', { class: 'root-sub warn', text: `读取失败：${data.error}` }) : null)

  // --- generation settings ---
  const settingsChildren = []
  if (manageError(settings)) settingsChildren.push(manageError(settings))
  if (settings && settings.ok) {
    const defaults = settings.defaults || {}
    const dsh = settings.dsh || { available: false, providers: [] }
    // Unsaved user edits take precedence over server values; untouched fields
    // always reflect the newest configuration fetched by loadManageData().
    const modelId = state.manage.dirty.modelId !== undefined ? state.manage.dirty.modelId : (defaults.modelId || '')
    const language = state.manage.dirty.language !== undefined ? state.manage.dirty.language : (defaults.language || '')
    const modelSelect = el('select', { class: 'manage-inline-input', 'aria-label': '默认模型' })
    modelSelect.append(el('option', { value: '', text: '（openwiki 全局默认，~/.openwiki/.env）' }))
    if (dsh.available) {
      for (const provider of dsh.providers) {
        const group = el('optgroup', { label: `DSH · ${provider.displayName || provider.id}` })
        for (const model of provider.models) {
          group.append(el('option', { value: model.id, text: model.name ? `${model.name}（${model.id}）` : model.id }))
        }
        modelSelect.append(group)
      }
      modelSelect.value = modelId
      if (modelSelect.value !== modelId) modelSelect.value = ''
    }
    const modelInput = el('input', { type: 'text', value: modelId, placeholder: '或手动输入模型 id（--modelId）', 'aria-label': '模型 ID 手动输入' })
    // Keep the picker and the manual field in sync — the user's latest action
    // wins. Picking a model (or the "global default" option) mirrors it into
    // the manual field, so saving always submits the currently visible value
    // and switching options can no longer keep a stale pre-filled id.
    modelSelect.addEventListener('change', () => {
      markManageDirty('modelId', modelSelect.value || '')
      modelInput.value = state.manage.dirty.modelId
    })
    modelInput.addEventListener('input', () => {
      markManageDirty('modelId', modelInput.value)
      const value = modelInput.value.trim()
      const matches = [...modelSelect.options].some((option) => option.value && option.value === value)
      modelSelect.value = matches ? value : ''
    })
    const languageInput = el('input', {
      type: 'text',
      value: language,
      placeholder: '留空 = 使用 openwiki 上次语言（BCP-47，如 zh-CN）',
      'aria-label': '默认生成语言',
      list: 'owg-language-suggestions',
    })
    languageInput.addEventListener('input', () => {
      markManageDirty('language', languageInput.value)
    })
    const datalist = el('datalist', { id: 'owg-language-suggestions' },
      el('option', { value: 'zh-CN' }), el('option', { value: 'en' }), el('option', { value: 'ja' }),
    )
    settingsChildren.push(
      el('div', { class: 'root-sub', text: '留空时直接使用本机 openwiki 的全局配置（~/.openwiki/.env）；填写后每次初始化/增量更新都会附加对应 CLI 参数。在 DeepSeek Harness 中可从下方分组选择 DSH 已配置的模型。' }),
      el('div', { class: 'settings-grid' },
        el('label', { class: 'field-row' },
          el('span', { class: 'field-label', text: dsh.available ? '默认模型（可选 DSH 已配置模型）' : '默认模型' }),
          modelSelect,
        ),
        el('label', { class: 'field-row' },
          el('span', { class: 'field-label', text: '模型 ID 手动输入（覆盖上方选择）' }),
          modelInput,
        ),
        el('label', { class: 'field-row' },
          el('span', { class: 'field-label', text: '默认生成语言（--language）' }),
          languageInput,
          datalist,
        ),
      ),
      el('div', { class: 'state-actions' },
        el('button', {
          class: 'btn small primary',
          type: 'button',
          onClick: async (event) => {
            const button = event.currentTarget
            // The manual field mirrors the latest user action (picker change
            // or direct typing), so it always holds the current choice.
            const value = modelInput.value.trim()
            const submittedLanguage = languageInput.value.trim()
            // Any refresh already in flight started before this save: its
            // older /api/settings response must not roll back the saved value.
            manageRefreshSeq += 1
            const saveSeq = ++manageSaveSeq
            button.disabled = true
            try {
              const data = await api('api/settings', { method: 'POST', body: { defaults: { modelId: value, language: submittedLanguage } } })
              toast(data.ok ? '生成设置已保存，后续任务立即生效' : `保存失败：${data.error || '未知错误'}`, data.ok ? 'ok' : 'error')
              if (data.ok && state.manage.settings && saveSeq === manageSaveSeq) {
                state.manage.settings.defaults = data.defaults
                // Field-level dirty protection: only clear fields whose value
                // has not been modified again since this save was submitted.
                const dirtyModel = state.manage.dirty.modelId
                if (dirtyModel === undefined || String(dirtyModel).trim() === value) delete state.manage.dirty.modelId
                const dirtyLanguage = state.manage.dirty.language
                if (dirtyLanguage === undefined || String(dirtyLanguage).trim() === submittedLanguage) delete state.manage.dirty.language
                if (state.manageOpen) renderManageModal()
              }
            } catch (error) {
              toast(error.message, 'error')
            }
            button.disabled = false
          },
        }, icon('check', 12), '保存设置'),
      ),
    )
  }
  modal.append(manageSection('gear', '生成设置（默认模型 / 语言）', settingsChildren))

  // --- environment / personal brain / connectors ---
  const personalWiki = state.wikis.find((wiki) => isPersonalWiki(wiki))
  const envChildren = []
  if (manageError(status)) envChildren.push(manageError(status))
  if (status && status.ok) {
    envChildren.push(el('div', { class: 'kv-grid' },
      kvRow('OpenWiki 主目录', status.home),
      kvRow('CLI', status.cli.available ? `${status.cli.label}${status.cli.version ? ` · v${status.cli.version}` : ''}` : (status.cli.hint || '未找到')),
      kvRow('凭据文件 (.env)', status.envExists ? '存在' : '不存在（openwiki auth 未配置）'),
    ))
    const personal = status.personal || {}
    const lastUpdate = personal.lastUpdate
    envChildren.push(el('div', { class: 'manage-card' },
      el('div', { class: 'manage-card-head' },
        statusBadge(personalWiki ? wikiStatusInfo(personalWiki).label : (personal.exists ? '已是最新' : '未初始化'), personalWiki ? wikiStatusInfo(personalWiki).cls : 'muted'),
        el('strong', { text: '个人大脑（personal）' }),
        el('span', { class: 'root-sub', text: `${personal.pageCount || 0} 页 · ${personal.dir}` }),
      ),
      el('div', { class: 'state-actions' },
        el('button', { class: 'btn small primary', type: 'button', onClick: () => { closeManageModal(); if (personalWiki) startJob(personalWiki, 'init') } }, icon('play', 12), '初始化'),
        el('button', { class: 'btn small', type: 'button', onClick: () => { closeManageModal(); if (personalWiki) startJob(personalWiki, 'update') } }, icon('refresh', 12), '增量更新'),
      ),
    ))
    const connectorChildren = (status.connectors || []).map((connector) => el('div', { class: 'manage-card slim' },
      el('strong', { text: connector.id }),
      el('span', { class: 'root-sub', text: `${connector.hasConfig ? '已配置' : '无配置'}${connector.hasState ? ' · 已有状态' : ''}${connector.status ? ` · ${connector.status}` : ''}` }),
    ))
    envChildren.push(el('div', { class: 'manage-card' },
      el('div', { class: 'manage-card-head' }, statusBadge(`${connectorChildren.length} 个`, 'muted'), el('strong', { text: '连接器（auth）' })),
      connectorChildren.length ? el('div', { class: 'connector-list' }, ...connectorChildren) : el('div', { class: 'root-sub', text: '还没有连接器：在终端运行 openwiki auth <provider>（gmail / notion / slack / web-search…）后刷新。' }),
    ))
  }
  modal.append(manageSection('brain', '个人大脑与连接器', envChildren))

  // --- cron schedules ---
  const cronChildren = []
  if (manageError(cron)) cronChildren.push(manageError(cron))
  if (cron) {
    const schedules = cron.schedules || []
    if (schedules.length) {
      for (const schedule of schedules) {
        cronChildren.push(el('div', { class: 'manage-card slim' },
          el('div', { class: 'manage-card-head' },
            statusBadge(schedule.pausedAt ? '已暂停' : schedule.launchd || '未知', schedule.pausedAt ? 'warn' : 'ok'),
            el('strong', { text: schedule.label || schedule.connectorId || '未命名' }),
            schedule.connectorId ? el('span', { class: 'root-sub', text: schedule.connectorId }) : null,
          ),
          el('div', { class: 'root-sub', text: [schedule.description, schedule.expression && `cron: ${schedule.expression}`, schedule.updatedAt && `更新: ${schedule.updatedAt}`, schedule.warning && `警告: ${schedule.warning}`].filter(Boolean).join(' · ') }),
        ))
      }
    } else if (cron.ok) {
      cronChildren.push(el('div', { class: 'root-sub', text: '还没有定时计划（openwiki ingest 配合连接器使用）。' }))
    }
    cronChildren.push(el('div', { class: 'state-actions' },
      el('button', { class: 'btn small', type: 'button', onClick: (event) => manageCronAction('pause') }, '暂停全部'),
      el('button', { class: 'btn small', type: 'button', onClick: (event) => manageCronAction('resume') }, '恢复全部'),
      el('button', { class: 'btn small danger', type: 'button', onClick: (event) => manageCronAction('delete') }, '删除全部'),
    ))
    if (cron.raw) {
      cronChildren.push(el('details', { class: 'manual-cmds' }, el('summary', null, 'cron list 原始输出'), el('pre', { class: 'raw-output', text: cron.raw })))
    }
  }
  modal.append(manageSection('clock', '定时调度（cron）', cronChildren))

  // --- ingest ---
  const ingestValue = state.manage.dirty.ingestTarget !== undefined ? state.manage.dirty.ingestTarget : (state.manage.ingestTarget || 'all')
  const ingestInput = el('input', { type: 'text', value: ingestValue, placeholder: 'all 或连接器/源实例 id', 'aria-label': '摄取目标' })
  ingestInput.addEventListener('input', () => {
    markManageDirty('ingestTarget', ingestInput.value)
  })
  modal.append(manageSection('activity', '摄取（ingest）', [
    el('div', { class: 'root-sub', text: '运行 openwiki ingest，把连接器来源刷新进个人大脑；进度与日志走右侧任务抽屉。' }),
    el('div', { class: 'manage-inline' }, ingestInput, el('button', { class: 'btn small primary', type: 'button', onClick: () => { state.manage.ingestTarget = ingestInput.value.trim() || 'all'; manageRunIngest(ingestInput) } }, icon('play', 12), '运行摄取')),
  ]))

  // --- integrations matrix ---
  const integrationChildren = []
  if (manageError(integrations)) integrationChildren.push(manageError(integrations))
  if (integrations) {
    const rows = integrations.integrations || []
    if (rows.length) {
      for (const row of rows) {
        const installed = row.status !== 'not-installed'
        integrationChildren.push(el('div', { class: 'manage-card slim' },
          el('strong', { text: row.label }),
          el('code', { class: 'path-code slim', text: row.host }),
          statusBadge(row.status, installed ? 'ok' : 'muted'),
          el('button', {
            class: `btn small ${installed ? 'danger' : ''}`,
            type: 'button',
            title: installed ? `运行 openwiki integrations uninstall ${row.host}` : `运行 openwiki integrations install ${row.host}`,
            onClick: (event) => manageIntegrationAction(installed ? 'uninstall' : 'install', row.host, event.currentTarget),
          }, icon(installed ? 'trash' : 'download', 12), installed ? '卸载' : '安装'),
        ))
      }
    } else if (integrations.ok) {
      integrationChildren.push(el('div', { class: 'root-sub', text: '读取不到集成列表。' }))
    }
  }
  modal.append(manageSection('plug', '集成（integrations）', integrationChildren))

  // --- workspaces (openwiki link) ---
  const workspaceChildren = []
  if (status && status.ok && status.workspaces) {
    const registry = status.workspaces
    if (!registry.available) {
      workspaceChildren.push(el('div', { class: 'root-sub', text: '还没有 wiki 工作区注册表：在终端用 openwiki link 管理关联仓库的 Wiki。' }))
    } else {
      const nameById = new Map(registry.wikis.map((wiki) => [wiki.id, wiki]))
      if (registry.workspaces.length) {
        for (const workspace of registry.workspaces) {
          const members = workspace.wikiIds.map((id) => nameById.get(id)).filter(Boolean)
          workspaceChildren.push(el('div', { class: 'manage-card slim' },
            el('strong', { text: workspace.name || workspace.id }),
            el('span', { class: 'root-sub', text: members.length ? members.map((wiki) => wiki.name).join('、') : '（空工作区）' }),
          ))
        }
      } else {
        workspaceChildren.push(el('div', { class: 'root-sub', text: '注册表存在但还没有命名工作区。' }))
      }
      if (registry.wikis.length) {
        workspaceChildren.push(el('div', { class: 'root-sub', text: `已登记 Wiki：${registry.wikis.map((wiki) => wiki.name).join('、')}` }))
      }
    }
  }
  modal.append(manageSection('link', 'Wiki 工作区（openwiki link）', workspaceChildren))

  // --- static export ---
  const exportSelect = el('select', { class: 'wiki-select manage-export-select', 'aria-label': '选择要导出的 Wiki' })
  const exportable = state.wikis.filter((wiki) => wiki.initialized)
  for (const wiki of exportable) {
    exportSelect.append(el('option', { value: wiki.id, text: `${wiki.title || wiki.name} · ${wiki.pageCount || 0} 页` }))
  }
  // Sync the visible selection with the id the export actually submits: a
  // saved target that is no longer exportable falls back to the current
  // selection (a fresh option list makes the browser show the first entry —
  // the previously saved id must follow it, never stay stale or empty).
  if (state.manage.exportTarget && exportable.some((wiki) => wiki.id === state.manage.exportTarget)) {
    exportSelect.value = state.manage.exportTarget
  }
  state.manage.exportTarget = exportable.some((wiki) => wiki.id === exportSelect.value) ? exportSelect.value : ''
  exportSelect.addEventListener('change', () => { state.manage.exportTarget = exportSelect.value })
  modal.append(manageSection('download', '导出静态站点', [
    el('div', { class: 'root-sub', text: '运行 openwiki visualize --export，把选中的 Wiki 导出为可直接部署的静态目录（写入 WebGUI 状态目录 exports/）。' }),
    el('div', { class: 'manage-inline' },
      exportable.length ? exportSelect : el('span', { class: 'root-sub', text: '还没有可导出的 Wiki' }),
      el('button', {
        class: 'btn small primary',
        type: 'button',
        disabled: (!exportable.length || state.manage.exporting) ? true : null,
        onClick: () => manageExport(),
      }, icon('download', 12), state.manage.exporting ? '导出中…' : '导出'),
    ),
  ]))

  backdrop.append(modal)
  modalHost.append(backdrop)
}

function kvRow(labelText, valueText) {
  return el('div', { class: 'kv-row' }, el('span', { class: 'kv-label', text: labelText }), el('code', { class: 'kv-value', text: valueText }))
}


async function refreshAll() {
  clearAllCaches()
  state.loading.wikis = state.wikis.length === 0
  if (state.wikis.length) renderAll()
  await loadWikis()
  await applyRoute()
}

// Reload events carry a target wiki id (or '*' for everything). Events are
// accumulated across the debounce window so several projects changing at once
// all get their caches cleared — never just the currently selected one.
let pendingReloadTargets = null

function queueReloadTargets(target) {
  if (!target || target === '*') {
    pendingReloadTargets = '*'
  } else if (pendingReloadTargets !== '*') {
    if (!pendingReloadTargets) pendingReloadTargets = new Set()
    pendingReloadTargets.add(target)
  }
  scheduleSoftReload()
}

const scheduleSoftReload = debounce(() => {
  const targets = pendingReloadTargets || '*'
  pendingReloadTargets = null
  void softReload(targets)
}, 220)

async function softReload(targets = '*') {
  // Clear exactly what the event pointed at ('*' = everything); the current
  // wiki alone is not enough when the change happened on another project.
  if (targets === '*') clearAllCaches()
  else for (const wikiId of targets) invalidateWikiCache(wikiId)
  await loadWikis()
  void loadJobs()
  const wiki = state.wikis.find((item) => item.id === state.wikiId)
  if (!wiki) {
    clearAllCaches()
    await applyRoute()
    return
  }
  invalidateWikiCache(wiki.id)
  // A wiki directory switch changes page bodies and search snippets even when
  // the project id stays stable: re-run active search against the fresh graph.
  const affectsCurrent = targets === '*' || (targets instanceof Set && targets.has(wiki.id))
  if (affectsCurrent && state.query.trim()) {
    state.searchResults = null
    state.searchSeq += 1
    void runSearch()
  }
  if (state.modalOpen) {
    await loadRootsForModal()
    renderRootsModal()
  }
  await applyRoute()
}

function setLive(on) {
  if (!liveBtn) return
  liveBtn.classList.toggle('on', on)
  liveBtn.title = on ? '实时更新已连接（点击手动刷新）' : '实时更新重连中（点击手动刷新）'
}

function connectEvents() {
  try {
    events = new EventSource('api/events')
  } catch {
    setLive(false)
    return
  }
  events.addEventListener('hello', (event) => {
    setLive(true)
    try {
      const data = JSON.parse(event.data)
      if (data && data.activeJob) {
        upsertJob(data.activeJob)
        renderJobUi()
      }
    } catch {
      // Ignore malformed hello frames.
    }
  })
  events.addEventListener('reload', (event) => {
    setLive(true)
    let target = '*'
    try {
      const data = JSON.parse(event.data)
      if (data && typeof data.wiki === 'string' && data.wiki) target = data.wiki
    } catch {
      // Malformed frame: fall back to a full refresh.
    }
    queueReloadTargets(target)
  })
  events.addEventListener('job', (event) => {
    setLive(true)
    try {
      onJobEvent(JSON.parse(event.data))
    } catch {
      // Ignore malformed job frames.
    }
  })
  events.onopen = () => setLive(true)
  events.onerror = () => setLive(false)
}

// ------------------------------------------------------------------ shell

function onMainClick(event) {
  const target = event.target instanceof Element ? event.target : null
  if (!target) return
  const copyButton = target.closest('.code-copy')
  if (copyButton) {
    const index = Number(copyButton.dataset.codeIndex)
    const code = state.lastCodeBlocks[index]
    if (code !== undefined) copyText(code, '代码已复制')
    return
  }
  const copyCommand = target.closest('[data-copy]')
  if (copyCommand) {
    copyText(copyCommand.dataset.copy, '已复制到剪贴板')
    return
  }
  const anchor = target.closest('a.anchor-link')
  if (anchor) {
    event.preventDefault()
    const id = anchor.dataset.anchor || ''
    if (!id) return
    const heading = document.getElementById(id) || document.getElementById(decodeURIComponent(id))
    if (heading) heading.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }
}

function buildShell() {
  document.body.classList.toggle('embed', state.embed)
  appEl = document.getElementById('app')
  appEl.innerHTML = ''

  const menuBtn = el('button', { class: 'icon-btn menu-btn', type: 'button', title: '显示/隐藏侧栏', onClick: () => appEl.querySelector('.app').classList.toggle('side-collapsed') }, icon('menu', 18))
  wikiSelect = el('select', { class: 'wiki-select', title: '切换项目', 'aria-label': '切换项目', onChange: (event) => {
    const id = event.target.value
    if (id && id !== state.wikiId) navigate({ wikiId: id, view: 'pages', pageId: '' })
  } })
  searchInput = el('input', {
    class: 'search-input',
    type: 'text',
    placeholder: '搜索当前 Wiki 的页面…',
    autocomplete: 'off',
    spellcheck: 'false',
    'aria-label': '搜索页面',
    onInput: onSearchInput,
    onKeydown: onSearchKeyDown,
    onFocus: () => {
      if (state.searchResults && state.query.trim()) setSearchOpen(true)
      else if (state.query.trim()) void runSearch()
      renderSearchPanel()
    },
  })
  searchPanel = el('div', { class: 'search-panel hidden' })
  searchBox = el('div', { class: 'search-box' }, icon('search', 15), searchInput, el('span', { class: 'search-kbd', text: '/' }), searchPanel)

  liveBtn = el('button', { class: 'icon-btn live', type: 'button', title: '实时更新连接状态（点击手动刷新）', onClick: () => refreshAll() }, icon('refresh', 16))
  jobsBtn = el('button', { class: 'icon-btn jobs-btn', type: 'button', title: '任务中心（初始化 / 增量更新进度）', onClick: () => toggleJobPanel() }, icon('activity', 16), el('span', { class: 'jobs-btn-text', text: '任务' }))
  themeBtn = el('button', { class: 'icon-btn', type: 'button', title: '切换主题', onClick: cycleTheme })
  const rootsBtn = el('button', { class: 'icon-btn', type: 'button', title: '管理项目目录', onClick: openRootsModal }, icon('folder', 16), el('span', { class: 'btn-text', text: '项目目录' }))
  const manageBtn = el('button', { class: 'icon-btn', type: 'button', title: 'OpenWiki 管理：调度 / 集成 / 个人大脑 / 导出', onClick: openManageModal }, icon('gear', 16), el('span', { class: 'btn-text', text: '管理' }))
  const externalBtn = state.embed
    ? el('a', { class: 'icon-btn open-external-btn', href: './', target: '_blank', rel: 'noopener', title: '在新标签页打开' }, icon('external', 16))
    : null

  const topbar = el('header', { class: 'topbar' },
    menuBtn,
    el('div', { class: 'brand' }, icon('book', 20), el('span', { text: 'OpenWiki WebGUI' }), el('small', { text: '知识库工作台' })),
    wikiSelect,
    searchBox,
    el('div', { class: 'top-actions' }, liveBtn, jobsBtn, manageBtn, rootsBtn, themeBtn, externalBtn),
  )

  tabPages = el('button', { class: 'tab-btn active', type: 'button', onClick: () => switchView('pages') }, icon('book', 14), el('span', { text: '页面' }))
  tabGraph = el('button', { class: 'tab-btn', type: 'button', onClick: () => switchView('graph') }, icon('graph', 14), el('span', { text: '图谱' }))
  filterInput = el('input', {
    type: 'text',
    placeholder: '筛选页面标题、标签…',
    autocomplete: 'off',
    spellcheck: 'false',
    'aria-label': '筛选页面',
    onInput: () => {
      state.filter = filterInput.value
      renderSide()
    },
  })
  filterWrap = el('div', { class: 'side-filter' }, filterInput)
  sideList = el('div', { class: 'side-scroll' })
  side = el('aside', { class: 'side' }, el('div', { class: 'side-tabs' }, tabPages, tabGraph), filterWrap, sideList)
  projectBar = el('div', { class: 'project-bar hidden', 'aria-live': 'polite' })
  mainBody = el('div', { class: 'main-body' })
  main = el('main', { class: 'main' }, projectBar, mainBody)
  mainBody.addEventListener('click', onMainClick)

  jobDrawer = el('aside', { class: 'job-drawer hidden', 'aria-label': 'OpenWiki 任务' })
  modalHost = el('div', { id: 'modal-host' })
  toastHost = el('div', { class: 'toast-host' })

  appEl.append(el('div', { class: 'app' }, topbar, el('div', { class: 'workspace' }, side, main)), jobDrawer, modalHost, toastHost)
  if (window.innerWidth <= 860) appEl.querySelector('.app').classList.add('side-collapsed')
}

function bindGlobalEvents() {
  window.addEventListener('hashchange', () => {
    void applyRoute()
  })
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void handleWorkbenchReentry()
  })
  window.addEventListener('focus', () => {
    void handleWorkbenchReentry()
  })
  window.addEventListener('pageshow', () => {
    void handleWorkbenchReentry()
  })
  viewportCollapsed = !(window.innerWidth > 0 && window.innerHeight > 0)
  window.addEventListener('resize', trackViewportVisibility)
  document.addEventListener('mousedown', (event) => {
    if (!state.searchOpen) return
    if (searchBox && !searchBox.contains(event.target)) {
      setSearchOpen(false)
      renderSearchPanel()
    }
  })
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      if (state.modalOpen) {
        closeRootsModal()
        return
      }
      if (state.manageOpen) {
        closeManageModal()
        return
      }
      if (state.searchOpen) {
        closeSearchPanel()
        return
      }
      if (state.jobPanelOpen) {
        closeJobPanel()
        return
      }
    }
    if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const target = event.target
      const tag = target && target.tagName ? String(target.tagName).toLowerCase() : ''
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || (target && target.isContentEditable)) return
      if (state.modalOpen) return
      event.preventDefault()
      if (searchInput && !searchInput.disabled) searchInput.focus()
    }
  })
}

async function init() {
  buildShell()
  applyTheme()
  bindGlobalEvents()
  connectEvents()
  renderAll()
  await Promise.all([loadWikis(), loadJobs()])
  await resumeRunningProject({ initial: true })
  initialRouteReady = true
  await applyRoute()
  window.setInterval(tickElapsedLabels, 1000)
  if (state.embed) resolveExternalLink()
}

/**
 * In embed mode the page is served through the DSH same-origin route, which is
 * gated by the DSH host token — a plain browser tab cannot open it. Point the
 * "open in browser" button at the plugin's own loopback workbench instead
 * (same content, no DSH auth). Falls back silently when the standalone
 * listener is disabled (`listen: false`).
 */
async function resolveExternalLink() {
  const anchor = document.querySelector('.open-external-btn')
  if (!anchor) return
  try {
    const info = await api('api/health')
    if (info && info.ok && info.url && info.port) {
      anchor.href = `${info.url}${info.basePath || ''}/`
      anchor.title = `在系统浏览器中打开独立工作台（${anchor.href}，无需 DSH 登录）`
    }
  } catch {
    // Keep the same-origin fallback.
  }
}

void init()
