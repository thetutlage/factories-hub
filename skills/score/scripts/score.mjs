// Prepare and score a pull request against a hub scorer (scorers/<slug>/config.json + rubrics/*.json).
// Mirrors the Tessl-style prepare -> isolated reviewer.md (results.json) -> deterministic score flow.
//
//   node score.mjs prepare --hub <hub> --code <code> --task <T-xxx> --scorer <slug> [--pr <url>] [--run-dir <dir>]
//   node score.mjs score   --run-dir <dir>
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SKILL_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SCHEMAS_DIR = join(SKILL_DIR, 'references/schemas')
const FAILED_BUCKETS = new Set(['fail', 'cancel'])
const FAILED_STATES = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'STARTUP_FAILURE'])

const CHECKS = [
  'Pull request checks passed',
  'Non-empty diff',
  'No skipped or focused tests added',
  'No debug markers added',
]

function arg(name) {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 ? null : process.argv[index + 1] ?? null
}

function sh(bin, args, cwd, check = false) {
  const result = spawnSync(bin, args, { cwd, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 })
  if (check && result.status !== 0) {
    throw new Error(`${bin} ${args.join(' ')} failed: ${(result.stderr || result.stdout || '').trim()}`)
  }
  return { ok: result.status === 0, out: (result.stdout ?? '').trim(), err: (result.stderr ?? '').trim() }
}

function findTaskFile(hub, taskId) {
  const dir = join(hub, 'tasks')
  const file = readdirSync(dir).find((name) => name.startsWith(`${taskId}-`) && name.endsWith('.md'))
  if (!file) throw new Error(`No task file for ${taskId} in ${dir}`)
  return file
}

export function runScriptChecks(diff, checks) {
  const findings = []

  const failedChecks = checks.filter(
    (item) => FAILED_BUCKETS.has(String(item.bucket ?? '').toLowerCase()) || FAILED_STATES.has(String(item.state ?? '').toUpperCase())
  )
  for (const item of failedChecks) {
    findings.push({
      check: 'Pull request checks passed',
      reason: `Check "${item.name ?? 'unknown'}" finished with state "${item.state ?? item.bucket}".`,
    })
  }

  if (!diff.trim()) {
    findings.push({ check: 'Non-empty diff', reason: 'The pull request diff is empty.' })
  }

  let currentFile = ''
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6)
      continue
    }
    if (!line.startsWith('+') || line.startsWith('+++')) continue
    const added = line.slice(1)
    if (/\b(?:test|it|describe)\.(?:skip|only)\s*\(|\.(?:skip|only)\s*\(/.test(added) && /test|spec/i.test(currentFile)) {
      findings.push({
        check: 'No skipped or focused tests added',
        reason: `${currentFile}: added skipped or focused test (${added.trim().slice(0, 80)}).`,
      })
    }
    if (/\[DEBUG-|\bdebugger\b/.test(added)) {
      findings.push({
        check: 'No debug markers added',
        reason: `${currentFile}: added debug marker (${added.trim().slice(0, 80)}).`,
      })
    }
  }

  return findings
}

export function prepare({ hub, code, taskId, slug, prUrl, runDir }) {
  const scorerDir = join(hub, 'scorers', slug)
  const configPath = join(scorerDir, 'config.json')
  const rubricsDir = join(scorerDir, 'rubrics')
  if (!existsSync(configPath)) throw new Error(`Missing scorer config: ${configPath}`)
  if (!existsSync(rubricsDir)) throw new Error(`Missing scorer rubrics: ${rubricsDir}`)

  const rubricFiles = readdirSync(rubricsDir).filter((file) => file.endsWith('.json'))
  if (!rubricFiles.length) throw new Error(`No rubric .json files in ${rubricsDir}`)

  const taskFile = findTaskFile(hub, taskId)
  const config = JSON.parse(readFileSync(configPath, 'utf8'))
  const targetDir = resolve(runDir ?? join(tmpdir(), 'factory-score', `${taskId}-${slug}`))

  rmSync(targetDir, { recursive: true, force: true })
  mkdirSync(targetDir, { recursive: true })

  cpSync(join(hub, 'tasks', taskFile), join(targetDir, 'task.md'))
  if (existsSync(join(hub, 'context'))) cpSync(join(hub, 'context'), join(targetDir, 'context'), { recursive: true })
  cpSync(configPath, join(targetDir, 'config.json'))
  cpSync(rubricsDir, join(targetDir, 'rubrics'), { recursive: true })
  cpSync(SCHEMAS_DIR, join(targetDir, 'schemas'), { recursive: true })

  let diff = ''
  let checks = []
  let headSha = sh('git', ['rev-parse', '--short', 'HEAD'], code).out || 'unknown'

  if (prUrl) {
    const prDiff = sh('gh', ['pr', 'diff', prUrl], code)
    diff = prDiff.ok ? prDiff.out : ''
    const prChecks = sh('gh', ['pr', 'checks', prUrl, '--json', 'name,state,bucket'], code)
    if (prChecks.ok && prChecks.out) {
      try {
        checks = JSON.parse(prChecks.out)
      } catch {
        checks = []
      }
    }
    const prMeta = sh('gh', ['pr', 'view', prUrl, '--json', 'headRefOid'], code)
    if (prMeta.ok && prMeta.out) {
      try {
        headSha = JSON.parse(prMeta.out).headRefOid?.slice(0, 7) || headSha
      } catch {}
    }
  }
  if (!diff) {
    const base = sh('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], code).out || 'origin/main'
    diff = sh('git', ['diff', `${base}...HEAD`], code).out
  }

  writeFileSync(join(targetDir, 'diff.patch'), `${diff}\n`)
  writeFileSync(join(targetDir, 'checks.json'), `${JSON.stringify(checks, null, 2)}\n`)

  const findings = runScriptChecks(diff, checks)
  writeFileSync(join(targetDir, 'validation.json'), `${JSON.stringify(findings, null, 2)}\n`)
  writeFileSync(
    join(targetDir, 'meta.json'),
    `${JSON.stringify({ taskId, taskFile, slug, name: config.name ?? slug, prUrl: prUrl ?? null, headSha }, null, 2)}\n`
  )

  return { runDir: targetDir, results: join(targetDir, 'results.json') }
}

function table(head, rows) {
  const line = (cells) => `| ${cells.map((cell) => String(cell).replaceAll('|', '\\|').replaceAll('\n', ' ')).join(' | ')} |`
  return [line(head), line(head.map(() => '---')), ...rows.map(line)].join('\n')
}

export function computeScore(runDir) {
  const dir = resolve(runDir)
  const config = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'))
  const results = JSON.parse(readFileSync(join(dir, 'results.json'), 'utf8'))
  const findings = JSON.parse(readFileSync(join(dir, 'validation.json'), 'utf8'))
  const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'))

  const validationWeight = config.validation_weight ?? 0.2
  const failed = new Set(findings.map(({ check }) => check))
  const passed = CHECKS.length - failed.size
  let total = validationWeight * (passed / CHECKS.length)

  const summary = [['Script checks', `${passed} of ${CHECKS.length} passed`]]
  const sections = []
  if (findings.length) {
    sections.push('### Script checks', '', table(['Check', 'Problem'], findings.map(({ check, reason }) => [check, reason])), '')
  }

  const stems = readdirSync(join(dir, 'rubrics'))
    .filter((file) => file.endsWith('.json'))
    .map((file) => basename(file, '.json'))
    .sort()

  for (const stem of stems) {
    const rubric = JSON.parse(readFileSync(join(dir, 'rubrics', `${stem}.json`), 'utf8'))
    const weight = config.judges?.[stem]?.weight
    if (weight === undefined) throw new Error(`config.json has no weight for "${stem}".`)

    const judge = results.judges?.[stem]
    if (!judge?.success || !judge.evaluation) {
      throw new Error(`The "${stem}" judge failed: ${judge?.errorMessage ?? 'no result'}`)
    }

    const { evaluation } = judge
    const { min, max } = rubric.scale
    let weighted = 0
    const rows = rubric.dimensions.map((dimension) => {
      const result = evaluation.scores?.[dimension.id]
      if (!result || typeof result.score !== 'number' || result.score < min || result.score > max) {
        throw new Error(`The "${stem}" judge has no valid score for "${dimension.id}".`)
      }
      weighted += result.score * dimension.weight
      return [dimension.name, `${result.score} of ${max}`, result.reasoning]
    })
    total += weight * ((weighted - min) / (max - min))

    summary.push([stem, `${weighted.toFixed(1)} of ${max}`])
    sections.push(`### ${stem}`, '', table(['Dimension', 'Score', 'Reason'], rows), '')
    sections.push(`**Summary:** ${evaluation.overall_assessment}`, '')
    if (evaluation.suggestions?.length) {
      sections.push(table(['#', 'Suggestion'], evaluation.suggestions.map((text, index) => [String(index + 1), text])), '')
    }
  }

  const score = Math.floor(100 * total)
  const passingScore = config.passing_score ?? 80
  const verdict = score >= passingScore ? 'pass' : 'fail'
  const date = new Date().toISOString().slice(0, 10)
  const title = `## Score (${meta.name}) — ${score}/100 (${verdict})`
  const subtitle = `Task \`${meta.taskId}\` · commit \`${meta.headSha}\` · threshold \`${passingScore}/100\``
  const report = [title, '', subtitle, '', table(['Part', 'Result'], summary), '', ...sections].join('\n').trim() + '\n'
  const taskLine = `- \`${date}\` · \`${meta.slug}\` · \`${meta.headSha}\` · **${score}/100** (${verdict}, threshold ${passingScore}) — ${summary.map(([k, v]) => `${k}: ${v}`).join('; ')}`

  writeFileSync(join(dir, 'report.md'), report)
  writeFileSync(join(dir, 'summary.json'), `${JSON.stringify({ score, passingScore, verdict, taskLine, reportPath: join(dir, 'report.md') }, null, 2)}\n`)

  return { score, passingScore, verdict, taskLine, report, reportPath: join(dir, 'report.md') }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const command = process.argv[2]
  if (command === 'prepare') {
    const hub = arg('hub')
    const code = arg('code')
    const taskId = arg('task')
    const slug = arg('scorer')
    if (!hub || !code || !taskId || !slug) {
      console.error('Usage: score.mjs prepare --hub <hub> --code <code> --task <id> --scorer <slug> [--pr <url>] [--run-dir <dir>]')
      process.exit(1)
    }
    console.log(JSON.stringify(prepare({ hub, code, taskId, slug, prUrl: arg('pr'), runDir: arg('run-dir') }), null, 2))
  } else if (command === 'score') {
    const runDir = arg('run-dir')
    if (!runDir) {
      console.error('Usage: score.mjs score --run-dir <dir>')
      process.exit(1)
    }
    console.log(computeScore(runDir).report)
  } else {
    console.error('Usage: score.mjs <prepare|score> ...')
    process.exit(1)
  }
}
