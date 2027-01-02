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
import { pickPausedProjectTarget, pickRunningProjectTarget, pausedProjectJobs, runningProjectJobs, findProjectWikiForJob } from '../lib/web/resume.mjs'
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

// Recursive content snapshot used to prove rejected jobs neither spawn the CLI
// nor modify any file in the project/child repository. `.git` internals are
// skipped (the boundary tests never write Git metadata).
function snapshotTree(root) {
  const out = []
  const walk = (dir) => {
    let entries = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name === '.git') continue
      const full = path.join(dir, entry.name)
      const rel = path.relative(root, full).replace(/\\/g, '/')
      if (entry.isDirectory()) {
        out.push(`${rel}/`)
        walk(full)
      } else {
        let data = ''
        try {
          data = fs.readFileSync(full, 'utf8')
        } catch {}
        out.push(`${rel}:${data.length}:${data.slice(0, 200)}`)
      }
    }
  }
  walk(root)
  return out.sort()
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
    // Isolated cwd: install/uninstall state files must not leak into the repo.
    const manageCwd = path.join(tmpRoot, 'manage-cwd')
    fs.mkdirSync(manageCwd, { recursive: true })
    const manage = createOpenwikiManage({ openwikiCommand: fakeCli, cwd: manageCwd, logger: { warn() {} } })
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

  // restarting with a persisted "running" job auto-pauses it (process gone)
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
  assert.equal(restarted.status, 'paused')
  assert.equal(restarted.stage, '已暂停')
  assert.equal(restarted.error, '')
  assert.match(restarted.progress.message, /服务已关闭|自动暂停/)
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
  assert.match(appJs.body, /from '\.\/resume\.mjs'/, 'app imports the re-entry selection helper')
  const resumeJs = await rawRequest({ port, path: '/resume.mjs' })
  assert.equal(resumeJs.status, 200)
  assert.match(resumeJs.headers['content-type'], /javascript/)
  assert.match(resumeJs.body, /pickRunningProjectTarget/)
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
  assert.equal((await rawRequest({ port, path: '/openwiki/resume.mjs' })).status, 200)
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

await test('workbench re-entry: picks the latest running init/update project and falls back safely', () => {
  const wikis = [
    { id: 'a', root: 'C:\\work\\alpha' },
    { id: 'b', root: 'D:/Work/Beta/' },
    { id: 'c', root: '/srv/gamma' },
  ]
  const jobs = [
    { id: 'older-init', kind: 'init', status: 'running', wikiId: 'a', root: 'C:\\work\\alpha', startedAt: '2027-01-02T10:00:00.000Z' },
    { id: 'newer-update', kind: 'update', status: 'running', wikiId: 'b', root: 'D:/Work/Beta', startedAt: '2027-01-02T10:05:00.000Z' },
    { id: 'newest-ingest', kind: 'ingest', status: 'running', wikiId: 'c', root: '/srv/gamma', startedAt: '2027-01-02T10:09:00.000Z' },
    { id: 'done-update', kind: 'update', status: 'succeeded', wikiId: 'c', root: '/srv/gamma', startedAt: '2027-01-02T10:10:00.000Z' },
    { id: 'cancelled-update', kind: 'update', status: 'cancelled', wikiId: 'a', root: 'C:\\work\\alpha', startedAt: '2027-01-02T10:11:00.000Z' },
  ]
  const picked = pickRunningProjectTarget(jobs, wikis)
  assert.ok(picked, 'expected a running project target')
  assert.equal(picked.job.id, 'newer-update', 'newest running init/update wins; ingest and finished jobs are ignored')
  assert.equal(picked.wiki.id, 'b')

  // Input order must not matter: ordering is by startedAt.
  assert.equal(runningProjectJobs([...jobs].reverse())[0].id, 'newer-update')
  assert.deepEqual(runningProjectJobs([...jobs, { id: 'bad', kind: 'update', status: 'running', startedAt: 'not-a-date' }]).map((job) => job.id).slice(-1), ['bad'])
  assert.deepEqual(runningProjectJobs([...jobs, { id: 'no-date', kind: 'update', status: 'running' }]).map((job) => job.id), ['newer-update', 'older-init', 'no-date'])

  // Fallback by project root when the job's stored id no longer matches.
  const remapped = findProjectWikiForJob(wikis, { wikiId: 'removed-id', root: 'd:\\WORK\\beta\\' })
  assert.equal(remapped.id, 'b', 'Windows root matching normalizes slash and case')

  // Latest running job references a project that is no longer listed -> next latest valid one.
  const missingLatest = [
    ...jobs,
    { id: 'orphan-update', kind: 'update', status: 'running', wikiId: 'gone', root: '/tmp/gone', startedAt: '2027-01-02T10:20:00.000Z' },
  ]
  const fallback = pickRunningProjectTarget(missingLatest, wikis)
  assert.equal(fallback.job.id, 'newer-update')
  assert.equal(fallback.wiki.id, 'b')

  // No running init/update (only ingest or finished jobs) -> no forced switch.
  const idleJobs = jobs.filter((job) => job.id === 'newest-ingest' || job.id === 'done-update' || job.id === 'cancelled-update')
  assert.equal(pickRunningProjectTarget(idleJobs, wikis), null)
  assert.equal(pickRunningProjectTarget([], wikis), null)
  assert.equal(pickRunningProjectTarget(jobs, []), null)
  assert.equal(pickRunningProjectTarget(null, wikis), null)
  assert.deepEqual(runningProjectJobs(null), [])

  // Ties keep the incoming order (backend lists newest jobs first).
  const tied = pickRunningProjectTarget([
    { id: 'first', kind: 'update', status: 'running', wikiId: 'a', startedAt: '2027-01-02T10:00:00.000Z' },
    { id: 'second', kind: 'update', status: 'running', wikiId: 'b', startedAt: '2027-01-02T10:00:00.000Z' },
  ], wikis)
  assert.equal(tied.job.id, 'first')

  // Paused project jobs are picked only for the fresh-entry fallback, never as
  // a still-running target (and never for repeated tab focus switches).
  const pausedJobs = [
    { id: 'paused-old', kind: 'update', status: 'paused', wikiId: 'a', root: 'C:\\work\\alpha', startedAt: '2027-01-02T11:00:00.000Z' },
    { id: 'paused-new', kind: 'init', status: 'paused', wikiId: 'c', root: '/srv/gamma', startedAt: '2027-01-02T11:05:00.000Z' },
    { id: 'paused-ingest', kind: 'ingest', status: 'paused', wikiId: 'b', root: 'D:/Work/Beta', startedAt: '2027-01-02T11:09:00.000Z' },
  ]
  assert.equal(pickRunningProjectTarget(pausedJobs, wikis), null)
  assert.equal(pausedProjectJobs(pausedJobs)[0].id, 'paused-new')
  assert.equal(pickPausedProjectTarget(pausedJobs, wikis).job.id, 'paused-new')
  assert.equal(pickPausedProjectTarget(pausedJobs, wikis).wiki.id, 'c')
  assert.equal(pickPausedProjectTarget(jobs, wikis), null)
  assert.equal(pickPausedProjectTarget(null, wikis), null)
  assert.deepEqual(pausedProjectJobs(null), [])
  // Running jobs stay the preferred target even if a paused job is newer.
  assert.equal(pickRunningProjectTarget([...pausedJobs, ...jobs], wikis).job.id, 'newer-update')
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

// --- HARNESS-BUGFIX regressions ---

await test('bugfix 1: Windows PATH candidate selection skips non-executable npm shims', async () => {
  const { resolveOpenWikiCommand, pickOpenWikiCandidate } = await import('../lib/jobs.mjs')
  // Pure classification over simulated `where` output order:
  // extensionless shim first, then .cmd, then .exe.
  assert.deepEqual(
    pickOpenWikiCandidate(['C:\\a\\openwiki', 'C:\\a\\openwiki.cmd', 'C:\\a\\openwiki.exe'], { isWin: true }),
    { kind: 'shim', value: 'C:\\a\\openwiki.cmd' },
  )
  assert.deepEqual(pickOpenWikiCandidate(['/usr/local/bin/openwiki'], { isWin: false }), { kind: 'bin', value: '/usr/local/bin/openwiki' })
  assert.deepEqual(pickOpenWikiCandidate(['C:\\a\\cli.js'], { isWin: true }), { kind: 'script', value: 'C:\\a\\cli.js' })
  assert.equal(pickOpenWikiCandidate(['C:\\a\\openwiki'], { isWin: true }), null, 'extensionless shim is not spawnable on Windows')
  assert.equal(pickOpenWikiCandidate(['C:\\a\\openwiki.ps1'], { isWin: true }), null, '.ps1 wrapper is not spawnable directly')
  assert.equal(pickOpenWikiCandidate(['', '   '], { isWin: true }), null)

  if (process.platform !== 'win32') return
  // Real `where` against a fake PATH: the extensionless shim must be skipped
  // in favour of the .cmd shim resolvable to the actual CLI script, and the
  // version must be read from the owning openwiki package.json.
  const binDir = path.join(tmpRoot, 'fake-bin')
  const scriptDir = path.join(binDir, 'node_modules', 'openwiki', 'dist', 'cli')
  fs.mkdirSync(scriptDir, { recursive: true })
  fs.writeFileSync(path.join(scriptDir, 'cli.js'), 'process.exit(0)\n')
  fs.writeFileSync(path.join(binDir, 'node_modules', 'openwiki', 'package.json'), `${JSON.stringify({ name: 'openwiki', version: '9.9.8' }, null, 2)}\n`)
  fs.writeFileSync(path.join(binDir, 'openwiki'), '#!/bin/sh\necho not spawnable\n')
  fs.writeFileSync(path.join(binDir, 'openwiki.ps1'), '# pwsh wrapper\n')
  fs.writeFileSync(path.join(binDir, 'openwiki.cmd'), `@ECHO off\r\n"%~dp0\\node_modules\\openwiki\\dist\\cli\\cli.js" %*\r\n`)
  const prevPath = process.env.PATH
  process.env.PATH = `${binDir};${prevPath}`
  try {
    const resolved = resolveOpenWikiCommand()
    assert.ok(resolved, 'resolver falls through to the usable .cmd shim')
    assert.equal(resolved.source, 'shim')
    assert.ok(resolved.program === process.execPath)
    assert.match(resolved.args[0].toLowerCase(), /cli\.js$/)
    assert.equal(resolved.version, '9.9.8', 'version read from the owning openwiki package')
    // An explicit .exe candidate is spawned directly.
    const exeDir = path.join(tmpRoot, 'fake-bin-exe')
    fs.mkdirSync(exeDir, { recursive: true })
    const exePath = path.join(exeDir, 'openwiki.exe')
    fs.writeFileSync(exePath, 'not a real executable')
    const exeResolved = resolveOpenWikiCommand(exePath)
    assert.equal(exeResolved.source, 'bin')
    assert.equal(exeResolved.program, exePath)
  } finally {
    if (prevPath === undefined) delete process.env.PATH
    else process.env.PATH = prevPath
  }
})

await test('bugfix 2: ingest runs without project, honors its target and refreshes the personal wiki', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const home = path.join(tmpRoot, 'ingest-home')
  const owHome = path.join(tmpRoot, 'ingest-openwiki-home')
  const personalWikiDir = path.join(owHome, 'wiki')
  const { write } = await import('./helpers.mjs')
  write(path.join(personalWikiDir, 'index.md'), '---\nokf_version: "0.1"\n---\n# Personal\n\n正文。\n')
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const prevEnv = process.env.OPENWIKI_CONFIG_DIR
  process.env.OPENWIKI_CONFIG_DIR = owHome
  let hub = null
  try {
    hub = createHub({ home, roots: [], port: 4694, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
    cleanups.push(() => hub.stop())
    const { port } = await hub.start()

    // ingest is global: no project required (the old hub returned 400).
    const noProject = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { kind: 'ingest' } })
    assert.equal(noProject.status, 202)
    const ingestJob = JSON.parse(noProject.body).job
    assert.equal(ingestJob.status, 'running')
    assert.ok(ingestJob.wikiId, 'ingest job is tied to the personal-brain entry')
    const done = await waitJob(port, ingestJob.id, (job) => job.status !== 'running', 15000)
    assert.equal(done.status, 'succeeded')
    assert.match(done.project, /摄取（all）/)
    const invocation = JSON.parse(fs.readFileSync(path.join(owHome, '.fake-invocation.json'), 'utf8'))
    assert.deepEqual(invocation.args, ['ingest', 'all', '--print'])
    assert.ok(fs.existsSync(path.join(personalWikiDir, 'ingested-all.md')), 'fake ingest wrote real pages')

    // An explicit target must not silently expand to `all`.
    const targeted = JSON.parse((await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { kind: 'ingest', options: { target: 'web-search-1' } } })).body).job
    const targetedDone = await waitJob(port, targeted.id, (job) => job.status !== 'running', 15000)
    assert.equal(targetedDone.status, 'succeeded')
    const targetedInvocation = JSON.parse(fs.readFileSync(path.join(owHome, '.fake-invocation.json'), 'utf8'))
    assert.equal(targetedInvocation.target, 'web-search-1')
    assert.ok(fs.existsSync(path.join(personalWikiDir, 'ingested-web-search-1.md')))

    // Invalid target rejected before any process starts.
    const badTarget = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { kind: 'ingest', options: { target: '../evil' } } })
    assert.equal(badTarget.status, 400)

    // The personal wiki cache is refreshed: page count includes ingest output.
    const wikis = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
    const personal = wikis.find((item) => item.source === 'personal')
    assert.equal(personal.exists, true)
    assert.ok(personal.pageCount >= 3, `personal pages after ingest: ${personal.pageCount}`)

    // Duplicate ingest while running is refused with the running job.
    fs.writeFileSync(path.join(owHome, '__fake_slow__'), '1')
    const slowJob = JSON.parse((await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { kind: 'ingest' } })).body).job
    await waitFor(async () => {
      const current = JSON.parse((await rawRequest({ port, path: `/api/jobs/${slowJob.id}` })).body).job
      return current.phase !== 'preparing'
    }, 5000)
    const duplicate = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { kind: 'ingest' } })
    assert.equal(duplicate.status, 409)
    assert.equal(JSON.parse(duplicate.body).job.id, slowJob.id)
    const cancelRes = await rawRequest({ port, path: `/api/jobs/${slowJob.id}/cancel`, method: 'POST' })
    assert.equal(cancelRes.status, 200)
    await waitJob(port, slowJob.id, (job) => job.status !== 'running', 10000)
    fs.rmSync(path.join(owHome, '__fake_slow__'), { force: true })

    // Failure path surfaces the CLI error.
    fs.writeFileSync(path.join(owHome, '__fake_fail__'), '1')
    const failedJob = JSON.parse((await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { kind: 'ingest' } })).body).job
    const failed = await waitJob(port, failedJob.id, (job) => job.status !== 'running', 15000)
    assert.equal(failed.status, 'failed')
    assert.match(failed.error, /fake ingest source rejected/)
    fs.rmSync(path.join(owHome, '__fake_fail__'), { force: true })
  } finally {
    if (prevEnv === undefined) delete process.env.OPENWIKI_CONFIG_DIR
    else process.env.OPENWIKI_CONFIG_DIR = prevEnv
  }
})

await test('bugfix r4-1: workspace child and direct registration resolve one identity and dir', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const { write } = await import('./helpers.mjs')
  const makeContent = (dir, marker, extraFile) => {
    write(path.join(dir, 'index.md'), `---\nokf_version: "0.1"\n---\n# ${marker}\n\n${marker}\n`)
    if (extraFile) write(path.join(dir, extraFile), `---\ntype: note\ntitle: ${extraFile}\n---\n\n# ${extraFile}\n\n${marker} EXTRA\n`)
    write(path.join(dir, '.last-update.json'), JSON.stringify({ updatedAt: new Date().toISOString(), command: 'init', status: 'complete' }))
  }
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const buildTree = (name) => {
    const ws = path.join(tmpRoot, name)
    const child = path.join(ws, 'child')
    makeGitRepo(child, 'a'.repeat(40))
    makeContent(path.join(child, 'openwiki'), 'OPENWIKI-ROOT')
    makeContent(path.join(child, 'docs'), 'DOCS-ROOT', 'docs-extra.md')
    return { ws, child }
  }
  const childIdOf = (wikis) => {
    const entries = wikis.filter((wiki) => path.basename(wiki.root).toLowerCase() === 'child')
    assert.equal(entries.length, 1, `exactly one child entry (got ${entries.length}: ${entries.map((w) => w.wikiDir).join(', ')})`)
    return entries[0]
  }

  // 1) option roots [ws, child] (workspace first) + global wikiDir=docs
  const t1 = buildTree('r4-1-a')
  const hub1 = createHub({ home: path.join(tmpRoot, 'r4-1-a-home'), roots: [t1.ws, t1.child], port: 4760, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  cleanups.push(() => hub1.stop())
  const p1 = (await hub1.start()).port
  assert.equal((await rawRequest({ port: p1, path: '/api/settings', method: 'POST', body: { defaults: { wikiDir: 'docs' } } })).status, 200)
  const list1 = JSON.parse((await rawRequest({ port: p1, path: '/api/wikis' })).body).wikis
  const entry1 = childIdOf(list1)
  assert.equal(path.basename(entry1.wikiDir), 'docs')
  assert.equal(entry1.initialized, true)
  assert.match(JSON.parse((await rawRequest({ port: p1, path: `/api/wikis/${entry1.id}/page?id=index` })).body).page.body, /DOCS-ROOT/)
  assert.ok(JSON.parse((await rawRequest({ port: p1, path: `/api/wikis/${entry1.id}/search?q=DOCS-ROOT` })).body).results.length > 0, 'search uses docs/')
  const graph1 = JSON.parse((await rawRequest({ port: p1, path: `/api/wikis/${entry1.id}/graph` })).body).graph
  assert.ok(graph1.nodes.some((node) => node.id === 'docs-extra'), 'graph uses docs/')
  const upd1 = JSON.parse((await rawRequest({ port: p1, path: '/api/jobs', method: 'POST', body: { project: entry1.id, kind: 'update' } })).body).job
  assert.equal(path.basename(upd1.wikiDir), 'docs', 'update executes in docs/')
  assert.equal(upd1.root.toLowerCase(), t1.child.toLowerCase())
  await hub1.stop()

  // 2) reversed registration order [child, ws] on the SAME tree → same identity
  const hub2 = createHub({ home: path.join(tmpRoot, 'r4-1-b-home'), roots: [t1.child, t1.ws], port: 4761, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  cleanups.push(() => hub2.stop())
  const p2 = (await hub2.start()).port
  assert.equal((await rawRequest({ port: p2, path: '/api/settings', method: 'POST', body: { defaults: { wikiDir: 'docs' } } })).status, 200)
  const entry2 = childIdOf(JSON.parse((await rawRequest({ port: p2, path: '/api/wikis' })).body).wikis)
  assert.equal(path.basename(entry2.wikiDir), 'docs')
  assert.equal(entry2.id, entry1.id, 'project identity is order-independent')
  await hub2.stop()

  // 3) DSH workspace auto-discovery listing both workspace and child (same tree)
  const workspaceFile = path.join(tmpRoot, 'r4-1-workspace.json')
  fs.writeFileSync(workspaceFile, JSON.stringify({
    tables: {
      environments: { e1: { resources: [{ kind: 'dir', path: t1.ws }, { kind: 'dir', path: t1.child }] } },
      workspaces: { w1: { title: 'ws', defaultEnvironmentId: 'e1' } },
    },
  }))
  const hub3 = createHub({ home: path.join(tmpRoot, 'r4-1-c-home'), roots: [], dshWorkspaceFile: workspaceFile, port: 4762, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  cleanups.push(() => hub3.stop())
  const p3 = (await hub3.start()).port
  assert.equal((await rawRequest({ port: p3, path: '/api/settings', method: 'POST', body: { defaults: { wikiDir: 'docs' } } })).status, 200)
  const entry3 = childIdOf(JSON.parse((await rawRequest({ port: p3, path: '/api/wikis' })).body).wikis)
  assert.equal(path.basename(entry3.wikiDir), 'docs')
  assert.equal(entry3.id, entry1.id)
  assert.equal(entry3.source, 'dsh', 'DSH auto-discovery source preserved')
  await hub3.stop()

  // 4) manual POST /api/roots registration of workspace then child (same tree)
  const hub4 = createHub({ home: path.join(tmpRoot, 'r4-1-d-home'), roots: [], port: 4763, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  cleanups.push(() => hub4.stop())
  const p4 = (await hub4.start()).port
  assert.equal((await rawRequest({ port: p4, path: '/api/roots', method: 'POST', body: { path: t1.ws } })).status, 200)
  assert.equal((await rawRequest({ port: p4, path: '/api/roots', method: 'POST', body: { path: t1.child } })).status, 200)
  assert.equal((await rawRequest({ port: p4, path: '/api/settings', method: 'POST', body: { defaults: { wikiDir: 'docs' } } })).status, 200)
  const entry4 = childIdOf(JSON.parse((await rawRequest({ port: p4, path: '/api/wikis' })).body).wikis)
  assert.equal(path.basename(entry4.wikiDir), 'docs')
  assert.equal(entry4.id, entry1.id)
  assert.equal(entry4.source, 'manual', 'manual registration source preserved')
  await hub4.stop()
})

await test('bugfix r4-2: task-param wikiDir switch rebuilds watcher and caches immediately', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const { write } = await import('./helpers.mjs')
  const home = path.join(tmpRoot, 'r4-2-home')
  const repo = makeGitRepo(path.join(tmpRoot, 'r4-2-repo'), 'e'.repeat(40))
  write(path.join(repo, 'openwiki', 'index.md'), '---\nokf_version: "0.1"\n---\n# Index\n\nOLD OPENWIKI CONTENT\n')
  write(path.join(repo, 'openwiki', '.last-update.json'), JSON.stringify({ updatedAt: new Date().toISOString(), command: 'init', status: 'complete' }))
  write(path.join(repo, 'docs', 'index.md'), '---\nokf_version: "0.1"\n---\n# Index\n\nNEW DOCS CONTENT\n')
  write(path.join(repo, 'docs', '.last-update.json'), JSON.stringify({ updatedAt: new Date().toISOString(), command: 'init', status: 'complete' }))
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const hub = createHub({ home, roots: [repo], port: 4764, watch: true, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  cleanups.push(() => hub.stop())
  const { port } = await hub.start()
  const id = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis.find((w) => w.name === 'r4-2-repo').id
  assert.match(JSON.parse((await rawRequest({ port, path: `/api/wikis/${id}/page?id=index` })).body).page.body, /OLD OPENWIKI CONTENT/)
  const events = []
  hub.store.onReload((payload) => events.push(payload))

  // Switch directories through a task option (finalize persists the override).
  const upd = JSON.parse((await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: id, kind: 'update', options: { wikiDir: 'docs' } } })).body).job
  assert.equal(path.basename(upd.wikiDir), 'docs')
  const done = await waitJob(port, upd.id, (job) => job.status !== 'running', 15000)
  assert.equal(done.status, 'succeeded', done.error)

  const listed = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis.find((w) => w.name === 'r4-2-repo')
  assert.equal(listed.id, id, 'project id stays stable')
  assert.equal(path.basename(listed.wikiDir), 'docs')
  const page = JSON.parse((await rawRequest({ port, path: `/api/wikis/${id}/page?id=index` })).body).page
  assert.ok(/NEW DOCS CONTENT|Documenting|Guide|Alpha|Beta/.test(page.body), 'page body comes from docs/ after switch')
  assert.equal(/OLD OPENWIKI CONTENT/.test(page.body), false, 'old graph cache cleared')

  // New watcher fires on docs/ edits; old watcher on openwiki/ no longer does.
  events.length = 0
  fs.appendFileSync(path.join(repo, 'docs', 'index.md'), '\nDOCS EDIT\n')
  await waitFor(() => events.some((event) => event.wiki === id), 3000)
  assert.ok(events.some((event) => event.wiki === id), 'editing docs/ triggers reload')
  events.length = 0
  fs.appendFileSync(path.join(repo, 'openwiki', 'index.md'), '\nOLD EDIT\n')
  await sleep(700)
  assert.equal(events.some((event) => event.wiki === id), false, 'editing openwiki/ no longer triggers reload')

  // Persisted override survives a restart with the same home.
  await hub.stop()
  const restarted = createHub({ home, roots: [repo], port: 4764, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  cleanups.push(() => restarted.stop())
  await restarted.start()
  const after = JSON.parse((await rawRequest({ port: 4764, path: '/api/wikis' })).body).wikis.find((w) => w.name === 'r4-2-repo')
  assert.equal(after.id, id)
  assert.equal(path.basename(after.wikiDir), 'docs')
})

await test('bugfix r4-3: manually registered personal wiki keeps personal identity for API and jobs', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const { write } = await import('./helpers.mjs')
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const prevEnv = process.env.OPENWIKI_CONFIG_DIR
  const owHome = path.join(tmpRoot, 'r4-3-ow')
  const personalDir = path.join(owHome, 'wiki')
  write(path.join(personalDir, 'index.md'), '---\nokf_version: "0.1"\n---\n# Personal\n\nPERSONAL CONTENT\n')
  write(path.join(personalDir, 'INSTRUCTIONS.md'), '# Instructions\n')
  write(path.join(personalDir, '.last-update.json'), JSON.stringify({ updatedAt: new Date().toISOString(), command: 'init', status: 'complete' }))
  process.env.OPENWIKI_CONFIG_DIR = owHome
  try {
    const hub = createHub({ home: path.join(tmpRoot, 'r4-3-home'), roots: [], port: 4765, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
    cleanups.push(() => hub.stop())
    const { port } = await hub.start()
    assert.equal((await rawRequest({ port, path: '/api/roots', method: 'POST', body: { path: personalDir } })).status, 200)
    const wikis = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
    const entries = wikis.filter((wiki) => path.resolve(wiki.wikiDir).toLowerCase() === personalDir.toLowerCase())
    assert.equal(entries.length, 1, 'personal wiki appears once after manual registration')
    const entry = entries[0]
    assert.equal(entry.source, 'manual', 'original registration source preserved')
    assert.equal(entry.isPersonal, true, 'backend marks personal identity by physical directory')
    assert.equal(entry.git.isRepo, false, 'not a git repo — personal identity must not depend on git')
    const upd = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: entry.id, kind: 'update' } })
    assert.equal(upd.status, 202)
    const done = await waitJob(port, JSON.parse(upd.body).job.id, (job) => job.status !== 'running', 15000)
    assert.equal(done.status, 'succeeded', done.error)
    assert.equal(done.wikiId, entry.id, 'job keeps the same project id')
    // Already-initialised personal wiki refuses a re-init with a clear reason.
    const initRefused = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: entry.id, kind: 'init' } })
    assert.equal(initRefused.status, 409)
    assert.match(JSON.parse(initRefused.body).error, /已有 OpenWiki/)
    await hub.stop()

    // Fresh, empty personal brain directory registered manually: init works.
    const owHome2 = path.join(tmpRoot, 'r4-3-ow2')
    fs.mkdirSync(path.join(owHome2, 'wiki'), { recursive: true })
    process.env.OPENWIKI_CONFIG_DIR = owHome2
    const hub2 = createHub({ home: path.join(tmpRoot, 'r4-3-home2'), roots: [], port: 4766, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
    cleanups.push(() => hub2.stop())
    const p2 = (await hub2.start()).port
    assert.equal((await rawRequest({ port: p2, path: '/api/roots', method: 'POST', body: { path: path.join(owHome2, 'wiki') } })).status, 200)
    const fresh = JSON.parse((await rawRequest({ port: p2, path: '/api/wikis' })).body).wikis.find((wiki) => path.resolve(wiki.root).toLowerCase() === path.join(owHome2, 'wiki').toLowerCase())
    assert.ok(fresh, 'empty manual personal dir listed')
    assert.equal(fresh.isPersonal, true, 'empty manual personal dir still marked personal')
    assert.equal(fresh.initialized, false)
    const init = await rawRequest({ port: p2, path: '/api/jobs', method: 'POST', body: { project: fresh.id, kind: 'init' } })
    assert.equal(init.status, 202, JSON.stringify(JSON.parse(init.body)))
    const initJob = JSON.parse(init.body).job
    assert.equal(initJob.wikiId, fresh.id)
    assert.equal(path.resolve(initJob.wikiDir).toLowerCase(), path.join(owHome2, 'wiki').toLowerCase())
    const initDone = await waitJob(p2, initJob.id, (job) => job.status !== 'running', 15000)
    assert.equal(initDone.status, 'succeeded', initDone.error)
    await waitFor(async () => {
      const list = JSON.parse((await rawRequest({ port: p2, path: '/api/wikis' })).body).wikis
      const refreshed = list.find((wiki) => wiki.id === fresh.id)
      return refreshed && refreshed.initialized && refreshed.pageCount > 0
    }, 4000)
    const refreshed = JSON.parse((await rawRequest({ port: p2, path: '/api/wikis' })).body).wikis.find((wiki) => wiki.id === fresh.id)
    assert.equal(refreshed.initialized, true)
    assert.equal(refreshed.isPersonal, true)
  } finally {
    if (prevEnv === undefined) delete process.env.OPENWIKI_CONFIG_DIR
    else process.env.OPENWIKI_CONFIG_DIR = prevEnv
  }
})

await test('bugfix r3-1: wikiDir priority explicit > persisted > global > openwiki with multiple valid dirs', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const { write } = await import('./helpers.mjs')
  const home = path.join(tmpRoot, 'r3-1-home')
  const repo = makeGitRepo(path.join(tmpRoot, 'r3-1-repo'), '3'.repeat(40))
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const hub = createHub({ home, roots: [repo], port: 4740, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  cleanups.push(() => hub.stop())
  const { port } = await hub.start()
  const id = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis.find((w) => w.name === 'r3-1-repo').id

  // Persist a project-level custom/ override via a real init.
  const init = JSON.parse((await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: id, kind: 'init', options: { wikiDir: 'custom' } } })).body).job
  await waitJob(port, init.id, (job) => job.status !== 'running', 15000)

  // Now set a global default AND give every candidate valid content.
  assert.equal((await rawRequest({ port, path: '/api/settings', method: 'POST', body: { defaults: { wikiDir: 'docs' } } })).status, 200)
  const makeContent = (dir, marker) => {
    write(path.join(dir, 'index.md'), `---\nokf_version: "0.1"\n---\n# ${marker}\n\n正文 ${marker}\n`)
    write(path.join(dir, '.last-update.json'), JSON.stringify({ updatedAt: new Date().toISOString(), command: 'init', status: 'complete' }))
  }
  makeContent(path.join(repo, 'docs'), 'DOCS')
  makeContent(path.join(repo, 'openwiki'), 'DEFAULT')
  // custom/ already has valid pages from the fake CLI init.
  const listed = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis.find((w) => w.name === 'r3-1-repo')
  assert.equal(path.basename(listed.wikiDir), 'custom', 'persisted project config outranks global default')
  assert.equal(listed.id, id)

  // Update without explicit option keeps using custom/, not docs/.
  const upd = JSON.parse((await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: id, kind: 'update' } })).body).job
  assert.equal(path.basename(upd.wikiDir), 'custom')
  const updDone = await waitJob(port, upd.id, (job) => job.status !== 'running', 15000)
  assert.equal(updDone.status, 'succeeded', updDone.error)
  const args = JSON.parse(fs.readFileSync(path.join(repo, '.fake-invocation.json'), 'utf8')).args
  assert.ok(args.includes('--wiki-dir') && args[args.indexOf('--wiki-dir') + 1] === 'custom')

  // An explicit single-run option outranks the persisted config when both exist.
  const explicit = JSON.parse((await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: id, kind: 'update', options: { wikiDir: 'docs' } } })).body).job
  assert.equal(path.basename(explicit.wikiDir), 'docs')
  const explicitDone = await waitJob(port, explicit.id, (job) => job.status !== 'running', 15000)
  assert.equal(explicitDone.status, 'succeeded', explicitDone.error)
  assert.equal(path.basename(JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis.find((w) => w.name === 'r3-1-repo').wikiDir), 'docs')
})

await test('bugfix r3-2: wikiDir switch rebuilds graph cache and file watchers by id', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const { write } = await import('./helpers.mjs')
  const home = path.join(tmpRoot, 'r3-2-home')
  const repo = makeGitRepo(path.join(tmpRoot, 'r3-2-repo'), '4'.repeat(40))
  write(path.join(repo, 'openwiki', 'index.md'), '---\nokf_version: "0.1"\n---\n# Index\n\nOLD ROOT\n')
  write(path.join(repo, 'docs', 'index.md'), '---\nokf_version: "0.1"\n---\n# Index\n\nNEW ROOT\n')
  write(path.join(repo, 'docs', 'second.md'), '---\ntype: note\ntitle: Second\n---\n\n# Second\n\nNEW ROOT PAGE 2\n')
  write(path.join(repo, 'docs', '.last-update.json'), JSON.stringify({ updatedAt: new Date().toISOString(), command: 'init', status: 'complete' }))
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const hub = createHub({ home, roots: [repo], port: 4741, watch: true, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  cleanups.push(() => hub.stop())
  const { port } = await hub.start()
  const events = []
  hub.store.onReload((payload) => events.push(payload))
  const id = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis.find((w) => w.name === 'r3-2-repo').id
  assert.match(JSON.parse((await rawRequest({ port, path: `/api/wikis/${id}/page?id=index` })).body).page.body, /OLD ROOT/)

  // Switch global default: same id, new directory, fresh graph body.
  assert.equal((await rawRequest({ port, path: '/api/settings', method: 'POST', body: { defaults: { wikiDir: 'docs' } } })).status, 200)
  const listed = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis.find((w) => w.name === 'r3-2-repo')
  assert.equal(listed.id, id)
  assert.equal(path.basename(listed.wikiDir), 'docs')
  assert.match(JSON.parse((await rawRequest({ port, path: `/api/wikis/${id}/page?id=index` })).body).page.body, /NEW ROOT/, 'graph cache rebuilt for the new directory')
  assert.ok(events.some((event) => event.wiki === id), 'reload emitted so the frontend clears its graph/page/search caches')
  const graph = JSON.parse((await rawRequest({ port, path: `/api/wikis/${id}/graph` })).body).graph
  assert.equal(graph.nodes.length, 2, 'new directory pages loaded')

  // Old watcher must be closed; new watcher must report changes in docs/.
  events.length = 0
  fs.appendFileSync(path.join(repo, 'openwiki', 'index.md'), '\nOLD DIR EDIT\n')
  await sleep(600)
  assert.equal(events.length, 0, 'editing the old directory does not trigger a reload')
  events.length = 0
  fs.appendFileSync(path.join(repo, 'docs', 'second.md'), '\nNEW DIR EDIT\n')
  await sleep(700)
  assert.ok(events.length > 0, 'editing the new directory triggers a reload')

  // Directory change also refreshes search results from the new content.
  const search = JSON.parse((await rawRequest({ port, path: `/api/wikis/${id}/search?q=NEW` })).body)
  assert.ok(search.results.length > 0, 'search uses the new directory graph')
})

await test('bugfix r3-3: personal dedup via manual roots keeps ingest mutex and cache refresh', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const { write } = await import('./helpers.mjs')
  const owHome = path.join(tmpRoot, 'r3-3-ow')
  const personalWikiDir = path.join(owHome, 'wiki')
  write(path.join(personalWikiDir, 'index.md'), '---\nokf_version: "0.1"\n---\n# Personal\n\n正文。\n')
  write(path.join(personalWikiDir, 'INSTRUCTIONS.md'), '# Instructions\n')
  fs.writeFileSync(path.join(owHome, '__fake_slow__'), '1')
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const prevEnv = process.env.OPENWIKI_CONFIG_DIR
  process.env.OPENWIKI_CONFIG_DIR = owHome
  let hub = null
  try {
    // Register the physical personal wiki directory as a manual root:
    // discoverAll dedups it and no `source=personal` entry is emitted.
    hub = createHub({ home: path.join(tmpRoot, 'r3-3-home'), roots: [personalWikiDir], port: 4742, watch: false, openwikiCommand: fakeCli, maxConcurrentJobs: 3, logger: { info() {}, warn() {} } })
    cleanups.push(() => hub.stop())
    const { port } = await hub.start()
    const wikis = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
    assert.equal(wikis.some((wiki) => wiki.source === 'personal'), false, 'deduplicated: no synthetic personal entry')
    const target = wikis.find((wiki) => path.resolve(wiki.wikiDir).toLowerCase() === personalWikiDir.toLowerCase())
    assert.ok(target, 'physical personal wiki is listed once')

    const phaseStartedUsing = async (usePort, jobId) => waitFor(async () => {
      const res = await rawRequest({ port: usePort, path: `/api/jobs/${jobId}` })
      return res.status === 200 && JSON.parse(res.body).job.phase !== 'preparing'
    }, 6000)
    const cancelAndWaitUsing = async (usePort, jobId) => {
      assert.equal((await rawRequest({ port: usePort, path: `/api/jobs/${jobId}/cancel`, method: 'POST' })).status, 200)
      await waitJob(usePort, jobId, (job) => job.status !== 'running', 10000)
    }
    const phaseStarted = (jobId) => phaseStartedUsing(port, jobId)
    const cancelAndWait = (jobId) => cancelAndWaitUsing(port, jobId)

    // Duplicate ingest and both personal-update/ingest orders must conflict.
    const ingest1 = JSON.parse((await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { kind: 'ingest' } })).body).job
    assert.equal(ingest1.wikiId, target.id, 'ingest tied to the deduped entry id')
    await phaseStarted(ingest1.id)
    const ingest2 = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { kind: 'ingest' } })
    assert.equal(ingest2.status, 409)
    assert.equal(JSON.parse(ingest2.body).job.id, ingest1.id)
    const updDuringIngest = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: target.id, kind: 'update' } })
    assert.equal(updDuringIngest.status, 409)
    await cancelAndWait(ingest1.id)

    const personalUpd = JSON.parse((await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: target.id, kind: 'update' } })).body).job
    await phaseStarted(personalUpd.id)
    const ingestDuringUpd = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { kind: 'ingest' } })
    assert.equal(ingestDuringUpd.status, 409)
    assert.equal(JSON.parse(ingestDuringUpd.body).job.id, personalUpd.id)
    await cancelAndWait(personalUpd.id)

    // A completed ingest refreshes the deduped personal entry's caches.
    fs.rmSync(path.join(owHome, '__fake_slow__'), { force: true })
    const fastIngest = JSON.parse((await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { kind: 'ingest', options: { target: 'web-search-1' } } })).body).job
    const done = await waitJob(port, fastIngest.id, (job) => job.status !== 'running', 15000)
    assert.equal(done.status, 'succeeded', done.error)
    await waitFor(async () => {
      const entry = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis.find((wiki) => wiki.id === target.id)
      return (entry.pageCount || 0) >= 2
    }, 4000)
    const refreshed = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis.find((wiki) => wiki.id === target.id)
    assert.ok(refreshed.pageCount >= 2, 'personal wiki cache refreshed after ingest')

    // Same dedup via options.roots (startup parameter registration).
    fs.writeFileSync(path.join(owHome, '__fake_slow__'), '1')
    await hub.stop()
    hub = createHub({ home: path.join(tmpRoot, 'r3-3-home'), roots: [personalWikiDir], port: 4742, watch: false, openwikiCommand: fakeCli, maxConcurrentJobs: 3, logger: { info() {}, warn() {} } })
    await hub.start()
    const optTarget = JSON.parse((await rawRequest({ port: 4742, path: '/api/wikis' })).body).wikis.find((wiki) => path.resolve(wiki.wikiDir).toLowerCase() === personalWikiDir.toLowerCase())
    const firstOpt = JSON.parse((await rawRequest({ port: 4742, path: '/api/jobs', method: 'POST', body: { kind: 'ingest' } })).body).job
    assert.equal(firstOpt.wikiId, optTarget.id)
    await phaseStartedUsing(4742, firstOpt.id)
    const secondOpt = await rawRequest({ port: 4742, path: '/api/jobs', method: 'POST', body: { kind: 'ingest' } })
    assert.equal(secondOpt.status, 409)
    assert.equal(JSON.parse(secondOpt.body).job.id, firstOpt.id)
    await cancelAndWaitUsing(4742, firstOpt.id)
  } finally {
    if (prevEnv === undefined) delete process.env.OPENWIKI_CONFIG_DIR
    else process.env.OPENWIKI_CONFIG_DIR = prevEnv
  }
})

await test('bugfix r3-4: settings saves are partial updates with explicit clearing', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const home = path.join(tmpRoot, 'r3-4-home')
  const hub = createHub({ home, roots: [], port: 4743, watch: false, openwikiCommand: path.join(HERE, 'fake-openwiki.mjs'), logger: { info() {}, warn() {} } })
  cleanups.push(() => hub.stop())
  const { port } = await hub.start()
  const save = (body) => rawRequest({ port, path: '/api/settings', method: 'POST', body })
  const read = async () => JSON.parse((await rawRequest({ port, path: '/api/settings' })).body).defaults

  assert.equal((await save({ defaults: { wikiDir: 'docs' } })).status, 200)
  const second = await save({ defaults: { modelId: 'modelA', language: 'en' } })
  assert.equal(second.status, 200)
  assert.deepEqual(JSON.parse(second.body).defaults, { wikiDir: 'docs', modelId: 'modelA', language: 'en' }, 'unsubmitted wikiDir preserved')
  assert.deepEqual(await read(), { wikiDir: 'docs', modelId: 'modelA', language: 'en' })

  // Explicit empty string / null clears just that setting.
  const cleared = await save({ defaults: { language: '', modelId: null } })
  assert.equal(cleared.status, 200)
  assert.deepEqual(JSON.parse(cleared.body).defaults, { wikiDir: 'docs' })

  // Invalid values rejected without touching existing settings.
  const bad = await save({ defaults: { modelId: 'bad model!' } })
  assert.equal(bad.status, 400)
  assert.deepEqual(await read(), { wikiDir: 'docs' })

  // Full replacement remains explicitly available.
  const replaced = await save({ replace: true, defaults: { language: 'zh-CN' } })
  assert.equal(replaced.status, 200)
  assert.deepEqual(JSON.parse(replaced.body).defaults, { language: 'zh-CN' })
})

await test('bugfix r2-4a: custom --wiki-dir keeps project id, history and routes stable across restart', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const home = path.join(tmpRoot, 'r2-4a-home')
  const repo = makeGitRepo(path.join(tmpRoot, 'r2-4a-repo'), 'e'.repeat(40))
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  let hub = createHub({ home, roots: [repo], port: 4725, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  cleanups.push(() => hub.stop())
  const { port } = await hub.start()
  const originalId = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis.find((w) => w.name === 'r2-4a-repo').id

  const init = JSON.parse((await rawRequest({
    port, path: '/api/jobs', method: 'POST',
    body: { project: originalId, kind: 'init', options: { wikiDir: 'docs' } },
  })).body).job
  assert.equal(init.status, 'running')
  assert.equal(init.wikiId, originalId, 'job keeps the original project identity')
  assert.equal(init.wikiDir.toLowerCase(), path.join(repo, 'docs').toLowerCase())
  const done = await waitJob(port, init.id, (job) => job.status !== 'running', 15000)
  assert.equal(done.status, 'succeeded', done.error)
  assert.equal(done.result.pageCount, 3, 'result counted from docs/')

  const after = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis.find((w) => w.name === 'r2-4a-repo')
  assert.equal(after.id, originalId, 'project id is unchanged after custom-dir init')
  assert.equal(after.wikiDir.toLowerCase(), path.join(repo, 'docs').toLowerCase())
  assert.equal(after.initialized, true)
  const history = JSON.parse((await rawRequest({ port, path: '/api/jobs' })).body).jobs
  assert.ok(history.some((job) => job.id === init.id && job.wikiId === originalId), 'history references the same project id')

  // Old id / old links still work for updates.
  const upd = JSON.parse((await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: originalId, kind: 'update' } })).body).job
  assert.equal(upd.wikiId, originalId)
  assert.equal(upd.wikiDir.toLowerCase(), path.join(repo, 'docs').toLowerCase())
  await waitJob(port, upd.id, (job) => job.status !== 'running', 15000)

  // Restart with the same home: persisted override + identity survive.
  await hub.stop()
  hub = createHub({ home, roots: [repo], port: 4725, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  await hub.start()
  const restarted = JSON.parse((await rawRequest({ port: 4725, path: '/api/wikis' })).body).wikis.find((w) => w.name === 'r2-4a-repo')
  assert.equal(restarted.id, originalId)
  assert.equal(restarted.wikiDir.toLowerCase(), path.join(repo, 'docs').toLowerCase())
  assert.equal(restarted.initialized, true)
  const afterRestart = await rawRequest({ port: 4725, path: '/api/jobs', method: 'POST', body: { project: originalId, kind: 'update' } })
  assert.equal(afterRestart.status, 202)
})

await test('bugfix r2-4b: global wikiDir default protects an existing openwiki/ wiki', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const { write } = await import('./helpers.mjs')
  const home = path.join(tmpRoot, 'r2-4b-home')
  const repo = makeGitRepo(path.join(tmpRoot, 'r2-4b-repo'), 'f'.repeat(40))
  buildGraphFixture(repo)
  write(path.join(repo, 'openwiki', '.last-update.json'), JSON.stringify({
    updatedAt: new Date().toISOString(), command: 'init', gitHead: 'f'.repeat(40), status: 'complete',
  }))
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const hub = createHub({ home, roots: [repo], port: 4726, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  cleanups.push(() => hub.stop())
  const { port } = await hub.start()

  const settings = await rawRequest({ port, path: '/api/settings', method: 'POST', body: { defaults: { wikiDir: 'docs' } } })
  assert.equal(settings.status, 200, settings.body.error)
  const wiki = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis.find((w) => w.name === 'r2-4b-repo')
  assert.equal(wiki.initialized, true, 'existing content remains initialized')
  assert.equal(wiki.wikiDir.toLowerCase(), path.join(repo, 'openwiki').toLowerCase(), 'discovery stays on the existing wiki')
  const upd = JSON.parse((await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: wiki.id, kind: 'update' } })).body).job
  assert.equal(upd.wikiDir.toLowerCase(), path.join(repo, 'openwiki').toLowerCase(), 'jobs use the same protected directory')
  const done = await waitJob(port, upd.id, (job) => job.status !== 'running', 15000)
  assert.equal(done.status, 'succeeded', done.error)
  const args = JSON.parse(fs.readFileSync(path.join(repo, '.fake-invocation.json'), 'utf8')).args
  assert.equal(args.includes('--wiki-dir'), false, 'CLI wrote to the existing openwiki/ directory')
  // Explicit single-run override cannot orphan existing knowledge base content.
  const orphan = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: wiki.id, kind: 'init', options: { wikiDir: 'docs' } } })
  assert.equal(orphan.status, 409)
})

await test('bugfix r2-4c: global wikiDir default applies to fresh projects and persists', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const home = path.join(tmpRoot, 'r2-4c-home')
  const repo = makeGitRepo(path.join(tmpRoot, 'r2-4c-repo'), '1'.repeat(40))
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  let hub = createHub({ home, roots: [repo], port: 4727, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  cleanups.push(() => hub.stop())
  const { port } = await hub.start()
  assert.equal((await rawRequest({ port, path: '/api/settings', method: 'POST', body: { defaults: { wikiDir: 'docs' } } })).status, 200)
  const wiki = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis.find((w) => w.name === 'r2-4c-repo')
  const init = JSON.parse((await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: wiki.id, kind: 'init' } })).body).job
  assert.equal(init.wikiDir.toLowerCase(), path.join(repo, 'docs').toLowerCase(), 'global default used for a fresh project')
  const done = await waitJob(port, init.id, (job) => job.status !== 'running', 15000)
  assert.equal(done.status, 'succeeded', done.error)
  const args = JSON.parse(fs.readFileSync(path.join(repo, '.fake-invocation.json'), 'utf8')).args
  assert.ok(args.includes('--wiki-dir') && args[args.indexOf('--wiki-dir') + 1] === 'docs')
  const persisted = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'))
  assert.ok(Object.values(persisted.wikiDirs || {}).some((dir) => dir === 'docs'), 'effective directory persisted')
  await hub.stop()
  hub = createHub({ home, roots: [repo], port: 4727, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  await hub.start()
  const restarted = JSON.parse((await rawRequest({ port: 4727, path: '/api/wikis' })).body).wikis.find((w) => w.name === 'r2-4c-repo')
  assert.equal(restarted.id, wiki.id)
  assert.equal(restarted.wikiDir.toLowerCase(), path.join(repo, 'docs').toLowerCase())
  assert.equal(restarted.initialized, true)
})

await test('bugfix r2-3: invalid options never start a process or widen ingest scope', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const home = path.join(tmpRoot, 'strict-options-home')
  const owHome = path.join(tmpRoot, 'strict-options-ow')
  fs.mkdirSync(owHome, { recursive: true })
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const prevEnv = process.env.OPENWIKI_CONFIG_DIR
  process.env.OPENWIKI_CONFIG_DIR = owHome
  let hub = null
  try {
    hub = createHub({ home, roots: [], port: 4724, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
    cleanups.push(() => hub.stop())
    const { port } = await hub.start()
    const invocationFile = path.join(owHome, '.fake-invocation.json')

    const invalid = [
      { kind: 'ingest', options: ['web-search-1'] },
      { kind: 'ingest', options: 'web-search-1' },
      { kind: 'ingest', options: 42 },
      { kind: 'ingest', options: null },
      { kind: 'ingest', options: { target: 123 } },
      { kind: 'ingest', options: { target: '' } },
      { kind: 'ingest', options: { target: '../evil' } },
      { kind: 'ingest', options: { target: 'bad target!' } },
      { kind: 'ingest', options: { unknown: 'web-search-1' } },
      { kind: 'ingest', options: { wikiDir: 'docs' } },
      { kind: 'ingest', options: { target: null } },
    ]
    for (const body of invalid) {
      const res = await rawRequest({ port, path: '/api/jobs', method: 'POST', body })
      assert.equal(res.status, 400, `rejected: ${JSON.stringify(body)}`)
      assert.equal(fs.existsSync(invocationFile), false, 'no process started for invalid options')
    }
    assert.equal(JSON.parse((await rawRequest({ port, path: '/api/jobs' })).body).jobs.length, 0, 'no job recorded')

    // A valid, parameter-less ingest still defaults to `all`.
    const all = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { kind: 'ingest' } })
    assert.equal(all.status, 202)
    await waitJob(port, JSON.parse(all.body).job.id, (job) => job.status !== 'running', 15000)
    assert.deepEqual(JSON.parse(fs.readFileSync(invocationFile, 'utf8')).args, ['ingest', 'all', '--print'])

    // An explicit, valid target is preserved (never widened to all).
    fs.rmSync(invocationFile, { force: true })
    const targeted = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { kind: 'ingest', options: { target: 'web-search-1' } } })
    assert.equal(targeted.status, 202)
    await waitJob(port, JSON.parse(targeted.body).job.id, (job) => job.status !== 'running', 15000)
    assert.equal(JSON.parse(fs.readFileSync(invocationFile, 'utf8')).target, 'web-search-1')
  } finally {
    if (prevEnv === undefined) delete process.env.OPENWIKI_CONFIG_DIR
    else process.env.OPENWIKI_CONFIG_DIR = prevEnv
  }
})

await test('bugfix r2-2: ingest mutex checks the personal target in both orders', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const { write } = await import('./helpers.mjs')
  const home = path.join(tmpRoot, 'ingest-mutex-home')
  const owHome = path.join(tmpRoot, 'ingest-mutex-ow')
  write(path.join(owHome, 'wiki', 'index.md'), '---\nokf_version: "0.1"\n---\n# Personal\n\n正文。\n')
  fs.writeFileSync(path.join(owHome, '__fake_slow__'), '1')
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const prevEnv = process.env.OPENWIKI_CONFIG_DIR
  process.env.OPENWIKI_CONFIG_DIR = owHome
  let hub = null
  try {
    hub = createHub({ home, roots: [], port: 4720, watch: false, openwikiCommand: fakeCli, maxConcurrentJobs: 3, logger: { info() {}, warn() {} } })
    cleanups.push(() => hub.stop())
    const { port } = await hub.start()
    const personal = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis.find((item) => item.source === 'personal')
    assert.ok(personal, 'personal entry exists')

    const phaseStarted = async (id) => waitFor(async () => {
      const data = await rawRequest({ port, path: `/api/jobs/${id}` })
      return data.status === 200 && JSON.parse(data.body).job.phase !== 'preparing'
    }, 6000)
    const cancelAndWait = async (id) => {
      assert.equal((await rawRequest({ port, path: `/api/jobs/${id}/cancel`, method: 'POST' })).status, 200)
      await waitJob(port, id, (job) => job.status !== 'running', 10000)
    }

    // Order 1: ingest running -> second ingest and personal update both 409.
    const ingest1 = JSON.parse((await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { kind: 'ingest' } })).body).job
    assert.equal(ingest1.status, 'running')
    await phaseStarted(ingest1.id)
    const ingest2 = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { kind: 'ingest' } })
    assert.equal(ingest2.status, 409)
    assert.equal(JSON.parse(ingest2.body).job.id, ingest1.id)
    const personalUpdate1 = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: personal.id, kind: 'update' } })
    assert.equal(personalUpdate1.status, 409)
    assert.equal(JSON.parse(personalUpdate1.body).job.id, ingest1.id)
    await cancelAndWait(ingest1.id)

    // Order 2: personal update running -> ingest 409.
    const personalUpdate2 = JSON.parse((await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: personal.id, kind: 'update' } })).body).job
    assert.equal(personalUpdate2.status, 'running')
    await phaseStarted(personalUpdate2.id)
    const ingest3 = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { kind: 'ingest' } })
    assert.equal(ingest3.status, 409)
    assert.equal(JSON.parse(ingest3.body).job.id, personalUpdate2.id)
    await cancelAndWait(personalUpdate2.id)

    // Once idle, ingest works again.
    const ingest4 = JSON.parse((await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { kind: 'ingest' } })).body).job
    assert.equal(ingest4.status, 'running')
    await cancelAndWait(ingest4.id)
  } finally {
    if (prevEnv === undefined) delete process.env.OPENWIKI_CONFIG_DIR
    else process.env.OPENWIKI_CONFIG_DIR = prevEnv
  }
})

await test('bugfix 3+4: export uses the supported argv and exclusive per-call output dirs', async () => {
  const { createOpenwikiManage } = await import('../lib/openwiki-manage.mjs')
  const fakeCli = path.resolve(HERE, 'fake-openwiki.mjs')
  const manageCwd = path.join(tmpRoot, 'export-cwd')
  fs.mkdirSync(manageCwd, { recursive: true })
  const manage = createOpenwikiManage({ openwikiCommand: fakeCli, cwd: manageCwd, logger: { warn() {} } })
  const home = path.join(tmpRoot, 'export-home')

  // The fake CLI mirrors OpenWiki 0.11.0: conflicting args are refused.
  const conflict = spawnSync(
    process.execPath,
    [fakeCli, 'visualize', sampleWiki, '--export', path.join(tmpRoot, 'export-conflict'), '--no-open'],
    { encoding: 'utf8' },
  )
  assert.notEqual(conflict.status, 0)
  assert.match(conflict.stderr, /--export cannot be combined/)

  // Two same-name exports landing in the same second get distinct directories
  // with independent content (the old second-granularity mkdir reused one).
  const [first, second] = await Promise.all([
    manage.exportWiki({ wikiDir: sampleWiki, name: 'same wiki', home }),
    manage.exportWiki({ wikiDir: sampleWiki, name: 'same wiki', home }),
  ])
  assert.equal(first.ok, true, first.error)
  assert.equal(second.ok, true, second.error)
  assert.notEqual(first.outDir, second.outDir)
  assert.ok(fs.existsSync(path.join(first.outDir, 'index.html')))
  assert.ok(fs.existsSync(path.join(second.outDir, 'index.html')))
  const firstHtml = fs.readFileSync(path.join(first.outDir, 'index.html'), 'utf8')
  const secondHtml = fs.readFileSync(path.join(second.outDir, 'index.html'), 'utf8')
  assert.notEqual(firstHtml, secondHtml, 'each export wrote into its own directory')

  // One succeeds while the other fails: the successful artifact survives
  // (the old shared-directory cleanup deleted it).
  const prevMatch = process.env.FAKE_EXPORT_FAIL_MATCH
  const prevDelay = process.env.FAKE_EXPORT_DELAY_MS
  const betaRepo = path.join(tmpRoot, 'beta-repo')
  buildGraphFixture(betaRepo)
  process.env.FAKE_EXPORT_FAIL_MATCH = 'beta-repo'
  process.env.FAKE_EXPORT_DELAY_MS = '400'
  try {
    const results = await Promise.all([
      manage.exportWiki({ wikiDir: sampleWiki, name: 'mixed', home }),
      manage.exportWiki({ wikiDir: betaRepo, name: 'mixed', home }),
    ])
    const okResult = results.find((item) => item.ok)
    const failedResult = results.find((item) => !item.ok)
    assert.ok(okResult, 'one export succeeded')
    assert.ok(failedResult, 'the other export failed')
    assert.match(failedResult.error, /export failed/)
    assert.notEqual(okResult.outDir, failedResult.outDir)
    assert.ok(fs.existsSync(path.join(okResult.outDir, 'index.html')), 'successful artifact survived the failed cleanup')
    assert.equal(fs.existsSync(failedResult.outDir), false, 'failed export cleaned only its own directory')
  } finally {
    if (prevMatch === undefined) delete process.env.FAKE_EXPORT_FAIL_MATCH
    else process.env.FAKE_EXPORT_FAIL_MATCH = prevMatch
    if (prevDelay === undefined) delete process.env.FAKE_EXPORT_DELAY_MS
    else process.env.FAKE_EXPORT_DELAY_MS = prevDelay
  }

  // The HTTP surface works end to end with the corrected argv.
  const { createHub } = await import('../lib/hub.mjs')
  const hub = createHub({ home: path.join(tmpRoot, 'export-hub-home'), roots: [sampleRepo], port: 4695, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  cleanups.push(() => hub.stop())
  const { port } = await hub.start()
  const wikis = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
  const wiki = wikis.find((item) => item.name === 'sample-repo')
  const exported = JSON.parse((await rawRequest({ port, path: '/api/export', method: 'POST', body: { wikiId: wiki.id } })).body)
  assert.equal(exported.ok, true, exported.error)
  assert.ok(exported.files >= 3)
  const indexHtml = fs.readFileSync(path.join(exported.outDir, 'index.html'), 'utf8')
  assert.match(indexHtml, /<!doctype html>/)
  await hub.stop()
})

await test('bugfix 5a: per-run options override defaults without rewriting them', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const home = path.join(tmpRoot, 'options-home')
  const repo = makeGitRepo(path.join(tmpRoot, 'options-repo'), '5'.repeat(40))
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const hub = createHub({ home, roots: [repo], port: 4696, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  cleanups.push(() => hub.stop())
  const { port } = await hub.start()

  const saved = await rawRequest({ port, path: '/api/settings', method: 'POST', body: { defaults: { modelId: 'saved-model', language: 'zh-CN' } } })
  assert.equal(saved.status, 200)

  const wikis = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
  const wiki = wikis.find((item) => item.name === 'options-repo')
  const start = await rawRequest({
    port, path: '/api/jobs', method: 'POST',
    body: { project: wiki.id, kind: 'init', options: { modelId: 'override-model', language: 'en' } },
  })
  assert.equal(start.status, 202)
  const job = JSON.parse(start.body).job
  await waitJob(port, job.id, (item) => item.status !== 'running', 15000)

  const invocation = JSON.parse(fs.readFileSync(path.join(repo, '.fake-invocation.json'), 'utf8'))
  const args = invocation.args
  assert.ok(args.includes('--modelId') && args[args.indexOf('--modelId') + 1] === 'override-model', `per-run model wins: ${args.join(' ')}`)
  assert.ok(!args.includes('saved-model'), 'per-run value replaced the default')
  assert.ok(args.includes('--language') && args[args.indexOf('--language') + 1] === 'en', 'per-run language wins')
  assert.ok(!args.includes('zh-CN'))

  // Defaults were not rewritten by the per-run override.
  const current = JSON.parse((await rawRequest({ port, path: '/api/settings' })).body)
  assert.equal(current.defaults.modelId, 'saved-model')
  assert.equal(current.defaults.language, 'zh-CN')

  // Invalid per-run values are rejected before any process starts.
  const bad = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: wiki.id, kind: 'update', options: { modelId: 'bad model!' } } })
  assert.equal(bad.status, 400)
  assert.match(JSON.parse(bad.body).error, /modelId/)
})

await test('bugfix 5b: custom --wiki-dir keeps discovery, checkpoints and updates consistent', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const home = path.join(tmpRoot, 'wikidir-home')
  const repo = makeGitRepo(path.join(tmpRoot, 'wikidir-repo'), '6'.repeat(40))
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const hub = createHub({ home, roots: [repo], port: 4697, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  cleanups.push(() => hub.stop())
  const { port } = await hub.start()

  const wikis = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
  const wiki = wikis.find((item) => item.name === 'wikidir-repo')
  const start = JSON.parse((await rawRequest({
    port, path: '/api/jobs', method: 'POST',
    body: { project: wiki.id, kind: 'init', options: { wikiDir: 'docs' } },
  })).body).job
  assert.equal(start.wikiDir.toLowerCase(), path.join(repo, 'docs').toLowerCase())
  const done = await waitJob(port, start.id, (item) => item.status !== 'running', 15000)
  assert.equal(done.status, 'succeeded', done.error)
  assert.equal(done.result.pageCount, 3, 'result counted from the custom dir')
  assert.ok(fs.existsSync(path.join(repo, 'docs', 'index.md')), 'CLI wrote into docs/')
  assert.equal(fs.existsSync(path.join(repo, 'openwiki', 'index.md')), false, 'default dir untouched')
  const invocation = JSON.parse(fs.readFileSync(path.join(repo, '.fake-invocation.json'), 'utf8'))
  assert.ok(invocation.args.includes('--wiki-dir') && invocation.args[invocation.args.indexOf('--wiki-dir') + 1] === 'docs')

  // The override is persisted: discovery now reports docs/ as the wiki.
  const after = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
  const refreshed = after.find((item) => item.name === 'wikidir-repo')
  assert.equal(refreshed.wikiDir.toLowerCase(), path.join(repo, 'docs').toLowerCase())
  assert.equal(refreshed.initialized, true)
  assert.equal(refreshed.pageCount, 3)
  const persisted = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'))
  assert.ok(Object.values(persisted.wikiDirs || {}).some((dir) => dir === 'docs'))

  // A follow-up update without options keeps using docs/.
  const upd = JSON.parse((await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: refreshed.id, kind: 'update' } })).body).job
  assert.equal(upd.wikiDir.toLowerCase(), path.join(repo, 'docs').toLowerCase())
  await waitJob(port, upd.id, (item) => item.status !== 'running', 15000)
  const updateInvocation = JSON.parse(fs.readFileSync(path.join(repo, '.fake-invocation.json'), 'utf8'))
  assert.ok(updateInvocation.args.includes('--wiki-dir') && updateInvocation.args[updateInvocation.args.indexOf('--wiki-dir') + 1] === 'docs')

  // Input escaping the repository is rejected before start.
  const escaped = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: refreshed.id, kind: 'update', options: { wikiDir: 'a/../../outside' } } })
  assert.equal(escaped.status, 400)
})

await test('bugfix 6: corrupted metadata keeps listing and jobs on the same verdict', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const home = path.join(tmpRoot, 'badmeta-home')
  const repo = makeGitRepo(path.join(tmpRoot, 'badmeta-repo'), '7'.repeat(40))
  fs.mkdirSync(path.join(repo, 'openwiki'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'openwiki', '.last-update.json'), '{bad')
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const hub = createHub({ home, roots: [repo], port: 4698, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  cleanups.push(() => hub.stop())
  const { port } = await hub.start()

  // Listing says "not initialized" and init is accepted (the old job layer
  // saw the file exist and answered 409).
  const wikis = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
  const wiki = wikis.find((item) => item.name === 'badmeta-repo')
  assert.equal(wiki.initialized, false)
  assert.equal(wiki.status, 'missing')
  const init = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: wiki.id, kind: 'init' } })
  assert.equal(init.status, 202)
  const job = JSON.parse(init.body).job
  const done = await waitJob(port, job.id, (item) => item.status !== 'running', 15000)
  assert.equal(done.status, 'succeeded')

  // Pages with corrupted metadata stay protected: init refused, update works.
  fs.writeFileSync(path.join(repo, 'openwiki', '.last-update.json'), '{bad')
  const after = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
  const refreshed = after.find((item) => item.name === 'badmeta-repo')
  assert.equal(refreshed.initialized, true, 'pages still count as content')
  const initRefused = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: refreshed.id, kind: 'init' } })
  assert.equal(initRefused.status, 409)
})

await test('bugfix 7: same project cannot run twice under higher concurrency', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const home = path.join(tmpRoot, 'mutex-home')
  const repos = ['mutex-a', 'mutex-b', 'mutex-c', 'mutex-d'].map((name, index) => {
    const repo = makeGitRepo(path.join(tmpRoot, name), `${(index + 8).toString(36).padStart(2, '0')}`.repeat(20).slice(0, 40))
    if (name !== 'mutex-d') fs.writeFileSync(path.join(repo, '__fake_slow__'), '1')
    return repo
  })
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const hub = createHub({ home, roots: repos, port: 4699, watch: false, openwikiCommand: fakeCli, maxConcurrentJobs: 3, logger: { info() {}, warn() {} } })
  cleanups.push(() => hub.stop())
  const { port } = await hub.start()
  const wikis = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
  const byName = (name) => wikis.find((item) => item.name === name)
  const a = byName('mutex-a')
  const b = byName('mutex-b')
  const c = byName('mutex-c')
  const d = byName('mutex-d')

  const jobA = JSON.parse((await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: a.id, kind: 'init' } })).body).job
  const jobB = JSON.parse((await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: b.id, kind: 'init' } })).body).job
  const jobC = JSON.parse((await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: c.id, kind: 'init' } })).body).job
  await waitFor(async () => {
    const states = await Promise.all([jobA.id, jobB.id, jobC.id].map(async (id) =>
      JSON.parse((await rawRequest({ port, path: `/api/jobs/${id}` })).body).job.phase))
    return states.every((phase) => phase !== 'preparing')
  }, 6000)

  // Duplicate init for a project that already has a running job → 409 with
  // the running job (the old check only looked at the first running job).
  const dupB = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: b.id, kind: 'init' } })
  assert.equal(dupB.status, 409)
  assert.equal(JSON.parse(dupB.body).job.id, jobB.id)

  // Global concurrency cap: the fourth project is refused.
  const jobD = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: d.id, kind: 'init' } })
  assert.equal(jobD.status, 409)
  assert.match(JSON.parse(jobD.body).error, /已有任务正在运行/)

  // After the running jobs finish, the project can start again.
  for (const job of [jobA, jobB, jobC]) {
    const cancelRes = await rawRequest({ port, path: `/api/jobs/${job.id}/cancel`, method: 'POST' })
    assert.equal(cancelRes.status, 200)
  }
  await waitFor(async () => {
    const states = await Promise.all([jobA.id, jobB.id, jobC.id].map(async (id) =>
      JSON.parse((await rawRequest({ port, path: `/api/jobs/${id}` })).body).job.status))
    return states.every((status) => status === 'cancelled')
  }, 10000)
  for (const repo of repos.slice(0, 3)) fs.rmSync(path.join(repo, '__fake_slow__'), { force: true })
  const again = JSON.parse((await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: b.id, kind: 'init' } })).body).job
  assert.equal(again.status, 'running')
  const againDone = await waitJob(port, again.id, (item) => item.status !== 'running', 15000)
  assert.equal(againDone.status, 'succeeded')
})

await test('bugfix 8: dsh-models parses only llm-pi-ai providers with correct model ownership', async () => {
  const { readDshModels } = await import('../lib/dsh-models.mjs')
  const dshHome = path.join(tmpRoot, 'dsh-models-home')
  fs.mkdirSync(dshHome, { recursive: true })
  fs.writeFileSync(path.join(dshHome, 'settings.yaml'), [
    'llm-pi-ai:',
    '  providers:',
    '    first:',
    '      displayName: First 提供方',
    '      models:',
    '        - id: modelA',
    '    second:',
    '      models:',
    '        - id: modelB',
    '          name: Model B',
    'other:',
    '  providers:',
    '    alien:',
    '      models:',
    '        - id: modelC',
    '',
  ].join('\n'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = dshHome
  try {
    const result = readDshModels()
    assert.equal(result.available, true)
    assert.deepEqual(result.providers.map((provider) => provider.id), ['first', 'second'], 'exactly the two llm-pi-ai providers')
    const [first, second] = result.providers
    assert.deepEqual(first.models.map((model) => model.id), ['modelA'], 'second provider no longer bleeds into the first')
    assert.equal(first.displayName, 'First 提供方')
    assert.deepEqual(second.models.map((model) => model.id), ['modelB'])
    assert.equal(second.models[0].name, 'Model B')
    assert.equal(result.providers.some((provider) => provider.id === 'alien'), false, 'unrelated top-level section ignored')

    // Cache invalidation on file change still works.
    fs.appendFileSync(path.join(dshHome, 'settings.yaml'), 'llm-pi-ai:\n  providers:\n    third:\n      models:\n        - id: modelD\n')
    const { utimesSync } = await import('node:fs')
    const stat = fs.statSync(path.join(dshHome, 'settings.yaml'))
    utimesSync(path.join(dshHome, 'settings.yaml'), stat.atime, new Date(stat.mtimeMs + 5000))
    const reloaded = readDshModels()
    assert.deepEqual(reloaded.providers.map((provider) => provider.id), ['first', 'second', 'third'])
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
  }
})

await test('bugfix 14: stale in-flight list reads cannot overwrite post-mutation cache', async () => {
  const { createOpenwikiManage } = await import('../lib/openwiki-manage.mjs')
  const fakeCli = path.resolve(HERE, 'fake-openwiki.mjs')
  const manageCwd = path.join(tmpRoot, 'cache-race-cwd')
  fs.mkdirSync(manageCwd, { recursive: true })
  const manage = createOpenwikiManage({ openwikiCommand: fakeCli, cwd: manageCwd, logger: { warn() {} } })
  const prevDelay = process.env.FAKE_OPENWIKI_DELAY_MS
  process.env.FAKE_OPENWIKI_DELAY_MS = '400'
  try {
    // integrations: a slow read starts before the install, returns stale data
    // afterwards — and must not put that stale data back into the cache.
    const stale = manage.integrationsList()
    await sleep(80)
    const installed = await manage.integrationAction('install', 'claude')
    assert.equal(installed.ok, true)
    const fresh = await manage.integrationsList()
    assert.equal(fresh.integrations.find((row) => row.host === 'claude').status, 'installed')
    const staleResult = await stale
    assert.equal(staleResult.integrations.find((row) => row.host === 'claude').status, 'not-installed', 'stale read saw the pre-mutation state')
    const next = await manage.integrationsList()
    assert.equal(next.integrations.find((row) => row.host === 'claude').status, 'installed', 'cache holds post-mutation data')
    const start = Date.now()
    await manage.integrationsList()
    assert.ok(Date.now() - start < 200, 'cache hit is immediate')

    // cron: same guard with a mutation racing a slow read.
    const staleCron = manage.cronList()
    await sleep(80)
    const paused = await manage.cronAction('pause')
    assert.equal(paused.ok, true)
    const freshCron = await manage.cronList()
    assert.equal(freshCron.ok, true)
    await staleCron
    const againCron = await manage.cronList()
    assert.equal(againCron.ok, true)
    assert.equal(againCron.count, 1)
    const cronStart = Date.now()
    await manage.cronList()
    assert.ok(Date.now() - cronStart < 200, 'cron cache hit is immediate')
  } finally {
    if (prevDelay === undefined) delete process.env.FAKE_OPENWIKI_DELAY_MS
    else process.env.FAKE_OPENWIKI_DELAY_MS = prevDelay
  }
})

await test('bugfix 11: linked worktree HEAD follows new commits via commondir', async () => {
  const { readGitInfo, deriveWikiStatus } = await import('../lib/openwiki-state.mjs')
  const gitCheck = spawnSync('git', ['--version'], { encoding: 'utf8' })
  if (gitCheck.status !== 0) {
    console.log('      (git not available — skipped)')
    return
  }
  const run = (cwd, ...args) => spawnSync('git', args, { cwd, encoding: 'utf8' })
  const repo = path.join(tmpRoot, 'git-worktree-repo')
  fs.mkdirSync(repo, { recursive: true })
  assert.equal(run(repo, 'init', '-b', 'main').status, 0)
  fs.writeFileSync(path.join(repo, 'README.md'), '# repo\n')
  assert.equal(run(repo, 'add', '.').status, 0)
  assert.equal(run(repo, '-c', 'user.email=t@example', '-c', 'user.name=t', 'commit', '-m', 'init').status, 0)
  const worktreeDir = path.join(tmpRoot, 'git-worktree-side')
  const added = run(repo, 'worktree', 'add', '-b', 'side', worktreeDir)
  assert.equal(added.status, 0, added.stderr)

  const before = readGitInfo(worktreeDir)
  assert.equal(before.isRepo, true)
  assert.equal(before.branch, 'side')
  const beforeReal = run(worktreeDir, 'rev-parse', 'HEAD').stdout.trim()
  assert.equal(before.head, beforeReal, `head resolved through the worktree gitdir/commondir: ${JSON.stringify(before)}`)

  // An empty commit on the side branch: the real HEAD changes, readGitInfo
  // must follow (the old code returned head='' for linked worktrees).
  assert.equal(run(worktreeDir, '-c', 'user.email=t@example', '-c', 'user.name=t', 'commit', '--allow-empty', '-m', 'second').status, 0)
  const realHead = run(worktreeDir, 'rev-parse', 'HEAD').stdout.trim()
  const after = readGitInfo(worktreeDir)
  assert.equal(after.head, realHead)
  assert.notEqual(after.head, before.head)

  // packed-refs live in the common dir: packing must not lose the head.
  assert.equal(run(worktreeDir, 'pack-refs', '--all').status, 0)
  assert.equal(readGitInfo(worktreeDir).head, realHead)

  // Old metadata now triggers outdated (freshness derived from the real head).
  const derived = deriveWikiStatus({
    exists: true,
    git: readGitInfo(worktreeDir),
    lastUpdate: { gitHead: before.head, status: 'complete' },
    runState: null,
  })
  assert.equal(derived.status, 'outdated')
})

await test('bugfix 12a: poll notices a HEAD-only commit on its own', async () => {
  const { createStore } = await import('../lib/store.mjs')
  const home = path.join(tmpRoot, 'poll-head-home')
  const repo = makeGitRepo(path.join(tmpRoot, 'poll-head-repo'), 'b'.repeat(40))
  buildGraphFixture(repo)
  fs.writeFileSync(path.join(repo, 'openwiki', '.last-update.json'), JSON.stringify({
    updatedAt: new Date().toISOString(), command: 'init', gitHead: 'b'.repeat(40), status: 'complete',
  }))
  const store = createStore({ home, roots: [repo], watch: true, logger: { warn() {} } })
  cleanups.push(() => store.close())
  assert.equal(store.listWikis()[0].status, 'ready', 'initial state is ready')
  const events = []
  store.onReload((payload) => events.push(payload))

  // Single isolated change: only HEAD moves; exists, id and pages stay put.
  setRepoHead(repo, 'c'.repeat(40))
  const sawChange = await waitFor(() => events.length > 0, 9000)
  assert.equal(sawChange, true, 'poll detected a HEAD-only commit between poll snapshots')
  assert.equal(events[0].wiki, '*')
  assert.equal(store.listWikis()[0].status, 'outdated', 'freshness flips to outdated without manual reload')
})

await test('bugfix 12b: poll notices a moved wiki-less project on its own', async () => {
  const { createStore } = await import('../lib/store.mjs')
  const home = path.join(tmpRoot, 'poll-move-home')
  const goneDir = path.join(tmpRoot, 'poll-move-dir')
  fs.mkdirSync(goneDir, { recursive: true })
  const store = createStore({ home, roots: [goneDir], watch: true, logger: { warn() {} } })
  store.listWikis()
  const events = []
  store.onReload((payload) => events.push(payload))

  // Single isolated change: no-wiki -> missing-root.
  fs.renameSync(goneDir, path.join(tmpRoot, 'poll-move-dir-away'))
  const sawChange = await waitFor(() => events.length > 0, 9000)
  assert.equal(sawChange, true, 'poll detected a wiki-less path disappearing')
  assert.equal(store.listWikis()[0].reason, 'missing-root')
  store.close()
})

await test('bugfix 12c: poll notices a restored project path on its own', async () => {
  const { createStore } = await import('../lib/store.mjs')
  const home = path.join(tmpRoot, 'poll-restore-home')
  const dir = path.join(tmpRoot, 'poll-restore-dir')
  const moved = path.join(tmpRoot, 'poll-restore-away')
  fs.mkdirSync(moved, { recursive: true })
  const store = createStore({ home, roots: [dir], watch: true, logger: { warn() {} } })
  store.listWikis()
  const events = []
  store.onReload((payload) => events.push(payload))

  // Single isolated change: missing-root -> no-wiki (path comes back).
  fs.renameSync(moved, dir)
  const sawChange = await waitFor(() => events.length > 0, 9000)
  assert.equal(sawChange, true, 'poll detected a missing project path coming back')
  assert.equal(store.listWikis()[0].reason, 'no-wiki')
  store.close()
})

await test('bugfix 12d: poll does not re-broadcast while state is stable', async () => {
  const { createStore } = await import('../lib/store.mjs')
  const home = path.join(tmpRoot, 'poll-stable-home')
  const repo = makeGitRepo(path.join(tmpRoot, 'poll-stable-repo'), 'd'.repeat(40))
  buildGraphFixture(repo)
  const store = createStore({ home, roots: [repo], watch: true, logger: { warn() {} } })
  cleanups.push(() => store.close())
  store.listWikis()
  const events = []
  store.onReload((payload) => events.push(payload))
  await sleep(8600)
  assert.equal(events.length, 0, `no repeated broadcasts while stable (got ${events.length})`)
})

await test('bugfix 15: cli status probes the health endpoint under the runtime base path', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const { spawn } = await import('node:child_process')
  const home = path.join(tmpRoot, 'status-home')
  const hub = createHub({ home, roots: [], port: 4701, basePath: '/openwiki', mode: 'plugin', watch: false, strictHost: false, logger: { info() {}, warn() {} } })
  cleanups.push(() => hub.stop())
  const info = await hub.start()
  // Async child so the in-process HTTP server is never blocked.
  const result = await new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'bin', 'openwiki-webgui.mjs'), 'status', '--home', home], { encoding: 'utf8' })
    let out = ''
    child.stdout.on('data', (chunk) => { out += chunk })
    child.stderr.on('data', (chunk) => { out += chunk })
    child.on('close', (code) => resolve({ code, out }))
  })
  assert.equal(result.code, 0, `status exited 0: ${result.out}`)
  assert.match(result.out, /正在运行/)
  assert.match(result.out, new RegExp(`http://127\\.0\\.0\\.1:${info.port}/openwiki/`))
  await hub.stop()
})

await test('bugfix 16: search snippets cut around the real hit in long documents', async () => {
  const { loadWiki, searchWiki } = await import('../lib/wiki.mjs')
  const { write } = await import('./helpers.mjs')
  const wikiDir = path.join(tmpRoot, 'long-wiki')
  write(path.join(wikiDir, 'index.md'), '---\nokf_version: "0.1"\n---\n# Long\n\n- [Huge 长文](huge.md)\n- [标题命中](titleonly.md)\n- [开头命中](startonly.md)\n')
  write(path.join(wikiDir, 'huge.md'), `---\ntype: concept\ntitle: Huge 长文\n---\n\n# Huge\n\n${'x'.repeat(21000)} latekeyword 尾部命中。\n`)
  write(path.join(wikiDir, 'titleonly.md'), '---\ntype: concept\ntitle: latekeyword 标题\n---\n\n# latekeyword\n\n正文没有这个词。\n')
  write(path.join(wikiDir, 'startonly.md'), '---\ntype: concept\ntitle: 开头命中\n---\n\n# 开头命中\n\nstartkeyword 开头出现，后面还有内容。\n')
  const wiki = loadWiki(wikiDir)
  const hits = searchWiki(wiki, 'latekeyword', { limit: 10 })
  assert.equal(hits.length, 2)
  const huge = hits.find((hit) => hit.id === 'huge')
  assert.ok(huge, 'the 21k-char page matched')
  assert.ok(huge.snippet.includes('latekeyword'), `snippet shows the real hit: ${JSON.stringify(huge.snippet)}`)
  assert.ok(huge.snippet.length <= 200, `snippet stays bounded: ${huge.snippet.length}`)
  const titleHit = hits.find((hit) => hit.id === 'titleonly')
  assert.ok(titleHit, 'title-only hit still listed')
  const startHits = searchWiki(wiki, 'startkeyword', { limit: 10 })
  const startHit = startHits.find((hit) => hit.id === 'startonly')
  assert.ok(startHit && startHit.snippet.includes('startkeyword'))
  assert.ok(!startHit.snippet.startsWith('…'), 'a hit at position 0 has no leading ellipsis')
})


await test('bugfix r5-1: direct wiki-dir registration resolves one identity and effective dir for all orders', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const { write } = await import('./helpers.mjs')
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const repo = makeGitRepo(path.join(tmpRoot, 'r5-1-repo'), '5'.repeat(40))
  const writeWikiDir = (dir, marker) => {
    write(path.join(dir, 'index.md'), `---\nokf_version: "0.1"\n---\n# ${marker}\n\n- [Extra](extra.md)\n\n${marker} BODY\n`)
    write(path.join(dir, 'INSTRUCTIONS.md'), '# Instructions\n')
    write(path.join(dir, 'extra.md'), `---\ntype: note\ntitle: ${marker} Extra\n---\n\n# ${marker} Extra\n\n${marker} EXTRA\n`)
    write(path.join(dir, '.last-update.json'), JSON.stringify({ updatedAt: new Date().toISOString(), command: 'init', status: 'complete' }))
  }
  const openwikiDir = path.join(repo, 'openwiki')
  const docsDir = path.join(repo, 'docs')
  writeWikiDir(openwikiDir, 'OPENWIKI-MARK')
  writeWikiDir(docsDir, 'DOCS-MARK')

  const inspect = async (port, label) => {
    const wikis = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
    const entries = wikis.filter((wiki) => path.resolve(wiki.root).toLowerCase() === repo.toLowerCase())
    assert.equal(entries.length, 1, `${label}: exactly one project entry (${entries.map((w) => w.wikiDir).join(', ')})`)
    const entry = entries[0]
    assert.equal(path.resolve(entry.wikiDir).toLowerCase(), openwikiDir.toLowerCase(), `${label}: effective dir is openwiki/`)
    const page = JSON.parse((await rawRequest({ port, path: `/api/wikis/${entry.id}/page?id=index` })).body).page
    assert.match(page.body, /OPENWIKI-MARK/, `${label}: page body reads openwiki/`)
    assert.equal(/DOCS-MARK/.test(page.body), false, `${label}: page body does not read docs/`)
    const search = JSON.parse((await rawRequest({ port, path: `/api/wikis/${entry.id}/search?q=OPENWIKI-MARK` })).body)
    assert.ok(search.results.length > 0, `${label}: search uses openwiki/`)
    const graph = JSON.parse((await rawRequest({ port, path: `/api/wikis/${entry.id}/graph` })).body).graph
    assert.ok(graph.nodes.some((node) => node.id === 'extra'), `${label}: graph uses openwiki/`)
    return entry
  }
  const runUpdate = async (port, entry, label) => {
    const res = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: entry.id, kind: 'update' } })
    assert.equal(res.status, 202, `${label}: update accepted ${res.body}`)
    const job = JSON.parse(res.body).job
    assert.equal(path.resolve(job.root).toLowerCase(), repo.toLowerCase(), `${label}: job root is the project root`)
    assert.equal(path.resolve(job.wikiDir).toLowerCase(), openwikiDir.toLowerCase(), `${label}: job wikiDir is openwiki/`)
    const done = await waitJob(port, job.id, (j) => j.status !== 'running', 15000)
    assert.equal(done.status, 'succeeded', `${label}: update succeeded ${done.error}`)
    const invocation = JSON.parse(fs.readFileSync(path.join(repo, '.fake-invocation.json'), 'utf8'))
    assert.ok(invocation.args.includes('--update') && invocation.args.includes('--print'), `${label}: CLI argv ${invocation.args}`)
    assert.equal(invocation.args.includes('--wiki-dir'), false, `${label}: no --wiki-dir flag for default openwiki/ (${invocation.args})`)
    assert.equal(fs.existsSync(path.join(openwikiDir, 'guide.md')), true, `${label}: CLI wrote into openwiki/`)
    assert.equal(fs.existsSync(path.join(docsDir, 'guide.md')), false, `${label}: CLI did not write into docs/`)
  }
  const startHub = async (home, port) => {
    const hub = createHub({ home, roots: [], port, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
    cleanups.push(() => hub.stop())
    return { hub, port: (await hub.start()).port }
  }

  // Case 1: only project/openwiki registered, then restart with the same home.
  const homeA = path.join(tmpRoot, 'r5-1-home-a')
  const hubA = await startHub(homeA, 4791)
  assert.equal((await rawRequest({ port: hubA.port, path: '/api/roots', method: 'POST', body: { path: openwikiDir } })).status, 200)
  assert.equal((await rawRequest({ port: hubA.port, path: '/api/settings', method: 'POST', body: { defaults: { wikiDir: 'docs' } } })).status, 200)
  const entryA = await inspect(hubA.port, 'case1')
  await runUpdate(hubA.port, entryA, 'case1')
  await hubA.hub.stop()
  const hubA2 = await startHub(homeA, 4791)
  const entryA2 = await inspect(hubA2.port, 'case1-restart')
  assert.equal(entryA2.id, entryA.id, 'case1: id stable across restart')
  assert.equal(path.resolve(entryA2.wikiDir).toLowerCase(), openwikiDir.toLowerCase(), 'case1: dir restored after restart')
  await hubA2.hub.stop()

  // Case 2: openwiki registered first, then the project root.
  const hubB = await startHub(path.join(tmpRoot, 'r5-1-home-b'), 4792)
  assert.equal((await rawRequest({ port: hubB.port, path: '/api/roots', method: 'POST', body: { path: openwikiDir } })).status, 200)
  assert.equal((await rawRequest({ port: hubB.port, path: '/api/roots', method: 'POST', body: { path: repo } })).status, 200)
  assert.equal((await rawRequest({ port: hubB.port, path: '/api/settings', method: 'POST', body: { defaults: { wikiDir: 'docs' } } })).status, 200)
  const entryB = await inspect(hubB.port, 'case2')
  assert.equal(entryB.id, entryA.id, 'case2: same project identity')
  await runUpdate(hubB.port, entryB, 'case2')
  await hubB.hub.stop()

  // Case 3: project root registered first, then project/openwiki.
  const homeC = path.join(tmpRoot, 'r5-1-home-c')
  const hubC = await startHub(homeC, 4793)
  assert.equal((await rawRequest({ port: hubC.port, path: '/api/roots', method: 'POST', body: { path: repo } })).status, 200)
  assert.equal((await rawRequest({ port: hubC.port, path: '/api/roots', method: 'POST', body: { path: openwikiDir } })).status, 200)
  assert.equal((await rawRequest({ port: hubC.port, path: '/api/settings', method: 'POST', body: { defaults: { wikiDir: 'docs' } } })).status, 200)
  const entryC = await inspect(hubC.port, 'case3')
  assert.equal(entryC.id, entryA.id, 'case3: same project identity')
  await runUpdate(hubC.port, entryC, 'case3')

  // Explicit per-run option beats the direct registration pin, and the
  // persisted override it writes then beats the pin on later reads too.
  const explicitRes = await rawRequest({ port: hubC.port, path: '/api/jobs', method: 'POST', body: { project: entryC.id, kind: 'update', options: { wikiDir: 'docs' } } })
  assert.equal(explicitRes.status, 202, explicitRes.body)
  const explicitJob = JSON.parse(explicitRes.body).job
  assert.equal(path.resolve(explicitJob.wikiDir).toLowerCase(), docsDir.toLowerCase(), 'explicit --wiki-dir docs wins over direct pin')
  const explicitDone = await waitJob(hubC.port, explicitJob.id, (j) => j.status !== 'running', 15000)
  assert.equal(explicitDone.status, 'succeeded', explicitDone.error)
  const invocation = JSON.parse(fs.readFileSync(path.join(repo, '.fake-invocation.json'), 'utf8'))
  const flagIndex = invocation.args.indexOf('--wiki-dir')
  assert.ok(flagIndex !== -1 && invocation.args[flagIndex + 1] === 'docs', `explicit CLI argv uses --wiki-dir docs: ${invocation.args}`)
  assert.equal(fs.existsSync(path.join(docsDir, 'guide.md')), true, 'CLI wrote into docs/ for explicit override')
  const persisted = await inspectDocs(hubC.port)
  assert.equal(path.resolve(persisted.wikiDir).toLowerCase(), docsDir.toLowerCase(), 'persisted override wins over direct pin after success')
  assert.equal(persisted.id, entryA.id, 'id stays stable after override')
  await hubC.hub.stop()
  const hubC2 = await startHub(homeC, 4793)
  const restarted = JSON.parse((await rawRequest({ port: hubC2.port, path: '/api/wikis' })).body).wikis.find((w) => path.resolve(w.root).toLowerCase() === repo.toLowerCase())
  assert.equal(restarted.id, entryA.id, 'restart keeps id')
  assert.equal(path.resolve(restarted.wikiDir).toLowerCase(), docsDir.toLowerCase(), 'persisted override survives restart')
  await hubC2.hub.stop()

  async function inspectDocs(port) {
    const wikis = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
    const entry = wikis.find((w) => path.resolve(w.root).toLowerCase() === repo.toLowerCase())
    assert.ok(entry, 'project listed after override')
    assert.equal(path.resolve(entry.wikiDir).toLowerCase(), docsDir.toLowerCase())
    const page = JSON.parse((await rawRequest({ port, path: `/api/wikis/${entry.id}/page?id=index` })).body).page
    assert.match(page.body, /DOCS-MARK/, 'page body reads docs/ after override')
    return entry
  }
})

await test('bugfix r5-2: empty personal wiki registered manually supports ingest, init, mutex, refresh and restart', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const { write } = await import('./helpers.mjs')
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const prevEnv = process.env.OPENWIKI_CONFIG_DIR
  const owHome = path.join(tmpRoot, 'r5-2-ow')
  const personalDir = path.join(owHome, 'wiki')
  fs.mkdirSync(personalDir, { recursive: true })
  process.env.OPENWIKI_CONFIG_DIR = owHome
  try {
    const home = path.join(tmpRoot, 'r5-2-home')
    const hub = createHub({ home, roots: [], port: 4795, watch: false, openwikiCommand: fakeCli, maxConcurrentJobs: 3, logger: { info() {}, warn() {} } })
    cleanups.push(() => hub.stop())
    const { port } = await hub.start()
    assert.equal((await rawRequest({ port, path: '/api/roots', method: 'POST', body: { path: personalDir } })).status, 200)
    const listed = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
    const entry = listed.find((wiki) => path.resolve(wiki.wikiDir).toLowerCase() === personalDir.toLowerCase())
    assert.ok(entry, `empty personal wiki uses its own dir, not wiki/openwiki: ${listed.map((w) => w.wikiDir).join(' | ')}`)
    assert.equal(entry.isPersonal, true, 'personal identity detected on empty dir')
    assert.equal(entry.source, 'manual', 'manual source preserved')
    assert.equal(entry.initialized, false)
    assert.equal(entry.pageCount, 0)
    assert.equal(listed.filter((wiki) => wiki.isPersonal).length, 1, 'personal entry appears once')
    assert.equal(fs.existsSync(path.join(personalDir, 'openwiki')), false, 'no synthetic openwiki subdir')

    // Slow ingest: duplicate ingest rejected; ingest tied to the personal id.
    fs.writeFileSync(path.join(owHome, '__fake_slow__'), '1')
    const first = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { kind: 'ingest' } })
    assert.equal(first.status, 202, first.body)
    const ingestJob = JSON.parse(first.body).job
    assert.equal(ingestJob.wikiId, entry.id, 'ingest tied to the registered personal wiki id')
    assert.equal(path.resolve(ingestJob.wikiDir).toLowerCase(), personalDir.toLowerCase(), 'ingest wikiDir is the personal dir')
    const dup = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { kind: 'ingest' } })
    assert.equal(dup.status, 409, 'duplicate ingest rejected with maxConcurrentJobs=3')
    assert.equal(JSON.parse(dup.body).job.id, ingestJob.id, 'conflict returns the running job')
    const ingestDone = await waitJob(port, ingestJob.id, (job) => job.status !== 'running', 20000)
    assert.equal(ingestDone.status, 'succeeded', ingestDone.error)
    assert.ok(ingestDone.result.pageCount >= 1, 'ingest result counts pages')
    assert.equal(fs.existsSync(path.join(personalDir, 'ingested-all.md')), true, 'ingest wrote directly into the personal dir')
    assert.equal(fs.existsSync(path.join(personalDir, 'openwiki')), false, 'ingest created no openwiki subdir')
    const refreshedOk = await waitFor(async () => {
      const list = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
      const item = list.find((wiki) => wiki.id === entry.id)
      return item && item.initialized && item.pageCount >= 1
    }, 5000)
    assert.equal(refreshedOk, true, 'list refreshes page count and initialized state after ingest')
    const refreshed = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis.find((wiki) => wiki.id === entry.id)
    assert.equal(refreshed.isPersonal, true)
    assert.equal(path.resolve(refreshed.wikiDir).toLowerCase(), personalDir.toLowerCase())
    const initAfter = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: entry.id, kind: 'init' } })
    assert.equal(initAfter.status, 409, 'init after successful ingest is rejected consistently')
    assert.match(JSON.parse(initAfter.body).error, /已有 OpenWiki/)

    // Personal update vs ingest mutex in both directions.
    const updateRes = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: entry.id, kind: 'update' } })
    assert.equal(updateRes.status, 202, updateRes.body)
    const updateJob = JSON.parse(updateRes.body).job
    assert.equal(updateJob.wikiId, entry.id)
    assert.equal(path.resolve(updateJob.wikiDir).toLowerCase(), personalDir.toLowerCase())
    const ingestDuringUpdate = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { kind: 'ingest' } })
    assert.equal(ingestDuringUpdate.status, 409, 'ingest rejected while personal update runs')
    assert.equal(JSON.parse(ingestDuringUpdate.body).job.id, updateJob.id)
    const updateDone = await waitJob(port, updateJob.id, (job) => job.status !== 'running', 20000)
    assert.equal(updateDone.status, 'succeeded', updateDone.error)
    const ingest2 = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { kind: 'ingest' } })
    assert.equal(ingest2.status, 202, ingest2.body)
    const ingest2Job = JSON.parse(ingest2.body).job
    const updateDuringIngest = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: entry.id, kind: 'update' } })
    assert.equal(updateDuringIngest.status, 409, 'personal update rejected while ingest runs')
    assert.equal(JSON.parse(updateDuringIngest.body).job.id, ingest2Job.id)
    const ingest2Done = await waitJob(port, ingest2Job.id, (job) => job.status !== 'running', 20000)
    assert.equal(ingest2Done.status, 'succeeded', ingest2Done.error)
    fs.rmSync(path.join(owHome, '__fake_slow__'), { force: true })

    // Restart with the persisted manual root restores identity, dir and state.
    await hub.stop()
    const hub2 = createHub({ home, roots: [], port: 4796, watch: false, openwikiCommand: fakeCli, maxConcurrentJobs: 3, logger: { info() {}, warn() {} } })
    cleanups.push(() => hub2.stop())
    const p2 = (await hub2.start()).port
    const restartedList = JSON.parse((await rawRequest({ port: p2, path: '/api/wikis' })).body).wikis
    const restarted = restartedList.find((wiki) => wiki.id === entry.id)
    assert.ok(restarted, 'personal entry restored after restart')
    assert.equal(restarted.isPersonal, true)
    assert.equal(path.resolve(restarted.wikiDir).toLowerCase(), personalDir.toLowerCase())
    assert.equal(restarted.initialized, true)
    assert.ok(restarted.pageCount >= refreshed.pageCount)
    await hub2.stop()

    // Subcase B: empty personal wiki registered manually supports init and
    // its watcher covers the personal dir itself.
    const owHome2 = path.join(tmpRoot, 'r5-2-ow2')
    const personalDir2 = path.join(owHome2, 'wiki')
    fs.mkdirSync(personalDir2, { recursive: true })
    process.env.OPENWIKI_CONFIG_DIR = owHome2
    const hubB = createHub({ home: path.join(tmpRoot, 'r5-2-home-b'), roots: [], port: 4797, watch: true, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
    cleanups.push(() => hubB.stop())
    const pB = (await hubB.start()).port
    assert.equal((await rawRequest({ port: pB, path: '/api/roots', method: 'POST', body: { path: personalDir2 } })).status, 200)
    const listB = JSON.parse((await rawRequest({ port: pB, path: '/api/wikis' })).body).wikis
    const entryB = listB.find((wiki) => path.resolve(wiki.wikiDir).toLowerCase() === personalDir2.toLowerCase())
    assert.ok(entryB, 'empty personal dir listed with itself as wikiDir')
    assert.equal(entryB.isPersonal, true)
    assert.equal(entryB.initialized, false)
    const events = []
    hubB.store.onReload((payload) => events.push(payload))
    const initRes = await rawRequest({ port: pB, path: '/api/jobs', method: 'POST', body: { project: entryB.id, kind: 'init' } })
    assert.equal(initRes.status, 202, initRes.body)
    const initJob = JSON.parse(initRes.body).job
    assert.equal(initJob.wikiId, entryB.id)
    assert.equal(path.resolve(initJob.wikiDir).toLowerCase(), personalDir2.toLowerCase())
    const initDone = await waitJob(pB, initJob.id, (job) => job.status !== 'running', 15000)
    assert.equal(initDone.status, 'succeeded', initDone.error)
    assert.equal(fs.existsSync(path.join(personalDir2, 'index.md')), true, 'init wrote into the personal dir')
    assert.equal(fs.existsSync(path.join(personalDir2, 'openwiki')), false, 'init created no openwiki subdir')
    const listedAfterInit = await waitFor(async () => {
      const list = JSON.parse((await rawRequest({ port: pB, path: '/api/wikis' })).body).wikis
      const wiki = list.find((item) => item.id === entryB.id)
      return wiki && wiki.initialized && wiki.pageCount > 0
    }, 5000)
    assert.equal(listedAfterInit, true, 'init refreshes pages and initialized state')
    events.length = 0
    write(path.join(personalDir2, 'watched.md'), '---\ntype: note\ntitle: Watched\n---\n\n# Watched\n\ncontent\n')
    const sawReload = await waitFor(() => events.some((event) => event.wiki === entryB.id), 3000)
    assert.equal(sawReload, true, 'file watcher listens on the personal directory itself')
  } finally {
    if (prevEnv === undefined) delete process.env.OPENWIKI_CONFIG_DIR
    else process.env.OPENWIKI_CONFIG_DIR = prevEnv
  }
})


await test('bugfix r6-1: repo named openwiki keeps its own git identity and nested wiki', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const { write } = await import('./helpers.mjs')
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const writeWiki = (dir, marker) => {
    write(path.join(dir, 'index.md'), `---\nokf_version: "0.1"\n---\n# ${marker}\n\n${marker} CONTENT\n`)
    write(path.join(dir, 'INSTRUCTIONS.md'), '# Instructions\n')
    write(path.join(dir, 'extra.md'), `---\ntype: note\ntitle: ${marker} Extra\n---\n\n# ${marker} Extra\n\n${marker} EXTRA\n`)
    write(path.join(dir, '.last-update.json'), JSON.stringify({ updatedAt: new Date().toISOString(), command: 'init', status: 'complete' }))
  }
  const startHub = async (home, port, extra = {}) => {
    const hub = createHub({ home, roots: [], port, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} }, ...extra })
    cleanups.push(() => hub.stop())
    return { hub, port: (await hub.start()).port }
  }
  const inspect = async (port, repo, marker, label) => {
    const wikis = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
    const entries = wikis.filter((wiki) => path.resolve(wiki.root).toLowerCase() === repo.toLowerCase())
    assert.equal(entries.length, 1, `${label}: one entry whose root is the repo (got ${entries.map((w) => w.root).join(', ')})`)
    const entry = entries[0]
    assert.equal(path.resolve(entry.wikiDir).toLowerCase(), path.join(repo, 'openwiki').toLowerCase(), `${label}: wikiDir is repo/openwiki`)
    assert.equal(entry.git.isRepo, true, `${label}: git repo detected on the registered root`)
    assert.equal(entry.initialized, true, `${label}: nested wiki initialised`)
    assert.ok(entry.pageCount >= 1)
    const page = JSON.parse((await rawRequest({ port, path: `/api/wikis/${entry.id}/page?id=index` })).body).page
    assert.ok(page, `${label}: home page exists`)
    assert.match(page.body, new RegExp(marker), `${label}: page body from nested wiki`)
    const search = JSON.parse((await rawRequest({ port, path: `/api/wikis/${entry.id}/search?q=${marker}` })).body)
    assert.ok(search.results.length > 0, `${label}: search works`)
    const graph = JSON.parse((await rawRequest({ port, path: `/api/wikis/${entry.id}/graph` })).body).graph
    assert.ok(graph.nodes.some((node) => node.id === 'extra'), `${label}: graph lists pages`)
    return entry
  }
  const runUpdate = async (port, entry, repo, label) => {
    const res = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: entry.id, kind: 'update' } })
    assert.equal(res.status, 202, `${label}: update accepted (${res.body})`)
    const job = JSON.parse(res.body).job
    assert.equal(path.resolve(job.root).toLowerCase(), repo.toLowerCase(), `${label}: CLI cwd is the child repo`)
    assert.equal(path.resolve(job.wikiDir).toLowerCase(), path.join(repo, 'openwiki').toLowerCase(), `${label}: job wikiDir is repo/openwiki`)
    const done = await waitJob(port, job.id, (item) => item.status !== 'running', 15000)
    assert.equal(done.status, 'succeeded', `${label}: update succeeded ${done.error}`)
    const invocation = JSON.parse(fs.readFileSync(path.join(repo, '.fake-invocation.json'), 'utf8'))
    assert.equal(path.resolve(invocation.cwd).toLowerCase(), repo.toLowerCase(), `${label}: fake CLI cwd is the child repo`)
    assert.ok(invocation.args.includes('--update') && invocation.args.includes('--print'), `${label}: argv ${invocation.args}`)
    assert.equal(invocation.args.includes('--wiki-dir'), false, `${label}: no --wiki-dir for default nested openwiki/`)
    assert.equal(fs.existsSync(path.join(repo, 'openwiki', 'guide.md')), true, `${label}: files land in repo/openwiki`)
    assert.equal(fs.existsSync(path.join(repo, 'guide.md')), false, `${label}: nothing lands in repo root`)
    assert.equal(fs.existsSync(path.join(path.dirname(repo), 'guide.md')), false, `${label}: nothing lands in parent workspace`)
  }

  // A) workspace (not a repo) / openwiki (git repo) / openwiki/openwiki (wiki)
  const wsA = path.join(tmpRoot, 'r6-1-ws1')
  const repoA = path.join(wsA, 'openwiki')
  makeGitRepo(repoA, '6'.repeat(40))
  writeWiki(path.join(repoA, 'openwiki'), 'REPO-A-MARK')
  const homeA = path.join(tmpRoot, 'r6-1-home-a')
  const hubA = await startHub(homeA, 4811)
  assert.equal((await rawRequest({ port: hubA.port, path: '/api/roots', method: 'POST', body: { path: repoA } })).status, 200)
  const entryA = await inspect(hubA.port, repoA, 'REPO-A-MARK', 'caseA')
  await runUpdate(hubA.port, entryA, repoA, 'caseA')
  // Restart restores the same identity/dir.
  await hubA.hub.stop()
  const hubA2 = await startHub(homeA, 4812)
  const entryA2 = await inspect(hubA2.port, repoA, 'REPO-A-MARK', 'caseA-restart')
  assert.equal(entryA2.id, entryA.id, 'caseA: id stable across restart')
  await hubA2.hub.stop()

  // B) parent workspace is ALSO a git repo, child is named OpenWiki (mixed case).
  const wsB = makeGitRepo(path.join(tmpRoot, 'r6-1-ws2'), '7'.repeat(40))
  const repoB = path.join(wsB, 'OpenWiki')
  makeGitRepo(repoB, '8'.repeat(40))
  writeWiki(path.join(repoB, 'openwiki'), 'REPO-B-MARK')
  const hubB = await startHub(path.join(tmpRoot, 'r6-1-home-b'), 4813)
  assert.equal((await rawRequest({ port: hubB.port, path: '/api/roots', method: 'POST', body: { path: repoB } })).status, 200)
  const entryB = await inspect(hubB.port, repoB, 'REPO-B-MARK', 'caseB-parent-git')
  await runUpdate(hubB.port, entryB, repoB, 'caseB-parent-git')
  assert.equal(fs.existsSync(path.join(wsB, 'guide.md')), false, 'caseB: parent repo untouched')

  // C) workspace auto-discovery: registering wsA discovers child repoA.
  const hubC = await startHub(path.join(tmpRoot, 'r6-1-home-c'), 4814, { roots: [wsA] })
  const entryC = await inspect(hubC.port, repoA, 'REPO-A-MARK', 'caseC-workspace-autodiscover')
  assert.equal(entryC.id, entryA.id, 'caseC: same identity via workspace discovery')
  await hubC.hub.stop()

  // D) DSH workspace registration listing parent wsB and child repoB.
  const workspaceFile = path.join(tmpRoot, 'r6-1-dsh.json')
  fs.writeFileSync(workspaceFile, JSON.stringify({
    tables: {
      environments: { e1: { resources: [{ kind: 'dir', path: wsB }, { kind: 'dir', path: repoB }] } },
      workspaces: { w1: { title: 'dsh-ws', defaultEnvironmentId: 'e1' } },
    },
  }))
  const hubD = await startHub(path.join(tmpRoot, 'r6-1-home-d'), 4815, { dshWorkspaceFile: workspaceFile, dshWorkspaces: true })
  const entryD = await inspect(hubD.port, repoB, 'REPO-B-MARK', 'caseD-dsh')
  assert.equal(entryD.id, entryB.id, 'caseD: same identity via DSH discovery')
  await hubD.hub.stop()

  // E) Ordinary repo/openwiki direct registration still works.
  const normalRepo = makeGitRepo(path.join(tmpRoot, 'r6-1-normal'), '9'.repeat(40))
  writeWiki(path.join(normalRepo, 'openwiki'), 'NORMAL-MARK')
  const hubE = await startHub(path.join(tmpRoot, 'r6-1-home-e'), 4816, { roots: [path.join(normalRepo, 'openwiki')] })
  const entryE = await inspect(hubE.port, normalRepo, 'NORMAL-MARK', 'caseE-direct-openwiki')
  await runUpdate(hubE.port, entryE, normalRepo, 'caseE-direct-openwiki')
  await hubE.hub.stop()

  // F) Empty direct wiki directory registration still supports init.
  const emptyRepo = makeGitRepo(path.join(tmpRoot, 'r6-1-empty'), 'a'.repeat(40))
  fs.mkdirSync(path.join(emptyRepo, 'openwiki'), { recursive: true })
  const hubF = await startHub(path.join(tmpRoot, 'r6-1-home-f'), 4817, { roots: [path.join(emptyRepo, 'openwiki')] })
  const listF = JSON.parse((await rawRequest({ port: hubF.port, path: '/api/wikis' })).body).wikis
  const emptyEntry = listF.find((wiki) => path.resolve(wiki.root).toLowerCase() === emptyRepo.toLowerCase())
  assert.ok(emptyEntry, 'empty direct wiki listed under its repo root')
  assert.equal(path.resolve(emptyEntry.wikiDir).toLowerCase(), path.join(emptyRepo, 'openwiki').toLowerCase())
  assert.equal(emptyEntry.initialized, false)
  const initRes = await rawRequest({ port: hubF.port, path: '/api/jobs', method: 'POST', body: { project: emptyEntry.id, kind: 'init' } })
  assert.equal(initRes.status, 202, initRes.body)
  const initJob = JSON.parse(initRes.body).job
  assert.equal(path.resolve(initJob.root).toLowerCase(), emptyRepo.toLowerCase())
  assert.equal(path.resolve(initJob.wikiDir).toLowerCase(), path.join(emptyRepo, 'openwiki').toLowerCase())
  const initDone = await waitJob(hubF.port, initJob.id, (job) => job.status !== 'running', 15000)
  assert.equal(initDone.status, 'succeeded', initDone.error)
  assert.equal(fs.existsSync(path.join(emptyRepo, 'openwiki', 'index.md')), true, 'init populated the empty direct wiki dir')
  await hubF.hub.stop()
})

await test('bugfix r6-2: worktree and separate-git-dir docs resolve to the real repo root', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const { write } = await import('./helpers.mjs')
  const { execFileSync } = await import('node:child_process')
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const git = (args, cwd) => execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
  })
  const writeWiki = (dir, marker) => {
    write(path.join(dir, 'index.md'), `---\nokf_version: "0.1"\n---\n# ${marker}\n\n${marker} CONTENT\n`)
    write(path.join(dir, 'INSTRUCTIONS.md'), '# Instructions\n')
    write(path.join(dir, 'extra.md'), `---\ntype: note\ntitle: ${marker} Extra\n---\n\n# ${marker} Extra\n\n${marker} EXTRA\n`)
    write(path.join(dir, '.last-update.json'), JSON.stringify({ updatedAt: new Date().toISOString(), command: 'init', status: 'complete' }))
  }
  const startHub = async (home, port, extra = {}) => {
    const hub = createHub({ home, roots: [], port, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} }, ...extra })
    cleanups.push(() => hub.stop())
    return { hub, port: (await hub.start()).port }
  }
  const checkDocs = async (port, repo, marker, label) => {
    const wikis = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
    const entries = wikis.filter((wiki) => path.resolve(wiki.root).toLowerCase() === repo.toLowerCase())
    assert.equal(entries.length, 1, `${label}: one entry with the real repo root (got ${entries.map((w) => `${w.root} -> ${w.wikiDir}`).join(', ')})`)
    const entry = entries[0]
    assert.equal(path.resolve(entry.wikiDir).toLowerCase(), path.join(repo, 'docs').toLowerCase(), `${label}: wikiDir is repo/docs`)
    assert.equal(entry.git.isRepo, true, `${label}: git repo detected (worktree/separate-git-dir)`)
    assert.equal(entry.initialized, true)
    const page = JSON.parse((await rawRequest({ port, path: `/api/wikis/${entry.id}/page?id=index` })).body).page
    assert.match(page.body, new RegExp(marker), `${label}: page body from docs`)
    assert.equal(/OPENWIKI/.test(page.body), false, `${label}: not reading openwiki/`)
    const search = JSON.parse((await rawRequest({ port, path: `/api/wikis/${entry.id}/search?q=${marker}` })).body)
    assert.ok(search.results.length > 0, `${label}: search works`)
    const graph = JSON.parse((await rawRequest({ port, path: `/api/wikis/${entry.id}/graph` })).body).graph
    assert.ok(graph.nodes.some((node) => node.id === 'extra'), `${label}: graph works`)
    return entry
  }
  const runUpdate = async (port, entry, repo, label) => {
    const res = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: entry.id, kind: 'update' } })
    assert.equal(res.status, 202, `${label}: update accepted (${res.body})`)
    const job = JSON.parse(res.body).job
    assert.equal(path.resolve(job.root).toLowerCase(), repo.toLowerCase(), `${label}: job root is the real project root`)
    assert.equal(path.resolve(job.wikiDir).toLowerCase(), path.join(repo, 'docs').toLowerCase(), `${label}: job wikiDir is docs`)
    const done = await waitJob(port, job.id, (item) => item.status !== 'running', 15000)
    assert.equal(done.status, 'succeeded', `${label}: update succeeded ${done.error}`)
    const invocation = JSON.parse(fs.readFileSync(path.join(repo, '.fake-invocation.json'), 'utf8'))
    assert.equal(path.resolve(invocation.cwd).toLowerCase(), repo.toLowerCase(), `${label}: CLI cwd is the real repo root`)
    const flagIndex = invocation.args.indexOf('--wiki-dir')
    assert.ok(flagIndex !== -1 && invocation.args[flagIndex + 1] === 'docs', `${label}: CLI argv carries --wiki-dir docs (${invocation.args})`)
    assert.equal(fs.existsSync(path.join(repo, 'docs', 'guide.md')), true, `${label}: files land in docs/`)
    assert.equal(fs.existsSync(path.join(repo, 'openwiki', 'guide.md')), false, `${label}: openwiki/ untouched`)
  }

  // Real linked worktree with a real commit.
  const main = path.join(tmpRoot, 'r6-2-main')
  fs.mkdirSync(main, { recursive: true })
  git(['init', '-b', 'main'], main)
  write(path.join(main, 'README.md'), '# main\n')
  git(['add', '.'], main)
  git(['-c', 'user.email=test@example.com', '-c', 'user.name=Tester', 'commit', '-m', 'init'], main)
  const wt = path.join(tmpRoot, 'r6-2-wt')
  git(['worktree', 'add', '-b', 'wt-branch', wt], main)
  assert.equal(fs.statSync(path.join(wt, '.git')).isFile(), true, 'linked worktree uses a .git file')
  writeWiki(path.join(wt, 'docs'), 'WT-DOCS-MARK')

  const docsDir = path.join(wt, 'docs')
  const orders = [
    ['docs-only', [docsDir], 4821, path.join(tmpRoot, 'r6-2-home-docs')],
    ['docs-then-root', [docsDir, wt], 4822, path.join(tmpRoot, 'r6-2-home-docs-root')],
    ['root-then-docs', [wt, docsDir], 4823, path.join(tmpRoot, 'r6-2-home-root-docs')],
  ]
  let baseId = ''
  for (const [label, roots, port, home] of orders) {
    const h = await startHub(home, port, { roots })
    assert.equal((await rawRequest({ port: h.port, path: '/api/settings', method: 'POST', body: { defaults: { wikiDir: 'openwiki' } } })).status, 200)
    const entry = await checkDocs(h.port, wt, 'WT-DOCS-MARK', label)
    if (!baseId) baseId = entry.id
    else assert.equal(entry.id, baseId, `${label}: same project identity`)
    await runUpdate(h.port, entry, wt, label)
    await h.hub.stop()
  }

  // Manual registration + restart keeps identity and docs dir.
  const homeR = path.join(tmpRoot, 'r6-2-home-restart')
  const hubR = await startHub(homeR, 4824)
  assert.equal((await rawRequest({ port: hubR.port, path: '/api/roots', method: 'POST', body: { path: docsDir } })).status, 200)
  const entryR = await checkDocs(hubR.port, wt, 'WT-DOCS-MARK', 'manual-restart')
  assert.equal(entryR.id, baseId)
  await hubR.hub.stop()
  const hubR2 = await startHub(homeR, 4825)
  const entryR2 = await checkDocs(hubR2.port, wt, 'WT-DOCS-MARK', 'after-restart')
  assert.equal(entryR2.id, baseId, 'restart: same project identity')
  assert.equal(path.resolve(entryR2.wikiDir).toLowerCase(), docsDir.toLowerCase(), 'restart: still docs/')
  await hubR2.hub.stop()

  // Real --separate-git-dir repository.
  const sepRepo = path.join(tmpRoot, 'r6-2-sep')
  const sepGitDir = path.join(tmpRoot, 'r6-2-sep-gitdir')
  fs.mkdirSync(sepRepo, { recursive: true })
  git(['init', `--separate-git-dir=${sepGitDir}`], sepRepo)
  assert.equal(fs.statSync(path.join(sepRepo, '.git')).isFile(), true, 'separate-git-dir uses a .git file')
  writeWiki(path.join(sepRepo, 'docs'), 'SEP-DOCS-MARK')
  const hubS = await startHub(path.join(tmpRoot, 'r6-2-home-sep'), 4826, { roots: [path.join(sepRepo, 'docs')] })
  const entryS = await checkDocs(hubS.port, sepRepo, 'SEP-DOCS-MARK', 'separate-git-dir')
  await runUpdate(hubS.port, entryS, sepRepo, 'separate-git-dir')
  await hubS.hub.stop()

  // Standalone read-only wiki directory (no git) still browses normally.
  const standalone = path.join(tmpRoot, 'r6-2-standalone')
  writeWiki(standalone, 'STANDALONE-MARK')
  const hubT = await startHub(path.join(tmpRoot, 'r6-2-home-standalone'), 4827, { roots: [standalone] })
  const wikisT = JSON.parse((await rawRequest({ port: hubT.port, path: '/api/wikis' })).body).wikis
  const standaloneEntry = wikisT.find((wiki) => path.resolve(wiki.wikiDir).toLowerCase() === standalone.toLowerCase())
  assert.ok(standaloneEntry, 'standalone wiki dir listed')
  assert.equal(path.resolve(standaloneEntry.root).toLowerCase(), standalone.toLowerCase())
  assert.equal(standaloneEntry.git.isRepo, false)
  assert.equal(standaloneEntry.initialized, true)
  const pageT = JSON.parse((await rawRequest({ port: hubT.port, path: `/api/wikis/${standaloneEntry.id}/page?id=index` })).body).page
  assert.match(pageT.body, /STANDALONE-MARK/)
  const searchT = JSON.parse((await rawRequest({ port: hubT.port, path: `/api/wikis/${standaloneEntry.id}/search?q=STANDALONE-MARK` })).body)
  assert.ok(searchT.results.length > 0, 'standalone wiki search works')
  await hubT.hub.stop()
})

await test('bugfix r6-3: discovery filesystem scans stay linear with many roots', async () => {
  const { syncBuiltinESMExports } = await import('node:module')
  const { createStore } = await import('../lib/store.mjs')
  const { write } = await import('./helpers.mjs')
  const origReaddir = fs.readdirSync
  const measure = (n) => {
    const base = path.join(tmpRoot, `r6-3-ws-${n}`)
    const roots = []
    for (let i = 0; i < n; i++) {
      const ws = path.join(base, `ws-${String(i).padStart(2, '0')}`)
      const child = path.join(ws, 'proj')
      makeGitRepo(child, '3'.repeat(40))
      write(path.join(child, 'openwiki', 'index.md'), '---\nokf_version: "0.1"\n---\n# Home\n')
      write(path.join(child, 'openwiki', 'INSTRUCTIONS.md'), '# Instructions\n')
      write(path.join(child, 'openwiki', '.last-update.json'), JSON.stringify({ updatedAt: new Date().toISOString(), command: 'init', status: 'complete' }))
      roots.push(ws)
    }
    const store = createStore({ home: path.join(tmpRoot, `r6-3-home-${n}`), roots, watch: false, logger: { warn() {} } })
    let calls = 0
    const baseLower = path.resolve(base).toLowerCase()
    const wrapped = function (...args) {
      if (path.resolve(String(args[0])).toLowerCase().startsWith(baseLower)) calls += 1
      return origReaddir.apply(this, args)
    }
    fs.readdirSync = wrapped
    syncBuiltinESMExports()
    try {
      store.refresh(true)
    } finally {
      fs.readdirSync = origReaddir
      syncBuiltinESMExports()
      store.close()
    }
    return calls
  }
  const c10 = measure(10)
  const c20 = measure(20)
  const c40 = measure(40)
  assert.ok(c10 >= 10, `scan covers roots/children (got ${c10})`)
  assert.ok(c20 <= 5 * 20 + 10, `20 roots scan count is linear (got ${c20})`)
  assert.ok(c40 <= 5 * 40 + 10, `40 roots scan count is linear (got ${c40})`)
  assert.ok(c20 <= c10 * 3 + 10, `10→20 scaling stays linear (got ${c10}→${c20})`)
  assert.ok(c40 <= c10 * 6 + 10, `10→40 scaling stays linear (got ${c10}→${c40})`)
})


await test('bugfix r7-1: parent project cannot write into an independent child git repo', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const { write } = await import('./helpers.mjs')
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const writeRootWiki = (dir, marker) => {
    write(path.join(dir, 'index.md'), `---\nokf_version: "0.1"\n---\n# ${marker}\n\n${marker} CONTENT\n`)
    write(path.join(dir, 'INSTRUCTIONS.md'), '# Instructions\n')
    write(path.join(dir, '.last-update.json'), JSON.stringify({ updatedAt: new Date().toISOString(), command: 'init', status: 'complete' }))
  }
  const startHub = async (home, port, extra = {}) => {
    const hub = createHub({ home, roots: [], port, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} }, ...extra })
    cleanups.push(() => hub.stop())
    return { hub, port: (await hub.start()).port }
  }

  // A) parent/.git + parent/openwiki/.git (empty child repo); only parent registered.
  const parentA = makeGitRepo(path.join(tmpRoot, 'r7-1-parent-a'), '7'.repeat(40))
  const childA = path.join(parentA, 'openwiki')
  makeGitRepo(childA, '8'.repeat(40))
  const snapshotA = snapshotTree(parentA)
  const hubA = await startHub(path.join(tmpRoot, 'r7-1-home-a'), 4841, { roots: [parentA] })
  const listA = JSON.parse((await rawRequest({ port: hubA.port, path: '/api/wikis' })).body).wikis
  const entryA = listA.find((wiki) => path.resolve(wiki.root).toLowerCase() === parentA.toLowerCase())
  assert.ok(entryA, 'parent project listed')
  assert.equal(path.resolve(entryA.wikiDir).toLowerCase(), childA.toLowerCase())
  assert.match(String(entryA.wikiTargetError || ''), /独立 Git 仓库/, 'entry exposes the boundary error')
  for (const kind of ['init', 'update']) {
    const res = await rawRequest({ port: hubA.port, path: '/api/jobs', method: 'POST', body: { project: entryA.id, kind } })
    assert.equal(res.status, 409, `${kind} rejected: ${res.body}`)
    assert.match(JSON.parse(res.body).error, /独立 Git 仓库/, `${kind} returns the boundary error`)
  }
  assert.equal(JSON.parse((await rawRequest({ port: hubA.port, path: '/api/jobs' })).body).jobs.length, 0, 'no job recorded')
  assert.deepEqual(snapshotTree(parentA), snapshotA, 'rejected jobs left parent and child untouched')
  assert.equal(fs.existsSync(path.join(parentA, '.fake-invocation.json')), false, 'fake CLI never spawned')
  assert.equal(fs.existsSync(path.join(childA, 'index.md')), false)
  await hubA.hub.stop()

  // The child repo registered directly on its own remains a normal project.
  const hubAC = await startHub(path.join(tmpRoot, 'r7-1-home-ac'), 4842, { roots: [childA] })
  const entryAC = JSON.parse((await rawRequest({ port: hubAC.port, path: '/api/wikis' })).body).wikis
    .find((wiki) => path.resolve(wiki.root).toLowerCase() === childA.toLowerCase())
  assert.ok(entryAC, 'child repo can be registered independently')
  assert.equal(path.resolve(entryAC.wikiDir).toLowerCase(), path.join(childA, 'openwiki').toLowerCase())
  assert.equal(entryAC.wikiTargetError, undefined, 'child default wiki dir is a normal nested openwiki/')
  const initRes = await rawRequest({ port: hubAC.port, path: '/api/jobs', method: 'POST', body: { project: entryAC.id, kind: 'init' } })
  assert.equal(initRes.status, 202, initRes.body)
  const initJob = JSON.parse(initRes.body).job
  assert.equal(path.resolve(initJob.root).toLowerCase(), childA.toLowerCase())
  assert.equal(path.resolve(initJob.wikiDir).toLowerCase(), path.join(childA, 'openwiki').toLowerCase())
  const initDone = await waitJob(hubAC.port, initJob.id, (job) => job.status !== 'running', 15000)
  assert.equal(initDone.status, 'succeeded', initDone.error)
  assert.equal(fs.existsSync(path.join(childA, 'openwiki', 'index.md')), true)
  assert.equal(fs.existsSync(path.join(childA, 'index.md')), false, 'child repo root untouched by normal init')
  const updateRes = await rawRequest({ port: hubAC.port, path: '/api/jobs', method: 'POST', body: { project: entryAC.id, kind: 'update' } })
  assert.equal(updateRes.status, 202, updateRes.body)
  const updateJob = JSON.parse(updateRes.body).job
  const updateDone = await waitJob(hubAC.port, updateJob.id, (job) => job.status !== 'running', 15000)
  assert.equal(updateDone.status, 'succeeded', updateDone.error)
  assert.equal(fs.existsSync(path.join(childA, 'openwiki', 'guide.md')), true)
  const invAC = JSON.parse(fs.readFileSync(path.join(childA, '.fake-invocation.json'), 'utf8'))
  assert.equal(path.resolve(invAC.cwd).toLowerCase(), childA.toLowerCase())
  await hubAC.hub.stop()

  // B) child repo has README.md: both init and update must be rejected consistently.
  const parentB = makeGitRepo(path.join(tmpRoot, 'r7-1-parent-b'), '9'.repeat(40))
  const childB = path.join(parentB, 'openwiki')
  makeGitRepo(childB, 'a'.repeat(40))
  write(path.join(childB, 'README.md'), '# child readme\n')
  const snapshotB = snapshotTree(parentB)
  const hubB = await startHub(path.join(tmpRoot, 'r7-1-home-b'), 4843, { roots: [parentB] })
  const entryB = JSON.parse((await rawRequest({ port: hubB.port, path: '/api/wikis' })).body).wikis
    .find((wiki) => path.resolve(wiki.root).toLowerCase() === parentB.toLowerCase())
  assert.ok(entryB, 'parent B listed')
  assert.equal(path.resolve(entryB.wikiDir).toLowerCase(), childB.toLowerCase())
  assert.equal(entryB.initialized, false)
  assert.match(String(entryB.wikiTargetError || ''), /独立 Git 仓库/)
  const errorsB = []
  for (const kind of ['init', 'update']) {
    const res = await rawRequest({ port: hubB.port, path: '/api/jobs', method: 'POST', body: { project: entryB.id, kind } })
    assert.equal(res.status, 409, `${kind} rejected in case B: ${res.body}`)
    const message = JSON.parse(res.body).error
    assert.match(message, /独立 Git 仓库/, `${kind} error is the boundary conflict, not initialized state`)
    errorsB.push(message)
  }
  assert.equal(errorsB[0], errorsB[1], 'init and update return the same conflict message')
  assert.equal(JSON.parse((await rawRequest({ port: hubB.port, path: '/api/jobs' })).body).jobs.length, 0)
  assert.deepEqual(snapshotTree(parentB), snapshotB, 'README child repo untouched')
  assert.equal(fs.existsSync(path.join(parentB, '.fake-invocation.json')), false)
  await hubB.hub.stop()

  // C) global defaults.wikiDir=docs / explicit options.wikiDir=docs into parent/docs git repo.
  const parentC = makeGitRepo(path.join(tmpRoot, 'r7-1-parent-c'), 'b'.repeat(40))
  writeRootWiki(path.join(parentC, 'openwiki'), 'PARENT-C-OPENWIKI')
  const childC = path.join(parentC, 'docs')
  makeGitRepo(childC, 'c'.repeat(40))
  writeRootWiki(childC, 'DOCS-CHILD')
  const snapshotC = snapshotTree(parentC)
  const hubC = await startHub(path.join(tmpRoot, 'r7-1-home-c'), 4844, { roots: [parentC] })
  assert.equal((await rawRequest({ port: hubC.port, path: '/api/settings', method: 'POST', body: { defaults: { wikiDir: 'docs' } } })).status, 200)
  const entryC = JSON.parse((await rawRequest({ port: hubC.port, path: '/api/wikis' })).body).wikis
    .find((wiki) => path.resolve(wiki.root).toLowerCase() === parentC.toLowerCase())
  assert.ok(entryC)
  assert.equal(path.resolve(entryC.wikiDir).toLowerCase(), childC.toLowerCase(), 'global default points at docs')
  assert.match(String(entryC.wikiTargetError || ''), /独立 Git 仓库/)
  const globalUpdate = await rawRequest({ port: hubC.port, path: '/api/jobs', method: 'POST', body: { project: entryC.id, kind: 'update' } })
  assert.equal(globalUpdate.status, 409, `global docs target rejected: ${globalUpdate.body}`)
  assert.match(JSON.parse(globalUpdate.body).error, /独立 Git 仓库/)
  assert.equal(JSON.parse((await rawRequest({ port: hubC.port, path: '/api/jobs' })).body).jobs.length, 0)
  assert.deepEqual(snapshotTree(parentC), snapshotC, 'global docs rejection leaves files untouched')
  assert.equal(fs.existsSync(path.join(parentC, '.fake-invocation.json')), false)
  await hubC.hub.stop()

  const hubC2 = await startHub(path.join(tmpRoot, 'r7-1-home-c2'), 4845, { roots: [parentC] })
  const entryC2 = JSON.parse((await rawRequest({ port: hubC2.port, path: '/api/wikis' })).body).wikis
    .find((wiki) => path.resolve(wiki.root).toLowerCase() === parentC.toLowerCase())
  assert.ok(entryC2)
  assert.equal(path.resolve(entryC2.wikiDir).toLowerCase(), path.join(parentC, 'openwiki').toLowerCase(), 'no global default → normal openwiki/')
  const explicitUpdate = await rawRequest({ port: hubC2.port, path: '/api/jobs', method: 'POST', body: { project: entryC2.id, kind: 'update', options: { wikiDir: 'docs' } } })
  assert.equal(explicitUpdate.status, 409, `explicit docs target rejected: ${explicitUpdate.body}`)
  assert.match(JSON.parse(explicitUpdate.body).error, /独立 Git 仓库/)
  assert.equal(JSON.parse((await rawRequest({ port: hubC2.port, path: '/api/jobs' })).body).jobs.length, 0)
  assert.deepEqual(snapshotTree(parentC), snapshotC, 'explicit docs rejection leaves files untouched')
  await hubC2.hub.stop()

  // Nested relative directory crossing an independent sub-repo (sub is a git repo).
  const parentD = makeGitRepo(path.join(tmpRoot, 'r7-1-parent-d'), 'd'.repeat(40))
  writeRootWiki(path.join(parentD, 'openwiki'), 'PARENT-D-OPENWIKI')
  const subD = path.join(parentD, 'sub')
  makeGitRepo(subD, 'e'.repeat(40))
  writeRootWiki(path.join(subD, 'docs'), 'SUB-DOCS')
  const snapshotD = snapshotTree(parentD)
  const hubD = await startHub(path.join(tmpRoot, 'r7-1-home-d'), 4846, { roots: [parentD] })
  const entryD = JSON.parse((await rawRequest({ port: hubD.port, path: '/api/wikis' })).body).wikis
    .find((wiki) => path.resolve(wiki.root).toLowerCase() === parentD.toLowerCase())
  assert.ok(entryD)
  const nestedExplicit = await rawRequest({ port: hubD.port, path: '/api/jobs', method: 'POST', body: { project: entryD.id, kind: 'update', options: { wikiDir: 'sub/docs' } } })
  assert.equal(nestedExplicit.status, 409, `nested relative target rejected: ${nestedExplicit.body}`)
  assert.match(JSON.parse(nestedExplicit.body).error, /独立 Git 仓库/)
  assert.equal(JSON.parse((await rawRequest({ port: hubD.port, path: '/api/jobs' })).body).jobs.length, 0)
  assert.deepEqual(snapshotTree(parentD), snapshotD, 'nested target rejection leaves files untouched')
  await hubD.hub.stop()

  const hubD2 = await startHub(path.join(tmpRoot, 'r7-1-home-d2'), 4847, { roots: [parentD] })
  assert.equal((await rawRequest({ port: hubD2.port, path: '/api/settings', method: 'POST', body: { defaults: { wikiDir: 'sub/docs' } } })).status, 200)
  const entryD2 = JSON.parse((await rawRequest({ port: hubD2.port, path: '/api/wikis' })).body).wikis
    .find((wiki) => path.resolve(wiki.root).toLowerCase() === parentD.toLowerCase())
  assert.ok(entryD2)
  assert.equal(path.resolve(entryD2.wikiDir).toLowerCase(), path.join(subD, 'docs').toLowerCase(), 'nested relative global target is not silently rewritten')
  assert.match(String(entryD2.wikiTargetError || ''), /独立 Git 仓库/)
  const nestedGlobal = await rawRequest({ port: hubD2.port, path: '/api/jobs', method: 'POST', body: { project: entryD2.id, kind: 'update' } })
  assert.equal(nestedGlobal.status, 409, `nested global target rejected: ${nestedGlobal.body}`)
  assert.match(JSON.parse(nestedGlobal.body).error, /独立 Git 仓库/)
  assert.deepEqual(snapshotTree(parentD), snapshotD, 'nested global rejection leaves files untouched')
  await hubD2.hub.stop()

  // Persisted per-project override pointing at a nested child repo.
  const parentE = makeGitRepo(path.join(tmpRoot, 'r7-1-parent-e'), 'f'.repeat(40))
  writeRootWiki(path.join(parentE, 'openwiki'), 'PARENT-E-OPENWIKI')
  const childE = path.join(parentE, 'docs')
  makeGitRepo(childE, '1'.repeat(40))
  writeRootWiki(childE, 'DOCS-E')
  const snapshotE = snapshotTree(parentE)
  const homeE = path.join(tmpRoot, 'r7-1-home-e')
  fs.mkdirSync(homeE, { recursive: true })
  const rootKeyE = process.platform === 'win32' ? path.resolve(parentE).toLowerCase() : path.resolve(parentE)
  fs.writeFileSync(path.join(homeE, 'config.json'), JSON.stringify({
    version: 1,
    roots: [parentE],
    dshIgnore: [],
    wikiDirs: { [rootKeyE]: 'docs' },
  }))
  const hubE = await startHub(homeE, 4848, {})
  const entryE = JSON.parse((await rawRequest({ port: hubE.port, path: '/api/wikis' })).body).wikis
    .find((wiki) => path.resolve(wiki.root).toLowerCase() === parentE.toLowerCase())
  assert.ok(entryE, 'persisted-override project listed')
  assert.equal(path.resolve(entryE.wikiDir).toLowerCase(), childE.toLowerCase())
  assert.match(String(entryE.wikiTargetError || ''), /独立 Git 仓库/)
  const persistedUpdate = await rawRequest({ port: hubE.port, path: '/api/jobs', method: 'POST', body: { project: entryE.id, kind: 'update' } })
  assert.equal(persistedUpdate.status, 409, `persisted override rejected: ${persistedUpdate.body}`)
  assert.match(JSON.parse(persistedUpdate.body).error, /独立 Git 仓库/)
  assert.equal(JSON.parse((await rawRequest({ port: hubE.port, path: '/api/jobs' })).body).jobs.length, 0)
  assert.deepEqual(snapshotTree(parentE), snapshotE, 'persisted override rejection leaves files untouched')
  assert.equal(fs.existsSync(path.join(parentE, '.fake-invocation.json')), false)
  await hubE.hub.stop()
})

await test('bugfix r7-2: repo named openwiki with wiki at its root keeps its own identity', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const { write } = await import('./helpers.mjs')
  const { execFileSync } = await import('node:child_process')
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const git = (args, cwd) => execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
  })
  const writeRootWiki = (dir, marker) => {
    write(path.join(dir, 'index.md'), `---\nokf_version: "0.1"\n---\n# ${marker}\n\n${marker} CONTENT\n`)
    write(path.join(dir, 'INSTRUCTIONS.md'), '# Instructions\n')
    write(path.join(dir, 'extra.md'), `---\ntype: note\ntitle: ${marker} Extra\n---\n\n# ${marker} Extra\n\n${marker} EXTRA\n`)
    write(path.join(dir, '.last-update.json'), JSON.stringify({ updatedAt: new Date().toISOString(), command: 'init', status: 'complete' }))
  }
  const startHub = async (home, port, extra = {}) => {
    const hub = createHub({ home, roots: [], port, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} }, ...extra })
    cleanups.push(() => hub.stop())
    return { hub, port: (await hub.start()).port }
  }
  const checkRootWiki = async (port, repo, marker, label) => {
    const wikis = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
    const entries = wikis.filter((wiki) => path.resolve(wiki.root).toLowerCase() === repo.toLowerCase())
    assert.equal(entries.length, 1, `${label}: entry root is the repo itself (got ${entries.map((w) => w.root).join(', ') || 'none'})`)
    const entry = entries[0]
    assert.equal(path.resolve(entry.wikiDir).toLowerCase(), repo.toLowerCase(), `${label}: wikiDir is the repo root`)
    assert.equal(entry.name, path.basename(repo), `${label}: name comes from the repo`)
    assert.equal(entry.git.isRepo, true, `${label}: git repo detected`)
    assert.equal(entry.initialized, true, `${label}: root wiki pages visible`)
    assert.ok(entry.pageCount >= 1)
    const page = JSON.parse((await rawRequest({ port, path: `/api/wikis/${entry.id}/page?id=index` })).body).page
    assert.ok(page, `${label}: index page readable`)
    assert.match(page.body, new RegExp(marker), `${label}: page body readable`)
    const search = JSON.parse((await rawRequest({ port, path: `/api/wikis/${entry.id}/search?q=${marker}` })).body)
    assert.ok(search.results.length > 0, `${label}: search works`)
    const graph = JSON.parse((await rawRequest({ port, path: `/api/wikis/${entry.id}/graph` })).body).graph
    assert.ok(graph.nodes.some((node) => node.id === 'extra'), `${label}: graph works`)
    assert.match(String(entry.wikiTargetError || ''), /根目录|仅支持浏览/, `${label}: root-wiki target is marked unsupported`)
    return entry
  }
  const rejectBoth = async (port, entry, parentDir, snapshot, label) => {
    const messages = []
    for (const kind of ['init', 'update']) {
      const res = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: entry.id, kind } })
      assert.equal(res.status, 409, `${label}: ${kind} rejected (${res.body})`)
      const message = JSON.parse(res.body).error
      assert.match(message, /根目录|仅支持浏览/, `${label}: ${kind} explains the root-wiki restriction`)
      messages.push(message)
    }
    assert.equal(messages[0], messages[1], `${label}: init and update return the same message`)
    assert.equal(JSON.parse((await rawRequest({ port, path: '/api/jobs' })).body).jobs.length, 0, `${label}: no job recorded`)
    assert.deepEqual(snapshotTree(parentDir), snapshot, `${label}: no files modified`)
    assert.equal(fs.existsSync(path.join(entry.root, '.fake-invocation.json')), false, `${label}: fake CLI never spawned`)
    assert.equal(fs.existsSync(path.join(entry.root, 'guide.md')), false, `${label}: no update output written`)
  }

  // 1) Ordinary repos: parent/.git + parent/openwiki/.git with root-level wiki.
  const parent1 = makeGitRepo(path.join(tmpRoot, 'r7-2-parent-1'), '7'.repeat(40))
  const repo1 = path.join(parent1, 'openwiki')
  makeGitRepo(repo1, '8'.repeat(40))
  writeRootWiki(repo1, 'ROOT-WIKI-1')
  const snapshot1 = snapshotTree(parent1)
  const hub1 = await startHub(path.join(tmpRoot, 'r7-2-home-1'), 4851, { roots: [repo1] })
  const entry1 = await checkRootWiki(hub1.port, repo1, 'ROOT-WIKI-1', 'regular')
  await rejectBoth(hub1.port, entry1, parent1, snapshot1, 'regular')
  await hub1.hub.stop()

  // Parent and child registered together, both orders → one stable child identity.
  for (const [label, roots, port] of [
    ['parent-first', [parent1, repo1], 4852],
    ['child-first', [repo1, parent1], 4853],
  ]) {
    const h = await startHub(path.join(tmpRoot, `r7-2-home-${label}`), port, { roots })
    const wikis = JSON.parse((await rawRequest({ port: h.port, path: '/api/wikis' })).body).wikis
    const matches = wikis.filter((wiki) => path.resolve(wiki.wikiDir).toLowerCase() === repo1.toLowerCase())
    assert.equal(matches.length, 1, `${label}: child repo appears once (got ${matches.length})`)
    assert.equal(path.resolve(matches[0].root).toLowerCase(), repo1.toLowerCase(), `${label}: identity stays with the child repo`)
    assert.equal(matches[0].id, entry1.id, `${label}: same identity as direct registration`)
    await rejectBoth(h.port, matches[0], parent1, snapshot1, label)
    await h.hub.stop()
  }

  // 2) Mixed-case repo name `OpenWiki`.
  const parent2 = makeGitRepo(path.join(tmpRoot, 'r7-2-parent-2'), '9'.repeat(40))
  const repo2 = path.join(parent2, 'OpenWiki')
  makeGitRepo(repo2, 'a'.repeat(40))
  writeRootWiki(repo2, 'MIXED-CASE')
  const snapshot2 = snapshotTree(parent2)
  const hub2 = await startHub(path.join(tmpRoot, 'r7-2-home-2'), 4854, { roots: [repo2] })
  const entry2 = await checkRootWiki(hub2.port, repo2, 'MIXED-CASE', 'OpenWiki')
  await rejectBoth(hub2.port, entry2, parent2, snapshot2, 'OpenWiki')
  await hub2.hub.stop()

  // 3) Real linked worktree whose checkout directory is named openwiki.
  const main3 = path.join(tmpRoot, 'r7-2-main-3')
  fs.mkdirSync(main3, { recursive: true })
  git(['init', '-b', 'main'], main3)
  write(path.join(main3, 'README.md'), '# main\n')
  git(['add', '.'], main3)
  git(['-c', 'user.email=test@example.com', '-c', 'user.name=Tester', 'commit', '-m', 'init'], main3)
  const wtParent3 = path.join(tmpRoot, 'r7-2-wt-parent-3')
  fs.mkdirSync(wtParent3, { recursive: true })
  const wt3 = path.join(wtParent3, 'openwiki')
  git(['worktree', 'add', '-b', 'wt7', wt3], main3)
  assert.equal(fs.statSync(path.join(wt3, '.git')).isFile(), true, 'worktree uses a .git file')
  writeRootWiki(wt3, 'WT-ROOT')
  const snapshot3 = snapshotTree(wtParent3)
  const hub3 = await startHub(path.join(tmpRoot, 'r7-2-home-3'), 4855, { roots: [wt3] })
  const entry3 = await checkRootWiki(hub3.port, wt3, 'WT-ROOT', 'worktree')
  await rejectBoth(hub3.port, entry3, wtParent3, snapshot3, 'worktree')
  await hub3.hub.stop()

  // 4) Repo whose .git file comes from --separate-git-dir.
  const sepParent4 = path.join(tmpRoot, 'r7-2-sep-parent-4')
  const repo4 = path.join(sepParent4, 'openwiki')
  const sepGitDir4 = path.join(tmpRoot, 'r7-2-sep-gitdir-4')
  fs.mkdirSync(repo4, { recursive: true })
  git(['init', `--separate-git-dir=${sepGitDir4}`], repo4)
  assert.equal(fs.statSync(path.join(repo4, '.git')).isFile(), true, 'separate-git-dir uses a .git file')
  writeRootWiki(repo4, 'SEP-ROOT')
  const snapshot4 = snapshotTree(sepParent4)
  const hub4 = await startHub(path.join(tmpRoot, 'r7-2-home-4'), 4856, { roots: [repo4] })
  const entry4 = await checkRootWiki(hub4.port, repo4, 'SEP-ROOT', 'separate-git-dir')
  await rejectBoth(hub4.port, entry4, sepParent4, snapshot4, 'separate-git-dir')
  await hub4.hub.stop()

  // 5) Workspace discovery: registering the parent finds the named child repo.
  const parent5 = makeGitRepo(path.join(tmpRoot, 'r7-2-parent-5'), 'b'.repeat(40))
  const repo5 = path.join(parent5, 'openwiki')
  makeGitRepo(repo5, 'c'.repeat(40))
  writeRootWiki(repo5, 'WS-CHILD')
  const snapshot5 = snapshotTree(parent5)
  const hub5 = await startHub(path.join(tmpRoot, 'r7-2-home-5'), 4857, { roots: [parent5] })
  const wikis5 = JSON.parse((await rawRequest({ port: hub5.port, path: '/api/wikis' })).body).wikis
  const entry5 = wikis5.find((wiki) => path.resolve(wiki.root).toLowerCase() === repo5.toLowerCase())
  assert.ok(entry5, `workspace discovery keeps child root identity (got ${wikis5.map((w) => w.root).join(', ')})`)
  assert.equal(path.resolve(entry5.wikiDir).toLowerCase(), repo5.toLowerCase())
  assert.match(String(entry5.wikiTargetError || ''), /根目录|仅支持浏览/)
  const wsPage = JSON.parse((await rawRequest({ port: hub5.port, path: `/api/wikis/${entry5.id}/page?id=index` })).body).page
  assert.match(wsPage.body, /WS-CHILD/)
  await rejectBoth(hub5.port, entry5, parent5, snapshot5, 'workspace-child')
  await hub5.hub.stop()

  // 6) Manual registration + restart keeps identity and read-only root-wiki state.
  const parent6 = makeGitRepo(path.join(tmpRoot, 'r7-2-parent-6'), 'd'.repeat(40))
  const repo6 = path.join(parent6, 'openwiki')
  makeGitRepo(repo6, 'e'.repeat(40))
  writeRootWiki(repo6, 'RESTART-ROOT')
  const snapshot6 = snapshotTree(parent6)
  const home6 = path.join(tmpRoot, 'r7-2-home-6')
  const hub6 = await startHub(home6, 4858)
  assert.equal((await rawRequest({ port: hub6.port, path: '/api/roots', method: 'POST', body: { path: repo6 } })).status, 200)
  const entry6 = await checkRootWiki(hub6.port, repo6, 'RESTART-ROOT', 'manual')
  await hub6.hub.stop()
  const hub6b = await startHub(home6, 4859)
  const entry6b = await checkRootWiki(hub6b.port, repo6, 'RESTART-ROOT', 'restart')
  assert.equal(entry6b.id, entry6.id, 'restart: same identity')
  await rejectBoth(hub6b.port, entry6b, parent6, snapshot6, 'restart')
  await hub6b.hub.stop()
})


await test('bugfix r8-1: parent and nested child git repos keep independent identities', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const { write } = await import('./helpers.mjs')
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const writeWiki = (dir, marker, extraId) => {
    write(path.join(dir, 'index.md'), `---\nokf_version: "0.1"\n---\n# ${marker}\n\n- [Extra](${extraId}.md)\n\n${marker} CONTENT\n`)
    write(path.join(dir, 'INSTRUCTIONS.md'), '# Instructions\n')
    write(path.join(dir, `${extraId}.md`), `---\ntype: note\ntitle: ${marker} Extra\n---\n\n# ${marker} Extra\n\n${marker} EXTRA\n`)
    write(path.join(dir, '.last-update.json'), JSON.stringify({ updatedAt: new Date().toISOString(), command: 'init', status: 'complete' }))
  }
  const startHub = async (home, port, extra = {}) => {
    const hub = createHub({ home, roots: [], port, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} }, ...extra })
    cleanups.push(() => hub.stop())
    return { hub, port: (await hub.start()).port }
  }
  const wikisOf = async (port) => JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
  const pageOf = async (port, id, pageId = 'index') => rawRequest({ port, path: `/api/wikis/${encodeURIComponent(id)}/page?id=${encodeURIComponent(pageId)}` })

  const wsDir = path.join(tmpRoot, 'r8-1-ws')
  const parent = makeGitRepo(path.join(wsDir, 'parent'), '1'.repeat(40))
  writeWiki(path.join(parent, 'docs'), 'PARENT-MARK', 'parent-extra')
  const child = path.join(parent, 'openwiki')
  makeGitRepo(child, '2'.repeat(40))
  writeWiki(child, 'CHILD-MARK', 'child-extra')

  const assertBoth = async (port, label, expected = {}) => {
    const wikis = await wikisOf(port)
    const p = wikis.find((wiki) => path.resolve(wiki.root).toLowerCase() === parent.toLowerCase())
    const c = wikis.find((wiki) => path.resolve(wiki.root).toLowerCase() === child.toLowerCase())
    assert.ok(p, `${label}: parent entry listed`)
    assert.ok(c, `${label}: child entry listed`)
    assert.notEqual(p.id, c.id, `${label}: independent projects have distinct ids`)
    assert.equal(path.resolve(p.wikiDir).toLowerCase(), path.join(parent, 'docs').toLowerCase(), `${label}: parent wikiDir docs`)
    assert.equal(path.resolve(c.wikiDir).toLowerCase(), child.toLowerCase(), `${label}: child wikiDir is its root`)
    assert.equal(p.initialized, true)
    assert.equal(c.initialized, true)
    assert.match(String(c.wikiTargetError || ''), /根目录|仅支持浏览/, `${label}: child root wiki stays read-only`)
    const pPage = await pageOf(port, p.id)
    const cPage = await pageOf(port, c.id)
    assert.equal(pPage.status, 200, `${label}: parent page readable`)
    assert.equal(cPage.status, 200, `${label}: child page readable`)
    assert.match(pPage.body, /PARENT-MARK/)
    assert.equal(/CHILD-MARK/.test(pPage.body), false, `${label}: parent page does not leak child content`)
    assert.match(cPage.body, /CHILD-MARK/)
    assert.equal(/PARENT-MARK/.test(cPage.body), false, `${label}: child page does not leak parent content`)
    const pSearch = JSON.parse((await rawRequest({ port, path: `/api/wikis/${p.id}/search?q=PARENT-MARK` })).body)
    const cSearchParent = JSON.parse((await rawRequest({ port, path: `/api/wikis/${c.id}/search?q=PARENT-MARK` })).body)
    assert.ok(pSearch.results.length > 0, `${label}: parent search finds parent marker`)
    assert.equal(cSearchParent.results.length, 0, `${label}: child search does not find parent content`)
    const pGraph = JSON.parse((await rawRequest({ port, path: `/api/wikis/${p.id}/graph` })).body).graph
    const cGraph = JSON.parse((await rawRequest({ port, path: `/api/wikis/${c.id}/graph` })).body).graph
    assert.ok(pGraph.nodes.some((node) => node.id === 'parent-extra'), `${label}: parent graph`)
    assert.equal(pGraph.nodes.some((node) => node.id === 'child-extra'), false, `${label}: parent graph isolated`)
    assert.ok(cGraph.nodes.some((node) => node.id === 'child-extra'), `${label}: child graph`)
    assert.equal(cGraph.nodes.some((node) => node.id === 'parent-extra'), false, `${label}: child graph isolated`)
    if (expected.parentId) assert.equal(p.id, expected.parentId, `${label}: parent id stable`)
    if (expected.childId) assert.equal(c.id, expected.childId, `${label}: child id stable`)
    return { p, c, wikis }
  }

  // 1) Manual registration parent then child + global wikiDir=docs
  const homeA = path.join(tmpRoot, 'r8-1-home-a')
  const hubA = await startHub(homeA, 4871)
  assert.equal((await rawRequest({ port: hubA.port, path: '/api/roots', method: 'POST', body: { path: parent } })).status, 200)
  assert.equal((await rawRequest({ port: hubA.port, path: '/api/roots', method: 'POST', body: { path: child } })).status, 200)
  assert.equal((await rawRequest({ port: hubA.port, path: '/api/settings', method: 'POST', body: { defaults: { wikiDir: 'docs' } } })).status, 200)
  const first = await assertBoth(hubA.port, 'parent-then-child')

  // Parent task history is keyed to the parent id only.
  const upd = await rawRequest({ port: hubA.port, path: '/api/jobs', method: 'POST', body: { project: first.p.id, kind: 'update' } })
  assert.equal(upd.status, 202, upd.body)
  const updJob = JSON.parse(upd.body).job
  assert.equal(updJob.wikiId, first.p.id, 'parent update job uses parent identity')
  assert.notEqual(updJob.wikiId, first.c.id)
  assert.equal(path.resolve(updJob.wikiDir).toLowerCase(), path.join(parent, 'docs').toLowerCase())
  const updDone = await waitJob(hubA.port, updJob.id, (job) => job.status !== 'running', 15000)
  assert.equal(updDone.status, 'succeeded', updDone.error)
  const jobsList = JSON.parse((await rawRequest({ port: hubA.port, path: '/api/jobs' })).body).jobs
  assert.ok(jobsList.some((job) => job.wikiId === first.p.id))
  assert.equal(jobsList.some((job) => job.wikiId === first.c.id), false, 'child has no parent task history')
  // Child files untouched by parent update.
  assert.equal(fs.existsSync(path.join(child, 'guide.md')), false)
  assert.equal(fs.existsSync(path.join(child, 'index.md')), true)

  // 2) Restart with the same home restores both ids.
  await hubA.hub.stop()
  const hubA2 = await startHub(homeA, 4872)
  const restarted = await assertBoth(hubA2.port, 'restart', { parentId: first.p.id, childId: first.c.id })

  // 3) Removing the parent must not make its old page link resolve to the child.
  assert.equal((await rawRequest({ port: hubA2.port, path: '/api/roots/remove', method: 'POST', body: { path: parent } })).status, 200)
  const afterRemove = await wikisOf(hubA2.port)
  assert.equal(afterRemove.some((wiki) => wiki.id === first.p.id), false, 'parent entry removed')
  assert.equal(afterRemove.some((wiki) => wiki.id === first.c.id), true, 'child entry remains')
  const oldLink = await pageOf(hubA2.port, first.p.id)
  assert.equal(oldLink.status, 404, 'old parent link does not resolve to another project')
  assert.equal(/PARENT-MARK|CHILD-MARK/.test(oldLink.body), false)
  const childStill = await pageOf(hubA2.port, first.c.id)
  assert.equal(childStill.status, 200)
  assert.match(childStill.body, /CHILD-MARK/)
  // Re-adding parent restores the same id.
  assert.equal((await rawRequest({ port: hubA2.port, path: '/api/roots', method: 'POST', body: { path: parent } })).status, 200)
  const readded = await assertBoth(hubA2.port, 'readd', { parentId: first.p.id, childId: first.c.id })
  assert.equal(readded.p.id, restarted.p.id)
  await hubA2.hub.stop()

  // 4) Reversed registration order (child then parent) + watcher/cache isolation.
  const hubB = await startHub(path.join(tmpRoot, 'r8-1-home-b'), 4873, { roots: [child, parent], watch: true })
  assert.equal((await rawRequest({ port: hubB.port, path: '/api/settings', method: 'POST', body: { defaults: { wikiDir: 'docs' } } })).status, 200)
  const reversed = await assertBoth(hubB.port, 'child-then-parent', { parentId: first.p.id, childId: first.c.id })
  const events = []
  hubB.hub.store.onReload((payload) => events.push(payload))
  fs.appendFileSync(path.join(parent, 'docs', 'index.md'), '\nPARENT-EDIT-1\n')
  const sawParent = await waitFor(() => events.some((event) => event.wiki === reversed.p.id), 3000)
  assert.equal(sawParent, true, 'editing parent docs reloads parent id')
  assert.equal(events.some((event) => event.wiki === reversed.c.id), false, 'parent edit does not notify child id')
  await sleep(700)
  const pEdited = await pageOf(hubB.port, reversed.p.id)
  assert.match(pEdited.body, /PARENT-EDIT-1/, 'parent page cache refreshed')
  const cUnchanged = await pageOf(hubB.port, reversed.c.id)
  assert.equal(/PARENT-EDIT-1/.test(cUnchanged.body), false, 'child page cache unaffected')
  events.length = 0
  fs.appendFileSync(path.join(child, 'index.md'), '\nCHILD-EDIT-1\n')
  const sawChild = await waitFor(() => events.some((event) => event.wiki === reversed.c.id), 3000)
  assert.equal(sawChild, true, 'editing child reloads child id')
  assert.equal(events.some((event) => event.wiki === reversed.p.id), false, 'child edit does not notify parent id')
  await sleep(500)
  const cEdited = await pageOf(hubB.port, reversed.c.id)
  assert.match(cEdited.body, /CHILD-EDIT-1/, 'child page cache refreshed')
  await hubB.hub.stop()

  // 5) DSH auto-discovery lists both independent projects (reverse resource order).
  const workspaceFile = path.join(tmpRoot, 'r8-1-dsh.json')
  fs.writeFileSync(workspaceFile, JSON.stringify({
    tables: {
      environments: { e1: { resources: [{ kind: 'dir', path: child }, { kind: 'dir', path: parent }] } },
      workspaces: { w1: { title: 'r8-1-dsh', defaultEnvironmentId: 'e1' } },
    },
  }))
  const hubD = await startHub(path.join(tmpRoot, 'r8-1-home-d'), 4874, { dshWorkspaceFile: workspaceFile, dshWorkspaces: true })
  assert.equal((await rawRequest({ port: hubD.port, path: '/api/settings', method: 'POST', body: { defaults: { wikiDir: 'docs' } } })).status, 200)
  await assertBoth(hubD.port, 'dsh', { parentId: first.p.id, childId: first.c.id })
  await hubD.hub.stop()
})

await test('bugfix r8-2: root-level wiki stays read-only regardless of global wikiDir', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const { write } = await import('./helpers.mjs')
  const { execFileSync } = await import('node:child_process')
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const writeRootWiki = (dir, marker) => {
    write(path.join(dir, 'index.md'), `---\nokf_version: "0.1"\n---\n# ${marker}\n\n${marker} CONTENT\n`)
    write(path.join(dir, 'INSTRUCTIONS.md'), '# Instructions\n')
    write(path.join(dir, '.last-update.json'), JSON.stringify({ updatedAt: new Date().toISOString(), command: 'init', status: 'complete' }))
  }
  const startHub = async (home, port, extra = {}) => {
    const hub = createHub({ home, roots: [], port, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} }, ...extra })
    cleanups.push(() => hub.stop())
    return { hub, port: (await hub.start()).port }
  }
  const entryOf = async (port, repo) => JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
    .find((wiki) => path.resolve(wiki.root).toLowerCase() === repo.toLowerCase())
  const rejectOrdinary = async (port, entry, repo, snapshot, label) => {
    assert.match(String(entry.wikiTargetError || ''), /根目录|仅支持浏览/, `${label}: read-only marker present`)
    assert.equal(path.resolve(entry.wikiDir).toLowerCase(), repo.toLowerCase(), `${label}: list target stays the root, not global docs`)
    assert.equal(fs.existsSync(path.join(repo, 'docs')), false, `${label}: no docs dir created`)
    const messages = []
    for (const kind of ['init', 'update']) {
      const res = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: entry.id, kind } })
      assert.equal(res.status, 409, `${label}: ordinary ${kind} rejected (${res.body})`)
      const message = JSON.parse(res.body).error
      assert.match(message, /根目录|仅支持浏览/, `${label}: ordinary ${kind} uses the root-wiki error`)
      messages.push(message)
    }
    assert.equal(messages[0], messages[1], `${label}: init/update return the same error`)
    assert.equal(JSON.parse((await rawRequest({ port, path: '/api/jobs' })).body).jobs.length, 0, `${label}: no job created`)
    assert.deepEqual(snapshotTree(repo), snapshot, `${label}: files untouched`)
    assert.equal(fs.existsSync(path.join(repo, '.fake-invocation.json')), false, `${label}: CLI never spawned`)
  }

  // A) normal git repo with root wiki + global defaults.wikiDir=docs (docs missing)
  const repoA = makeGitRepo(path.join(tmpRoot, 'r8-2-repo-a'), '3'.repeat(40))
  writeRootWiki(repoA, 'ROOT-READONLY-A')
  const snapshotA = snapshotTree(repoA)
  const homeA = path.join(tmpRoot, 'r8-2-home-a')
  const hubA = await startHub(homeA, 4881, { roots: [repoA] })
  assert.equal((await rawRequest({ port: hubA.port, path: '/api/settings', method: 'POST', body: { defaults: { wikiDir: 'docs' } } })).status, 200)
  const entryA = await entryOf(hubA.port, repoA)
  assert.ok(entryA)
  const idA = entryA.id
  await rejectOrdinary(hubA.port, entryA, repoA, snapshotA, 'global-docs')
  const afterReject = await entryOf(hubA.port, repoA)
  assert.equal(afterReject.id, idA, 'rejected request does not change project id')
  assert.equal(path.resolve(afterReject.wikiDir).toLowerCase(), repoA.toLowerCase())
  // Restart keeps the same read-only verdict and id.
  await hubA.hub.stop()
  const hubA2 = await startHub(homeA, 4882, { roots: [repoA] })
  const entryA2 = await entryOf(hubA2.port, repoA)
  assert.equal(entryA2.id, idA, 'restart keeps id')
  await rejectOrdinary(hubA2.port, entryA2, repoA, snapshotA, 'restart-global-docs')
  await hubA2.hub.stop()

  // B) no global setting: same rejection and same id.
  const hubB = await startHub(path.join(tmpRoot, 'r8-2-home-b'), 4883, { roots: [repoA] })
  const entryB = await entryOf(hubB.port, repoA)
  assert.equal(entryB.id, idA, 'id independent of global setting')
  await rejectOrdinary(hubB.port, entryB, repoA, snapshotA, 'no-global')
  await hubB.hub.stop()

  // C) explicit single-run wikiDir=docs is honored explicitly without changing id.
  const repoC = makeGitRepo(path.join(tmpRoot, 'r8-2-repo-c'), '4'.repeat(40))
  writeRootWiki(repoC, 'ROOT-READONLY-C')
  const homeC = path.join(tmpRoot, 'r8-2-home-c')
  const hubC = await startHub(homeC, 4884, { roots: [repoC] })
  assert.equal((await rawRequest({ port: hubC.port, path: '/api/settings', method: 'POST', body: { defaults: { wikiDir: 'docs' } } })).status, 200)
  const entryC = await entryOf(hubC.port, repoC)
  const idC = entryC.id
  assert.match(String(entryC.wikiTargetError || ''), /根目录|仅支持浏览/)
  const explicitInit = await rawRequest({ port: hubC.port, path: '/api/jobs', method: 'POST', body: { project: idC, kind: 'init', options: { wikiDir: 'docs' } } })
  assert.equal(explicitInit.status, 202, `explicit docs init accepted: ${explicitInit.body}`)
  const explicitJob = JSON.parse(explicitInit.body).job
  assert.equal(explicitJob.wikiId, idC, 'explicit job keeps the same project identity')
  assert.equal(path.resolve(explicitJob.root).toLowerCase(), repoC.toLowerCase())
  assert.equal(path.resolve(explicitJob.wikiDir).toLowerCase(), path.join(repoC, 'docs').toLowerCase())
  const explicitDone = await waitJob(hubC.port, explicitJob.id, (job) => job.status !== 'running', 15000)
  assert.equal(explicitDone.status, 'succeeded', explicitDone.error)
  const invC = JSON.parse(fs.readFileSync(path.join(repoC, '.fake-invocation.json'), 'utf8'))
  assert.equal(path.resolve(invC.cwd).toLowerCase(), repoC.toLowerCase())
  assert.ok(invC.args.includes('--init') && invC.args.includes('--print'))
  const flagC = invC.args.indexOf('--wiki-dir')
  assert.ok(flagC !== -1 && invC.args[flagC + 1] === 'docs', `explicit argv carries --wiki-dir docs: ${invC.args}`)
  assert.equal(fs.existsSync(path.join(repoC, 'docs', 'index.md')), true, 'output landed in docs/')
  assert.match(fs.readFileSync(path.join(repoC, 'index.md'), 'utf8'), /ROOT-READONLY-C/, 'root wiki file untouched')
  const afterExplicit = await entryOf(hubC.port, repoC)
  assert.equal(afterExplicit.id, idC, 'explicit switch keeps project id stable')
  assert.equal(path.resolve(afterExplicit.wikiDir).toLowerCase(), path.join(repoC, 'docs').toLowerCase())
  assert.equal(afterExplicit.wikiTargetError, undefined, 'docs target is executable after explicit choice')
  const oldLink = await rawRequest({ port: hubC.port, path: `/api/wikis/${idC}/page?id=index` })
  assert.equal(oldLink.status, 200, 'old project homepage link stays valid')
  await hubC.hub.stop()
  const hubC2 = await startHub(homeC, 4885, { roots: [repoC] })
  const entryC2 = await entryOf(hubC2.port, repoC)
  assert.equal(entryC2.id, idC, 'restart after explicit switch keeps id')
  assert.equal(path.resolve(entryC2.wikiDir).toLowerCase(), path.join(repoC, 'docs').toLowerCase())
  const oldLink2 = await rawRequest({ port: hubC2.port, path: `/api/wikis/${idC}/page?id=index` })
  assert.equal(oldLink2.status, 200, 'old link works after restart')
  await hubC2.hub.stop()

  // D) real linked worktree with root wiki + global docs missing: still read-only.
  const main = path.join(tmpRoot, 'r8-2-main')
  fs.mkdirSync(main, { recursive: true })
  const git = (args, cwd) => execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
  })
  git(['init', '-b', 'main'], main)
  write(path.join(main, 'README.md'), '# main\n')
  git(['add', '.'], main)
  git(['-c', 'user.email=test@example.com', '-c', 'user.name=Tester', 'commit', '-m', 'init'], main)
  const wt = path.join(tmpRoot, 'r8-2-wt')
  git(['worktree', 'add', '-b', 'wt8', wt], main)
  writeRootWiki(wt, 'ROOT-READONLY-WT')
  const snapshotWT = snapshotTree(wt)
  const hubD = await startHub(path.join(tmpRoot, 'r8-2-home-d'), 4886, { roots: [wt] })
  assert.equal((await rawRequest({ port: hubD.port, path: '/api/settings', method: 'POST', body: { defaults: { wikiDir: 'docs' } } })).status, 200)
  const entryD = await entryOf(hubD.port, wt)
  assert.ok(entryD)
  await rejectOrdinary(hubD.port, entryD, wt, snapshotWT, 'worktree-global-docs')
  await hubD.hub.stop()
})

await test('bugfix r8-3: independent child repo content does not block legitimate custom docs init', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const { write } = await import('./helpers.mjs')
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const startHub = async (home, port, extra = {}) => {
    const hub = createHub({ home, roots: [], port, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} }, ...extra })
    cleanups.push(() => hub.stop())
    return { hub, port: (await hub.start()).port }
  }
  const makeFixture = (name, docsMode) => {
    const parent = makeGitRepo(path.join(tmpRoot, `r8-3-${name}`), '5'.repeat(40))
    const child = path.join(parent, 'openwiki')
    makeGitRepo(child, '6'.repeat(40))
    write(path.join(child, 'README.md'), `# ${name} child repo readme\n`)
    if (docsMode === 'empty') fs.mkdirSync(path.join(parent, 'docs'), { recursive: true })
    return { parent, child, docs: path.join(parent, 'docs'), childSnapshot: snapshotTree(child) }
  }
  const checkInit = async (port, fixture, label, expectExplicitOption) => {
    const wikis = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
    const entry = wikis.find((wiki) => path.resolve(wiki.root).toLowerCase() === fixture.parent.toLowerCase())
    assert.ok(entry, `${label}: parent listed`)
    const id = entry.id
    const res = await rawRequest({
      port,
      path: '/api/jobs',
      method: 'POST',
      body: expectExplicitOption ? { project: id, kind: 'init', options: { wikiDir: 'docs' } } : { project: id, kind: 'init' },
    })
    assert.equal(res.status, 202, `${label}: docs init accepted (${res.body})`)
    const job = JSON.parse(res.body).job
    assert.equal(job.wikiId, id, `${label}: job keeps project id`)
    assert.equal(path.resolve(job.root).toLowerCase(), fixture.parent.toLowerCase(), `${label}: CLI cwd is parent`)
    assert.equal(path.resolve(job.wikiDir).toLowerCase(), fixture.docs.toLowerCase(), `${label}: job wikiDir is docs`)
    const done = await waitJob(port, job.id, (item) => item.status !== 'running', 15000)
    assert.equal(done.status, 'succeeded', done.error)
    const invocation = JSON.parse(fs.readFileSync(path.join(fixture.parent, '.fake-invocation.json'), 'utf8'))
    assert.equal(path.resolve(invocation.cwd).toLowerCase(), fixture.parent.toLowerCase(), `${label}: fake CLI cwd is parent`)
    assert.ok(invocation.args.includes('--init') && invocation.args.includes('--print'), `${label}: argv ${invocation.args}`)
    const flagIndex = invocation.args.indexOf('--wiki-dir')
    assert.ok(flagIndex !== -1 && invocation.args[flagIndex + 1] === 'docs', `${label}: argv carries --wiki-dir docs`)
    assert.equal(fs.existsSync(path.join(fixture.docs, 'index.md')), true, `${label}: docs/index.md created`)
    assert.equal(fs.existsSync(path.join(fixture.docs, 'INSTRUCTIONS.md')), true, `${label}: docs/INSTRUCTIONS.md created`)
    assert.equal(fs.existsSync(path.join(fixture.parent, 'index.md')), false, `${label}: nothing written to parent root`)
    assert.equal(fs.existsSync(path.join(fixture.child, 'index.md')), false, `${label}: child repo not initialised`)
    assert.deepEqual(snapshotTree(fixture.child), fixture.childSnapshot, `${label}: child repo content unchanged`)
    const after = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
      .find((wiki) => wiki.id === id)
    assert.equal(after.id, id, `${label}: id stable after init`)
    assert.equal(path.resolve(after.wikiDir).toLowerCase(), fixture.docs.toLowerCase(), `${label}: list now uses docs`)
    assert.equal(after.initialized, true)
    assert.equal(after.wikiTargetError, undefined, `${label}: docs is a legal target`)
    return after
  }

  // A) global default wikiDir=docs, docs does not exist yet.
  const fixtureA = makeFixture('a', 'missing')
  const hubA = await startHub(path.join(tmpRoot, 'r8-3-home-a'), 4891, { roots: [fixtureA.parent] })
  assert.equal((await rawRequest({ port: hubA.port, path: '/api/settings', method: 'POST', body: { defaults: { wikiDir: 'docs' } } })).status, 200)
  const listA = JSON.parse((await rawRequest({ port: hubA.port, path: '/api/wikis' })).body).wikis
    .find((wiki) => path.resolve(wiki.root).toLowerCase() === fixtureA.parent.toLowerCase())
  assert.equal(path.resolve(listA.wikiDir).toLowerCase(), fixtureA.docs.toLowerCase(), 'global docs not rewritten to child repo')
  assert.equal(listA.wikiTargetError, undefined)
  await checkInit(hubA.port, fixtureA, 'global-missing', false)
  await hubA.hub.stop()

  // B) global default wikiDir=docs, docs exists but is empty.
  const fixtureB = makeFixture('b', 'empty')
  const hubB = await startHub(path.join(tmpRoot, 'r8-3-home-b'), 4892, { roots: [fixtureB.parent] })
  assert.equal((await rawRequest({ port: hubB.port, path: '/api/settings', method: 'POST', body: { defaults: { wikiDir: 'docs' } } })).status, 200)
  await checkInit(hubB.port, fixtureB, 'global-empty', false)
  await hubB.hub.stop()

  // C) single explicit options.wikiDir=docs, docs does not exist.
  const fixtureC = makeFixture('c', 'missing')
  const hubC = await startHub(path.join(tmpRoot, 'r8-3-home-c'), 4893, { roots: [fixtureC.parent] })
  await checkInit(hubC.port, fixtureC, 'explicit-missing', true)
  await hubC.hub.stop()

  // D) persisted per-project override wikiDir=docs, docs does not exist.
  const fixtureD = makeFixture('d', 'missing')
  const homeD = path.join(tmpRoot, 'r8-3-home-d')
  fs.mkdirSync(homeD, { recursive: true })
  const rootKey = process.platform === 'win32' ? path.resolve(fixtureD.parent).toLowerCase() : path.resolve(fixtureD.parent)
  fs.writeFileSync(path.join(homeD, 'config.json'), JSON.stringify({
    version: 1,
    roots: [fixtureD.parent],
    dshIgnore: [],
    wikiDirs: { [rootKey]: 'docs' },
  }))
  const hubD = await startHub(homeD, 4894, {})
  const listD = JSON.parse((await rawRequest({ port: hubD.port, path: '/api/wikis' })).body).wikis
    .find((wiki) => path.resolve(wiki.root).toLowerCase() === fixtureD.parent.toLowerCase())
  assert.equal(path.resolve(listD.wikiDir).toLowerCase(), fixtureD.docs.toLowerCase(), 'persisted docs not rewritten to child repo')
  await checkInit(hubD.port, fixtureD, 'persisted-missing', false)
  await hubD.hub.stop()
})


await test('bugfix r9-1: stable project identity and target-based mutex while child repo appears', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const { write } = await import('./helpers.mjs')
  const { execFileSync } = await import('node:child_process')
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const git = (args, cwd) => execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
  })
  const gitInit = (dir) => {
    fs.mkdirSync(dir, { recursive: true })
    git(['init', '-q', '-b', 'main'], dir)
    return dir
  }
  const writeWiki = (dir, marker, extraId) => {
    write(path.join(dir, 'index.md'), `---\nokf_version: "0.1"\n---\n# ${marker}\n\n- [Extra](${extraId}.md)\n\n${marker} CONTENT\n`)
    write(path.join(dir, 'INSTRUCTIONS.md'), '# Instructions\n')
    write(path.join(dir, `${extraId}.md`), `---\ntype: note\ntitle: ${marker} Extra\n---\n\n# ${marker} Extra\n\n${marker} EXTRA\n`)
    write(path.join(dir, '.last-update.json'), JSON.stringify({ updatedAt: new Date().toISOString(), command: 'init', status: 'complete' }))
  }
  const startHub = async (home, port, extra = {}) => {
    const hub = createHub({ home, roots: [], port, watch: false, openwikiCommand: fakeCli, maxConcurrentJobs: 3, logger: { info() {}, warn() {} }, ...extra })
    cleanups.push(() => hub.stop())
    return { hub, port: (await hub.start()).port }
  }
  const wikisOf = async (port) => JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
  const pageOf = (port, id) => rawRequest({ port, path: `/api/wikis/${id}/page?id=index` })

  const root = path.join(tmpRoot, 'r9-1-parent')
  gitInit(root)
  writeWiki(path.join(root, 'docs'), 'PARENT-MARK', 'parent-extra')
  fs.writeFileSync(path.join(root, '__fake_slow__'), '1')
  const child = path.join(root, 'openwiki')
  const home = path.join(tmpRoot, 'r9-1-home')

  const hub = await startHub(home, 4911)
  assert.equal((await rawRequest({ port: hub.port, path: '/api/roots', method: 'POST', body: { path: root } })).status, 200)
  assert.equal((await rawRequest({ port: hub.port, path: '/api/settings', method: 'POST', body: { defaults: { wikiDir: 'docs' } } })).status, 200)
  const before = (await wikisOf(hub.port)).find((wiki) => path.resolve(wiki.root).toLowerCase() === root.toLowerCase())
  assert.ok(before, 'parent project listed')
  const parentId = before.id
  assert.equal(path.resolve(before.wikiDir).toLowerCase(), path.join(root, 'docs').toLowerCase())
  assert.match((await pageOf(hub.port, parentId)).body, /PARENT-MARK/)
  assert.equal(fs.existsSync(child), false)

  // Start slow parent update.
  const first = await rawRequest({ port: hub.port, path: '/api/jobs', method: 'POST', body: { project: parentId, kind: 'update' } })
  assert.equal(first.status, 202, first.body)
  const firstJob = JSON.parse(first.body).job
  assert.equal(firstJob.wikiId, parentId)
  assert.equal(path.resolve(firstJob.wikiDir).toLowerCase(), path.join(root, 'docs').toLowerCase())

  // While it runs: create an independent root-wiki git repo at parent/openwiki.
  gitInit(child)
  writeWiki(child, 'CHILD-MARK', 'child-extra')

  // Parent identity must not change; old id remains parent's page.
  const during = await wikisOf(hub.port)
  const parentDuring = during.find((wiki) => path.resolve(wiki.root).toLowerCase() === root.toLowerCase())
  assert.ok(parentDuring, 'parent still listed')
  assert.equal(parentDuring.id, parentId, 'parent id stable when child repo appears')
  assert.equal(path.resolve(parentDuring.wikiDir).toLowerCase(), path.join(root, 'docs').toLowerCase())
  assert.match((await pageOf(hub.port, parentId)).body, /PARENT-MARK/, 'old parent link still opens parent')
  assert.equal(/CHILD-MARK/.test((await pageOf(hub.port, parentId)).body), false)

  // Registering the child gives it a distinct identity (never the old parent id).
  assert.equal((await rawRequest({ port: hub.port, path: '/api/roots', method: 'POST', body: { path: child } })).status, 200)
  const paired = await wikisOf(hub.port)
  const parentEntry = paired.find((wiki) => path.resolve(wiki.root).toLowerCase() === root.toLowerCase())
  const childEntry = paired.find((wiki) => path.resolve(wiki.root).toLowerCase() === child.toLowerCase())
  assert.ok(parentEntry && childEntry, 'parent and child listed together')
  assert.equal(parentEntry.id, parentId, 'parent keeps its id after child registration')
  assert.notEqual(childEntry.id, parentId, 'child does not inherit parent old id')
  assert.equal(path.resolve(childEntry.wikiDir).toLowerCase(), child.toLowerCase())
  assert.match(String(childEntry.wikiTargetError || ''), /根目录|仅支持浏览/)
  assert.match((await pageOf(hub.port, parentId)).body, /PARENT-MARK/)
  assert.match((await pageOf(hub.port, childEntry.id)).body, /CHILD-MARK/)
  assert.equal(/CHILD-MARK/.test((await pageOf(hub.port, parentId)).body), false, 'parent page not crossed')

  // Second parent update while first is still running -> 409 with running job.
  const jobsNow = JSON.parse((await rawRequest({ port: hub.port, path: '/api/jobs' })).body).jobs
  const stillRunning = jobsNow.find((job) => job.id === firstJob.id)
  assert.ok(stillRunning && stillRunning.status === 'running', 'first job still running for mutex check')
  const conflict = await rawRequest({ port: hub.port, path: '/api/jobs', method: 'POST', body: { project: parentEntry.id, kind: 'update' } })
  assert.equal(conflict.status, 409, `second update rejected: ${conflict.body}`)
  assert.equal(JSON.parse(conflict.body).job.id, firstJob.id, 'conflict returns running job info')
  const firstDone = await waitJob(hub.port, firstJob.id, (job) => job.status !== 'running', 20000)
  assert.equal(firstDone.status, 'succeeded', firstDone.error)
  assert.equal(fs.existsSync(path.join(root, 'docs', 'guide.md')), true)
  assert.equal(fs.existsSync(path.join(child, 'guide.md')), false, 'child repo untouched by parent update')
  const history = JSON.parse((await rawRequest({ port: hub.port, path: '/api/jobs' })).body).jobs
  assert.ok(history.some((job) => job.id === firstJob.id && job.wikiId === parentId), 'task history keeps stable parent id')

  // Move the child repo away, then restore it: parent id stays; child id stays on re-add.
  const childMoved = path.join(root, 'openwiki-moved')
  fs.renameSync(child, childMoved)
  const afterMove = await wikisOf(hub.port)
  const parentMoved = afterMove.find((wiki) => path.resolve(wiki.root).toLowerCase() === root.toLowerCase())
  assert.equal(parentMoved.id, parentId, 'parent id stable when child moves away')
  assert.match((await pageOf(hub.port, parentId)).body, /PARENT-MARK/)
  const childMissing = afterMove.find((wiki) => wiki.id === childEntry.id)
  assert.ok(childMissing && childMissing.exists === false, 'moved child keeps identity as missing-root')
  fs.renameSync(childMoved, child)
  await wikisOf(hub.port)
  const restored = (await wikisOf(hub.port)).find((wiki) => path.resolve(wiki.root).toLowerCase() === child.toLowerCase())
  assert.equal(restored.id, childEntry.id, 'restored child keeps its own id')
  assert.equal((await wikisOf(hub.port)).find((wiki) => path.resolve(wiki.root).toLowerCase() === root.toLowerCase()).id, parentId)
  // Removed and re-registered child still gets its own stable id; old link 404s while absent.
  assert.equal((await rawRequest({ port: hub.port, path: '/api/roots/remove', method: 'POST', body: { path: child } })).status, 200)
  const afterChildRemove = await wikisOf(hub.port)
  assert.equal(afterChildRemove.some((wiki) => wiki.id === childEntry.id), false, 'child removed from list')
  assert.equal((await pageOf(hub.port, childEntry.id)).status, 404, 'removed child old link does not resolve to parent')
  assert.equal((await rawRequest({ port: hub.port, path: '/api/roots', method: 'POST', body: { path: child } })).status, 200)
  const readdedChild = (await wikisOf(hub.port)).find((wiki) => path.resolve(wiki.root).toLowerCase() === child.toLowerCase())
  assert.equal(readdedChild.id, childEntry.id, 're-registered child keeps its stable id')
  assert.match((await pageOf(hub.port, readdedChild.id)).body, /CHILD-MARK/)
  await hub.hub.stop()

  const persistedIdentities = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).identities || {}
  const identityValues = Object.values(persistedIdentities)
  assert.ok(identityValues.includes(parentId), 'parent identity persisted for migration/restart')
  assert.ok(identityValues.includes(childEntry.id), 'child identity persisted for migration/restart')

  // Restart from the same persisted config: identities and history remain.
  const restarted = await startHub(home, 4912)
  const listR = await wikisOf(restarted.port)
  const pR = listR.find((wiki) => path.resolve(wiki.root).toLowerCase() === root.toLowerCase())
  const cR = listR.find((wiki) => path.resolve(wiki.root).toLowerCase() === child.toLowerCase())
  assert.equal(pR.id, parentId, 'restart keeps parent id')
  assert.equal(cR.id, childEntry.id, 'restart keeps distinct child id')
  assert.match((await pageOf(restarted.port, parentId)).body, /PARENT-MARK/)
  assert.equal(/CHILD-MARK/.test((await pageOf(restarted.port, parentId)).body), false)
  const histR = JSON.parse((await rawRequest({ port: restarted.port, path: '/api/jobs' })).body).jobs
  assert.ok(histR.some((job) => job.id === firstJob.id && job.wikiId === parentId), 'restored history matches parent id')
  await restarted.hub.stop()

  // DSH discovery of both roots in a fresh home yields the same deterministic ids.
  const workspaceFile = path.join(tmpRoot, 'r9-1-dsh.json')
  fs.writeFileSync(workspaceFile, JSON.stringify({
    tables: {
      environments: { e1: { resources: [{ kind: 'dir', path: child }, { kind: 'dir', path: root }] } },
      workspaces: { w1: { title: 'r9-1-dsh', defaultEnvironmentId: 'e1' } },
    },
  }))
  const hubD = await startHub(path.join(tmpRoot, 'r9-1-home-d'), 4913, { dshWorkspaceFile: workspaceFile, dshWorkspaces: true })
  assert.equal((await rawRequest({ port: hubD.port, path: '/api/settings', method: 'POST', body: { defaults: { wikiDir: 'docs' } } })).status, 200)
  const listD = await wikisOf(hubD.port)
  const pD = listD.find((wiki) => path.resolve(wiki.root).toLowerCase() === root.toLowerCase())
  const cD = listD.find((wiki) => path.resolve(wiki.root).toLowerCase() === child.toLowerCase())
  assert.equal(pD.id, parentId, 'DSH parent id deterministic')
  assert.equal(cD.id, childEntry.id, 'DSH child id deterministic')
  await hubD.hub.stop()

  // Two distinct independent projects still run concurrently (maxConcurrent=3).
  fs.rmSync(path.join(root, '__fake_slow__'), { force: true })
  const root2 = path.join(tmpRoot, 'r9-1-other')
  gitInit(root2)
  writeWiki(path.join(root2, 'docs'), 'OTHER-MARK', 'other-extra')
  fs.writeFileSync(path.join(root, '__fake_slow__'), '1')
  fs.writeFileSync(path.join(root2, '__fake_slow__'), '1')
  const hubC = await startHub(path.join(tmpRoot, 'r9-1-home-c'), 4914, { roots: [root, root2] })
  assert.equal((await rawRequest({ port: hubC.port, path: '/api/settings', method: 'POST', body: { defaults: { wikiDir: 'docs' } } })).status, 200)
  const listC = await wikisOf(hubC.port)
  const pC = listC.find((wiki) => path.resolve(wiki.root).toLowerCase() === root.toLowerCase())
  const oC = listC.find((wiki) => path.resolve(wiki.root).toLowerCase() === root2.toLowerCase())
  const a = await rawRequest({ port: hubC.port, path: '/api/jobs', method: 'POST', body: { project: pC.id, kind: 'update' } })
  const b = await rawRequest({ port: hubC.port, path: '/api/jobs', method: 'POST', body: { project: oC.id, kind: 'update' } })
  assert.equal(a.status, 202, a.body)
  assert.equal(b.status, 202, `second independent project runs concurrently: ${b.body}`)
  const aDone = await waitJob(hubC.port, JSON.parse(a.body).job.id, (job) => job.status !== 'running', 20000)
  const bDone = await waitJob(hubC.port, JSON.parse(b.body).job.id, (job) => job.status !== 'running', 20000)
  assert.equal(aDone.status, 'succeeded', aDone.error)
  assert.equal(bDone.status, 'succeeded', bDone.error)
  await hubC.hub.stop()
})

await test('bugfix r9-2: explicit openwiki init on root-wiki repo keeps project identity', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const { write } = await import('./helpers.mjs')
  const { execFileSync } = await import('node:child_process')
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const git = (args, cwd) => execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
  })
  const startHub = async (home, port, extra = {}) => {
    const hub = createHub({ home, roots: [], port, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} }, ...extra })
    cleanups.push(() => hub.stop())
    return { hub, port: (await hub.start()).port }
  }
  const root = path.join(tmpRoot, 'r9-2-repo')
  fs.mkdirSync(root, { recursive: true })
  git(['init', '-q', '-b', 'main'], root)
  write(path.join(root, 'index.md'), '---\nokf_version: "0.1"\n---\n# ROOT-MARK\n\nROOT CONTENT\n')
  write(path.join(root, 'INSTRUCTIONS.md'), '# Root instructions\n')
  write(path.join(root, 'extra.md'), '---\ntype: note\ntitle: Root Extra\n---\n\n# Root Extra\n\nROOT EXTRA\n')
  const rootIndexBefore = fs.readFileSync(path.join(root, 'index.md'), 'utf8')
  const home = path.join(tmpRoot, 'r9-2-home')
  const hub = await startHub(home, 4921, { roots: [root], watch: true })
  const entries = JSON.parse((await rawRequest({ port: hub.port, path: '/api/wikis' })).body).wikis
  const entry = entries.find((wiki) => path.resolve(wiki.root).toLowerCase() === root.toLowerCase())
  assert.ok(entry)
  const id0 = entry.id
  assert.equal(path.resolve(entry.wikiDir).toLowerCase(), root.toLowerCase())
  assert.match(String(entry.wikiTargetError || ''), /根目录|仅支持浏览/)
  // Ordinary requests remain rejected.
  const ordinary = await rawRequest({ port: hub.port, path: '/api/jobs', method: 'POST', body: { project: id0, kind: 'init' } })
  assert.equal(ordinary.status, 409)
  assert.match(JSON.parse(ordinary.body).error, /根目录|仅支持浏览/)
  assert.equal(fs.existsSync(path.join(root, 'openwiki')), false)
  assert.equal(fs.existsSync(path.join(root, '.fake-invocation.json')), false)

  const events = []
  hub.hub.store.onReload((payload) => events.push(payload))
  const explicit = await rawRequest({ port: hub.port, path: '/api/jobs', method: 'POST', body: { project: id0, kind: 'init', options: { wikiDir: 'openwiki' } } })
  assert.equal(explicit.status, 202, explicit.body)
  const job = JSON.parse(explicit.body).job
  assert.equal(job.wikiId, id0, 'explicit openwiki job keeps project id')
  assert.equal(path.resolve(job.root).toLowerCase(), root.toLowerCase())
  assert.equal(path.resolve(job.wikiDir).toLowerCase(), path.join(root, 'openwiki').toLowerCase())
  const done = await waitJob(hub.port, job.id, (item) => item.status !== 'running', 15000)
  assert.equal(done.status, 'succeeded', done.error)
  const invocation = JSON.parse(fs.readFileSync(path.join(root, '.fake-invocation.json'), 'utf8'))
  assert.equal(path.resolve(invocation.cwd).toLowerCase(), root.toLowerCase())
  assert.ok(invocation.args.includes('--init') && invocation.args.includes('--print'))
  assert.equal(fs.existsSync(path.join(root, 'openwiki', 'index.md')), true)
  assert.equal(fs.readFileSync(path.join(root, 'index.md'), 'utf8'), rootIndexBefore, 'root wiki files untouched')
  assert.equal(fs.existsSync(path.join(root, 'INSTRUCTIONS.md')), true)

  const listed = JSON.parse((await rawRequest({ port: hub.port, path: '/api/wikis' })).body).wikis
  const after = listed.find((wiki) => wiki.id === id0)
  assert.ok(after, 'project still listed under original id')
  assert.equal(after.id, id0, 'id stable after explicit openwiki init')
  assert.equal(path.resolve(after.wikiDir).toLowerCase(), path.join(root, 'openwiki').toLowerCase(), 'effective dir switched to openwiki')
  assert.equal(after.wikiTargetError, undefined, 'explicit openwiki target is executable')
  const oldPage = await rawRequest({ port: hub.port, path: `/api/wikis/${id0}/page?id=index` })
  assert.equal(oldPage.status, 200, 'old project homepage link still works')
  const search = JSON.parse((await rawRequest({ port: hub.port, path: `/api/wikis/${id0}/search?q=Alpha` })).body)
  assert.ok(search.results.length > 0, 'search uses openwiki content')
  const graph = JSON.parse((await rawRequest({ port: hub.port, path: `/api/wikis/${id0}/graph` })).body).graph
  assert.ok(graph.nodes.length >= 1)
  const hist = JSON.parse((await rawRequest({ port: hub.port, path: '/api/jobs' })).body).jobs
  assert.ok(hist.some((item) => item.id === job.id && item.wikiId === id0), 'task history keeps original id')
  assert.ok(events.some((payload) => payload.wiki === id0), 'reload notification keeps original id')

  // Watcher listens on the new openwiki dir under the same id.
  events.length = 0
  write(path.join(root, 'openwiki', 'watched-r9.md'), '---\ntype: note\ntitle: Watched R9\n---\n\n# Watched R9\n')
  const saw = await waitFor(() => events.some((payload) => payload.wiki === id0), 3000)
  assert.equal(saw, true, 'watcher follows openwiki under same project id')
  await hub.hub.stop()

  const restarted = await startHub(home, 4922, { roots: [root], watch: false })
  const listR = JSON.parse((await rawRequest({ port: restarted.port, path: '/api/wikis' })).body).wikis
  const afterRestart = listR.find((wiki) => path.resolve(wiki.root).toLowerCase() === root.toLowerCase())
  assert.ok(afterRestart)
  assert.equal(afterRestart.id, id0, 'restart keeps id after explicit openwiki')
  assert.equal(path.resolve(afterRestart.wikiDir).toLowerCase(), path.join(root, 'openwiki').toLowerCase())
  const oldPageR = await rawRequest({ port: restarted.port, path: `/api/wikis/${id0}/page?id=index` })
  assert.equal(oldPageR.status, 200, 'old link works after restart')
  const histR = JSON.parse((await rawRequest({ port: restarted.port, path: '/api/jobs' })).body).jobs
  assert.ok(histR.some((item) => item.id === job.id && item.wikiId === id0), 'restart keeps task history aligned')
  await restarted.hub.stop()
})

await test('bugfix r9-3: directly registered docs wiki is not overridden by root-wiki protection', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const { write } = await import('./helpers.mjs')
  const { execFileSync } = await import('node:child_process')
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const root = path.join(tmpRoot, 'r9-3-parent')
  fs.mkdirSync(root, { recursive: true })
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, stdio: 'ignore' })
  write(path.join(root, 'index.md'), '---\nokf_version: "0.1"\n---\n# ROOT CONTENT\n\nROOT BODY\n')
  write(path.join(root, 'INSTRUCTIONS.md'), '# Root instructions\n')
  write(path.join(root, 'root-extra.md'), '---\ntype: note\ntitle: Root Extra\n---\n\n# Root Extra\n\nROOT EXTRA\n')
  const docs = path.join(root, 'docs')
  write(path.join(docs, 'index.md'), '---\nokf_version: "0.1"\n---\n# DOCS CONTENT\n\n- [Docs Extra](docs-extra.md)\n\nDOCS BODY\n')
  write(path.join(docs, 'INSTRUCTIONS.md'), '# Docs instructions\n')
  write(path.join(docs, 'docs-extra.md'), '---\ntype: note\ntitle: Docs Extra\n---\n\n# Docs Extra\n\nDOCS EXTRA\n')
  write(path.join(docs, '.last-update.json'), JSON.stringify({ updatedAt: new Date().toISOString(), command: 'init', status: 'complete' }))
  const rootIndexBefore = fs.readFileSync(path.join(root, 'index.md'), 'utf8')
  const rootInstructionsBefore = fs.readFileSync(path.join(root, 'INSTRUCTIONS.md'), 'utf8')
  const startHub = async (home, port, extra = {}) => {
    const hub = createHub({ home, roots: [], port, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} }, ...extra })
    cleanups.push(() => hub.stop())
    return { hub, port: (await hub.start()).port }
  }
  const home = path.join(tmpRoot, 'r9-3-home')
  const hub = await startHub(home, 4931)
  assert.equal((await rawRequest({ port: hub.port, path: '/api/roots', method: 'POST', body: { path: docs } })).status, 200)
  // Even with a global default pointing elsewhere, the direct docs pin wins.
  assert.equal((await rawRequest({ port: hub.port, path: '/api/settings', method: 'POST', body: { defaults: { wikiDir: 'unrelated' } } })).status, 200)
  const list = JSON.parse((await rawRequest({ port: hub.port, path: '/api/wikis' })).body).wikis
  const entry = list.find((wiki) => path.resolve(wiki.root).toLowerCase() === root.toLowerCase())
  assert.ok(entry, 'parent project discovered from direct docs registration')
  const id0 = entry.id
  assert.equal(path.resolve(entry.wikiDir).toLowerCase(), docs.toLowerCase(), 'effective dir is direct docs, not root')
  assert.equal(entry.initialized, true)
  assert.equal(entry.wikiTargetError, undefined, 'direct docs is executable')
  const page = JSON.parse((await rawRequest({ port: hub.port, path: `/api/wikis/${id0}/page?id=index` })).body).page
  assert.match(page.body, /DOCS CONTENT/)
  assert.equal(/ROOT CONTENT/.test(page.body), false, 'does not show root wiki content')
  const search = JSON.parse((await rawRequest({ port: hub.port, path: `/api/wikis/${id0}/search?q=DOCS%20EXTRA` })).body)
  assert.ok(search.results.length > 0, 'search uses docs')
  const graph = JSON.parse((await rawRequest({ port: hub.port, path: `/api/wikis/${id0}/graph` })).body).graph
  assert.ok(graph.nodes.some((node) => node.id === 'docs-extra'), 'graph uses docs')
  assert.equal(graph.nodes.some((node) => node.id === 'root-extra'), false, 'graph excludes root wiki')

  const upd = await rawRequest({ port: hub.port, path: '/api/jobs', method: 'POST', body: { project: id0, kind: 'update' } })
  assert.equal(upd.status, 202, `docs update accepted: ${upd.body}`)
  const job = JSON.parse(upd.body).job
  assert.equal(path.resolve(job.root).toLowerCase(), root.toLowerCase(), 'CLI cwd is parent')
  assert.equal(path.resolve(job.wikiDir).toLowerCase(), docs.toLowerCase(), 'job wikiDir is docs')
  const done = await waitJob(hub.port, job.id, (item) => item.status !== 'running', 15000)
  assert.equal(done.status, 'succeeded', done.error)
  const invocation = JSON.parse(fs.readFileSync(path.join(root, '.fake-invocation.json'), 'utf8'))
  assert.equal(path.resolve(invocation.cwd).toLowerCase(), root.toLowerCase())
  const flagIndex = invocation.args.indexOf('--wiki-dir')
  assert.ok(flagIndex !== -1 && invocation.args[flagIndex + 1] === 'docs', `CLI argv carries --wiki-dir docs: ${invocation.args}`)
  assert.ok(invocation.args.includes('--update') && invocation.args.includes('--print'))
  assert.equal(fs.existsSync(path.join(docs, 'guide.md')), true, 'update wrote docs/guide.md')
  assert.equal(fs.existsSync(path.join(root, 'guide.md')), false, 'update did not write root')
  assert.equal(fs.readFileSync(path.join(root, 'index.md'), 'utf8'), rootIndexBefore, 'root index untouched')
  assert.equal(fs.readFileSync(path.join(root, 'INSTRUCTIONS.md'), 'utf8'), rootInstructionsBefore, 'root instructions untouched')
  const afterList = JSON.parse((await rawRequest({ port: hub.port, path: '/api/wikis' })).body).wikis
  const after = afterList.find((wiki) => wiki.id === id0)
  assert.ok(after, 'id stable after docs update')
  assert.equal(path.resolve(after.wikiDir).toLowerCase(), docs.toLowerCase())
  await hub.hub.stop()

  // Restart: direct docs pin/identity persist.
  const restarted = await startHub(home, 4932)
  const listR = JSON.parse((await rawRequest({ port: restarted.port, path: '/api/wikis' })).body).wikis
  const afterR = listR.find((wiki) => wiki.id === id0)
  assert.ok(afterR, 'restart keeps direct docs project id')
  assert.equal(path.resolve(afterR.wikiDir).toLowerCase(), docs.toLowerCase())
  assert.match((await rawRequest({ port: restarted.port, path: `/api/wikis/${id0}/page?id=index` })).body, /DOCS CONTENT/)
  await restarted.hub.stop()

  // Without the direct docs registration, root-wiki read-only protection stays.
  const hubB = await startHub(path.join(tmpRoot, 'r9-3-home-b'), 4933, { roots: [root] })
  assert.equal((await rawRequest({ port: hubB.port, path: '/api/settings', method: 'POST', body: { defaults: { wikiDir: 'docs' } } })).status, 200)
  const listB = JSON.parse((await rawRequest({ port: hubB.port, path: '/api/wikis' })).body).wikis
  const rootEntry = listB.find((wiki) => path.resolve(wiki.root).toLowerCase() === root.toLowerCase())
  assert.ok(rootEntry)
  assert.equal(rootEntry.id, id0, 'same project identity whether registered via docs or parent root')
  assert.equal(path.resolve(rootEntry.wikiDir).toLowerCase(), root.toLowerCase(), 'without direct docs pin root-wiki stays read-only')
  assert.match(String(rootEntry.wikiTargetError || ''), /根目录|仅支持浏览/)
  const blocked = await rawRequest({ port: hubB.port, path: '/api/jobs', method: 'POST', body: { project: rootEntry.id, kind: 'update' } })
  assert.equal(blocked.status, 409)
  assert.match(JSON.parse(blocked.body).error, /根目录|仅支持浏览/)
  await hubB.hub.stop()
})


await test('bugfix r10-1: background polling merges config changes written by an independent CLI process', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const { write } = await import('./helpers.mjs')
  const { execFileSync } = await import('node:child_process')
  const cliBin = path.join(ROOT, 'bin', 'openwiki-webgui.mjs')
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const home = path.join(tmpRoot, 'r10-1-home')
  const workspace = path.join(tmpRoot, 'r10-1-workspace')
  const other = path.join(tmpRoot, 'r10-1-other')
  const writeWiki = (dir, marker) => {
    write(path.join(dir, 'index.md'), `---\nokf_version: "0.1"\n---\n# ${marker}\n\n${marker} CONTENT\n`)
    write(path.join(dir, 'INSTRUCTIONS.md'), '# Instructions\n')
    write(path.join(dir, '.last-update.json'), JSON.stringify({ updatedAt: new Date().toISOString(), command: 'init', status: 'complete' }))
  }
  writeWiki(path.join(workspace, 'one', 'openwiki'), 'ONE')
  writeWiki(path.join(other, 'openwiki'), 'OTHER')
  const configFile = path.join(home, 'config.json')
  const readConfig = () => {
    try {
      return JSON.parse(fs.readFileSync(configFile, 'utf8'))
    } catch {
      return null
    }
  }
  const rootNames = (config) => (config.roots || []).map((root) => path.basename(root).toLowerCase()).sort()
  const identityValues = (config) => Object.values(config.identities || {})
  const identityKeyFor = (dir) => {
    try {
      const real = fs.realpathSync.native(dir)
      return process.platform === 'win32' ? real.toLowerCase() : real
    } catch {
      return ''
    }
  }
  const runCli = (...args) => execFileSync(process.execPath, [cliBin, ...args, '--home', home], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, OPENWIKI_WEBGUI_DSH_WORKSPACES: 'off' },
  })

  const hub = createHub({ home, roots: [], port: 4951, watch: true, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  cleanups.push(() => hub.stop())
  const { port } = await hub.start()
  assert.equal((await rawRequest({ port, path: '/api/roots', method: 'POST', body: { path: workspace } })).status, 200)

  // Independent CLI process adds another root while the hub is running.
  runCli('add', other)
  const afterCliAdd = readConfig()
  assert.ok(afterCliAdd, 'config readable after CLI add')
  assert.deepEqual(rootNames(afterCliAdd), ['r10-1-other', 'r10-1-workspace'], `CLI add persisted both roots: ${JSON.stringify(afterCliAdd.roots)}`)
  const identitiesAfterAdd = identityValues(afterCliAdd)
  assert.ok(identitiesAfterAdd.length >= 1, 'initial identity persisted')

  // A new child project makes the running hub auto-persist its specific
  // identity; no local write/action happens — only the background poll.
  const reloadEvents = []
  hub.store.onReload((payload) => reloadEvents.push(payload))
  const eventsBeforeTwo = reloadEvents.length
  writeWiki(path.join(workspace, 'two', 'openwiki'), 'TWO')
  const twoIdentityKey = identityKeyFor(path.join(workspace, 'two'))
  assert.ok(twoIdentityKey, 'canonical identity key computed for new child')
  const keptOther = await waitFor(() => {
    const config = readConfig()
    return (
      config &&
      rootNames(config).includes('r10-1-other') &&
      Object.prototype.hasOwnProperty.call(config.identities || {}, twoIdentityKey) &&
      reloadEvents.length > eventsBeforeTwo
    )
  }, 11000)
  assert.equal(keptOther, true, 'background polling persisted the new child identity and emitted a reload without dropping the CLI-added root')
  const afterPoll = readConfig()
  assert.deepEqual(rootNames(afterPoll), ['r10-1-other', 'r10-1-workspace'], `roots preserved after poll: ${JSON.stringify(afterPoll.roots)}`)
  assert.ok(Object.prototype.hasOwnProperty.call(afterPoll.identities || {}, twoIdentityKey), 'specific new identity persisted')
  for (const oldId of identitiesAfterAdd) assert.ok(identityValues(afterPoll).includes(oldId), 'existing identities preserved')
  const listedOther = await waitFor(async () => {
    const wikis = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
    return wikis.some((wiki) => path.basename(wiki.root).toLowerCase() === 'r10-1-other')
  }, 10000)
  assert.equal(listedOther, true, 'hub picks up the externally added root on a later poll')

  // CLI removal must not be resurrected by a later hub persist.
  runCli('remove', other)
  const afterCliRemove = readConfig()
  assert.deepEqual(rootNames(afterCliRemove), ['r10-1-workspace'], 'CLI remove dropped other')
  writeWiki(path.join(workspace, 'three', 'openwiki'), 'THREE')
  const threeIdentityKey = identityKeyFor(path.join(workspace, 'three'))
  const afterRemovePoll = await waitFor(() => {
    const config = readConfig()
    return config && Object.prototype.hasOwnProperty.call(config.identities || {}, threeIdentityKey)
  }, 11000)
  assert.equal(afterRemovePoll, true, 'new identity persisted after CLI remove')
  const afterRemove = readConfig()
  assert.deepEqual(rootNames(afterRemove), ['r10-1-workspace'], `removed root stays removed: ${JSON.stringify(afterRemove.roots)}`)
  for (const oldId of identityValues(afterPoll)) assert.ok(identityValues(afterRemove).includes(oldId), 'identities preserved after remove')

  // External edits to dshIgnore / wikiDirs are preserved by the next merge.
  const externalIgnore = path.join(tmpRoot, 'r10-1-external-ignored')
  const externalWikiRoot = path.join(tmpRoot, 'r10-1-external-wikiroot')
  const mergedInput = readConfig()
  mergedInput.dshIgnore = [externalIgnore]
  mergedInput.wikiDirs = { [externalWikiRoot]: 'docs' }
  fs.writeFileSync(configFile, JSON.stringify(mergedInput, null, 2))
  writeWiki(path.join(workspace, 'four', 'openwiki'), 'FOUR')
  const fourIdentityKey = identityKeyFor(path.join(workspace, 'four'))
  const fourPersisted = await waitFor(() => {
    const config = readConfig()
    return config && Object.prototype.hasOwnProperty.call(config.identities || {}, fourIdentityKey)
  }, 11000)
  assert.equal(fourPersisted, true, 'fourth identity persisted')
  const afterExternal = readConfig()
  assert.ok((afterExternal.dshIgnore || []).includes(externalIgnore), 'external dshIgnore preserved')
  assert.ok(Object.values(afterExternal.wikiDirs || {}).includes('docs'), 'external wikiDirs preserved')
  assert.deepEqual(rootNames(afterExternal), ['r10-1-workspace'])
  assert.ok(Object.prototype.hasOwnProperty.call(afterExternal.identities || {}, fourIdentityKey))

  // Unreadable config: automatic persist must not overwrite the original bytes.
  const broken = '{ broken config'
  fs.writeFileSync(configFile, broken)
  writeWiki(path.join(workspace, 'five', 'openwiki'), 'FIVE')
  await sleep(5200)
  assert.equal(fs.readFileSync(configFile, 'utf8'), broken, 'corrupt config is never overwritten automatically')
  await hub.stop()
})

await test('bugfix r10-2: junction aliases share one physical project and reject concurrent writes', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const { write } = await import('./helpers.mjs')
  const { createHash } = await import('node:crypto')
  const { execFileSync } = await import('node:child_process')
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const writeWiki = (dir, marker) => {
    write(path.join(dir, 'index.md'), `---\nokf_version: "0.1"\n---\n# ${marker}\n\n- [Extra](extra.md)\n\n${marker} CONTENT\n`)
    write(path.join(dir, 'INSTRUCTIONS.md'), '# Instructions\n')
    write(path.join(dir, 'extra.md'), `---\ntype: note\ntitle: ${marker} Extra\n---\n\n# ${marker} Extra\n\n${marker} EXTRA\n`)
    write(path.join(dir, '.last-update.json'), JSON.stringify({ updatedAt: new Date().toISOString(), command: 'init', status: 'complete' }))
  }
  const repo = makeGitRepo(path.join(tmpRoot, 'r10-2-repo'), '2'.repeat(40))
  writeWiki(path.join(repo, 'openwiki'), 'JUNCTION-REPO')
  fs.writeFileSync(path.join(repo, '__fake_slow__'), '1')
  const aliasRoot = path.join(tmpRoot, 'r10-2-alias')
  fs.symlinkSync(repo, aliasRoot, 'junction')
  const removeAlias = () => {
    try {
      fs.rmdirSync(aliasRoot)
    } catch {}
  }
  cleanups.push(removeAlias)

  const hub = createHub({ home: path.join(tmpRoot, 'r10-2-home'), roots: [], port: 4952, watch: false, maxConcurrentJobs: 3, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  cleanups.push(() => hub.stop())
  const { port } = await hub.start()
  assert.equal((await rawRequest({ port, path: '/api/roots', method: 'POST', body: { path: repo } })).status, 200)
  assert.equal((await rawRequest({ port, path: '/api/roots', method: 'POST', body: { path: aliasRoot } })).status, 200)
  const wikis = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
  const matching = wikis.filter((wiki) => {
    const dir = path.resolve(wiki.wikiDir).toLowerCase()
    return dir === path.resolve(repo, 'openwiki').toLowerCase() || dir === path.join(fs.realpathSync.native(aliasRoot), 'openwiki').toLowerCase()
  })
  assert.equal(matching.length, 1, `junction alias must not create a second project: ${matching.map((w) => `${w.id}:${w.root}`).join(' | ')}`)
  const entry = matching[0]
  const legacyKey = process.platform === 'win32' ? path.resolve(repo, 'openwiki').toLowerCase() : path.resolve(repo, 'openwiki')
  const expectedId = createHash('sha1').update(legacyKey).digest('hex').slice(0, 10)
  assert.equal(entry.id, expectedId, 'existing project id stays byte-compatible')
  assert.equal(path.resolve(entry.wikiDir).toLowerCase(), path.resolve(repo, 'openwiki').toLowerCase())

  const first = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: entry.id, kind: 'update' } })
  assert.equal(first.status, 202, first.body)
  const firstJob = JSON.parse(first.body).job
  const second = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: entry.id, kind: 'update' } })
  assert.equal(second.status, 409, `duplicate update through junction must conflict: ${second.body}`)
  assert.equal(JSON.parse(second.body).job.id, firstJob.id, 'conflict reports the running job')
  // Even addressing the alias path resolves to the same physical target.
  const third = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: aliasRoot, kind: 'update' } })
  assert.equal(third.status, 409, 'alias path request conflicts with running job')
  const running = JSON.parse((await rawRequest({ port, path: '/api/jobs' })).body).jobs.filter((job) => job.status === 'running')
  assert.equal(running.length, 1, 'only one conflicting job runs')
  const done = await waitJob(port, firstJob.id, (job) => job.status !== 'running', 20000)
  assert.equal(done.status, 'succeeded', done.error)
  assert.equal(fs.existsSync(path.join(repo, 'openwiki', 'guide.md')), true, 'update wrote to the physical repo')
  fs.rmSync(path.join(repo, '__fake_slow__'), { force: true })
  await hub.stop()

  // Different linked worktrees remain independent projects that can run concurrently.
  const main = path.join(tmpRoot, 'r10-2-main')
  fs.mkdirSync(main, { recursive: true })
  const git = (args, cwd) => execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
  })
  git(['init', '-q', '-b', 'main'], main)
  write(path.join(main, 'README.md'), '# main\n')
  git(['add', '.'], main)
  git(['-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-qm', 'init'], main)
  const wt = path.join(tmpRoot, 'r10-2-wt')
  git(['worktree', 'add', '-q', '-b', 'wt10', wt], main)
  writeWiki(path.join(main, 'openwiki'), 'MAIN-WT')
  writeWiki(path.join(wt, 'openwiki'), 'LINKED-WT')
  fs.writeFileSync(path.join(main, '__fake_slow__'), '1')
  fs.writeFileSync(path.join(wt, '__fake_slow__'), '1')
  const hub2 = createHub({ home: path.join(tmpRoot, 'r10-2-home2'), roots: [main, wt], port: 4953, watch: false, maxConcurrentJobs: 3, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  cleanups.push(() => hub2.stop())
  const p2 = (await hub2.start()).port
  const wikis2 = JSON.parse((await rawRequest({ port: p2, path: '/api/wikis' })).body).wikis
  const eMain = wikis2.find((wiki) => path.resolve(wiki.root).toLowerCase() === main.toLowerCase())
  const eWt = wikis2.find((wiki) => path.resolve(wiki.root).toLowerCase() === wt.toLowerCase())
  assert.ok(eMain && eWt, 'main repo and linked worktree listed independently')
  assert.notEqual(eMain.id, eWt.id, 'worktrees keep distinct identities')
  const j1 = await rawRequest({ port: p2, path: '/api/jobs', method: 'POST', body: { project: eMain.id, kind: 'update' } })
  const j2 = await rawRequest({ port: p2, path: '/api/jobs', method: 'POST', body: { project: eWt.id, kind: 'update' } })
  assert.equal(j1.status, 202, j1.body)
  assert.equal(j2.status, 202, `worktree can run concurrently with main: ${j2.body}`)
  const d1 = await waitJob(p2, JSON.parse(j1.body).job.id, (job) => job.status !== 'running', 20000)
  const d2 = await waitJob(p2, JSON.parse(j2.body).job.id, (job) => job.status !== 'running', 20000)
  assert.equal(d1.status, 'succeeded', d1.error)
  assert.equal(d2.status, 'succeeded', d2.error)
  await hub2.stop()

  // Removing only the temporary junction must never touch the target repository.
  removeAlias()
  assert.equal(fs.existsSync(aliasRoot), false, 'junction removed')
  assert.equal(fs.existsSync(path.join(repo, 'openwiki', 'index.md')), true, 'junction target intact after cleanup')
  assert.equal(fs.existsSync(path.join(repo, 'openwiki', 'guide.md')), true)
})

await test('bugfix r10-3: upgrading a v0.5.0 config keeps project ids, links and job history', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const { write } = await import('./helpers.mjs')
  const { execFileSync } = await import('node:child_process')
  const { pathToFileURL } = await import('node:url')
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const git = (args, cwd) => execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
  })
  const initRepo = (dir) => {
    fs.mkdirSync(dir, { recursive: true })
    git(['init', '-q', '-b', 'main'], dir)
    write(path.join(dir, 'README.md'), '# readme\n')
    git(['add', '.'], dir)
    git(['-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-qm', 'init'], dir)
    return dir
  }
  const writeWiki = (dir, marker) => {
    write(path.join(dir, 'index.md'), `---\nokf_version: "0.1"\n---\n# ${marker}\n\n- [Extra](extra.md)\n\n${marker} BODY\n`)
    write(path.join(dir, 'INSTRUCTIONS.md'), '# Instructions\n')
    write(path.join(dir, 'extra.md'), `---\ntype: note\ntitle: ${marker} Extra\n---\n\n# ${marker} Extra\n\n${marker} EXTRA\n`)
    write(path.join(dir, '.last-update.json'), JSON.stringify({ updatedAt: new Date().toISOString(), command: 'init', status: 'complete' }))
  }

  // Extract the real v0.5.0 (6887435) implementation into an isolated folder.
  const oldSource = path.join(tmpRoot, 'r10-3-old-v050')
  const tree = execFileSync('git', ['ls-tree', '-r', '--name-only', '6887435', '--', 'lib', 'package.json'], { cwd: ROOT, encoding: 'utf8' })
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  for (const rel of tree) {
    const content = execFileSync('git', ['show', `6887435:${rel}`], { cwd: ROOT, maxBuffer: 32 * 1024 * 1024 })
    const out = path.join(oldSource, rel)
    fs.mkdirSync(path.dirname(out), { recursive: true })
    fs.writeFileSync(out, content)
  }
  const oldHubModule = await import(pathToFileURL(path.join(oldSource, 'lib', 'hub.mjs')).href)

  // Structure 1: root wiki AND nested openwiki wiki (the reported regression).
  const repoBoth = initRepo(path.join(tmpRoot, 'r10-3-repo-both'))
  writeWiki(repoBoth, 'BOTH-ROOT')
  writeWiki(path.join(repoBoth, 'openwiki'), 'BOTH-NESTED')
  // Structure 2: ordinary nested wiki only.
  const repoNested = initRepo(path.join(tmpRoot, 'r10-3-repo-nested'))
  writeWiki(path.join(repoNested, 'openwiki'), 'NESTED-ONLY')
  // Structure 3: root-level wiki only.
  const repoRoot = initRepo(path.join(tmpRoot, 'r10-3-repo-root'))
  writeWiki(repoRoot, 'ROOT-ONLY')

  const home = path.join(tmpRoot, 'r10-3-home')
  const oldHub = oldHubModule.createHub({ home, roots: [], port: 4961, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  let oldPort
  const oldEntries = new Map()
  try {
    oldPort = (await oldHub.start()).port
    // Register through the HTTP API like a real user so the old version writes config.json.
    for (const repo of [repoBoth, repoNested, repoRoot]) {
      assert.equal((await rawRequest({ port: oldPort, path: '/api/roots', method: 'POST', body: { path: repo } })).status, 200)
    }
    const oldList = JSON.parse((await rawRequest({ port: oldPort, path: '/api/wikis' })).body).wikis
    for (const repo of [repoBoth, repoNested, repoRoot]) {
      const entry = oldList.find((wiki) => path.resolve(wiki.root).toLowerCase() === repo.toLowerCase())
      assert.ok(entry, `old version discovered ${path.basename(repo)}`)
      oldEntries.set(repo.toLowerCase(), { id: entry.id, wikiDir: entry.wikiDir, name: entry.name })
      const oldPage = await rawRequest({ port: oldPort, path: `/api/wikis/${entry.id}/page?id=index` })
      assert.equal(oldPage.status, 200, `old page readable for ${path.basename(repo)}`)
    }
    // Run real updates through the old hub to create authentic jobs.json history.
    // (v0.5.0 itself refused updates for a root-level wiki, so those only have a
    // browsing link; nested-wiki projects carry real legacy task history.)
    const oldJobIds = []
    for (const repo of [repoBoth, repoNested]) {
      const entry = oldEntries.get(repo.toLowerCase())
      const res = await rawRequest({ port: oldPort, path: '/api/jobs', method: 'POST', body: { project: entry.id, kind: 'update' } })
      assert.equal(res.status, 202, `old update accepted: ${res.body}`)
      const job = JSON.parse(res.body).job
      const done = await waitJob(oldPort, job.id, (item) => item.status !== 'running', 15000)
      assert.equal(done.status, 'succeeded', done.error)
      oldJobIds.push(done.id)
    }
    const oldHistory = JSON.parse((await rawRequest({ port: oldPort, path: '/api/jobs' })).body).jobs
    assert.ok(oldJobIds.every((id) => oldHistory.some((job) => job.id === id)), 'old jobs.json history recorded')
  } finally {
    await oldHub.stop()
  }
  const oldConfigRaw = fs.readFileSync(path.join(home, 'config.json'), 'utf8')
  const oldConfig = JSON.parse(oldConfigRaw)
  assert.equal(Object.prototype.hasOwnProperty.call(oldConfig, 'identities'), false, 'v0.5.0 config has no identities field')
  const oldJobs = JSON.parse(fs.readFileSync(path.join(home, 'jobs.json'), 'utf8')).jobs
  assert.equal(oldJobs.length, 2, 'two legacy jobs persisted')

  const startCurrent = async (port) => {
    const hub = createHub({ home, roots: [], port, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
    cleanups.push(() => hub.stop())
    return { hub, port: (await hub.start()).port }
  }
  const verifyUpgraded = async (port, label) => {
    const wikis = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
    for (const repo of [repoBoth, repoNested, repoRoot]) {
      const oldEntry = oldEntries.get(repo.toLowerCase())
      const entry = wikis.find((wiki) => path.resolve(wiki.root).toLowerCase() === repo.toLowerCase())
      assert.ok(entry, `${label}: ${path.basename(repo)} still listed`)
      assert.equal(entry.id, oldEntry.id, `${label}: ${path.basename(repo)} keeps legacy id`)
      assert.equal(path.resolve(entry.wikiDir).toLowerCase(), path.resolve(oldEntry.wikiDir).toLowerCase(), `${label}: ${path.basename(repo)} keeps wikiDir`)
      const page = await rawRequest({ port, path: `/api/wikis/${oldEntry.id}/page?id=index` })
      assert.equal(page.status, 200, `${label}: old ${path.basename(repo)} page link works`)
      assert.match(page.body, /CONTENT|BODY/, `${label}: page body readable`)
    }
    const jobs = JSON.parse((await rawRequest({ port, path: '/api/jobs' })).body).jobs
    assert.equal(jobs.length, 2, `${label}: legacy job history preserved`)
    for (const job of jobs) {
      const repo = job.root ? path.resolve(job.root).toLowerCase() : ''
      const expected = oldEntries.get(repo)
      if (expected) assert.equal(job.wikiId, expected.id, `${label}: legacy job wikiId matches current project id`)
    }
  }

  const first = await startCurrent(4962)
  await verifyUpgraded(first.port, 'upgrade')
  const migratedConfig = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'))
  assert.ok(migratedConfig.identities && Object.keys(migratedConfig.identities).length >= 3, 'identities migrated and persisted without clearing config')
  assert.ok((migratedConfig.roots || []).length === 3, 'original roots preserved')
  await first.hub.stop()

  const second = await startCurrent(4963)
  await verifyUpgraded(second.port, 'restart')

  // Remove and re-add: old links stop resolving while absent, then regain identity.
  const bothOld = oldEntries.get(repoBoth.toLowerCase())
  assert.equal((await rawRequest({ port: second.port, path: '/api/roots/remove', method: 'POST', body: { path: repoBoth } })).status, 200)
  const gonePage = await rawRequest({ port: second.port, path: `/api/wikis/${bothOld.id}/page?id=index` })
  assert.equal(gonePage.status, 404, 'removed project old link does not resolve to another project')
  assert.equal((await rawRequest({ port: second.port, path: '/api/roots', method: 'POST', body: { path: repoBoth } })).status, 200)
  await verifyUpgraded(second.port, 'readded')
  await second.hub.stop()
})


await test('bugfix r11-1: config persistence failures fail the operation, roll back memory and preserve corrupt files', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const { write } = await import('./helpers.mjs')
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const cliBin = path.join(ROOT, 'bin', 'openwiki-webgui.mjs')
  const writeWiki = (dir, marker) => {
    write(path.join(dir, 'index.md'), `---\nokf_version: "0.1"\n---\n# ${marker}\n\n${marker} BODY\n`)
    write(path.join(dir, 'INSTRUCTIONS.md'), '# Instructions\n')
    write(path.join(dir, '.last-update.json'), JSON.stringify({ updatedAt: new Date().toISOString(), command: 'init', status: 'complete' }))
  }
  const repoA = makeGitRepo(path.join(tmpRoot, 'r11-1-repo-a'), '1'.repeat(40))
  writeWiki(path.join(repoA, 'openwiki'), 'REPO-A')
  const repoB = makeGitRepo(path.join(tmpRoot, 'r11-1-repo-b'), '2'.repeat(40))
  writeWiki(path.join(repoB, 'openwiki'), 'REPO-B')

  // A) Corrupt config: API + CLI must fail without overwriting the raw file.
  const homeA = path.join(tmpRoot, 'r11-1-home-a')
  fs.mkdirSync(homeA, { recursive: true })
  const broken = '{ broken config r11'
  fs.writeFileSync(path.join(homeA, 'config.json'), broken)
  const hubA = createHub({ home: homeA, roots: [], port: 4971, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  cleanups.push(() => hubA.stop())
  const pA = (await hubA.start()).port
  const addBad = await rawRequest({ port: pA, path: '/api/roots', method: 'POST', body: { path: repoA } })
  assert.ok(addBad.status >= 400, `corrupt config add must fail: ${addBad.status} ${addBad.body}`)
  const addBadBody = JSON.parse(addBad.body)
  assert.equal(addBadBody.ok, false)
  assert.match(addBadBody.error, /保存配置失败|配置|锁/)
  assert.equal(fs.readFileSync(path.join(homeA, 'config.json'), 'utf8'), broken, 'corrupt config bytes preserved')
  const rootsBad = JSON.parse((await rawRequest({ port: pA, path: '/api/roots' })).body)
  assert.equal(rootsBad.roots.length, 0, 'failed add not kept in memory')
  assert.equal(JSON.parse((await rawRequest({ port: pA, path: '/api/wikis' })).body).wikis.some((wiki) => path.resolve(wiki.root).toLowerCase() === repoA.toLowerCase()), false, 'failed add not listed')
  const cliBad = spawnSync(process.execPath, [cliBin, 'add', repoA, '--home', homeA], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, OPENWIKI_WEBGUI_DSH_WORKSPACES: 'off' },
  })
  assert.notEqual(cliBad.status, 0, 'CLI add exits non-zero on config failure')
  assert.match(`${cliBad.stderr || ''}${cliBad.stdout || ''}`, /保存配置失败|配置/)
  assert.equal(fs.readFileSync(path.join(homeA, 'config.json'), 'utf8'), broken, 'CLI failure also preserves corrupt config')
  // Repair config and retry: both API and CLI succeed again.
  fs.writeFileSync(path.join(homeA, 'config.json'), JSON.stringify({ version: 1, roots: [], dshIgnore: [], wikiDirs: {}, identities: {} }))
  const recovered = await rawRequest({ port: pA, path: '/api/roots', method: 'POST', body: { path: repoA } })
  assert.equal(recovered.status, 200, recovered.body)
  assert.equal(JSON.parse(recovered.body).added, true)
  const diskA = JSON.parse(fs.readFileSync(path.join(homeA, 'config.json'), 'utf8'))
  assert.ok(diskA.roots.some((root) => path.resolve(root).toLowerCase() === repoA.toLowerCase()), 'recovered add persisted')
  const cliGood = spawnSync(process.execPath, [cliBin, 'add', repoB, '--home', homeA], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, OPENWIKI_WEBGUI_DSH_WORKSPACES: 'off' },
  })
  assert.equal(cliGood.status, 0, `${cliGood.stdout} ${cliGood.stderr}`)
  const diskA2 = JSON.parse(fs.readFileSync(path.join(homeA, 'config.json'), 'utf8'))
  assert.equal(diskA2.roots.length, 2, 'CLI add works after recovery')
  await hubA.stop()

  // B) Occupied config lock: both API and CLI time out with an explicit reason.
  const homeB = path.join(tmpRoot, 'r11-1-home-b')
  fs.mkdirSync(homeB, { recursive: true })
  fs.writeFileSync(path.join(homeB, 'config.json'), JSON.stringify({ version: 1, roots: [], dshIgnore: [], wikiDirs: {}, identities: {} }))
  const lockB = path.join(homeB, 'config.json.lock')
  fs.writeFileSync(lockB, 'held by another process')
  const hubB = createHub({ home: homeB, roots: [], port: 4972, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  cleanups.push(() => hubB.stop())
  const pB = (await hubB.start()).port
  const t0 = Date.now()
  const addLocked = await rawRequest({ port: pB, path: '/api/roots', method: 'POST', body: { path: repoA } })
  const elapsed = Date.now() - t0
  assert.ok(addLocked.status >= 400, `lock timeout add fails: ${addLocked.status} ${addLocked.body}`)
  const lockedBody = JSON.parse(addLocked.body)
  assert.equal(lockedBody.ok, false)
  assert.match(lockedBody.error, /锁|超时/)
  assert.ok(elapsed < 5000, `lock wait is bounded (${elapsed}ms)`)
  assert.equal(fs.existsSync(lockB), true, 'a lock we did not own is left alone')
  const diskB = JSON.parse(fs.readFileSync(path.join(homeB, 'config.json'), 'utf8'))
  assert.equal(diskB.roots.length, 0, 'lock failure persisted nothing')
  assert.equal(JSON.parse((await rawRequest({ port: pB, path: '/api/roots' })).body).roots.length, 0, 'lock failure rolled back memory')
  const cliLocked = spawnSync(process.execPath, [cliBin, 'add', repoA, '--home', homeB], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, OPENWIKI_WEBGUI_DSH_WORKSPACES: 'off' },
  })
  assert.notEqual(cliLocked.status, 0, 'CLI exits non-zero on lock timeout')
  assert.match(`${cliLocked.stderr || ''}${cliLocked.stdout || ''}`, /锁|超时/)
  fs.unlinkSync(lockB)
  const addUnlocked = await rawRequest({ port: pB, path: '/api/roots', method: 'POST', body: { path: repoA } })
  assert.equal(addUnlocked.status, 200, addUnlocked.body)
  assert.equal(JSON.parse(addUnlocked.body).added, true)
  await hubB.stop()

  // C) Wiki-dir preference save failure: CLI generation succeeds, but the
  //    job reports the config failure explicitly and does not keep stale preference.
  const repoC = makeGitRepo(path.join(tmpRoot, 'r11-1-repo-c'), '3'.repeat(40))
  const homeC = path.join(tmpRoot, 'r11-1-home-c')
  const hubC = createHub({ home: homeC, roots: [], port: 4973, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  cleanups.push(() => hubC.stop())
  const pC = (await hubC.start()).port
  assert.equal((await rawRequest({ port: pC, path: '/api/roots', method: 'POST', body: { path: repoC } })).status, 200)
  const entryC = JSON.parse((await rawRequest({ port: pC, path: '/api/wikis' })).body).wikis
    .find((wiki) => path.resolve(wiki.root).toLowerCase() === repoC.toLowerCase())
  assert.ok(entryC)
  const lockC = path.join(homeC, 'config.json.lock')
  fs.writeFileSync(lockC, 'held during job')
  const initRes = await rawRequest({ port: pC, path: '/api/jobs', method: 'POST', body: { project: entryC.id, kind: 'init', options: { wikiDir: 'docs' } } })
  assert.equal(initRes.status, 202, initRes.body)
  const initJob = JSON.parse(initRes.body).job
  const done = await waitJob(pC, initJob.id, (job) => job.status !== 'running', 12000)
  assert.equal(done.status, 'succeeded', done.error)
  assert.match(String(done.warning || ''), /偏好保存失败|保存配置失败|锁/)
  assert.equal(done.configSaved, false)
  assert.equal(done.result && done.result.preferenceSaved, false)
  assert.equal(fs.existsSync(path.join(repoC, 'docs', 'index.md')), true, 'CLI output still generated')
  assert.equal(hubC.store.getWikiDir(repoC), '', 'failed preference not kept in memory')
  const diskC = JSON.parse(fs.readFileSync(path.join(homeC, 'config.json'), 'utf8'))
  assert.equal(Object.values(diskC.wikiDirs || {}).includes('docs'), false, 'failed preference not persisted')
  fs.unlinkSync(lockC)
})

await test('bugfix r11-2: removing a junction alias or unregistered path never deletes other registrations', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const { write } = await import('./helpers.mjs')
  const { execFileSync } = await import('node:child_process')
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const cliBin = path.join(ROOT, 'bin', 'openwiki-webgui.mjs')
  const writeWiki = (dir, marker) => {
    write(path.join(dir, 'index.md'), `---\nokf_version: "0.1"\n---\n# ${marker}\n\n${marker} BODY\n`)
    write(path.join(dir, 'INSTRUCTIONS.md'), '# Instructions\n')
    write(path.join(dir, '.last-update.json'), JSON.stringify({ updatedAt: new Date().toISOString(), command: 'init', status: 'complete' }))
  }
  const repo = makeGitRepo(path.join(tmpRoot, 'r11-2-repo'), '4'.repeat(40))
  writeWiki(path.join(repo, 'openwiki'), 'JUNCTION-REMOVE')
  const alias = path.join(tmpRoot, 'r11-2-alias')
  fs.symlinkSync(repo, alias, 'junction')
  cleanups.push(() => {
    try {
      fs.rmdirSync(alias)
    } catch {}
  })
  const rootsOf = (home) => JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).roots || []

  // 1) Register repo then alias; removing exact alias keeps repo and project usable.
  const home1 = path.join(tmpRoot, 'r11-2-home1')
  const hub1 = createHub({ home: home1, roots: [], port: 4981, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  cleanups.push(() => hub1.stop())
  const p1 = (await hub1.start()).port
  assert.equal((await rawRequest({ port: p1, path: '/api/roots', method: 'POST', body: { path: repo } })).status, 200)
  assert.equal((await rawRequest({ port: p1, path: '/api/roots', method: 'POST', body: { path: alias } })).status, 200)
  assert.equal(rootsOf(home1).length, 2, 'both registration paths kept in config')
  const remAlias = await rawRequest({ port: p1, path: '/api/roots/remove', method: 'POST', body: { path: alias } })
  assert.equal(remAlias.status, 200, remAlias.body)
  assert.equal(JSON.parse(remAlias.body).removed, true)
  assert.deepEqual(rootsOf(home1).map((r) => path.resolve(r).toLowerCase()), [path.resolve(repo).toLowerCase()], 'only alias registration removed')
  const afterRem1 = JSON.parse((await rawRequest({ port: p1, path: '/api/wikis' })).body).wikis
  const entry1 = afterRem1.find((wiki) => path.resolve(wiki.root).toLowerCase() === repo.toLowerCase())
  assert.ok(entry1, 'physical project still listed via repo')
  const page1 = await rawRequest({ port: p1, path: `/api/wikis/${entry1.id}/page?id=index` })
  assert.equal(page1.status, 200)
  assert.match(page1.body, /JUNCTION-REMOVE/)
  const upd1 = await rawRequest({ port: p1, path: '/api/jobs', method: 'POST', body: { project: entry1.id, kind: 'update' } })
  assert.equal(upd1.status, 202, upd1.body)
  const done1 = await waitJob(p1, JSON.parse(upd1.body).job.id, (job) => job.status !== 'running', 15000)
  assert.equal(done1.status, 'succeeded', done1.error)
  assert.equal(fs.existsSync(path.join(repo, 'openwiki', 'guide.md')), true, 'update still writes real repo')
  // Restart keeps only repo and still browses/updates.
  await hub1.stop()
  const hub1r = createHub({ home: home1, roots: [], port: 4982, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  cleanups.push(() => hub1r.stop())
  const p1r = (await hub1r.start()).port
  const restarted1 = JSON.parse((await rawRequest({ port: p1r, path: '/api/wikis' })).body).wikis
    .find((wiki) => path.resolve(wiki.root).toLowerCase() === repo.toLowerCase())
  assert.ok(restarted1, 'repo survives restart after alias removal')
  assert.equal(rootsOf(home1).length, 1)
  // Remove last registration: project disappears, old link 404, files untouched.
  const remLast = await rawRequest({ port: p1r, path: '/api/roots/remove', method: 'POST', body: { path: repo } })
  assert.equal(JSON.parse(remLast.body).removed, true)
  assert.equal(rootsOf(home1).length, 0)
  const gone = await rawRequest({ port: p1r, path: `/api/wikis/${restarted1.id}/page?id=index` })
  assert.equal(gone.status, 404)
  assert.equal(fs.existsSync(path.join(repo, 'openwiki', 'index.md')), true, 'project files untouched')
  await hub1r.stop()

  // 2) Unregistered alias must not remove the registered repo.
  const home2 = path.join(tmpRoot, 'r11-2-home2')
  const hub2 = createHub({ home: home2, roots: [repo], port: 4983, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  cleanups.push(() => hub2.stop())
  const p2 = (await hub2.start()).port
  const badRemove = await rawRequest({ port: p2, path: '/api/roots/remove', method: 'POST', body: { path: alias } })
  assert.equal(badRemove.status, 200)
  assert.equal(JSON.parse(badRemove.body).removed, false, 'unregistered alias is not reported removed')
  const roots2 = JSON.parse((await rawRequest({ port: p2, path: '/api/roots' })).body).roots
  assert.equal(roots2.length, 1)
  assert.equal(path.resolve(roots2[0]).toLowerCase(), path.resolve(repo).toLowerCase(), 'registered repo untouched')
  const page2 = await rawRequest({ port: p2, path: `/api/wikis/${JSON.parse((await rawRequest({ port: p2, path: '/api/wikis' })).body).wikis.find((w) => path.resolve(w.root).toLowerCase() === repo.toLowerCase()).id}/page?id=index` })
  assert.equal(page2.status, 200)
  await hub2.stop()

  // 3) Reverse order (alias then repo): removing repo keeps alias usable.
  const home3 = path.join(tmpRoot, 'r11-2-home3')
  const hub3 = createHub({ home: home3, roots: [], port: 4984, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  cleanups.push(() => hub3.stop())
  const p3 = (await hub3.start()).port
  assert.equal((await rawRequest({ port: p3, path: '/api/roots', method: 'POST', body: { path: alias } })).status, 200)
  assert.equal((await rawRequest({ port: p3, path: '/api/roots', method: 'POST', body: { path: repo } })).status, 200)
  assert.equal(rootsOf(home3).length, 2)
  const remRepo = await rawRequest({ port: p3, path: '/api/roots/remove', method: 'POST', body: { path: repo } })
  assert.equal(JSON.parse(remRepo.body).removed, true)
  assert.deepEqual(rootsOf(home3).map((r) => path.resolve(r).toLowerCase()), [path.resolve(alias).toLowerCase()], 'only repo registration removed')
  const list3 = JSON.parse((await rawRequest({ port: p3, path: '/api/wikis' })).body).wikis
  const entry3 = list3.find((wiki) => {
    try {
      return fs.realpathSync.native(wiki.wikiDir).toLowerCase() === path.join(fs.realpathSync.native(alias), 'openwiki').toLowerCase()
    } catch {
      return false
    }
  })
  assert.ok(entry3, 'project still listed via alias')
  const page3 = await rawRequest({ port: p3, path: `/api/wikis/${entry3.id}/page?id=index` })
  assert.equal(page3.status, 200)
  assert.match(page3.body, /JUNCTION-REMOVE/)
  const upd3 = await rawRequest({ port: p3, path: '/api/jobs', method: 'POST', body: { project: entry3.id, kind: 'update' } })
  assert.equal(upd3.status, 202, upd3.body)
  const done3 = await waitJob(p3, JSON.parse(upd3.body).job.id, (job) => job.status !== 'running', 15000)
  assert.equal(done3.status, 'succeeded', done3.error)
  await hub3.stop()

  // 4) Remove by project id removes all registration sources of that project.
  const home4 = path.join(tmpRoot, 'r11-2-home4')
  const hub4 = createHub({ home: home4, roots: [], port: 4985, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  cleanups.push(() => hub4.stop())
  const p4 = (await hub4.start()).port
  assert.equal((await rawRequest({ port: p4, path: '/api/roots', method: 'POST', body: { path: repo } })).status, 200)
  assert.equal((await rawRequest({ port: p4, path: '/api/roots', method: 'POST', body: { path: alias } })).status, 200)
  const list4 = JSON.parse((await rawRequest({ port: p4, path: '/api/wikis' })).body).wikis
  const entry4 = list4.find((wiki) => path.resolve(wiki.root).toLowerCase() === repo.toLowerCase())
  const remId = await rawRequest({ port: p4, path: '/api/roots/remove', method: 'POST', body: { path: entry4.id } })
  assert.equal(JSON.parse(remId.body).removed, true)
  assert.equal(rootsOf(home4).length, 0, 'id removal clears all registration aliases')
  await hub4.stop()

  // 5) CLI remove alias only removes alias.
  const home5 = path.join(tmpRoot, 'r11-2-home5')
  const cliAddRepo = spawnSync(process.execPath, [cliBin, 'add', repo, '--home', home5], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, OPENWIKI_WEBGUI_DSH_WORKSPACES: 'off' } })
  assert.equal(cliAddRepo.status, 0, cliAddRepo.stderr)
  const cliAddAlias = spawnSync(process.execPath, [cliBin, 'add', alias, '--home', home5], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, OPENWIKI_WEBGUI_DSH_WORKSPACES: 'off' } })
  assert.equal(cliAddAlias.status, 0, cliAddAlias.stderr)
  assert.equal(rootsOf(home5).length, 2)
  const cliRemoveAlias = spawnSync(process.execPath, [cliBin, 'remove', alias, '--home', home5], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, OPENWIKI_WEBGUI_DSH_WORKSPACES: 'off' } })
  assert.equal(cliRemoveAlias.status, 0, cliRemoveAlias.stderr)
  assert.deepEqual(rootsOf(home5).map((r) => path.resolve(r).toLowerCase()), [path.resolve(repo).toLowerCase()])

  // Cleanup only removes the temporary junction; target repository stays intact.
  fs.rmdirSync(alias)
  assert.equal(fs.existsSync(path.join(repo, 'openwiki', 'index.md')), true, 'target repo intact after junction cleanup')
})

await test('bugfix r11-3: poller syncs externally added/removed roots without any local write trigger', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const { write } = await import('./helpers.mjs')
  const { execFileSync } = await import('node:child_process')
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const cliBin = path.join(ROOT, 'bin', 'openwiki-webgui.mjs')
  const home = path.join(tmpRoot, 'r11-3-home')
  const ws = path.join(tmpRoot, 'r11-3-ws')
  const other = path.join(tmpRoot, 'r11-3-other')
  const writeWiki = (dir, marker) => {
    write(path.join(dir, 'index.md'), `---\nokf_version: "0.1"\n---\n# ${marker}\n\n${marker} BODY\n`)
    write(path.join(dir, 'INSTRUCTIONS.md'), '# Instructions\n')
    write(path.join(dir, '.last-update.json'), JSON.stringify({ updatedAt: new Date().toISOString(), command: 'init', status: 'complete' }))
  }
  writeWiki(path.join(ws, 'one', 'openwiki'), 'WS-ONE')
  writeWiki(path.join(other, 'openwiki'), 'OTHER-PROJECT')
  const runCli = (...args) => execFileSync(process.execPath, [cliBin, ...args, '--home', home], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, OPENWIKI_WEBGUI_DSH_WORKSPACES: 'off' },
  })
  const configFile = path.join(home, 'config.json')
  const hub = createHub({ home, roots: [], port: 4986, watch: true, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  cleanups.push(() => hub.stop())
  const { port } = await hub.start()
  assert.equal((await rawRequest({ port, path: '/api/roots', method: 'POST', body: { path: ws } })).status, 200)
  const events = []
  hub.store.onReload((payload) => events.push(payload))

  // External add with no other action at all.
  runCli('add', other)
  const addedSeen = await waitFor(async () => {
    const roots = JSON.parse((await rawRequest({ port, path: '/api/roots' })).body).roots
    const wikis = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
    return (
      roots.some((root) => path.resolve(root).toLowerCase() === other.toLowerCase()) &&
      wikis.some((wiki) => path.basename(wiki.root).toLowerCase() === 'r11-3-other') &&
      events.some((event) => event.wiki === '*')
    )
  }, 11000)
  assert.equal(addedSeen, true, 'external CLI add synced by background poll and broadcast')
  const rawAfterAdd = fs.readFileSync(configFile, 'utf8')
  const eventCountAfterAdd = events.length
  await sleep(4600)
  assert.equal(fs.readFileSync(configFile, 'utf8'), rawAfterAdd, 'stable poll does not rewrite config')
  assert.equal(events.length, eventCountAfterAdd, 'stable poll does not repeat broadcasts')

  // External remove (ws) with no local writes.
  runCli('remove', ws)
  const removedSeen = await waitFor(async () => {
    const roots = JSON.parse((await rawRequest({ port, path: '/api/roots' })).body).roots
    const wikis = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
    return (
      roots.length === 1 &&
      path.resolve(roots[0]).toLowerCase() === other.toLowerCase() &&
      wikis.some((wiki) => path.basename(wiki.root).toLowerCase() === 'r11-3-other') &&
      wikis.some((wiki) => path.resolve(wiki.root).toLowerCase() === ws.toLowerCase()) === false &&
      events.length > eventCountAfterAdd
    )
  }, 11000)
  assert.equal(removedSeen, true, 'external CLI remove synced by background poll')
  const rootsRemoved = JSON.parse((await rawRequest({ port, path: '/api/roots' })).body).roots
  assert.deepEqual(rootsRemoved.map((r) => path.resolve(r).toLowerCase()), [path.resolve(other).toLowerCase()])

  // External re-add recovers ws.
  const eventCountBeforeReadd = events.length
  runCli('add', ws)
  const readdedSeen = await waitFor(async () => {
    const roots = JSON.parse((await rawRequest({ port, path: '/api/roots' })).body).roots
    const wikis = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
    return (
      roots.some((root) => path.resolve(root).toLowerCase() === ws.toLowerCase()) &&
      wikis.some((wiki) => {
        try {
          return fs.realpathSync.native(wiki.wikiDir).toLowerCase() === fs.realpathSync.native(path.join(ws, 'one', 'openwiki')).toLowerCase()
        } catch {
          return false
        }
      }) &&
      events.length > eventCountBeforeReadd
    )
  }, 11000)
  assert.equal(readdedSeen, true, 'external CLI re-add restored the project through polling')
  await hub.stop()
})

await test('bugfix r11-4: v0.5.0 direct registration of repo/docs keeps its wiki id and page link', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const { write } = await import('./helpers.mjs')
  const { execFileSync } = await import('node:child_process')
  const { pathToFileURL } = await import('node:url')
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const git = (args, cwd) => execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
  })
  const makeRepo = (name) => {
    const dir = path.join(tmpRoot, name)
    fs.mkdirSync(dir, { recursive: true })
    git(['init', '-q', '-b', 'main'], dir)
    write(path.join(dir, 'README.md'), '# readme\n')
    git(['add', '.'], dir)
    git(['-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-qm', 'init'], dir)
    write(path.join(dir, 'docs', 'index.md'), '---\nokf_version: "0.1"\n---\n# DOCS-ONLY\n\nDOCS-ONLY BODY\n')
    write(path.join(dir, 'docs', 'INSTRUCTIONS.md'), '# Docs instructions\n')
    write(path.join(dir, 'docs', '.last-update.json'), JSON.stringify({ updatedAt: new Date().toISOString(), command: 'init', status: 'complete' }))
    return dir
  }
  const oldSource = path.join(tmpRoot, 'r11-4-old-v050')
  const tree = execFileSync('git', ['ls-tree', '-r', '--name-only', '6887435', '--', 'lib', 'package.json'], { cwd: ROOT, encoding: 'utf8' })
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  for (const rel of tree) {
    const content = execFileSync('git', ['show', `6887435:${rel}`], { cwd: ROOT, maxBuffer: 32 * 1024 * 1024 })
    const out = path.join(oldSource, rel)
    fs.mkdirSync(path.dirname(out), { recursive: true })
    fs.writeFileSync(out, content)
  }
  const oldHubModule = await import(pathToFileURL(path.join(oldSource, 'lib', 'hub.mjs')).href)
  let portSeq = 4991
  const startOld = async (home, rootsToAdd, marker) => {
    const hub = oldHubModule.createHub({ home, roots: [], port: portSeq++, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
    try {
      const port = (await hub.start()).port
      for (const root of rootsToAdd) {
        assert.equal((await rawRequest({ port, path: '/api/roots', method: 'POST', body: { path: root } })).status, 200)
      }
      const wikis = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
      const entry = wikis.find((wiki) => path.resolve(wiki.wikiDir).toLowerCase() === path.join(marker.repo, 'docs').toLowerCase())
      assert.ok(entry, `${marker.label}: old version discovered docs wiki`)
      const page = await rawRequest({ port, path: `/api/wikis/${entry.id}/page?id=index` })
      assert.equal(page.status, 200, `${marker.label}: old docs page works`)
      return { id: entry.id, wikiDir: entry.wikiDir, root: entry.root }
    } finally {
      await hub.stop()
    }
  }
  const startNew = async (home) => {
    const hub = createHub({ home, roots: [], port: portSeq++, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
    cleanups.push(() => hub.stop())
    return { hub, port: (await hub.start()).port }
  }

  // Scenario 1: old version directly registered repo/docs (reported bug).
  const repo1 = makeRepo('r11-4-repo-docs')
  const docs1 = path.join(repo1, 'docs')
  const home1 = path.join(tmpRoot, 'r11-4-home-docs')
  const old1 = await startOld(home1, [docs1], { repo: repo1, label: 'direct-docs' })
  const oldCfg1 = JSON.parse(fs.readFileSync(path.join(home1, 'config.json'), 'utf8'))
  assert.equal(Object.prototype.hasOwnProperty.call(oldCfg1, 'identities'), false)
  const new1 = await startNew(home1)
  const entry1 = JSON.parse((await rawRequest({ port: new1.port, path: '/api/wikis' })).body).wikis
    .find((wiki) => path.resolve(wiki.wikiDir).toLowerCase() === docs1.toLowerCase())
  assert.ok(entry1, 'upgraded direct docs project listed')
  assert.equal(path.resolve(entry1.root).toLowerCase(), repo1.toLowerCase(), 'new version resolves the real Git repo root')
  assert.equal(entry1.id, old1.id, 'directly registered docs keeps legacy wiki id')
  const page1 = await rawRequest({ port: new1.port, path: `/api/wikis/${old1.id}/page?id=index` })
  assert.equal(page1.status, 200, 'old docs homepage link still works after upgrade')
  assert.match(page1.body, /DOCS-ONLY/)
  await new1.hub.stop()
  // Restart keeps identity; remove + re-add restores the same id.
  const new1b = await startNew(home1)
  const entry1b = JSON.parse((await rawRequest({ port: new1b.port, path: '/api/wikis' })).body).wikis
    .find((wiki) => path.resolve(wiki.root).toLowerCase() === repo1.toLowerCase())
  assert.equal(entry1b.id, old1.id, 'restart keeps legacy id')
  assert.equal(path.resolve(entry1b.wikiDir).toLowerCase(), docs1.toLowerCase())
  assert.equal((await rawRequest({ port: new1b.port, path: '/api/wikis/' + old1.id + '/page?id=index' })).status, 200)
  assert.equal((await rawRequest({ port: new1b.port, path: '/api/roots/remove', method: 'POST', body: { path: docs1 } })).status, 200)
  assert.equal((await rawRequest({ port: new1b.port, path: '/api/wikis/' + old1.id + '/page?id=index' })).status, 404)
  assert.equal((await rawRequest({ port: new1b.port, path: '/api/roots', method: 'POST', body: { path: docs1 } })).status, 200)
  const readded1 = JSON.parse((await rawRequest({ port: new1b.port, path: '/api/wikis' })).body).wikis
    .find((wiki) => path.resolve(wiki.wikiDir).toLowerCase() === docs1.toLowerCase())
  assert.equal(readded1.id, old1.id, 're-added docs restores the same id')
  assert.equal(path.resolve(readded1.root).toLowerCase(), repo1.toLowerCase())
  await new1b.hub.stop()

  // Scenario 2: old version registered only the parent repo.
  const repo2 = makeRepo('r11-4-repo-parent')
  const docs2 = path.join(repo2, 'docs')
  const home2 = path.join(tmpRoot, 'r11-4-home-parent')
  const old2 = await startOld(home2, [repo2], { repo: repo2, label: 'parent-only' })
  const new2 = await startNew(home2)
  const entry2 = JSON.parse((await rawRequest({ port: new2.port, path: '/api/wikis' })).body).wikis
    .find((wiki) => path.resolve(wiki.wikiDir).toLowerCase() === docs2.toLowerCase())
  assert.ok(entry2, 'parent-only docs wiki listed after upgrade')
  assert.equal(entry2.id, old2.id, 'parent-only keeps legacy docs wiki id')
  assert.equal((await rawRequest({ port: new2.port, path: `/api/wikis/${old2.id}/page?id=index` })).status, 200)
  await new2.hub.stop()

  // Scenario 3: old version registered both parent repo and repo/docs.
  const repo3 = makeRepo('r11-4-repo-both')
  const docs3 = path.join(repo3, 'docs')
  const home3 = path.join(tmpRoot, 'r11-4-home-both')
  const old3 = await startOld(home3, [repo3, docs3], { repo: repo3, label: 'parent-and-docs' })
  const new3 = await startNew(home3)
  const list3 = JSON.parse((await rawRequest({ port: new3.port, path: '/api/wikis' })).body).wikis
    .filter((wiki) => path.resolve(wiki.wikiDir).toLowerCase() === docs3.toLowerCase())
  assert.equal(list3.length, 1, 'parent+docs dedup to one project')
  assert.equal(list3[0].id, old3.id, 'parent+docs keeps legacy docs wiki id')
  assert.equal(path.resolve(list3[0].root).toLowerCase(), repo3.toLowerCase(), 'real Git repo root retained')
  assert.equal((await rawRequest({ port: new3.port, path: `/api/wikis/${old3.id}/page?id=index` })).status, 200)
  await new3.hub.stop()
})


await test('bugfix r12-1: commits after a wiki update do not flip a covered wiki back to outdated', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const { write } = await import('./helpers.mjs')
  const { execFileSync } = await import('node:child_process')
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const repo = path.join(tmpRoot, 'r12-1-repo')
  fs.mkdirSync(repo, { recursive: true })
  const git = (args) => execFileSync('git', args, {
    cwd: repo,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
  })
  const gitCommit = (message) => git(['-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-qm', message])
  git(['init', '-q', '-b', 'main'])
  write(path.join(repo, 'source.txt'), 'v1\n')
  git(['add', 'source.txt'])
  gitCommit('init')
  const headA = git(['rev-parse', 'HEAD']).trim()
  write(path.join(repo, 'openwiki', 'index.md'), '---\nokf_version: "0.1"\n---\n# Home\n\n- [Extra](extra.md)\n\nHOME BODY\n')
  write(path.join(repo, 'openwiki', 'INSTRUCTIONS.md'), '# Instructions\n')
  write(path.join(repo, 'openwiki', 'extra.md'), '---\ntype: note\ntitle: Extra\n---\n\n# Extra\n\nEXTRA BODY\n')
  write(path.join(repo, 'openwiki', '.last-update.json'), JSON.stringify({ updatedAt: '2027-01-01T00:00:00.000Z', command: 'init', gitHead: headA, model: 'fake-model', status: 'complete', language: 'zh' }))
  git(['add', 'openwiki'])
  gitCommit('seed wiki')
  const headSeed = git(['rev-parse', 'HEAD']).trim()

  const hub = createHub({ home: path.join(tmpRoot, 'r12-1-home'), roots: [repo], port: 5011, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  cleanups.push(() => hub.stop())
  const { port } = await hub.start()
  const getEntry = async () => JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
    .find((wiki) => path.resolve(wiki.root).toLowerCase() === repo.toLowerCase())

  // Seed commit changes only openwiki relative to initial metadata? Use an update
  // job so .last-update.json records headSeed as its baseline.
  let entry = await getEntry()
  assert.ok(entry, 'repo listed')
  const upd1 = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: entry.id, kind: 'update' } })
  assert.equal(upd1.status, 202, upd1.body)
  const done1 = await waitJob(port, JSON.parse(upd1.body).job.id, (job) => job.status !== 'running', 15000)
  assert.equal(done1.status, 'succeeded', done1.error)
  const afterUpdate = JSON.parse(fs.readFileSync(path.join(repo, 'openwiki', '.last-update.json'), 'utf8'))
  assert.equal(afterUpdate.gitHead, headSeed, 'baseline HEAD is the commit at update time')

  // A) Commit only the generated wiki files: HEAD moves, wiki is still fresh.
  git(['add', 'openwiki'])
  gitCommit('commit generated wiki')
  const headWikiOnly = git(['rev-parse', 'HEAD']).trim()
  assert.notEqual(headWikiOnly, headSeed)
  entry = await getEntry()
  assert.equal(entry.git.head, headWikiOnly)
  assert.equal(entry.status, 'ready', `wiki-only commit must stay ready: ${JSON.stringify({ status: entry.status, reason: entry.updateReason, last: entry.lastUpdate })}`)
  assert.equal(entry.needsUpdate, false)
  assert.equal(entry.updateReason, '')

  // B) A genuine source change committed after the update must mark outdated.
  await sleep(30)
  write(path.join(repo, 'source.txt'), 'v2-new-source\n')
  const future = new Date(Date.now() + 2000)
  fs.utimesSync(path.join(repo, 'source.txt'), future, future)
  git(['add', 'source.txt'])
  gitCommit('new source change')
  const headSource = git(['rev-parse', 'HEAD']).trim()
  entry = await getEntry()
  assert.equal(entry.git.head, headSource)
  assert.equal(entry.status, 'outdated', 'new source commit after update is still outdated')
  assert.equal(entry.needsUpdate, true)
  assert.equal(entry.updateReason, 'new-commits')

  // C) Source edits already present before the update, then committed together
  //    with the regenerated wiki, are covered and must stay ready.
  write(path.join(repo, 'source.txt'), 'v3-preupdate\n')
  await sleep(20)
  const upd2 = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: entry.id, kind: 'update' } })
  assert.equal(upd2.status, 202, upd2.body)
  const done2 = await waitJob(port, JSON.parse(upd2.body).job.id, (job) => job.status !== 'running', 15000)
  assert.equal(done2.status, 'succeeded', done2.error)
  git(['add', 'source.txt', 'openwiki'])
  gitCommit('source change plus updated wiki')
  const headTogether = git(['rev-parse', 'HEAD']).trim()
  assert.notEqual(headTogether, headSource)
  entry = await getEntry()
  assert.equal(entry.git.head, headTogether)
  assert.equal(entry.status, 'ready', `pre-update source change committed with wiki must stay ready: ${JSON.stringify({ status: entry.status, reason: entry.updateReason, last: entry.lastUpdate })}`)
  assert.equal(entry.needsUpdate, false)
  await hub.stop()
})


await test('bugfix r13-1: run.json progress updates the message and percentage without stdout lines', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const { write } = await import('./helpers.mjs')
  const repo = makeGitRepo(path.join(tmpRoot, 'r13-1-repo'), '1'.repeat(40))
  write(path.join(repo, 'openwiki', 'index.md'), '---\nokf_version: "0.1"\n---\n# Home\n\nHOME BODY\n')
  write(path.join(repo, 'openwiki', 'INSTRUCTIONS.md'), '# Instructions\n')
  write(path.join(repo, 'openwiki', '.last-update.json'), JSON.stringify({ updatedAt: '2027-01-01T00:00:00.000Z', command: 'init', gitHead: '1'.repeat(40), model: 'fake-model', status: 'complete', language: 'zh' }))
  // A CLI that writes only .run.json (mirroring OpenWiki 0.11 --print, which
  // buffers stdout lines until the process exits) and never prints lifecycle text.
  const quietCli = path.join(tmpRoot, 'r13-1-quiet-cli.mjs')
  fs.writeFileSync(quietCli, `
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const args = process.argv.slice(2)
const wikiFlag = args.indexOf('--wiki-dir')
const wikiDir = path.join(process.cwd(), wikiFlag !== -1 && args[wikiFlag + 1] ? args[wikiFlag + 1] : 'openwiki')
fs.mkdirSync(wikiDir, { recursive: true })
const writeJson = (file, value) => {
  const tmp = file + '.' + process.pid + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  fs.renameSync(tmp, file)
}
const base = {
  schemaVersion: 1,
  runId: randomUUID(),
  mode: 'update',
  startedAt: new Date().toISOString(),
  language: 'zh',
  pages: [
    { path: 'index.md', title: 'Home', status: 'pending' },
    { path: 'concepts/alpha.md', title: 'Alpha', status: 'pending' },
    { path: 'concepts/beta.md', title: 'Beta', status: 'pending' },
  ],
}
const stateFile = path.join(wikiDir, '.run.json')
writeJson(stateFile, { ...base, phase: 'planning' })
await sleep(900)
writeJson(stateFile, {
  ...base,
  phase: 'generating',
  plan: { pages: [{ path: 'index.md', title: 'Home', status: 'complete' }, { path: 'concepts/alpha.md', title: 'Alpha', status: 'pending' }, { path: 'concepts/beta.md', title: 'Beta', status: 'pending' }] },
})
await sleep(900)
writeJson(stateFile, {
  ...base,
  phase: 'generating',
  plan: { pages: [{ path: 'index.md', title: 'Home', status: 'complete' }, { path: 'concepts/alpha.md', title: 'Alpha', status: 'complete' }, { path: 'concepts/beta.md', title: 'Beta', status: 'complete' }] },
})
await sleep(350)
await sleep(900)
writeJson(path.join(wikiDir, '.last-update.json'), {
  updatedAt: new Date().toISOString(),
  command: 'update',
  gitHead: '1'.repeat(40),
  model: 'fake-model',
  status: 'complete',
  language: 'zh',
})
try { fs.rmSync(stateFile, { force: true }) } catch {}
`)
  const hub = createHub({ home: path.join(tmpRoot, 'r13-1-home'), roots: [repo], port: 5015, watch: false, openwikiCommand: quietCli, logger: { info() {}, warn() {} } })
  cleanups.push(() => hub.stop())
  const { port } = await hub.start()
  const entry = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
    .find((wiki) => path.resolve(wiki.root).toLowerCase() === repo.toLowerCase())
  assert.ok(entry, 'repo listed')
  const res = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: entry.id, kind: 'update' } })
  assert.equal(res.status, 202, res.body)
  const jobId = JSON.parse(res.body).job.id
  const observed = []
  let done = null
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    const job = JSON.parse((await rawRequest({ port, path: `/api/jobs/${jobId}` })).body).job
    observed.push({
      status: job.status,
      phase: job.phase,
      message: job.progress && job.progress.message,
      percent: job.percent,
      logs: (job.logs || []).map((line) => line.text),
    })
    if (job.status !== 'running') {
      done = job
      break
    }
    await sleep(80)
  }
  assert.ok(done, 'job finished')
  assert.equal(done.status, 'succeeded', done.error)
  assert.ok(
    observed.some((item) => item.phase === 'planning' && /正在分析仓库并规划页面清单/.test(String(item.message || ''))),
    `planning message updated from startup: ${JSON.stringify(observed.map((i) => i.message))}`,
  )
  assert.ok(
    observed.some((item) => item.phase === 'generating' && /正在生成第 2 \/ 3 页：concepts\/alpha\.md/.test(String(item.message || ''))),
    `generating message includes current pending page: ${JSON.stringify(observed.map((i) => i.message))}`,
  )
  assert.ok(
    observed.some((item) => item.percent === 38.67),
    `fractional percent rounded to two decimals: ${JSON.stringify(observed.map((i) => i.percent))}`,
  )
  const duringPlanning = observed.filter((item) => item.phase === 'planning')
  assert.ok(duringPlanning.every((item) => !/正在启动/.test(String(item.message || ''))), 'planning never keeps the startup placeholder')
  const runningSnapshots = observed.filter((item) => item.status === 'running')
  assert.ok(
    runningSnapshots.some((item) => item.logs.some((line) => /进度：启动 openwiki/.test(line))),
    'startup progress log appears immediately',
  )
  assert.ok(
    runningSnapshots.some((item) => item.logs.some((line) => /进度：正在分析仓库并规划页面清单/.test(line))),
    'planning progress log appears before process exit (stdout is silent)',
  )
  assert.ok(
    runningSnapshots.some((item) => item.logs.some((line) => /进度：页面计划已生成，共 3 页/.test(line))),
    'page plan progress log appears',
  )
  assert.ok(
    runningSnapshots.some((item) => item.logs.some((line) => /进度：已完成页面：concepts\/alpha\.md/.test(line))),
    `page completion progress log appears during run: ${JSON.stringify(runningSnapshots.map((i) => i.logs.slice(-5)))}`,
  )
  assert.ok(
    runningSnapshots.some((item) => item.logs.some((line) => /进度：已完成全部 3 \/ 3 页/.test(line))),
    'finalizing progress log appears',
  )
  await hub.stop()
})

await test('bugfix r14-1: stopping the hub synchronously reaps wrapper process trees', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const repo = makeGitRepo(path.join(tmpRoot, 'tree-repo'), '5'.repeat(40))
  const pidFile = path.join(tmpRoot, 'tree-pids.json')
  const wrapper = path.join(tmpRoot, 'wrapper-tree-cli.mjs')
  fs.writeFileSync(
    wrapper,
    [
      "import { spawn } from 'node:child_process'",
      "import fs from 'node:fs'",
      "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })",
      `fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ wrapper: process.pid, child: child.pid }), 'utf8')`,
      "process.stdout.write('Planning repository wiki\\n')",
      'setInterval(() => {}, 1000)',
      '',
    ].join('\n'),
    'utf8',
  )
  const hub = createHub({
    home: path.join(tmpRoot, 'tree-home'),
    roots: [repo],
    port: 5088,
    watch: false,
    openwikiCommand: wrapper,
    logger: { info() {}, warn() {} },
  })
  cleanups.push(() => hub.stop())
  const { port } = await hub.start()
  const wikis = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
  const wiki = wikis.find((item) => item.name === 'tree-repo')
  assert.ok(wiki, 'tree repo listed')
  const res = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: wiki.id, kind: 'init' } })
  assert.equal(res.status, 202, res.body)
  assert.ok(await waitFor(() => fs.existsSync(pidFile), 5000), 'wrapper wrote its process ids')
  const pids = JSON.parse(fs.readFileSync(pidFile, 'utf8'))
  const alive = (pid) => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  assert.ok(alive(pids.wrapper) && alive(pids.child), 'wrapper and grandchild are running')
  await hub.stop()
  if (process.platform === 'win32') {
    // dispose() must kill the whole tree before returning: an async taskkill
    // would be lost with the host process and orphan cmd.exe -> node.exe.
    assert.equal(alive(pids.wrapper), false, 'wrapper process is terminated when the hub stops')
    assert.equal(alive(pids.child), false, 'grandchild process is terminated when the hub stops')
  } else {
    assert.ok(await waitFor(() => !alive(pids.wrapper) && !alive(pids.child), 3000), 'process tree is terminated when the hub stops')
  }
})

await test('jobs: pause keeps the checkpoint and resumes; service stop auto-pauses', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const repo = buildGraphFixture(makeGitRepo(path.join(tmpRoot, 'pause-repo'), '6'.repeat(40)))
  fs.writeFileSync(path.join(repo, '__fake_slow__'), '1')
  const home = path.join(tmpRoot, 'pause-home')
  const runWikiFile = path.join(repo, 'openwiki', '.run.json')
  const hub = createHub({ home, roots: [repo], port: 5090, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  cleanups.push(() => hub.stop())
  const { port } = await hub.start()
  const wikis = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
  const wiki = wikis.find((item) => item.name === 'pause-repo')
  assert.ok(wiki && wiki.initialized, 'pause repo listed and initialized')

  const started = JSON.parse((await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: wiki.id, kind: 'update' } })).body).job
  assert.equal(started.status, 'running')
  assert.ok(await waitFor(() => fs.existsSync(runWikiFile), 5000), 'fake CLI wrote its run checkpoint')
  await sleep(200)
  const pauseRes = await rawRequest({ port, path: `/api/jobs/${started.id}/pause`, method: 'POST' })
  assert.equal(pauseRes.status, 200, pauseRes.body)
  assert.match(JSON.parse(pauseRes.body).job.progress.message, /正在暂停/)
  const paused = await waitJob(port, started.id, (job) => job.status !== 'running', 6000)
  assert.equal(paused.status, 'paused')
  assert.equal(paused.stage, '已暂停')
  assert.equal(paused.error, '')
  assert.match(paused.progress.message, /暂停/)
  assert.ok(paused.percent > 0)
  assert.ok(fs.existsSync(runWikiFile), 'pause keeps .run.json for the next run')
  assert.equal((await rawRequest({ port, path: `/api/jobs/${started.id}/pause`, method: 'POST' })).status, 409)
  assert.equal((await rawRequest({ port, path: `/api/jobs/${started.id}/cancel`, method: 'POST' })).status, 409)

  // Starting the same update again resumes from the kept checkpoint and finishes.
  const resumedRes = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: wiki.id, kind: 'update' } })
  assert.equal(resumedRes.status, 202, resumedRes.body)
  const resumedJob = JSON.parse(resumedRes.body).job
  const finished = await waitJob(port, resumedJob.id, (job) => job.status !== 'running', 12000)
  assert.equal(finished.status, 'succeeded', finished.error)
  assert.equal(fs.existsSync(runWikiFile), false, 'a finished update clears its checkpoint')

  // Stopping the service while a job runs pauses it automatically instead of
  // cancelling it or leaving a stale "running" record.
  const beforeStop = JSON.parse((await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: wiki.id, kind: 'update' } })).body).job
  assert.equal(beforeStop.status, 'running')
  assert.ok(await waitFor(() => fs.existsSync(runWikiFile), 5000), 'second run wrote its checkpoint')
  await hub.stop()
  assert.ok(fs.existsSync(runWikiFile), 'service stop keeps the resumable checkpoint')
  const hub2 = createHub({ home, roots: [repo], port: 5091, watch: false, openwikiCommand: fakeCli, logger: { info() {}, warn() {} } })
  cleanups.push(() => hub2.stop())
  const { port: port2 } = await hub2.start()
  const restarted = JSON.parse((await rawRequest({ port: port2, path: `/api/jobs/${beforeStop.id}` })).body).job
  assert.equal(restarted.status, 'paused')
  assert.equal(restarted.stage, '已暂停')
  assert.equal(restarted.error, '')
  assert.match(restarted.progress.message, /服务已关闭|自动暂停/)
  assert.ok(restarted.percent > 0)
  await hub2.stop()
})

await test('jobs: paused init after partial pages resumes with --init instead of being rejected', async () => {
  const { createHub } = await import('../lib/hub.mjs')
  const fakeCli = path.join(HERE, 'fake-openwiki.mjs')
  const repo = makeGitRepo(path.join(tmpRoot, 'pause-init-repo'), '7'.repeat(40))
  fs.writeFileSync(path.join(repo, '__fake_slow__'), '1')
  const hub = createHub({
    home: path.join(tmpRoot, 'pause-init-home'),
    roots: [repo],
    port: 5092,
    watch: false,
    openwikiCommand: fakeCli,
    logger: { info() {}, warn() {} },
  })
  cleanups.push(() => hub.stop())
  const { port } = await hub.start()
  let wikis = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
  const wiki = wikis.find((item) => item.name === 'pause-init-repo')
  assert.ok(wiki && !wiki.initialized, 'fresh repo starts uninitialized')
  const started = JSON.parse((await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: wiki.id, kind: 'init' } })).body).job
  assert.equal(started.status, 'running')
  const firstPage = path.join(repo, 'openwiki', 'index.md')
  assert.ok(await waitFor(() => fs.existsSync(firstPage), 8000), 'fake init generated its first page')
  const pauseRes = await rawRequest({ port, path: `/api/jobs/${started.id}/pause`, method: 'POST' })
  assert.equal(pauseRes.status, 200, pauseRes.body)
  const paused = await waitJob(port, started.id, (job) => job.status !== 'running', 6000)
  assert.equal(paused.status, 'paused')
  assert.ok(fs.existsSync(path.join(repo, 'openwiki', '.run.json')), 'init checkpoint is kept')
  wikis = JSON.parse((await rawRequest({ port, path: '/api/wikis' })).body).wikis
  assert.equal(wikis.find((item) => item.name === 'pause-init-repo').initialized, true, 'partial pages make the project initialized')
  const resumeRes = await rawRequest({ port, path: '/api/jobs', method: 'POST', body: { project: wiki.id, kind: 'init' } })
  assert.equal(resumeRes.status, 202, resumeRes.body)
  const resumedJob = JSON.parse(resumeRes.body).job
  assert.equal(resumedJob.kind, 'init')
  const finished = await waitJob(port, resumedJob.id, (job) => job.status !== 'running', 15000)
  assert.equal(finished.status, 'succeeded', finished.error)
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
