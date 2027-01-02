/**
 * Read the LLM providers/models configured in the DeepSeek Harness settings
 * (`$DSH_HOME/settings.yaml`, key `llm-pi-ai.providers`). Used by the
 * generation-settings UI so that, inside DeepSeek Harness, one can pick a
 * model that DSH itself is configured with and pass it as `--modelId` to the
 * openwiki CLI.
 *
 * A deliberately small, indentation-aware scanner instead of a full YAML
 * parser (zero dependencies): it only recognises the shape
 *
 *   llm-pi-ai:
 *     providers:
 *       <name>:
 *         displayName: ...
 *         models:
 *           - id: ...
 *             name: ...
 *
 * Anything unexpected (comments, other keys, anchors) is skipped; a parse
 * that yields nothing is reported as unavailable so the UI falls back to
 * manual input. Results are cached per (mtime, size).
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const MAX_PROVIDERS = 20
const MAX_MODELS_PER_PROVIDER = 20

function dshHome() {
  const configured = process.env.DSH_HOME
  if (configured && configured.trim()) return path.resolve(configured.trim())
  return path.join(os.homedir(), '.dsh')
}

function depthOf(line) {
  let spaces = 0
  for (const ch of line) {
    if (ch === ' ') spaces += 1
    else break
  }
  return Math.floor(spaces / 2)
}

function stripQuotes(value) {
  return String(value).trim().replace(/^["']|["']$/g, '')
}

let cache = { file: '', key: '', result: null }

/**
 * @returns {{ available: boolean, source: string, providers: Array<{id: string, displayName: string, models: Array<{id: string, name: string}>}> }}
 */
export function readDshModels() {
  const file = path.join(dshHome(), 'settings.yaml')
  let stat = null
  try {
    stat = fs.statSync(file)
  } catch {
    return { available: false, source: '', providers: [] }
  }
  const key = `${stat.mtimeMs}:${stat.size}`
  if (cache.file === file && cache.key === key) return cache.result

  const providers = []
  let currentProvider = null
  let inRoot = false
  let rootDepth = -1
  let inProviders = false
  let providersDepth = -1
  let inModels = false
  let modelsDepth = -1
  const leaveProviders = () => {
    inProviders = false
    inModels = false
    currentProvider = null
  }
  try {
    for (const rawLine of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const line = rawLine.replace(/\t/g, '  ')
      if (!line.trim() || /^\s*#/.test(line)) continue
      const depth = depthOf(line)
      const content = line.trim()

      // Only the `llm-pi-ai` block is interesting; any sibling top-level key
      // (e.g. `other:`) ends it so its own `providers:` section is ignored.
      if (!inRoot) {
        if (/^llm-pi-ai:$/.test(content)) {
          inRoot = true
          rootDepth = depth
          leaveProviders()
        }
        continue
      }
      if (depth <= rootDepth) {
        inRoot = false
        leaveProviders()
        continue
      }
      // Left the providers block (a key at the providers level or above).
      if (inProviders && depth <= providersDepth) leaveProviders()
      if (!inProviders) {
        // `providers:` must be a direct child of `llm-pi-ai`, not the same
        // key nested under some unrelated parent section.
        if (depth === rootDepth + 1 && /^providers:$/.test(content)) {
          inProviders = true
          providersDepth = depth
        }
        continue
      }
      if (inModels) {
        if (depth <= modelsDepth) {
          // Exited the models list — fall through so the current line is
          // re-processed (it is usually the next provider key).
          inModels = false
        } else {
          const listMatch = /^-\s+id:\s*(.+)$/.exec(content)
          if (listMatch && currentProvider && currentProvider.models.length < MAX_MODELS_PER_PROVIDER) {
            currentProvider.models.push({ id: stripQuotes(listMatch[1]), name: '' })
            continue
          }
          const nameMatch = /^name:\s*(.+)$/.exec(content)
          if (nameMatch && currentProvider && currentProvider.models.length) {
            const last = currentProvider.models[currentProvider.models.length - 1]
            if (!last.name) last.name = stripQuotes(nameMatch[1])
            continue
          }
          continue
        }
      }
      const providerMatch = /^([A-Za-z0-9_-]+):\s*$/.exec(content)
      if (providerMatch && depth === providersDepth + 1) {
        if (providers.length >= MAX_PROVIDERS) break
        currentProvider = { id: providerMatch[1], displayName: '', models: [] }
        providers.push(currentProvider)
        continue
      }
      const displayNameMatch = /^displayName:\s*(.+)$/.exec(content)
      if (displayNameMatch && currentProvider && !currentProvider.displayName) {
        currentProvider.displayName = stripQuotes(displayNameMatch[1])
        continue
      }
      if (/^models:\s*$/.test(content) && currentProvider) {
        inModels = true
        modelsDepth = depth
      }
    }
  } catch {
    cache = { file, key, result: { available: false, source: '', providers: [] } }
    return cache.result
  }

  const usable = providers
    .map((provider) => ({ ...provider, models: provider.models.filter((model) => model.id) }))
    .filter((provider) => provider.models.length > 0)
  cache = {
    file,
    key,
    result: {
      available: usable.length > 0,
      source: usable.length > 0 ? file : '',
      providers: usable,
    },
  }
  return cache.result
}
