// The scorer: evaluates each change task in `review` against the scorers declared in `scorers/<slug>/scorer.md`
// of the hub (open-factory-spec scorer frontmatter). Each (task, scorer, PR head SHA) is graded at most once,
// observe-only: the score session records the verdict under `## Scores` in the task file and posts one comment
// on the pull request using the factory identity, without changing task status or repository code.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { DRY, codeFolder, hubFolder, log, prepareTask, pushHandBack, sessionFolder, startSession, taskFolder } from './lib.mjs'
import { pullRequests } from './watcher.mjs'

export function scorer(context) {
  const { name, hub, hubState, tasks, branch, running } = context
  hubState.scores ??= {}
  const scorers = readScorers(hub).filter((item) => item.stages.includes('build') && item.samplingRate > 0)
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
    const scorerPath = join(hubFolder(workFolder), 'scorers', item.slug, 'scorer.md')
    const prompt = [
      `Use the score skill for ${task.id}.`,
      `The hub is at ${hubFolder(workFolder)}. The code is the repository ${task.repo}, at ${codeFolder(workFolder, task)}, on the branch task/${task.id}.`,
      `The scorer file is ${scorerPath} (slug: ${item.slug}).`,
      `Its pull requests: ${prs.map((pr) => `${pr.url} (head ${pr.headRefOid ?? 'HEAD'})`).join(', ')}.`,
      'Observe-only: record the verdict under `## Scores` in the task file and post one score comment on the pull request. Do not change code or task status.',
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

// Reads `scorers/<slug>/scorer.md` definitions from the hub using zero-dependency frontmatter parsing.
export function readScorers(hub) {
  const dir = join(hub, 'scorers')
  if (!existsSync(dir)) return []
  const items = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const file = join(dir, entry.name, 'scorer.md')
    if (!existsSync(file)) continue
    const parsed = parseScorerFrontmatter(readFileSync(file, 'utf8'), entry.name)
    if (parsed) items.push(parsed)
  }
  return items.sort((a, b) => a.slug.localeCompare(b.slug))
}

export function parseScorerFrontmatter(src, slug) {
  const match = src.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (!match) return null
  const lines = match[1].split(/\r?\n/)
  const scalar = (key) => {
    const line = lines.find((item) => new RegExp(`^${key}:\\s*`).test(item))
    if (!line) return null
    return line.replace(new RegExp(`^${key}:\\s*`), '').trim().replace(/^['"]|['"]$/g, '') || null
  }
  const stages = parseYamlStringList(lines, 'stages')
  const repos = parseYamlStringList(lines, 'repos')
  const rawRate = scalar('samplingRate')
  const samplingRate = rawRate === null ? 100 : Number(rawRate)
  const rawPassing = scalar('passingScore')
  const passingScore = rawPassing === null ? 0.8 : Number(rawPassing)
  return {
    slug,
    name: scalar('name') ?? slug,
    stages,
    repos,
    passingScore: Number.isFinite(passingScore) ? passingScore : 0.8,
    samplingRate: Number.isFinite(samplingRate) ? samplingRate : 100,
    // allow either `provider` (factories-hub style, e.g. codex/gpt-5.4) or `model` (open-factory-spec)
    provider: scalar('provider') ?? scalar('model') ?? null,
  }
}

function parseYamlStringList(lines, key) {
  const index = lines.findIndex((line) => new RegExp(`^${key}:\\s*`).test(line))
  if (index === -1) return []
  const inline = lines[index].replace(new RegExp(`^${key}:\\s*`), '').trim()
  if (inline.startsWith('[') && inline.endsWith(']')) {
    return inline.slice(1, -1).split(',').map((item) => item.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
  }
  const values = []
  for (let i = index + 1; i < lines.length; i++) {
    const item = lines[i].match(/^\s+-\s+(.+)$/)
    if (!item) break
    values.push(item[1].trim().replace(/^['"]|['"]$/g, ''))
  }
  return values
}

// Deterministic sampling in [0, 99] so repeated 2-minute polls never re-roll probability for the same PR head.
export function shouldSample(taskId, headKey, slug, samplingRate) {
  if (samplingRate >= 100) return true
  if (samplingRate <= 0) return false
  const digest = createHash('sha256').update(`${taskId}:${headKey}:${slug}`).digest()
  return digest.readUInt32BE(0) % 100 < samplingRate
}
