#!/usr/bin/env node
/**
 * openwiki-webgui — standalone CLI for the OpenWiki web workbench.
 *
 * Usage:
 *   openwiki-webgui serve [--port 4399] [--root <dir>]... [--home <dir>] [--open] [--no-watch]
 *   openwiki-webgui add <dir> [--home <dir>]
 *   openwiki-webgui remove <dir> [--home <dir>]
 *   openwiki-webgui list [--home <dir>]
 *   openwiki-webgui status [--home <dir>]
 *
 * Zero dependencies. Works when DeepSeek Harness is not running.
 */
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createHub, VERSION } from '../lib/hub.mjs'
import { createStore, defaultHome } from '../lib/store.mjs'

const HELP = `openwiki-webgui ${VERSION} — OpenWiki 网页工作台（独立服务 / DeepSeek Harness 插件共用同一内核）

用法:
  openwiki-webgui serve [选项]        启动本地网页服务（默认 http://127.0.0.1:4399/）
  openwiki-webgui add <目录>          把项目目录加入已保存的目录列表
  openwiki-webgui remove <目录>       从已保存的目录列表移除
  openwiki-webgui list                列出目录与发现的 OpenWiki
  openwiki-webgui status              查看当前运行中的服务（读取 runtime.json 并探测 /api/health）

serve 选项:
  --port <端口>      首选监听端口，被占用时自动顺延（默认 4399）
  --root <目录>      本次运行额外加入的项目目录，可重复（不写入配置）
  --home <目录>      状态目录（默认 $OPENWIKI_WEBGUI_HOME 或 ~/.openwiki-webgui）
  --open             启动后用默认浏览器打开工作台
  --no-watch         关闭文件监听（不自动刷新页面）
  --no-open          不自动打开浏览器（默认行为）

示例:
  openwiki-webgui serve --open
  openwiki-webgui serve --port 4500 --root E:\\projects\\my-app
  openwiki-webgui add E:\\projects\\my-app
  openwiki-webgui list

环境变量:
  OPENWIKI_WEBGUI_HOME   状态目录（config.json / runtime.json）
  OPENWIKI_WEBGUI_ROOTS  以 ; 分隔的额外汇总目录（仅本次运行有效）
  OPENWIKI_WEBGUI_PORT   默认端口（--port 优先）
`

function parseArgs(argv) {
  const positional = []
  const flags = { roots: [], port: undefined, home: undefined, open: false, watch: true }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--port' || arg === '-p') {
      flags.port = Number(argv[++i])
    } else if (arg.startsWith('--port=')) {
      flags.port = Number(arg.slice('--port='.length))
    } else if (arg === '--root' || arg === '-r') {
      const value = argv[++i]
      if (value) flags.roots.push(value)
    } else if (arg.startsWith('--root=')) {
      flags.roots.push(arg.slice('--root='.length))
    } else if (arg === '--home') {
      flags.home = argv[++i]
    } else if (arg.startsWith('--home=')) {
      flags.home = arg.slice('--home='.length)
    } else if (arg === '--open') {
      flags.open = true
    } else if (arg === '--no-open') {
      flags.open = false
    } else if (arg === '--no-watch') {
      flags.watch = false
    } else if (arg === '--help' || arg === '-h') {
      flags.help = true
    } else if (arg === '--version' || arg === '-v') {
      flags.version = true
    } else if (arg.startsWith('-')) {
      throw new Error(`未知选项：${arg}`)
    } else {
      positional.push(arg)
    }
  }
  return { flags, positional }
}

function openBrowser(url) {
  try {
    const command = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]]
    const child = spawn(command[0], command[1], { detached: true, stdio: 'ignore', windowsHide: true })
    child.on('error', () => {})
    child.unref()
  } catch {
    // Opening a browser is best-effort.
  }
}

function probeHealth(port, basePath = '', timeoutMs = 1500) {
  return new Promise((resolve) => {
    // runtime.json may record a mount prefix (e.g. `/openwiki` for the DSH
    // plugin); the health endpoint lives under that prefix, not at the root.
    const prefix = String(basePath || '').trim().replace(/\/+$/, '')
    const request = http.get(
      { host: '127.0.0.1', port, path: `${prefix}/api/health`, timeout: timeoutMs, headers: { accept: 'application/json' }, agent: false },
      (response) => {
        let body = ''
        response.setEncoding('utf8')
        response.on('data', (chunk) => {
          if (body.length < 8192) body += chunk
        })
        response.on('end', () => {
          try {
            const parsed = JSON.parse(body)
            resolve(parsed && parsed.ok ? parsed : null)
          } catch {
            resolve(null)
          }
        })
      },
    )
    request.on('timeout', () => {
      request.destroy()
      resolve(null)
    })
    request.on('error', () => resolve(null))
  })
}

function printWikiList(wikis) {
  if (!wikis.length) {
    console.log('  （还没有添加任何项目目录，可在网页里添加，或运行 openwiki-webgui add <目录>）')
    return
  }
  for (const wiki of wikis) {
    const status = wiki.exists ? `${wiki.pageCount || 0} 页` : wiki.reason === 'missing-root' ? '目录不存在' : '未生成 Wiki'
    console.log(`  - ${wiki.name}（${status}）  ${wiki.root}`)
  }
}

async function commandServe(flags) {
  const port = Number.isFinite(flags.port) && flags.port > 0 ? flags.port : Number(process.env.OPENWIKI_WEBGUI_PORT) || 4399
  const home = flags.home ? path.resolve(flags.home) : defaultHome()
  const hub = createHub({
    home,
    roots: flags.roots,
    port,
    mode: 'standalone',
    watch: flags.watch,
    strictHost: true,
    logger: {
      info: (message) => console.log(message),
      warn: (message) => console.warn(message),
    },
  })
  let info
  try {
    info = await hub.start()
  } catch (error) {
    await hub.stop().catch(() => {})
    throw error
  }
  const url = `${info.url}${info.basePath}/`
  console.log('')
  console.log(`  OpenWiki WebGUI v${VERSION} 已启动`)
  console.log(`  本机访问:  ${url}`)
  console.log(`  状态目录:  ${home}`)
  console.log(`  已发现 Wiki:`)
  printWikiList(hub.store.listWikis())
  console.log('')
  console.log('  按 Ctrl-C 停止服务。')
  console.log('')
  if (flags.open) openBrowser(url)

  const shutdown = async () => {
    console.log('\n  正在停止 OpenWiki WebGUI…')
    try {
      await hub.stop()
    } catch {
      // Best-effort shutdown.
    }
    process.exit(0)
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  process.once('SIGBREAK', shutdown)
}

async function withStore(flags, fn) {
  const home = flags.home ? path.resolve(flags.home) : defaultHome()
  const store = createStore({ home, watch: false, logger: { warn: (message) => console.warn(message) } })
  try {
    return await fn(store, home)
  } finally {
    store.close()
  }
}

async function commandAdd(flags, positional) {
  const target = positional[0]
  if (!target) throw new Error('请提供要添加的项目目录：openwiki-webgui add <目录>')
  await withStore(flags, async (store) => {
    const result = store.addRoot(target)
    console.log(result.added ? `已添加：${result.path}` : `目录已在列表中：${result.path}`)
    console.log('已发现的 Wiki：')
    printWikiList(store.listWikis())
  })
}

async function commandRemove(flags, positional) {
  const target = positional[0]
  if (!target) throw new Error('请提供要移除的目录：openwiki-webgui remove <目录>')
  await withStore(flags, async (store) => {
    const removed = store.removeRoot(target)
    console.log(removed ? `已移除：${target}` : `列表中没有找到：${target}`)
  })
}

async function commandList(flags) {
  await withStore(flags, async (store) => {
    console.log('已保存的项目目录：')
    const roots = store.manualRoots ? store.manualRoots() : store.rawRoots()
    if (!roots.length) console.log('  （空）')
    else for (const root of roots) console.log(`  - ${root}`)
    const dsh = store.listWikis().filter((wiki) => wiki.source === 'dsh')
    const seen = new Set()
    const dshRoots = []
    for (const wiki of dsh) {
      const key = wiki.root.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      dshRoots.push(wiki.root)
    }
    console.log('')
    console.log('DeepSeek Harness 工作区项目（自动发现）：')
    if (!dshRoots.length) console.log('  （无或未找到 DSH 工作区文件）')
    else for (const root of dshRoots) console.log(`  - ${root}`)
    console.log('')
    console.log('发现的 Wiki：')
    printWikiList(store.listWikis())
  })
}

async function commandStatus(flags) {
  const home = flags.home ? path.resolve(flags.home) : defaultHome()
  const stateFile = path.join(home, 'runtime.json')
  let runtime = null
  try {
    runtime = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  } catch {
    runtime = null
  }
  if (!runtime || !runtime.port) {
    console.log(`未找到运行中的 OpenWiki WebGUI（状态目录：${home}）`)
    process.exitCode = 1
    return
  }
  const health = await probeHealth(runtime.port, runtime.basePath || '')
  if (!health) {
    console.log(`状态文件记录端口 ${runtime.port}，但服务没有响应（可能已退出）。`)
    process.exitCode = 1
    return
  }
  console.log(`OpenWiki WebGUI v${health.version} 正在运行`)
  console.log(`  访问地址: ${health.url || runtime.url}${health.basePath || ''}/`)
  console.log(`  模式:     ${health.mode}`)
  console.log(`  进程 PID: ${health.pid}`)
  console.log(`  启动时间: ${health.startedAt}`)
}

async function main() {
  const { flags, positional } = parseArgs(process.argv.slice(2))
  if (flags.version) {
    console.log(VERSION)
    return
  }
  if (flags.help || !positional.length) {
    console.log(HELP)
    return
  }
  const command = positional[0]
  const rest = positional.slice(1)
  switch (command) {
    case 'serve':
      await commandServe(flags)
      return
    case 'add':
      await commandAdd(flags, rest)
      return
    case 'remove':
      await commandRemove(flags, rest)
      return
    case 'list':
      await commandList(flags)
      return
    case 'status':
      await commandStatus(flags)
      return
    default:
      throw new Error(`未知命令：${command}\n运行 openwiki-webgui --help 查看用法`)
  }
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  main().catch((error) => {
    console.error(`错误：${error && error.message ? error.message : error}`)
    process.exit(1)
  })
}

export { main }
