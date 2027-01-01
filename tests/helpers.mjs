/**
 * Test fixtures for the self-test: a small but realistic OpenWiki directory
 * using the OKF frontmatter OpenWiki emits.
 */
import fs from 'node:fs'
import path from 'node:path'

export function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content, 'utf8')
}

/**
 * Create `<repoRoot>/openwiki/` with 4 pages (index, guide, concepts/alpha,
 * concepts/beta) plus the INSTRUCTIONS.md scaffolding file.
 *
 * @param {string} repoRoot
 * @returns {string} repoRoot
 */
export function buildGraphFixture(repoRoot) {
  const wiki = path.join(repoRoot, 'openwiki')
  write(
    path.join(wiki, 'INSTRUCTIONS.md'),
    '# Instructions\n\nScaffolding brief that must never appear as a wiki page.\n',
  )
  write(
    path.join(wiki, 'index.md'),
    [
      '---',
      'okf_version: "0.1"',
      '---',
      '# Files',
      '',
      '- [Guide 指南](guide.md) — 起步指南',
      '- [Alpha 概念](concepts/alpha.md) — 核心概念',
      '',
    ].join('\n'),
  )
  write(
    path.join(wiki, 'guide.md'),
    [
      '---',
      'type: guide',
      'title: Guide 指南',
      'description: 指导页面',
      'tags: [guide, start]',
      'verified:',
      '  - by: openwiki/test',
      '    at: 2026-12-21T00:00:00.000Z',
      'sources:',
      '  - id: source-1',
      '    resource: repo://README.md',
      'generated: { by: openwiki/test, at: 2026-12-21T00:00:00.000Z }',
      '---',
      '',
      '# Guide 指南',
      '',
      'Guide 正文：先看 [Alpha](concepts/alpha.md#section)，再回到 [Home](index.md)。',
      '',
      '## 小节一',
      '',
      '- 第一项',
      '- 第二项',
      '',
      '```js',
      'console.log("guide")',
      '```',
      '',
    ].join('\n'),
  )
  write(
    path.join(wiki, 'concepts', 'alpha.md'),
    [
      '---',
      'type: concept',
      'title: "Alpha 概念"',
      'description: Alpha 的说明',
      'tags: [concept, alpha]',
      'sources:',
      '  - id: source-2',
      '    resource: repo://src/alpha.py',
      '---',
      '',
      'Alpha 正文，包含 检索词 以便测试搜索。',
      '',
      '继续阅读 [Beta](beta.md) 或 [Home](../index.md)。',
      '',
    ].join('\n'),
  )
  write(
    path.join(wiki, 'concepts', 'beta.md'),
    [
      '---',
      'type: concept',
      'title: Beta 概念',
      'tags: [concept, beta]',
      '---',
      '',
      'Beta 正文，关联 [Alpha](alpha.md)。',
      '',
    ].join('\n'),
  )
  write(path.join(repoRoot, 'README.md'), '# sample repo\n')
  return repoRoot
}
