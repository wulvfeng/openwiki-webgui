/**
 * Pure helpers deciding which project the workbench should show when it is
 * entered (or entered again from another page/panel) while a project job is
 * running.
 *
 * Rules:
 *   - only running `init` / `update` jobs count (`ingest` is not a project task)
 *   - several running project jobs: the most recently started one wins
 *   - the job's project is matched by stable id first, then by project root
 *   - no running project job (or none matching a listed project): caller keeps
 *     its normal default selection
 */

export function normalizeRootKey(value) {
  let key = String(value || '').trim()
  if (!key) return ''
  key = key.replace(/\\/g, '/').replace(/\/+/g, '/')
  if (key.length > 1) key = key.replace(/\/+$/, '')
  // Windows drive paths are case-insensitive; POSIX paths are left as-is.
  if (/^[A-Za-z]:\//.test(key) || key.startsWith('//')) key = key.toLowerCase()
  return key
}

export function isRunningProjectJob(job) {
  return Boolean(job && job.status === 'running' && (job.kind === 'init' || job.kind === 'update'))
}

export function isPausedProjectJob(job) {
  return Boolean(job && job.status === 'paused' && (job.kind === 'init' || job.kind === 'update'))
}

function startedAtMs(job) {
  const parsed = Date.parse(job && job.startedAt ? String(job.startedAt) : '')
  return Number.isFinite(parsed) ? parsed : -Infinity
}

function orderedProjectJobs(jobs, predicate) {
  if (!Array.isArray(jobs)) return []
  return jobs
    .map((job, index) => ({ job, index }))
    .filter(({ job }) => predicate(job))
    .sort((a, b) => {
      const startedA = startedAtMs(a.job)
      const startedB = startedAtMs(b.job)
      if (startedA === startedB) return a.index - b.index
      return startedB - startedA
    })
    .map(({ job }) => job)
}

/** Running project jobs ordered newest-started first (stable for ties). */
export function runningProjectJobs(jobs) {
  return orderedProjectJobs(jobs, isRunningProjectJob)
}

/** Paused project jobs ordered newest-started first (stable for ties). */
export function pausedProjectJobs(jobs) {
  return orderedProjectJobs(jobs, isPausedProjectJob)
}

export function findProjectWikiForJob(wikis, job) {
  if (!Array.isArray(wikis) || !job) return null
  const wikiId = job.wikiId ? String(job.wikiId) : ''
  if (wikiId) {
    const byId = wikis.find((wiki) => wiki && wiki.id === wikiId)
    if (byId) return byId
  }
  const rootKey = normalizeRootKey(job.root)
  if (!rootKey) return null
  return wikis.find((wiki) => wiki && normalizeRootKey(wiki.root) === rootKey) || null
}

/**
 * Pick the project to focus for the currently running init/update jobs.
 * Returns `{ job, wiki }` for the latest-started running project job whose
 * project is present in `wikis`, or `null` when there is nothing to resume.
 */
export function pickRunningProjectTarget(jobs, wikis) {
  for (const job of runningProjectJobs(jobs)) {
    const wiki = findProjectWikiForJob(wikis, job)
    if (wiki) return { job, wiki }
  }
  return null
}

/**
 * Pick the most recently started project paused by a stopped service. Used
 * only when entering the workbench fresh so a reopened DSH returns to the
 * paused task's project without yanking focus on later tab switches.
 */
export function pickPausedProjectTarget(jobs, wikis) {
  for (const job of pausedProjectJobs(jobs)) {
    const wiki = findProjectWikiForJob(wikis, job)
    if (wiki) return { job, wiki }
  }
  return null
}
