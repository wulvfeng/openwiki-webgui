/**
 * OpenWiki OKF frontmatter parsing.
 *
 * OpenWiki writes YAML front matter on concept pages (`type`, `title`,
 * `description`, `tags`, `sources`, `verified`, `generated`, ...). The full
 * YAML grammar is unnecessary here; this module parses the subset OpenWiki
 * emits: nested mappings, block sequences (including sequences of mappings),
 * inline `[a, b]` arrays, inline `{k: v}` mappings, quoted and plain scalars.
 *
 * Zero dependencies.
 */

const CLOSING_FENCE = /^(---|\.\.\.)\s*$/

/**
 * Split a markdown document into its frontmatter map and body.
 *
 * @param {string} raw
 * @returns {{ meta: Record<string, unknown>, body: string }}
 */
export function splitFrontmatter(raw) {
  const text = String(raw ?? '').replace(/^\uFEFF/, '')
  if (!text.startsWith('---')) return { meta: {}, body: text }
  const lines = text.split(/\r?\n/)
  if (lines[0].trim() !== '---') return { meta: {}, body: text }
  let end = -1
  for (let i = 1; i < lines.length; i++) {
    if (CLOSING_FENCE.test(lines[i])) {
      end = i
      break
    }
  }
  if (end === -1) return { meta: {}, body: text }
  const block = lines.slice(1, end).join('\n')
  const body = lines.slice(end + 1).join('\n')
  return { meta: parseYamlSubset(block), body }
}

/**
 * Strip a single pair of matching surrounding quotes.
 *
 * @param {string} value
 * @returns {string}
 */
export function stripQuotes(value) {
  const text = String(value).trim()
  if (text.length >= 2) {
    const first = text[0]
    const last = text[text.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return text.slice(1, -1)
    }
  }
  return text
}

/**
 * Flow-collection aware split: split on commas that are not nested inside
 * quotes, brackets or braces.
 *
 * @param {string} text
 * @returns {string[]}
 */
function splitFlow(text) {
  const parts = []
  let current = ''
  let quote = ''
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      current += ch
      if (ch === '\\' && quote === '"' && i + 1 < text.length) {
        current += text[++i]
      } else if (ch === quote) {
        quote = ''
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
      continue
    }
    if (ch === '[' || ch === '{') depth++
    else if (ch === ']' || ch === '}') depth--
    if (ch === ',' && depth === 0) {
      if (current.trim()) parts.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  if (current.trim()) parts.push(current.trim())
  return parts
}

/**
 * Parse one scalar / inline collection value.
 *
 * @param {string} raw
 * @returns {unknown}
 */
function parseScalar(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') return ''
  const first = text[0]
  const last = text[text.length - 1]
  if (first === '"' && last === '"' && text.length >= 2) {
    return text
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\n/g, '\n')
      .replace(/\\t/g, '\t')
      .replace(/\\\\/g, '\\')
  }
  if (first === "'" && last === "'" && text.length >= 2) {
    return text.slice(1, -1).replace(/''/g, "'")
  }
  if (first === '[' && last === ']') {
    const inner = text.slice(1, -1)
    if (!inner.trim()) return []
    return splitFlow(inner).map((item) => parseScalar(item))
  }
  if (first === '{' && last === '}') {
    const inner = text.slice(1, -1)
    const map = {}
    if (!inner.trim()) return map
    for (const part of splitFlow(inner)) {
      const colon = findMappingColon(part)
      if (colon === -1) continue
      const key = stripQuotes(part.slice(0, colon).trim())
      map[key] = parseScalar(part.slice(colon + 1))
    }
    return map
  }
  if (text === 'true') return true
  if (text === 'false') return false
  if (text === 'null' || text === '~') return null
  return text
}

/**
 * Index of the first `:` that separates a mapping key from its value.
 * Quoted keys and URLs (`https://...`) must not be split on their colon.
 *
 * @param {string} text
 * @returns {number}
 */
function findMappingColon(text) {
  let quote = ''
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === '\\' && quote === '"') i++
      else if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === ':') {
      const next = text[i + 1]
      if (next === undefined || /\s/.test(next)) return i
    }
  }
  return -1
}

/**
 * Parse the YAML subset block into plain JS values.
 *
 * @param {string} block
 * @returns {Record<string, unknown>}
 */
export function parseYamlSubset(block) {
  const lines = []
  for (const rawLine of String(block ?? '').split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const indent = rawLine.match(/^[ \t]*/)[0].replace(/\t/g, '  ').length
    lines.push({ indent, text: trimmed })
  }
  if (!lines.length) return {}
  const [value] = parseNode(lines, 0, lines[0].indent)
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function isSeqLine(text) {
  return text === '-' || text.startsWith('- ')
}

function parseNode(lines, index, indent) {
  if (index >= lines.length) return [null, index]
  if (isSeqLine(lines[index].text)) return parseSequence(lines, index, indent)
  return parseMapping(lines, index, indent)
}

function parseMapping(lines, index, indent) {
  const result = {}
  let i = index
  while (i < lines.length && lines[i].indent === indent && !isSeqLine(lines[i].text)) {
    const text = lines[i].text
    const colon = findMappingColon(text)
    if (colon === -1) {
      i++
      continue
    }
    const key = stripQuotes(text.slice(0, colon).trim())
    const rest = text.slice(colon + 1).trim()
    i++
    if (rest !== '') {
      result[key] = parseScalar(rest)
      continue
    }
    if (i < lines.length && lines[i].indent > indent) {
      const [value, next] = parseNode(lines, i, lines[i].indent)
      result[key] = value
      i = next
    } else if (i < lines.length && lines[i].indent === indent && isSeqLine(lines[i].text)) {
      // YAML allows block sequences at the same indentation as their key.
      const [value, next] = parseSequence(lines, i, indent)
      result[key] = value
      i = next
    } else {
      result[key] = ''
    }
  }
  return [result, i]
}

function parseSequence(lines, index, indent) {
  const result = []
  let i = index
  while (i < lines.length && lines[i].indent === indent && isSeqLine(lines[i].text)) {
    const text = lines[i].text
    const rest = text === '-' ? '' : text.slice(2).trim()
    i++
    if (rest === '') {
      if (i < lines.length && lines[i].indent > indent) {
        const [value, next] = parseNode(lines, i, lines[i].indent)
        result.push(value)
        i = next
      } else {
        result.push(null)
      }
      continue
    }
    const colon = /^["']/.test(rest) || rest.startsWith('{') || rest.startsWith('[') ? -1 : findMappingColon(rest)
    if (colon !== -1) {
      // Sequence item that is a mapping: `- id: foo` followed by sibling keys
      // at a deeper indentation.
      const item = {}
      const key = stripQuotes(rest.slice(0, colon).trim())
      const valueText = rest.slice(colon + 1).trim()
      item[key] = valueText === '' ? '' : parseScalar(valueText)
      if (i < lines.length && lines[i].indent > indent) {
        const [more, next] = parseMapping(lines, i, lines[i].indent)
        Object.assign(item, more)
        i = next
      }
      result.push(item)
    } else {
      result.push(parseScalar(rest))
    }
  }
  return [result, i]
}
