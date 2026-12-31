// The scorer: evaluates each change task in `review` against hub scorers in `scorers/<slug>/config.json`
// + `scorers/<slug>/rubrics/*.json` (following the Tessl-style prepare -> reviewer.md -> score.mjs flow).
// Each (task, scorer, PR head SHA) is graded at most once, observe-only: the score session records one line
// under `## Scores` in the task file and posts the computed Markdown report on the pull request using the
// factory identity, without changing task status or repository code.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { DRY, codeFolder, hubFolder, log, prepareTask, pushHandBack, sessionFolder, startSession, taskFolder } from './lib.mjs'
import { pullRequests } from './watcher.mjs'

export function scorer(context) {
  const { name, hub, hubState, tasks, branch, running } = context
  hubState.scores ??= {}
  const scorers = readScorers(hub).filter((item) => item.samplingRate > 0)
  if (!scorers.length) return

  for (const task of tasks.filter((item) => item.status === 'review' && item.repo)) {
    try {
      scoreTask(context, task, scorers)
    } catch (error) {
      log(`${name}: score ${task.id}: ${error.message}`)
    }
  }
}

function scoreTask({ name, hub, hubState, branch, running }, task, scorers) {
  const matching = scorers.filter((item) => !item.repos.length || item.repos.includes(task.repo))
  if (!matching.length) return

  const entries = (hubState.scores[task.id] ??= {})
  if (hubState.watch?.[task.id]?.agent && running(hubState.watch[task.id].agent)) return
  const active = Object.values(entries).find((entry) => entry.agent && running(entry.agent))
  if (active) return

  // push any unpushed ## Scores commit left by a finished score session before starting another
  const folder = taskFolder(name, task.id)
  if (Object.values(entries).some((entry) => entry.agent) && pushHandBack(name, task, hubFolder(folder), branch, 'score', (status) => status === 'review')) {
    return
  }

  const prs = pullRequests(hub, task)?.filter((pr) => pr.state === 'OPEN') ?? []
  if (!prs.length) return
  const key = prs.map((pr) => `${pr.number}@${pr.headRefOid ?? ''}`).sort().join(',')

  for (const item of matching) {
    if (entries[item.slug]?.key === key) continue
    if (!shouldSample(task.id, key, item.slug, item.samplingRate)) {
      entries[item.slug] = { key, skipped: true }
      continue
    }

    log(`${name}: scoring ${task.id} with "${item.slug}" on ${key}`)
    if (DRY) {
      log(`would start score "${item.slug}" for ${task.id} (${prs.map((pr) => pr.url).join(', ')})`)
      continue
    }

    const workFolder = prepareTask(name, hub, task, branch)
    const pkg = task.packages[0] ?? null
    const cwd = sessionFolder(workFolder, task, pkg)
    const prUrl = prs[0].url
    const prompt = [
      `Use the score skill for ${task.id}.`,
      `The hub is at ${hubFolder(workFolder)}. The code is the repository ${task.repo}, at ${codeFolder(workFolder, task)}, on the branch task/${task.id}.`,
      `The scorer slug is ${item.slug}.`,
      `The pull request is ${prUrl} (head ${prs[0].headRefOid ?? 'HEAD'}).`,
      'Observe-only: follow the score skill (prepare -> isolated reviewer -> score -> record under ## Scores and post the report). Do not change code or task status.',
    ].join('\n')

    const agent = startSession(cwd, hubFolder(workFolder), `${name} score ${task.id} ${item.slug}`, prompt, task, {
      stage: 'score',
      provider: item.provider,
    })
    entries[item.slug] = { key, agent, folder: workFolder, started: new Date().toISOString() }
    log(`${name}: started score "${item.slug}" of ${task.id} in session ${agent}`)
    // run one scorer session per task at a time so two sessions never race on the task file
    return
  }
}

// Reads `scorers/<slug>/config.json` definitions from the hub (each must have a rubrics/ folder with .json files).
export function readScorers(hub) {
  const dir = join(hub, 'scorers')
  if (!existsSync(dir)) return []
  const items = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const configPath = join(dir, entry.name, 'config.json')
    const rubricsDir = join(dir, entry.name, 'rubrics')
    if (!existsSync(configPath) || !existsSync(rubricsDir)) continue
    if (!readdirSync(rubricsDir).some((file) => file.endsWith('.json'))) continue
    const config = JSON.parse(readFileSync(configPath, 'utf8'))
    const rate = config.samplingRate === undefined ? 100 : Number(config.samplingRate)
    items.push({
      slug: entry.name,
      name: config.name ?? entry.name,
      repos: Array.isArray(config.repos) ? config.repos.filter((repo) => typeof repo === 'string' && repo) : [],
      samplingRate: Number.isFinite(rate) ? rate : 100,
      provider: typeof config.provider === 'string' && config.provider ? config.provider : null,
    })
  }
  return items.sort((a, b) => a.slug.localeCompare(b.slug))
}

// Deterministic sampling in [0, 99] so repeated 2-minute polls never re-roll probability for the same PR head.
export function shouldSample(taskId, headKey, slug, samplingRate) {
  if (samplingRate >= 100) return true
  if (samplingRate <= 0) return false
  const digest = createHash('sha256').update(`${taskId}:${headKey}:${slug}`).digest()
  return digest.readUInt32BE(0) % 100 < samplingRate
}
