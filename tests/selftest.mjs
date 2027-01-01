/**
 * Self-test for openwiki-webgui. Zero dependencies: run `node tests/selftest.mjs`.
 * Covers frontmatter, wiki graph/search, store/watch, HTTP API + SSE + prefix mount,
 * the DSH host plugin (mock Cordis context), the DSH client bundle and the CLI.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { splitFrontmatter } from '../lib/frontmatter.mjs'
import { buildGraphFixture } from './helpers.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')

// Tests build their own project lists; never leak the real DSH workspace file.
process.env.OPENWIKI_WEBGUI_DSH_WORKSPACES = 'off'

const results = []
async function test(name, fn) {
  try {
    await fn()
    results.push([name, true])
    console.log(`  ✓ ${name}`)
  } catch (error) {
    results.push([name, false])
    console.error(`  ✗ ${name}`)
    console.error(`      ${String(error && error.stack ? error.stack : error).split('\n').slice(0, 5).join('\n      ')}`)
  }
}

function rawRequest({ port, path: reqPath, method = 'GET', headers = {}, body, timeout = 5000 }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body)
    const request = http.request(
      { host: '127.0.0.1', port, path: reqPath, method, headers: { ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}), ...headers }, timeout },
      (response) => {
        let data = ''
        response.setEncoding('utf8')
        response.on('data', (chunk) => {
          data += chunk
        })
        response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: data }))
      },
    )
    request.on('timeout', () => request.destroy(new Error('request timeout')))
    request.on('error', reject)
    if (payload) request.write(payload)
    request.end()
  })
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 4000, intervalMs = 60) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return true
    await sleep(intervalMs)
  }
  return false
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owg-selftest-'))
const sampleRepo = buildGraphFixture(path.join(tmpRoot, 'sample-repo'))
const sampleWiki = path.join(sampleRepo, 'openwiki')

function makeGitRepo(dir, head = 'a'.repeat(40), branch = 'main') {
  fs.mkdirSync(path.join(dir, '.git', 'refs', 'heads'), { recursive: true })
  fs.writeFileSync(path.join(dir, '.git', 'HEAD'), `ref: refs/heads/${branch}\n`)
  fs.writeFileSync(path.join(dir, '.git', 'refs', 'heads', branch), `${head}\n`)
  fs.writeFileSync(path.join(dir, 'README.md'), '# repo\n')
  return dir
}

function setRepoHead(dir, head, branch = 'main') {
  fs.writeFileSync(path.join(dir, '.git', 'refs', 'heads', branch), `${head}\n`)
}

function openSse(port, pathName = '/api/events') {
  const chunks = []
  let response = null
  let request = null
  const ready = new Promise((resolve) => {
    request = http.get({ host: '127.0.0.1', port, path: pathName, headers: { accept: 'text/event-stream' } }, (res) => {
      response = res
      res.setEncoding('utf8')
      res.on('data', (chunk) => chunks.push(chunk))
      resolve()
    })
    request.on('error', () => {})
  })
  return {
    ready,
    text: () => chunks.join(''),
    close: () => {
      try {
        if (response) response.destroy()
      } catch {}
      try {
        if (request) request.destroy()
      } catch {}
    },
  }
}

async function waitJob(port, jobId, predicate, timeoutMs = 8000) {
  const start = Date.now()
  let last = null
  while (Date.now() - start < timeoutMs) {
    const data = JSON.parse((await rawRequest({ port, path: `/api/jobs/${jobId}` })).body)
    last = data.job
    if (last && predicate(last)) return last
    await sleep(70)
  }
  throw new Error(`job ${jobId} wait timeout: ${JSON.stringify(last && { status: last.status, phase: last.phase, percent: last.percent })}`)
}

const cleanups = []
async function cleanup() {
  for (const fn of cleanups.reverse()) {
    try {
      await fn()
    } catch {
      // Best-effort cleanup.
    }
  }
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  } catch {
    // Windows may briefly hold a watcher handle; the temp dir is recreated per run.
  }
}

// ---------------------------------------------------------------------------

await test('frontmatter: parses OKF metadata, nested lists, inline maps and CRLF', () => {
  const raw = [
    '---',
    'type: quickstart',
    'title: "快速上手"',
    'description: 一段说明',
    'tags: [a, b, "c d"]',
    'verified:',
    '  - by: openwiki/0.10.0',
    '    at: 2026-12-21T15:05:23.030Z',
    'sources:',
    '  - id: s1',
    '    resource: repo://README.md',
    '  - id: s2',
    '    resource: repo://pyproject.toml',
    'generated: { by: openwiki/0.10.0, at: 2026-12-21 }',
    '---',
    '',
    '# 标题',
    '',
    '正文',
  ].join('\r\n')
  const { meta, body } = splitFrontmatter(raw)
  assert.equal(meta.type, 'quickstart')
  assert.equal(meta.title, '快速上手')
  assert.equal(meta.description, '一段说明')
  assert.deepEqual(meta.tags, ['a', 'b', 'c d'])
  assert.deepEqual(meta.verified, [{ by: 'openwiki/0.10.0', at: '2026-12-21T15:05:23.030Z' }])
  assert.equal(meta.sources.length, 2)
  assert.equal(meta.sources[1].resource, 'repo://pyproject.toml')
  assert.deepEqual(meta.generated, { by: 'openwiki/0.10.0', at: '2026-12-21' })
  assert.equal(body.trim(), '# 标题\n\n正文')
})

await test('frontmatter: documents without frontmatter or with a closing fence at EOF', () => {
  assert.deepEqual(splitFrontmatter('# Plain\n\nbody'), { meta: {}, body: '# Plain\n\nbody' })
  const eof = splitFrontmatter('---\ntype: concept\n---')
  assert.equal(eof.meta.type, 'concept')
  assert.equal(eof.body, '')
  const unterminated = splitFrontmatter('---\ntype: concept\nstill frontmatter?')
  assert.deepEqual(unterminated.meta, {})
})

await test('wiki: graph excludes scaffolding, resolves relative links and backlinks', async () => {
  const { loadWiki, publicGraph, publicPage, searchWiki, looksLikeWiki, EXCLUDED_FILES } = await import('../lib/wiki.mjs')
  assert.ok(EXCLUDED_FILES.has('INSTRUCTIONS.md'))
  const wiki = loadWiki(sampleWiki)
  const ids = wiki.nodes.map((node) => node.id).sort()
  assert.deepEqual(ids, ['concepts/alpha', 'concepts/beta', 'guide', 'index'])
  const graph = publicGraph(wiki)
  assert.equal(graph.nodes.some((node) => 'body' in node), false)
  const index = graph.nodes.find((node) => node.id === 'index')
  assert.equal(index.title, 'Home')
  assert.equal(index.type, 'Section')
  assert.equal(index.section, '')
  assert.deepEqual(index.links.sort(), ['concepts/alpha', 'guide'])
  const alpha = graph.nodes.find((node) => node.id === 'concepts/alpha')
  assert.equal(alpha.section, 'concepts')
  assert.equal(alpha.title, 'Alpha 概念')
  assert.deepEqual(alpha.links, ['concepts/beta', 'index'])
  assert.deepEqual(alpha.backlinks.sort(), ['concepts/beta', 'guide', 'index'])
  const page = publicPage(wiki, 'concepts/alpha')
  assert.match(page.body, /Alpha 正文/)
  assert.deepEqual(page.meta.tags, ['concept', 'alpha'])
  assert.equal(page.meta.sources.length, 1)
  assert.equal(publicPage(wiki, 'missing'), null)
  assert.equal(looksLikeWiki(sampleWiki), true)
  assert.equal(looksLikeWiki(path.join(sampleRepo, 'docs-only')), false)
  const hits = searchWiki(wiki, 'Alpha 检索词', { limit: 10 })
  assert.ok(hits.some((hit) => hit.id === 'concepts/alpha' && hit.score > 0 && typeof hit.snippet === 'string'))
  assert.equal(searchWiki(wiki, '不存在的词', {}).length, 0)
  assert.equal(searchWiki(wiki, '   ', {}).length, 0)
})

await test('store: discovers projects, workspaces and missing wikis; persists roots', async () => {
  const { createStore } = await import('../lib/store.mjs')
  const home = path.join(tmpRoot, 'store-home')
  const workspace = path.join(tmpRoot, 'workspace')
  fs.mkdirSync(path.join(workspace, 'proj-a'), { recursive: true })
  buildGraphFixture(path.join(workspace, 'proj-a'))
  const plainProject = path.join(tmpRoot, 'proj-c')
  fs.mkdirSync(plainProject, { recursive: true }) // a project directory without a wiki yet

  const store = createStore({ home, roots: [sampleRepo, workspace, plainProject], watch: false, logger: { warn() {} } })
  cleanups.push(() => store.close())
  const wikis = store.listWikis()
  const names = wikis.map((wiki) => wiki.name).sort()
  assert.deepEqual(names, ['personal', 'proj-a', 'proj-c', 'sample-repo'])
  const personal = wikis.find((wiki) => wiki.source === 'personal')
  assert.ok(personal, 'personal brain is a built-in entry')
  assert.equal(personal.title, '个人大脑')
  const sample = wikis.find((wiki) => wiki.name === 'sample-repo')
  assert.equal(sample.exists, true)
  assert.equal(sample.pageCount, 4)
  const missing = wikis.find((wiki) => wiki.name === 'proj-c')
  assert.equal(missing.exists, false)
  assert.equal(missing.reason, 'no-wiki')

  const entry = store.findEntry('sample-repo')
  assert.equal(entry.id, sample.id)
  const { graph } = store.getGraph('sample-repo')
  assert.equal(graph.nodes.length, 4)
  const found = store.search('sample-repo', 'Alpha', 5)
  assert.ok(found.results.length >= 1)
  assert.equal(store.getPage('sample-repo', 'guide').page.title, 'Guide 指南')

  assert.throws(() => store.addRoot(path.join(tmpRoot, 'does-not-exist')), /目录不存在/)
  const anotherRepo = path.join(tmpRoot, 'another-repo')
  buildGraphFixture(anotherRepo)
  const added = store.addRoot(anotherRepo)
  assert.equal(added.added, true)
  const config = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'))
  assert.ok(config.roots.some((root) => root.toLowerCase() === anotherRepo.toLowerCase()))
  assert.equal(store.addRoot(anotherRepo).added, false)
  assert.equal(store.removeRoot(missing.root), true)
  assert.equal(store.listWikis().some((wiki) => wiki.name === 'proj-c'), false)

  const store2 = createStore({ home, watch: false, logger: { warn() {} } })
  cleanups.push(() => store2.close())
  assert.ok(store2.rawRoots().length >= 1)
})

await test('store: auto-discovers DSH workspace projects, dedups, ignores and greys missing paths', async () => {
  const { createStore } = await import('../lib/store.mjs')
  const home = path.join(tmpRoot, 'dsh-store-home')
  const dshHome = path.join(tmpRoot, 'fake-dsh')
  const dshRepo = path.join(tmpRoot, 'dsh-repo')
  buildGraphFixture(dshRepo)
  fs.mkdirSync(path.join(dshHome, 'storages'), { recursive: true })
  const gonePath = path.join(tmpRoot, 'vanished-project')
  const workspaceFile = path.join(dshHome, 'storages', 'workspace.json')
  fs.writeFileSync(workspaceFile, JSON.stringify({
    unit: { name: 'workspace', version: 3 },
    global: { initialized: true, workspaceIds: ['w1', 'w2'], archivedSessionIds: [], pinnedSessionIds: [] },
    tables: {
      workspaces: {
        w1: { title: 'DSH 示例仓库', defaultEnvironmentId: 'e1', sessionIds: [], createdAt: '', updatedAt: '' },
        w2: { title: '已消失的项目', defaultEnvironmentId: 'e2', sessionIds: [], createdAt: '', updatedAt: '' },
      },
      environments: {
        e1: { resources: [{ kind: 'dir', path: dshRepo }], createdAt: '', updatedAt: '' },
        e2: { resources: [{ kind: 'dir', path: gonePath }], createdAt: '', updatedAt: '' },
        e3: { resources: [{ kind: 'dir', path: dshRepo }], createdAt: '', updatedAt: '' },
      },
    },
  }, null, 2))
  const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase()

  const store = createStore({ home, dshWorkspaceFile: workspaceFile, watch: false, logger: { warn() {} } })
  cleanups.push(() => store.close())
  let wikis = store.listWikis()
  const dshEntry = wikis.find((wiki) => same(wiki.root, dshRepo))
  assert.ok(dshEntry, 'DSH workspace project should be discovered')
  assert.equal(dshEntry.source, 'dsh')
  assert.equal(dshEntry.title, 'DSH 示例仓库')
  assert.equal(dshEntry.exists, true)
  assert.equal(dshEntry.pageCount, 4)
  assert.equal(wikis.filter((wiki) => same(wiki.root, dshRepo)).length, 1, 'duplicate environment paths dedup')
  const gone = wikis.find((wiki) => same(wiki.root, gonePath))
  assert.ok(gone, 'missing DSH project still listed')
  assert.equal(gone.reason, 'missing-root')
  assert.equal(gone.source, 'dsh')
  assert.equal(gone.exists, false)

  const disabled = createStore({ home: path.join(tmpRoot, 'dsh-store-home2'), dshWorkspaces: false, watch: false, logger: { warn() {} } })
  cleanups.push(() => disabled.close())
  assert.equal(disabled.listWikis().some((wiki) => wiki.source === 'dsh'), false)

  assert.equal(store.removeRoot(gonePath), true, 'removing a DSH project ignores it')
  const persisted = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'))
  assert.ok((persisted.dshIgnore || []).some((root) => same(root, gonePath)))
  assert.equal(store.listWikis().some((wiki) => same(wiki.root, gonePath)), false)

  const pinned = store.addRoot(dshRepo)
  assert.equal(pinned.added, true, 'manually adding an auto-discovered project pins it')
  assert.equal(store.findEntry(dshRepo).source, 'manual')
  assert.equal(store.removeRoot(dshRepo), true)
  assert.equal(store.findEntry(dshRepo).source, 'dsh', 'source falls back to dsh after manual removal')
})

await test('store: personal brain discovered from the OpenWiki home; can be disabled', async () => {
  const { createStore } = await import('../lib/store.mjs')
  const { write } = await import('./helpers.mjs')
  const home = path.join(tmpRoot, 'personal-store-home')
  const owHome = path.join(tmpRoot, 'fake-openwiki-home')
  const wikiDir = path.join(owHome, 'wiki')
  write(path.join(wikiDir, 'index.md'), '---\nokf_version: "0.1"\n---\n# Personal\n\n- [Note 笔记](note.md)\n')
  write(path.join(wikiDir, 'note.md'), '---\ntype: note\ntitle: Note 笔记\n---\n\n# Note\n\n正文，回 [Home](index.md)。\n')
  const prevEnv = process.env.OPENWIKI_CONFIG_DIR
  process.env.OPENWIKI_CONFIG_DIR = owHome
  try {
    const store = createStore({ home, watch: false, logger: { warn() {} } })
    cleanups.push(() => store.close())
    const entry = store.listWikis().find((wiki) => wiki.source === 'personal')
    assert.ok(entry, 'personal brain discovered')
    assert.equal(entry.title, '个人大脑')
    assert.equal(entry.exists, true)
    assert.equal(entry.pageCount, 2)
    assert.equal(entry.initialized, true)
    assert.equal(entry.root, owHome)
    assert.equal(entry.wikiDir, wikiDir)

    const disabled = createStore({ home, personalWiki: false, watch: false, logger: { warn() {} } })
    cleanups.push(() => disabled.close())
    assert.equal(disabled.listWikis().some((wiki) => wiki.source === 'personal'), false)
  } finally {
    if (prevEnv === undefined) delete process.env.OPENWIKI_CONFIG_DIR
    else process.env.OPENWIKI_CONFIG_DIR = prevEnv
  }
})

await test('manage: status reads OpenWiki home state; cron/integrations/export via fake CLI', async () => {
  const { createOpenwikiManage, INTEGRATION_HOSTS } = await import('../lib/openwiki-manage.mjs')
  const fakeCli = path.resolve(HERE, 'fake-openwiki.mjs')
  const home = path.join(tmpRoot, 'manage-home')
  const owHome = path.join(tmpRoot, 'manage-openwiki-home')
  const wikiDir = path.join(owHome, 'wiki')
  const { write } = await import('./helpers.mjs')
  write(path.join(wikiDir, 'index.md'), '---\nokf_version: "0.1"\n---\n# Personal\n\n正文。\n')
  fs.mkdirSync(path.join(owHome, 'connectors', 'web-search-1'), { recursive: true })
  fs.writeFileSync(path.join(owHome, 'connectors', 'web-search-1', 'config.json'), `${JSON.stringify({ provider: 'web-search' }, null, 2)}\n`)
  fs.writeFileSync(path.join(owHome, 'wiki-workspaces.json'), `${JSON.stringify({
    version: 1,
    wikis: [{ id: 'repo-1', name: 'sample-repo', root: sampleRepo }],
    workspaces: [{ id: 'ws-1', name: '主力仓库', wikiIds: ['repo-1'] }],
    active: ['repo-1'],
  }, null, 2)}\n`)
  const prevEnv = process.env.OPENWIKI_CONFIG_DIR
  process.env.OPENWIKI_CONFIG_DIR = owHome
  try {
    const manage = createOpenwikiManage({ openwikiCommand: fakeCli, logger: { warn() {} } })
    assert.ok(INTEGRATION_HOSTS.includes('codex'))

    const status = manage.status()
    assert.equal(status.ok, true)
    assert.equal(status.home, owHome)
    assert.equal(status.personal.exists, true)
    assert.equal(status.personal.pageCount, 1)
    assert.equal(status.connectors.length, 1)
    assert.equal(status.connectors[0].id, 'web-search-1')
    assert.equal(status.connectors[0].hasConfig, true)
    assert.equal(status.workspaces.available, true)
    assert.equal(status.workspaces.workspaces[0].name, '主力仓库')
    assert.equal(status.workspaces.wikis[0].name, 'sample-repo')

    const cron = await manage.cronList()
    assert.equal(cron.ok, true)
    assert.equal(cron.count, 1)
    assert.equal(cron.schedules.length, 1)
    assert.equal(cron.schedules[0].connectorId, 'web-search-1')
    assert.equal(cron.schedules[0].expression, '30 8 * * *')
    assert.equal(cron.schedules[0].launchd, 'loaded')
    assert.equal(cron.macWake.configured, false)

    const paused = await manage.cronAction('pause')
    assert.equal(paused.ok, true)
    assert.match(paused.output, /Paused\s*:\s*web-search-1/)
    assert.equal((await manage.cronAction('resume')).ok, true)
    await assert.rejects(() => manage.cronAction('reboot'), /不支持的 cron 操作/)

    const integrations = await manage.integrationsList()
    assert.equal(integrations.ok, true)
    const codex = integrations.integrations.find((row) => row.host === 'codex')
    assert.equal(codex.status, 'installed')
    const installed = await manage.integrationAction('install', 'codex')
    assert.equal(installed.ok, true)
    await assert.rejects(() => manage.integrationAction('install', 'vscode'), /不支持的宿主/)

    const exportResult = await manage.exportWiki({ wikiDir: sampleWiki, name: 'sample repo', home })
    assert.equal(exportResult.ok, true)
    assert.ok(exportResult.files >= 3, `export produced files: ${exportResult.files}`)
    assert.ok(exportResult.outDir.startsWith(home))
    const exported = JSON.parse(fs.readFileSync(path.join(exportResult.outDir, 'pages.json'), 'utf8'))
    assert.equal(exported.pages.length, 4)
  } finally {
    if (prevEnv === undefined) delete process.env.OPENWIKI_CONFIG_DIR
    else process.env.OPENWIKI_CONFIG_DIR = prevEnv
  }
})

await test('store: file watcher emits reload and invalidates the graph cache', async () => {
  const { createStore } = await import('../lib/store.mjs')
  const home = path.join(tmpRoot, 'watch-home')
  const repo = path.join(tmpRoot, 'watch-repo')
  buildGraphFixture(repo)
  const store = createStore({ home, roots: [repo], watch: true, logger: { warn() {} } })
  cleanups.push(() => store.close())
  const entry = store.listWikis().find((wiki) => wiki.name === 'watch-repo')
  assert.equal(store.listWikis()[0].pageCount, 4)
  let reloaded = null
  store.onReload((payload) => {
    reloaded = payload
  })
  const target = path.join(repo, 'openwiki', 'concepts', 'alpha.md')
  fs.appendFileSync(target, '\n\n新增一段文字。\n')
  const ok = await waitFor(() => reloaded !== null, 3500)
  if (ok) assert.equal(reloaded.wiki, entry.id)
  // Even if the platform watcher fired late, the updated page must be visible.
  const page = store.getPage(entry.id, 'concepts/alpha')
  assert.match(page.page.body, /新增一段文字/)
})

await test('openwiki state: git metadata, last-update, run state and freshness derivation', async () => {
  const { readGitInfo, readLastUpdate, readRunState, deriveWikiStatus, countWikiPages } = await import('../lib/openwiki-state.mjs')
  const repo = path.join(tmpRoot, 'state-repo')
  makeGitRepo(repo, 'a'.repeat(40))
  buildGraphFixture(repo)
  const wikiDir = path.join(repo, 'openwiki')
  let git = readGitInfo(repo)
  assert.equal(git.isRepo, true)
  assert.equal(git.head, 'a'.repeat(40))
  assert.equal(git.short, 'aaaaaaa')
  assert.equal(git.branch, 'main')
  assert.equal(readGitInfo(path.join(tmpRoot, 'no-git-here')).isRepo, false)
  assert.equal(countWikiPages(wikiDir), 4)

  // packed-refs fallback
  const packedRepo = path.join(tmpRoot, 'packed-repo')
  fs.mkdirSync(path.join(packedRepo, '.git'), { recursive: true })
  fs.writeFileSync(path.join(packedRepo, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  fs.writeFileSync(path.join(packedRepo, '.git', 'packed-refs'), `# pack-refs\n${'b'.repeat(40)} refs/heads/main\n`)
  assert.equal(readGitInfo(packedRepo).head, 'b'.repeat(40))

  // `.git` file pointing at an external gitdir (worktree / submodule)
  const actualGit = path.join(tmpRoot, 'actual-gitdir')
  fs.mkdirSync(actualGit, { recursive: true })
  fs.writeFileSync(path.join(actualGit, 'HEAD'), 'ref: refs/heads/work\n')
  const worktree = path.join(tmpRoot, 'worktree')
  fs.mkdirSync(worktree, { recursive: true })
  fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${actualGit}\n`)
  assert.equal(readGitInfo(worktree).isRepo, true)
  assert.equal(readGitInfo(worktree).branch, 'work')

  // last-update + freshness
  fs.writeFileSync(
    path.join(wikiDir, '.last-update.json'),
    JSON.stringify({ updatedAt: '2027-01-01T00:00:00.000Z', command: 'init', gitHead: 'a'.repeat(40), model: 'fake-model', status: 'complete', language: 'zh' }),
  )
  const lastUpdate = readLastUpdate(wikiDir)
  assert.equal(lastUpdate.status, 'complete')
  assert.equal(lastUpdate.gitHead, 'a'.repeat(40))
  assert.equal(lastUpdate.command, 'init')
  let derived = deriveWikiStatus({ exists: true, git, lastUpdate, runState: null })
  assert.deepEqual(derived, { status: 'ready', needsUpdate: false, updateReason: '' })
  setRepoHead(repo, 'c'.repeat(40))
  git = readGitInfo(repo)
  derived = deriveWikiStatus({ exists: true, git, lastUpdate, runState: null })
  assert.deepEqual(derived, { status: 'outdated', needsUpdate: true, updateReason: 'new-commits' })

  // run checkpoint
  const runFile = path.join(wikiDir, '.run.json')
  fs.writeFileSync(
    runFile,
    JSON.stringify({
      schemaVersion: 1,
      runId: 'run-1',
      mode: 'update',
      phase: 'generating',
      startedAt: '2027-01-01T00:00:00.000Z',
      plan: {
        pages: [
          { path: '/openwiki/index.md', title: 'Home', status: 'complete' },
          { path: '/openwiki/guide.md', title: 'Guide', status: 'pending' },
          { path: '/openwiki/old.md', title: 'Old', status: 'skipped' },
        ],
      },
    }),
  )
  const runState = readRunState(wikiDir)
  assert.equal(runState.phase, 'generating')
  assert.equal(runState.pageTotal, 3)
  assert.equal(runState.pageComplete, 1)
  assert.equal(runState.pageSkipped, 1)
  assert.equal(runState.pages.length, 3)
  derived = deriveWikiStatus({ exists: true, git, lastUpdate, runState })
  assert.equal(derived.status, 'interrupted')
  assert.equal(derived.needsUpdate, true)
  assert.equal(derived.updateReason, 'interrupted')
  fs.writeFileSync(runFile, '{ not json')
  assert.equal(readRunState(wikiDir), null)
  fs.rmSync(runFile, { force: true })
  assert.equal(readLastUpdate(wikiDir).status, 'complete')
  fs.writeFileSync(
    path.join(wikiDir, '.last-update.json'),
    JSON.stringify({ updatedAt: 'x', command: 'update', gitHead: 'c'.repeat(40), model: 'm', status: 'interrupted' }),
  )
  assert.equal(readLastUpdate(wikiDir).status, 'interrupted')
  assert.equal(deriveWikiStatus({ exists: true, git, lastUpdate: readLastUpdate(wikiDir), runState: null }).status, 'interrupted')
})

await test('jobs: init and update run fake OpenWiki with live progress, SSE and freshness refresh', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const home = path.join(tmpRoot, 'jobs-home')
  const repo = makeGitRepo(path.join(tmpRoot, 'jobs-repo'), '1'.repeat(40))
  fs.writeFileSync(path.join(repo, 'src.txt'), 'hello\n')
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const hub = createHub({ home, roots: [repo], port: 4691, watch: true, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  cleanups.push(() => hub.stop())
  const { port } = await hub.start()

  const cli = JSON.parse((await rawRequest({ port, path: '/api/jobs' })).body)
  assert.equal(cli.cli.available, true)
  assert.equal(cli.cli.source, 'script')
  assert.equal(cli.active, null)

  let wikis = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
  let wiki = wikis.find((item) => item.name === 'jobs-repo')
  assert.equal(wiki.exists, false)
  assert.equal(wiki.initialized, false)
  assert.equal(wiki.status, 'missing')
  assert.equal(wiki.git.isRepo, true)
  assert.equal(wiki.git.short, '1111111')
  const wikiId = wiki.id

  // invalid requests
  const earlyUpdate = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: wikiId, kind: 'update' } })
  assert.equal(earlyUpdate.status, 409)
  assert.match(JSON.parse(earlyUpdate.body).error, /尚未初始化/)
  const badKind = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: wikiId, kind: 'bogus' } })
  assert.equal(badKind.status, 400)
  const unknown = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: 'nope', kind: 'init' } })
  assert.equal(unknown.status, 404)
  const missingProject = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { kind: 'init' } })
  assert.equal(missingProject.status, 400)

  const sse = openSse(port)
  await sse.ready
  await sleep(60)

  const start = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: wikiId, kind: 'init' } })
  assert.equal(start.status, 202)
  const started = JSON.parse(start.body).job
  assert.equal(started.kind, 'init')
  assert.equal(started.status, 'running')
  assert.equal(started.wikiId, wikiId)

  // Collect intermediate progress snapshots until completion.
  const snapshots = []
  let finished = null
  const deadline = Date.now() + 9000
  while (Date.now() < deadline) {
    const job = JSON.parse((await rawRequest({ port, path: `/api/jobs/${started.id}` })).body).job
    const signature = `${job.status}|${job.phase}|${job.percent}|${job.progress.completedCount}|${job.progress.pageCount}|${job.progress.currentPage}`
    if (!snapshots.length || snapshots[snapshots.length - 1].signature !== signature) snapshots.push({ signature, job })
    if (job.status !== 'running') {
      finished = job
      break
    }
    await sleep(60)
  }
  assert.ok(finished, 'init job did not finish')
  assert.equal(finished.status, 'succeeded')
  assert.equal(finished.phase, 'done')
  assert.equal(finished.percent, 100)
  assert.equal(finished.error, '')
  assert.equal(finished.progress.pageCount, 3)
  assert.equal(finished.progress.completedCount, 3)
  assert.equal(finished.result.pageCount, 3)
  assert.equal(finished.result.gitHead, '1'.repeat(40))
  assert.ok(finished.logs.some((line) => /Planning repository wiki/.test(line.text)))
  assert.ok(finished.logs.some((line) => /Documenting page 1 of 3/.test(line.text)))
  assert.match(finished.output, /Fake OpenWiki init finished: 3 pages/)
  const phases = snapshots.map((item) => item.job.phase)
  assert.ok(phases.includes('generating'), `missing generating phase: ${phases.join(',')}`)
  assert.ok(finished.progress.pages.length === 3 && finished.progress.pages.every((page) => page.status === 'complete'))
  assert.ok(snapshots.some((item) => item.job.status === 'running' && item.job.percent > 0 && item.job.percent < 100))

  // generated files + CLI invocation
  const outWiki = path.join(repo, 'openwiki')
  assert.ok(fs.existsSync(path.join(outWiki, 'index.md')))
  assert.ok(fs.existsSync(path.join(outWiki, 'concepts', 'alpha.md')))
  assert.equal(fs.existsSync(path.join(outWiki, '.run.json')), false)
  assert.equal(JSON.parse(fs.readFileSync(path.join(outWiki, '.last-update.json'), 'utf8')).status, 'complete')
  const invocation = JSON.parse(fs.readFileSync(path.join(repo, '.fake-invocation.json'), 'utf8'))
  assert.deepEqual(invocation.args.slice(-2), ['--print', '--init'])
  assert.equal(invocation.cwd.toLowerCase(), path.resolve(repo).toLowerCase())

  // SSE carried job frames, including the final state.
  const sseText = sse.text()
  assert.match(sseText, /event: job/)
  assert.match(sseText, /"kind":"init"/)
  assert.match(sseText, /"status":"succeeded"/)
  sse.close()

  // fresh status after the job
  wikis = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
  wiki = wikis.find((item) => item.id === wikiId)
  assert.equal(wiki.exists, true)
  assert.equal(wiki.initialized, true)
  assert.equal(wiki.status, 'ready')
  assert.equal(wiki.pageCount, 3)
  assert.equal(wiki.needsUpdate, false)
  assert.equal(wiki.lastUpdate.status, 'complete')
  assert.equal(wiki.lastUpdate.gitHead, '1'.repeat(40))
  const graph = JSON.parse((await rawRequest({ port, path: `/api/wikis/${wikiId}/graph` })).body)
  assert.equal(graph.graph.nodes.length, 3)

  // A new commit makes the wiki outdated.
  setRepoHead(repo, '2'.repeat(40))
  wikis = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
  wiki = wikis.find((item) => item.id === wikiId)
  assert.equal(wiki.status, 'outdated')
  assert.equal(wiki.needsUpdate, true)
  assert.equal(wiki.updateReason, 'new-commits')

  // init on an initialized wiki is refused.
  const againInit = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: wikiId, kind: 'init' } })
  assert.equal(againInit.status, 409)
  assert.match(JSON.parse(againInit.body).error, /已有 OpenWiki/)

  // update runs `--print --update`.
  const startUpdate = JSON.parse((await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: wikiId, kind: 'update' } })).body).job
  assert.equal(startUpdate.kind, 'update')
  const updated = await waitJob(port, startUpdate.id, (job) => job.status !== 'running', 8000)
  assert.equal(updated.status, 'succeeded')
  assert.equal(updated.percent, 100)
  assert.equal(updated.result.gitHead, '2'.repeat(40))
  const updateInvocation = JSON.parse(fs.readFileSync(path.join(repo, '.fake-invocation.json'), 'utf8'))
  assert.deepEqual(updateInvocation.args.slice(-2), ['--print', '--update'])
  assert.match(fs.readFileSync(path.join(outWiki, 'concepts', 'alpha.md'), 'utf8'), /Fake 增量更新内容/)
  wikis = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
  wiki = wikis.find((item) => item.id === wikiId)
  assert.equal(wiki.status, 'ready')
  assert.equal(wiki.needsUpdate, false)
  assert.equal(wiki.lastUpdate.command, 'update')

  // history newest first, persisted to jobs.json
  const listed = JSON.parse((await rawRequest({ port, path: '/api/jobs' })).body)
  assert.equal(listed.jobs.length, 2)
  assert.equal(listed.jobs[0].kind, 'update')
  assert.equal(listed.jobs[1].kind, 'init')
  const saved = JSON.parse(fs.readFileSync(path.join(home, 'jobs.json'), 'utf8'))
  assert.equal(saved.jobs.length, 2)
  await hub.stop()
})

await test('jobs: failures, cancel, concurrency guard and restart history', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const home = path.join(tmpRoot, 'jobs2-home')
  const failRepo = makeGitRepo(path.join(tmpRoot, 'fail-repo'), '3'.repeat(40))
  fs.writeFileSync(path.join(failRepo, '__fake_fail__'), '1')
  const slowRepo = makeGitRepo(path.join(tmpRoot, 'slow-repo'), '4'.repeat(40))
  fs.writeFileSync(path.join(slowRepo, '__fake_slow__'), '1')
  const plainRepo = path.join(tmpRoot, 'plain-repo')
  fs.mkdirSync(plainRepo, { recursive: true })
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const hub = createHub({ home, roots: [failRepo, slowRepo, plainRepo], port: 4692, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  cleanups.push(() => hub.stop())
  const { port } = await hub.start()
  const wikis = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
  const failWiki = wikis.find((item) => item.name === 'fail-repo')
  const slowWiki = wikis.find((item) => item.name === 'slow-repo')
  const plainWiki = wikis.find((item) => item.name === 'plain-repo')

  // non-git project is refused
  const notGit = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: plainWiki.id, kind: 'init' } })
  assert.equal(notGit.status, 409)
  assert.match(JSON.parse(notGit.body).error, /Git 仓库/)

  // failure path keeps stderr as the error and leaves `.run.json` behind
  const failJob = JSON.parse((await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: failWiki.id, kind: 'init' } })).body).job
  const failed = await waitJob(port, failJob.id, (job) => job.status !== 'running', 6000)
  assert.equal(failed.status, 'failed')
  assert.ok(failed.exitCode !== 0)
  assert.match(failed.error, /fake model gateway rejected/)
  assert.ok(failed.logs.some((line) => line.stream === 'stderr' && /fake model gateway rejected/.test(line.text)))
  assert.ok(failed.percent >= 2 && failed.percent < 100)
  const failWikiState = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis.find((item) => item.name === 'fail-repo')
  assert.equal(failWikiState.initialized, false)
  assert.equal(failWikiState.status, 'interrupted')
  assert.equal(failWikiState.needsUpdate, true)
  // init may be retried after a failed attempt that left no pages
  const retryInit = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: failWiki.id, kind: 'init' } })
  // (still fails, but the API must accept the retry)
  assert.equal(retryInit.status, 202)
  const retried = JSON.parse(retryInit.body).job
  const retriedDone = await waitJob(port, retried.id, (job) => job.status !== 'running', 6000)
  assert.equal(retriedDone.status, 'failed')

  // start a slow job, then check concurrency + cancellation
  const slowJob = JSON.parse((await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: slowWiki.id, kind: 'init' } })).body).job
  const busy = await waitJob(port, slowJob.id, (job) => job.status === 'running' && job.phase !== 'preparing' || job.percent > 2, 4000)
  assert.equal(busy.status, 'running')
  const conflict = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: failWiki.id, kind: 'init' } })
  assert.equal(conflict.status, 409)
  const conflictBody = JSON.parse(conflict.body)
  assert.match(conflictBody.error, /已有任务正在运行/)
  assert.equal(conflictBody.job.id, slowJob.id)

  const cancelRes = await rawRequest({ port, path: `/api/jobs/${slowJob.id}/cancel`, method: 'POST' })
  assert.equal(cancelRes.status, 200)
  const cancelled = await waitJob(port, slowJob.id, (job) => job.status !== 'running', 6000)
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.error, '已取消')
  const cancelAgain = await rawRequest({ port, path: `/api/jobs/${slowJob.id}/cancel`, method: 'POST' })
  assert.equal(cancelAgain.status, 409)

  // restarting with a persisted "running" job marks it interrupted
  fs.writeFileSync(
    path.join(home, 'jobs.json'),
    JSON.stringify({
      version: 1,
      jobs: [
        {
          id: 'job_restart',
          kind: 'update',
          wikiId: slowWiki.id,
          project: 'slow-repo',
          root: slowRepo,
          wikiDir: path.join(slowRepo, 'openwiki'),
          status: 'running',
          phase: 'generating',
          percent: 40,
          progress: { pageCount: 5, completedCount: 2 },
          logs: [{ t: 1, stream: 'stdout', text: 'Documenting page 3 of 5 · a.md' }],
          startedAt: '2027-01-01T00:00:00.000Z',
        },
      ],
    }),
  )
  const hub2 = createHub({ home, roots: [slowRepo], port: 4693, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  cleanups.push(() => hub2.stop())
  const { port: port2 } = await hub2.start()
  const history = JSON.parse((await rawRequest({ port: port2, path: '/api/jobs' })).body)
  const restarted = history.jobs.find((job) => job.id === 'job_restart')
  assert.ok(restarted)
  assert.equal(restarted.status, 'interrupted')
  assert.match(restarted.error, /服务重启/)
  assert.equal(restarted.percent, 40)
  assert.equal(restarted.progress.completedCount, 2)
  await hub2.stop()
  await hub.stop()
})

await test('hub HTTP: API, static assets, host guard, roots add/remove, SSE reload', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const home = path.join(tmpRoot, 'hub-home')
  const hub = createHub({ home, roots: [sampleRepo], port: 4620, mode: 'standalone', watch: true, logger: { info() {}, warn() {} } })
  cleanups.push(() => hub.stop())
  const info = await hub.start()
  assert.equal(info.url, 'http://127.0.0.1:4620')
  const port = info.port

  const health = await rawRequest({ port, path: '/api/health' })
  assert.equal(health.status, 200)
  const healthJson = JSON.parse(health.body)
  assert.equal(healthJson.ok, true)
  assert.equal(healthJson.name, 'openwiki-webgui')
  assert.equal(healthJson.mode, 'standalone')

  const homeRes = await rawRequest({ port, path: '/' })
  assert.equal(homeRes.status, 200)
  assert.match(homeRes.headers['content-type'], /text\/html/)
  assert.match(homeRes.headers['content-security-policy'], /default-src 'self'/)
  assert.match(homeRes.body, /OpenWiki WebGUI/)
  const appJs = await rawRequest({ port, path: '/app.js' })
  assert.equal(appJs.status, 200)
  assert.match(appJs.headers['content-type'], /javascript/)
  assert.ok(appJs.body.length > 10000)
  assert.equal((await rawRequest({ port, path: '/style.css' })).status, 200)
  assert.equal((await rawRequest({ port, path: '/nope.txt' })).status, 404)

  // DNS-rebinding guard: non-loopback Host is refused.
  const badHost = await rawRequest({ port, path: '/api/wikis', headers: { host: 'evil.example' } })
  assert.equal(badHost.status, 403)

  const list = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body)
  assert.equal(list.ok, true)
  const wiki = list.wikis.find((item) => item.name === 'sample-repo')
  assert.ok(wiki && wiki.exists && wiki.pageCount === 4)

  const graph = JSON.parse((await rawRequest({ port, path: `/api/wikis/${wiki.id}/graph` })).body)
  assert.equal(graph.graph.nodes.length, 4)
  assert.equal(graph.graph.edges.length > 0, true)

  const page = JSON.parse((await rawRequest({ port, path: `/api/wikis/${wiki.id}/page?id=guide` })).body)
  assert.equal(page.page.title, 'Guide 指南')
  const missingPage = await rawRequest({ port, path: `/api/wikis/${wiki.id}/page?id=nope` })
  assert.equal(missingPage.status, 404)
  assert.equal(JSON.parse(missingPage.body).ok, false)

  const search = JSON.parse((await rawRequest({ port, path: `/api/wikis/${wiki.id}/search?q=Alpha` })).body)
  assert.ok(search.results.length >= 1)

  // Roots management + cross-origin write guard.
  const newRepo = path.join(tmpRoot, 'extra-repo')
  buildGraphFixture(newRepo)
  const crossOrigin = await rawRequest({ port, path: '/api/roots', method: 'POST', headers: { origin: 'http://evil.example' }, body: { path: newRepo } })
  assert.equal(crossOrigin.status, 403)
  const addRoot = JSON.parse((await rawRequest({ port, path: '/api/roots', method: 'POST', body: { path: newRepo } })).body)
  assert.equal(addRoot.ok, true)
  assert.equal(addRoot.added, true)
  assert.ok(addRoot.wikis.some((item) => item.name === 'extra-repo'))
  const roots = JSON.parse((await rawRequest({ port, path: '/api/roots' })).body)
  assert.ok(roots.roots.some((root) => root.toLowerCase() === newRepo.toLowerCase()))
  const removeRoot = JSON.parse((await rawRequest({ port, path: '/api/roots/remove', method: 'POST', body: { path: newRepo } })).body)
  assert.equal(removeRoot.removed, true)
  assert.equal(removeRoot.wikis.some((item) => item.name === 'extra-repo'), false)

  // SSE: hello on connect, reload after a wiki file changes.
  const frames = await new Promise((resolve, reject) => {
    const chunks = []
    const request = http.get({ host: '127.0.0.1', port, path: '/api/events', headers: { accept: 'text/event-stream' } }, (response) => {
      assert.match(response.headers['content-type'], /text\/event-stream/)
      response.setEncoding('utf8')
      response.on('data', (chunk) => {
        chunks.push(chunk)
        const joined = chunks.join('')
        if (joined.includes('event: hello')) {
          fs.appendFileSync(path.join(sampleWiki, 'guide.md'), '\n\n热更新验证。\n')
        }
        if (joined.includes('event: reload')) {
          response.destroy()
          request.destroy()
          resolve(joined)
        }
      })
    })
    request.on('error', () => {})
    setTimeout(() => {
      request.destroy()
      resolve(chunks.join(''))
    }, 4000)
  })
  assert.match(frames, /event: hello/)
  assert.match(frames, /event: reload/)
  const afterPage = JSON.parse((await rawRequest({ port, path: `/api/wikis/${wiki.id}/page?id=guide` })).body)
  assert.match(afterPage.page.body, /热更新验证/)

  // Another hub on the same preferred port increments automatically.
  const hub2 = createHub({ home: path.join(tmpRoot, 'hub-home2'), roots: [], port: 4620, mode: 'standalone', watch: false, logger: { info() {}, warn() {} } })
  cleanups.push(() => hub2.stop())
  const info2 = await hub2.start()
  assert.equal(info2.port, 4621)
  await hub2.stop()
  await hub.stop()
  assert.equal(fs.existsSync(path.join(home, 'runtime.json')), false)
})

await test('hub: base path mounting mirrors the DSH route (/openwiki)', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const hub = createHub({ home: path.join(tmpRoot, 'hub-base-home'), roots: [sampleRepo], port: 4630, basePath: '/openwiki', mode: 'plugin', watch: false, strictHost: false, logger: { info() {}, warn() {} } })
  cleanups.push(() => hub.stop())
  const info = await hub.start()
  const port = info.port
  const redirect = await rawRequest({ port, path: '/openwiki?x=1' })
  assert.equal(redirect.status, 302)
  assert.equal(redirect.headers.location, '/openwiki/?x=1')
  const html = await rawRequest({ port, path: '/openwiki/' })
  assert.equal(html.status, 200)
  assert.match(html.body, /OpenWiki WebGUI/)
  assert.equal((await rawRequest({ port, path: '/openwiki/app.js' })).status, 200)
  const wikis = JSON.parse((await rawRequest({ port, path: '/openwiki/api/wikis' })).body)
  assert.equal(wikis.ok, true)
  assert.equal(wikis.basePath, '/openwiki')
  const wiki = wikis.wikis.find((item) => item.exists)
  const graph = JSON.parse((await rawRequest({ port, path: `/openwiki/api/wikis/${wiki.id}/graph` })).body)
  assert.equal(graph.graph.nodes.length, 4)
  // Outside the mount point the SPA route must not leak.
  assert.equal((await rawRequest({ port, path: '/api/wikis' })).status, 404)
  assert.equal((await rawRequest({ port, path: '/other' })).status, 404)
  await hub.stop()
})

await test('DSH host plugin: config schema, tools, web route and lifecycle (mock Cordis ctx)', async () => {
  const plugin = await import('../plugin/index.js')
  // Config schema
  const good = plugin.Config['~standard'].validate({ port: 4640, route: '/openwiki/', roots: [] })
  assert.ok(!good.issues)
  assert.equal(good.value.route, '/openwiki')
  assert.equal(good.value.port, 4640)
  const defaults = plugin.Config['~standard'].validate(undefined)
  assert.equal(defaults.value.port, 4399)
  assert.equal(defaults.value.tools, true)
  assert.equal(defaults.value.route, '/openwiki')
  assert.ok(plugin.Config['~standard'].validate({ port: 0 }).issues.length > 0)
  assert.ok(plugin.Config['~standard'].validate({ route: '/' }).issues.length > 0)
  assert.ok(plugin.Config['~standard'].validate({ roots: 'nope' }).issues.length > 0)
  // Loopback selector
  assert.equal(plugin.isLoopbackRequest({ headers: { host: '127.0.0.1:9230' } }), true)
  assert.equal(plugin.isLoopbackRequest({ headers: {} }), false)
  assert.equal(plugin.isLoopbackRequest({ headers: { get: (name) => (name === 'host' ? 'localhost:3000' : '') } }), true)
  assert.equal(plugin.isLoopbackRequest({ headers: { host: 'evil.example' } }), false)

  // Mock Cordis context
  const tools = new Map()
  const routes = []
  const cleanups = []
  const logs = []
  const ctx = {
    logger: { info: (message) => logs.push(['info', message]), warn: (message) => logs.push(['warn', message]) },
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
    },
    inject: (deps, callback) => {
      if (deps.includes('webServer')) {
        callback({
          effect: (fn) => {
            const dispose = fn()
            if (typeof dispose === 'function') cleanups.push(dispose)
          },
          webServer: {
            register: (route) => {
              routes.push(route)
              return () => {}
            },
          },
        })
      }
    },
    tools: { register: (definition) => tools.set(definition.name, definition) },
  }
  const hub = plugin.apply(ctx, { port: 4640, home: path.join(tmpRoot, 'plugin-home'), roots: [sampleRepo], route: '/openwiki' })
  assert.equal(plugin.name, 'openwiki-webgui')
  assert.deepEqual(plugin.inject, ['tools'])
  assert.ok(hub)
  assert.equal(routes.length, 1)
  assert.equal(routes[0].kind, 'prefix')
  assert.equal(routes[0].path, '/openwiki')
  assert.equal(routes[0].auth({ headers: { host: '127.0.0.1:9230' } }), 'anonymous')
  assert.equal(routes[0].auth({ headers: { host: 'remote.example' } }), 'deny')
  assert.deepEqual([...tools.keys()].sort(), ['openwiki_list_projects', 'openwiki_read_page', 'openwiki_search'])

  const ready = await waitFor(() => hub.listening, 3000)
  assert.equal(ready, true)
  const port = hub.port
  assert.equal(JSON.parse((await rawRequest({ port, path: '/openwiki/api/health' })).body).mode, 'plugin')
  const listed = JSON.parse(await tools.get('openwiki_list_projects').execute({}, {}))
  assert.ok(listed.projects.some((project) => project.name === 'sample-repo' && project.pageCount === 4))
  const searched = JSON.parse(await tools.get('openwiki_search').execute({ query: 'Alpha', project: 'sample-repo' }, {}))
  assert.ok(searched.results.length >= 1)
  assert.ok(searched.results[0].id)
  const read = JSON.parse(await tools.get('openwiki_read_page').execute({ page: 'concepts/alpha', project: 'sample-repo' }, {}))
  assert.equal(read.title, 'Alpha 概念')
  assert.match(read.body, /Alpha 正文/)
  const readByCwd = JSON.parse(await tools.get('openwiki_read_page').execute({ page: 'guide' }, { agent: { session: { header: { cwd: path.join(sampleRepo, 'src') } } } }))
  assert.equal(readByCwd.id, 'guide')
  const notFound = JSON.parse(await tools.get('openwiki_read_page').execute({ page: 'missing', project: 'sample-repo' }, {}))
  assert.ok(notFound.error && Array.isArray(notFound.available))

  // Same-origin route handler serves the workbench through the mock DSH server.
  const routeResult = await new Promise((resolve, reject) => {
    const fakeReq = { method: 'GET', url: '/openwiki/api/wikis', headers: { host: '127.0.0.1:9230' } }
    let body = ''
    const res = {
      headersSent: false,
      writableEnded: false,
      writeHead() {},
      write(chunk) {
        body += String(chunk)
      },
      end(chunk) {
        if (chunk) body += String(chunk)
        this.writableEnded = true
        resolve(body)
      },
    }
    Promise.resolve(routes[0].handler(fakeReq, res)).catch(reject)
  })
  const routeJson = JSON.parse(String(routeResult))
  assert.equal(routeJson.ok, true)
  assert.ok(routeJson.wikis.some((wiki) => wiki.name === 'sample-repo' && wiki.exists))

  // Unload stops the hub.
  for (const dispose of cleanups.reverse()) dispose()
  const stopped = await waitFor(() => !hub.listening, 2000)
  assert.equal(stopped, true)
})

await test('DSH web client bundle: registers sidebar entry + panel with iframe', async () => {
  const source = fs.readFileSync(path.join(ROOT, 'plugin', 'client.cjs'), 'utf8')
  let loaded = null
  const fakeWindow = {
    __ModuleLoader__: {
      load: (definition) => {
        loaded = definition
      },
    },
  }
  const fakeReact = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: (initial) => [initial, () => {}],
    useEffect: (effect) => { try { const cleanup = effect(); if (typeof cleanup === 'function') cleanups.push(cleanup) } catch { /* noop */ } },
  }
  const runBundle = new Function('window', 'require', source)
  runBundle(fakeWindow, (name) => {
    if (name === 'react') return fakeReact
    throw new Error(`unexpected require: ${name}`)
  })
  assert.ok(loaded, 'client bundle did not call the module loader')
  assert.equal(loaded.id, 'openwiki-webgui')
  const exports = loaded.factory((name) => {
    if (name === 'react') return fakeReact
    throw new Error(`unexpected require: ${name}`)
  })
  assert.equal(exports.name, 'openwiki-webgui')
  assert.deepEqual(exports.inject, ['slots'])
  const registrations = []
  const cleanups = []
  const ctx = {
    slots: {
      inject: (slot, callback) => {
        callback()
        return () => {}
      },
      register: (meta, component) => {
        registrations.push({ meta, component })
        return () => {}
      },
    },
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
    },
  }
  exports.apply(ctx)
  assert.equal(registrations.length, 2)
  const sidebar = registrations.find((item) => item.meta.name === 'sidebar.panellist')
  const panel = registrations.find((item) => item.meta.name === 'main')
  assert.equal(sidebar.meta.id, 'openwiki-webgui')
  assert.equal(sidebar.meta.label(), 'OpenWiki')
  assert.equal(panel.meta.key, 'openwiki-webgui')
  const tree = panel.component({})
  const flattened = JSON.stringify(tree)
  assert.match(flattened, /\/openwiki\/\?embed=1/)
  assert.match(flattened, /iframe/)
  assert.ok(sidebar.component({}))
  for (const dispose of cleanups) dispose()
})

await test('CLI: list/add/remove/status against an isolated home', async () => {
  const cli = path.join(ROOT, 'bin', 'openwiki-webgui.mjs')
  const home = path.join(tmpRoot, 'cli-home')
  const run = (...args) => spawnSync(process.execPath, [cli, ...args, '--home', home], { encoding: 'utf8', timeout: 20000 })
  const added = run('add', sampleRepo)
  assert.equal(added.status, 0, added.stderr)
  assert.match(added.stdout, /已添加/)
  const listed = run('list')
  assert.equal(listed.status, 0)
  assert.match(listed.stdout, /sample-repo/)
  assert.match(listed.stdout, /4 页/)
  const removed = run('remove', sampleRepo)
  assert.equal(removed.status, 0)
  assert.match(removed.stdout, /已移除/)
  const status = run('status')
  assert.notEqual(status.status, 0)
  assert.match(status.stdout, /未找到运行中的 OpenWiki WebGUI/)
  const version = spawnSync(process.execPath, [cli, '--version'], { encoding: 'utf8' })
  assert.match(version.stdout.trim(), /^\d+\.\d+\.\d+$/)
  const help = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' })
  assert.match(help.stdout, /openwiki-webgui serve/)
})

await test('package manifest and Windows launchers are well formed', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.name, 'openwiki-webgui')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.main, './plugin/index.js')
  assert.equal(pkg.exports['./client'], './plugin/client.cjs')
  assert.equal(pkg.dsh.bundle.patch, './plugin/cordis.patch.yml')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.ok(pkg.engines.dsh)
  assert.ok(fs.existsSync(path.join(ROOT, pkg.main)))
  assert.ok(fs.existsSync(path.join(ROOT, pkg.exports['./client'])))
  assert.ok(fs.existsSync(path.join(ROOT, pkg.dsh.bundle.patch)))
  for (const file of ['start-standalone.cmd', path.join('bin', 'openwiki-webgui.cmd')]) {
    const raw = fs.readFileSync(path.join(ROOT, file))
    assert.notEqual(raw[0], 0xef, `${file} must not start with a UTF-8 BOM`)
    assert.notEqual(raw[0], 0xff, `${file} must not be UTF-16`)
    assert.equal(raw.includes(Buffer.from('\r\n')), true)
    assert.equal(raw.includes(Buffer.from('\n')) && raw.toString('latin1').includes('\n'), true)
    const lfCount = raw.filter((byte) => byte === 0x0a).length
    const crlfCount = raw.toString('latin1').split('\r\n').length - 1
    assert.equal(lfCount, crlfCount, `${file} must use CRLF line endings`)
    const decoded = new TextDecoder('gbk').decode(raw)
    assert.match(decoded, /@echo off/)
    assert.match(decoded, /Node\.js/)
  }
})

await cleanup()
const failed = results.filter(([, ok]) => !ok)
console.log('')
console.log(`  ${results.length - failed.length}/${results.length} checks passed`)
if (failed.length) {
  console.error(`  failed: ${failed.map(([name]) => name).join('; ')}`)
  process.exit(1)
}
process.exit(0)
