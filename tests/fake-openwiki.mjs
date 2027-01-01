#!/usr/bin/env node
/**
 * Fake OpenWiki CLI used by the self-test.
 *
 * Mimics the observable behaviour of `openwiki --print --init|--update`:
 *   - prints the lifecycle lines the real CLI prints to stdout
 *   - writes/updates `.run.json` (.run.json page queue) and `.last-update.json`
 *   - writes simple OKF pages under `openwiki/`
 *
 * Behaviour switches (marker files in the project root):
 *   __fake_fail__  fail after planning with an error on stderr
 *   __fake_slow__  longer delays so tests can observe running progress and cancel
 */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)
const kind = args.includes('--init') ? 'init' : args.includes('--update') ? 'update' : ''
const cwd = process.cwd()

// --- management subcommands used by lib/openwiki-manage.mjs tests ---
const sub = args[0]
if (sub === 'cron') {
  if (args[1] === 'list') {
    process.stdout.write([
      '',
      '==================',
      'OpenWiki Schedules',
      '==================',
      '1 connector schedule configured',
      '',
      '------------------',
      'Source : web-search',
      'Connector : web-search-1',
      '------------------',
      '  Schedule : daily at 08:30',
      '  Cron     : 30 8 * * *',
      '  Launchd  : loaded',
      '  Updated  : 2027-01-01T08:00:00.000Z',
      '',
      '----------------------',
      'Mac Wake Window',
      '----------------------',
      '  Status : not configured',
      '',
      '',
    ].join('\n'))
    process.exit(0)
  }
  const action = args[1]
  process.stdout.write(['', 'Cron update', '-----------', `  ${action === 'delete' ? 'Deleted' : action === 'pause' ? 'Paused' : 'Resumed'} : web-search-1`, '  Skipped  : none', ''].join('\n'))
  process.exit(0)
}
if (sub === 'integrations') {
  if (args[1] === 'list') {
    process.stdout.write(['bob\tnot-installed\tIBM Bob', 'codex\tinstalled\tCodex', 'claude\tnot-installed\tClaude Code'].join('\n'))
    process.exit(0)
  }
  const action = args[1]
  const host = args[2] || ''
  if (!['bob', 'codex', 'claude'].includes(host)) {
    process.stderr.write(`fake-openwiki: unknown integration host ${host}\n`)
    process.exit(2)
  }
  process.stdout.write(`fake-openwiki: ${action} ${host} ok\n`)
  process.exit(0)
}
if (sub === 'visualize') {
  const exportIndex = args.indexOf('--export')
  const wikiDir = args[1] && !args[1].startsWith('--') ? args[1] : 'openwiki'
  if (exportIndex === -1 || !args[exportIndex + 1]) {
    process.stderr.write('fake-openwiki: visualize requires --export <dir>\n')
    process.exit(2)
  }
  const outDir = args[exportIndex + 1]
  const pages = []
  const walk = (dir) => {
    let dirents = []
    try {
      dirents = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of dirents) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && entry.name.endsWith('.md') && entry.name !== 'INSTRUCTIONS.md' && entry.name !== 'log.md') pages.push(entry.name)
    }
  }
  walk(wikiDir)
  fs.mkdirSync(outDir, { recursive: true })
  fs.writeFileSync(path.join(outDir, 'index.html'), '<!doctype html><title>fake export</title>\n', 'utf8')
  fs.mkdirSync(path.join(outDir, 'assets'), { recursive: true })
  fs.writeFileSync(path.join(outDir, 'assets', 'app.js'), '/* fake */\n', 'utf8')
  fs.writeFileSync(path.join(outDir, 'pages.json'), `${JSON.stringify({ pages }, null, 2)}\n`, 'utf8')
  process.exit(0)
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  fs.renameSync(tmp, file)
}

function readHead() {
  try {
    const gitDir = path.join(cwd, '.git')
    const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim()
    if (head.startsWith('ref:')) {
      const ref = head.slice(4).trim()
      return fs.readFileSync(path.join(gitDir, ref), 'utf8').trim()
    }
    return head
  } catch {
    return 'f'.repeat(40)
  }
}

if (!kind) {
  process.stderr.write('fake-openwiki: expected --init or --update\n')
  process.exit(2)
}
if (!args.includes('--print')) {
  process.stderr.write('fake-openwiki: expected --print\n')
  process.exit(2)
}

fs.writeFileSync(path.join(cwd, '.fake-invocation.json'), `${JSON.stringify({ args, kind, cwd, at: new Date().toISOString() }, null, 2)}\n`, 'utf8')

const slow = fs.existsSync(path.join(cwd, '__fake_slow__'))
const shouldFail = fs.existsSync(path.join(cwd, '__fake_fail__'))
const delays = slow ? { planning: 650, page: 750, finalize: 300 } : { planning: 90, page: 130, finalize: 70 }

const wikiDir = path.join(cwd, 'openwiki')
fs.mkdirSync(wikiDir, { recursive: true })
const runFile = path.join(wikiDir, '.run.json')

const pagePlan = kind === 'init' ? ['index.md', 'concepts/alpha.md', 'concepts/beta.md'] : ['concepts/alpha.md', 'guide.md']
const startedAt = new Date().toISOString()

const runState = {
  schemaVersion: 1,
  runId: randomUUID(),
  mode: kind,
  phase: 'planning',
  startedAt,
  language: 'zh',
  languageChanged: false,
  requiredRewritePages: [],
  initialPages: pagePlan.map((page) => `/openwiki/${page}`),
  sourceFingerprint: `sha256:${'a'.repeat(64)}`,
  actor: { producerActor: 'fake-openwiki/0.0.1', metadataModel: 'fake-model' },
  previousLastUpdate: null,
  beforeContentSnapshot: '',
  preparedWiki: { generatedProvenance: [] },
}
writeJsonAtomic(runFile, runState)

process.stdout.write('Planning repository wiki\n')
await sleep(delays.planning)

if (shouldFail) {
  process.stderr.write('Error: fake model gateway rejected the request (simulated failure)\n')
  process.stderr.write('\nHow to fix\n')
  process.stderr.write('1. Check the provider credentials.\n')
  process.stderr.write('2. Re-run with --debug for details.\n')
  process.exit(1)
}

function titleFor(page) {
  if (page === 'index.md') return 'Files'
  const base = path.basename(page, '.md')
  return base.charAt(0).toUpperCase() + base.slice(1)
}

runState.phase = 'generating'
runState.plan = {
  pages: pagePlan.map((page) => ({
    id: randomUUID(),
    path: `/openwiki/${page}`,
    title: titleFor(page),
    purpose: 'fake page',
    seedPaths: [],
    relatedPages: [],
    instructions: [],
    status: 'pending',
  })),
  deletePages: [],
}
writeJsonAtomic(runFile, runState)

const total = pagePlan.length
for (let index = 0; index < total; index++) {
  const page = pagePlan[index]
  process.stdout.write(`Documenting page ${index + 1} of ${total} · ${page}\n`)
  await sleep(delays.page)
  const full = path.join(wikiDir, page)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  if (page === 'index.md') {
    fs.writeFileSync(
      full,
      ['---', 'okf_version: "0.1"', '---', '# Files', '', '- [Alpha 概念](concepts/alpha.md)', '- [Beta 概念](concepts/beta.md)', ''].join('\n'),
      'utf8',
    )
  } else if (kind === 'update' && fs.existsSync(full)) {
    fs.appendFileSync(full, `\n\nFake 增量更新内容 ${index + 1}。\n`)
  } else {
    const title = titleFor(page)
    fs.writeFileSync(
      full,
      [
        '---',
        'type: concept',
        `title: ${title}`,
        'description: Fake OpenWiki 页面',
        'tags: [fake]',
        '---',
        '',
        `# ${title}`,
        '',
        '由 fake-openwiki 生成的页面内容。',
        '',
        '[Home](../index.md)',
        '',
      ].join('\n'),
      'utf8',
    )
  }
  runState.plan.pages[index].status = 'complete'
  writeJsonAtomic(runFile, runState)
}

process.stdout.write('Finalizing repository wiki\n')
await sleep(delays.finalize)

writeJsonAtomic(path.join(wikiDir, '.last-update.json'), {
  updatedAt: new Date().toISOString(),
  command: kind,
  gitHead: readHead(),
  model: 'fake-model',
  status: 'complete',
  language: 'zh',
})
try {
  fs.rmSync(runFile, { force: true })
} catch {
  // Already removed.
}
process.stdout.write(`Fake OpenWiki ${kind} finished: ${total} pages\n`)
process.exit(0)
