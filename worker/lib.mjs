// What the builder and the watcher share: the config and state of the machine, commands, the tasks of a
// hub, changes of status, Paseo sessions and the reports to the fleet repository. state-machine.md gives
// the rules that these scripts follow.
import { spawnSync } from 'node:child_process'
import { appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { hostname, homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { env as githubEnv } from './github.mjs'

export const HOME = process.env.FACTORY_HOME ?? join(homedir(), '.factory')
export const DRY = process.argv.includes('--dry-run')
export const HOST = hostname().replace(/\.local$/, '')

export const config = JSON.parse(readFileSync(join(HOME, 'config.json'), 'utf8'))
// owner/name of the fleet repository on GitHub, or null for a fleet elsewhere
export const FLEET_REPO = config.fleet.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/)?.[1] ?? null
// the login of the factory on GitHub, so the watcher can tell its own activity from the activity of people
export const FACTORY_LOGIN = config.github ? config.github.slug : null

// with a GitHub App in the config, every git and gh call of the worker and its sessions uses the App
const SESSION_ENV = config.github ? githubEnv() : {}
Object.assign(process.env, SESSION_ENV)

const statePath = join(HOME, 'state.json')
export const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : { hubs: {} }
export function saveState() {
  if (!DRY) writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`)
}

export function log(message) {
  const line = `${new Date().toISOString()} ${message}`
  console.log(line)
  if (!DRY) appendFileSync(join(HOME, 'worker.log'), `${line}\n`)
}

// Each command has a time limit, so one stalled call, such as a git fetch over a network that hangs, cannot
// freeze the poll of every hub: launchd starts no new poll while one runs. A command that installs or sets
// up takes LONG_MS.
export const COMMAND_MS = 3 * 60 * 1000
export const LONG_MS = 30 * 60 * 1000

export function sh(bin, args, cwd, { check = true, timeout = COMMAND_MS } = {}) {
  const result = spawnSync(bin, args, { cwd, encoding: 'utf8', timeout, killSignal: 'SIGKILL' })
  const timedOut = result.error?.code === 'ETIMEDOUT'
  const err = timedOut ? `timed out after ${Math.round(timeout / 1000)}s` : (result.stderr ?? '').trim() || (result.error?.message ?? '')
  if (check && result.status !== 0) {
    throw new Error(`${bin} ${args.join(' ')} failed in ${cwd}:\n${timedOut ? err : result.stderr || result.stdout || err}`)
  }
  return { ok: result.status === 0, out: (result.stdout ?? '').trim(), err }
}

// a command that changes something; with --dry-run it is only logged
export function act(bin, args, cwd) {
  if (DRY) return log(`would run: ${bin} ${args.join(' ')}  (in ${cwd})`)
  return sh(bin, args, cwd)
}

export const git = (args, cwd, opts) => sh('git', args, cwd, opts)
export const paseo = (args) => sh(config.paseo, args, HOME)
export const factoryOf = (dir) => JSON.parse(readFileSync(join(dir, 'factory.json'), 'utf8'))

// ---- tasks ----------------------------------------------------------------------------------------------

export function readTasks(hub) {
  const dir = join(hub, 'tasks')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((file) => /^T-\d+-.*\.md$/.test(file))
    .map((file) => {
      const src = readFileSync(join(dir, file), 'utf8')
      const fm = src.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? ''
      const meta = Object.fromEntries(fm.split('\n').map((l) => l.match(/^(\w+):\s*(.*)$/)).filter(Boolean).map((m) => [m[1], m[2]]))
      const list = (v) => (v || '').replace(/[[\]"]/g, '').split(',').map((x) => x.trim()).filter(Boolean)
      // a task changes one repository. A task written before `repo:` gives it as the one item of `repos:`.
      const repo = meta.repo || (list(meta.repos).length === 1 ? list(meta.repos)[0] : null)
      return {
        id: meta.id,
        file,
        status: meta.status,
        repo,
        // a task with more than one item in `repos:` is not valid. The builder reports it and builds nothing.
        invalidRepos: !meta.repo && list(meta.repos).length > 1 ? list(meta.repos) : null,
        // the folders of the repository that the task changes, in the order of its sessions, such as
        // packages/protocol. None: one session at the root of the repository.
        packages: list(meta.packages),
        deps: list(meta.depends_on),
        prs: list(meta.pull_requests),
        // the issue or pull request on GitHub that the task came from, or null for a task the hub started
        source: meta.source?.replace(/[#?].*$/, '').replace(/\/$/, '') || null,
        // the provider of its sessions, or null for the one of factory.json
        provider: meta.provider || null,
        rework: /^## Rework$/m.test(src),
        number: Number(meta.id?.slice(2)),
      }
    })
    .filter((task) => task.id)
}

// owner/name of each repository of the hub, from mars.yaml, by its name
// The name of a repository is its `path:` in mars.yaml, or the name in its URL. It is its folder in repos/.
export function repoSlugs(hub) {
  return Object.fromEntries(
    readFileSync(join(hub, 'mars.yaml'), 'utf8')
      .split(/^\s*-\s+(?=url:)/m)
      .slice(1)
      .flatMap((entry) => {
        const url = entry.match(/url:\s*\S*github\.com[:/]([\w.-]+\/([\w.-]+?))(?:\.git)?\s*$/m)
        return url ? [{ name: entry.match(/^\s*path:\s*(\S+)/m)?.[1] ?? url[2], slug: url[1] }] : []
      })
      .map(({ name, slug }) => [name, slug])
  )
}

// ---- worktrees and status -------------------------------------------------------------------------------

// a worktree of the hub on origin's main, detached: what runs in it pushes with HEAD:main
export function hubWorktree(hub, folder, branch) {
  git(['fetch', '--quiet', 'origin'], hub)
  if (!existsSync(folder)) git(['worktree', 'add', '--quiet', '--detach', folder, branch], hub)
  else git(['checkout', '--quiet', '--force', '--detach', branch], folder)
}

// ---- the folder of a task ---------------------------------------------------------------------------------
//
// Each task that the worker builds, triages or accepts has one folder, outside the checkout of the hub, so
// that an agent that reads the instructions of each parent folder finds no second copy of the hub:
//
//   <hubsDir>/.work/<hub>/<id>/
//     hub/                 a worktree of the hub, detached at the default branch
//     <repo>/              a worktree of the repository of the task, on task/<id>
//       .claude/skills/    copies of the skills of the hub (git ignores them)
//       .agents/skills/    the same copies, for the agents other than Claude Code
//       <package>/         the folder where a session of the package starts
//
// A session starts in the folder of a package, or at the root of the repository for a task with no
// packages. An agent loads the instructions and the skills of the folders from the root of the repository
// to the folder that it starts in, and only those: Codex and Antigravity load nothing of a package from a
// session at the root. The prompt gives the path of the hub.

export const taskFolder = (name, id) => join(config.hubsDir, '.work', name, id)
export const hubFolder = (folder) => join(folder, 'hub')
export const codeFolder = (folder, task) => join(folder, task.repo)

// the folder where the session of a package starts: the package, or the root of the repository
export function sessionFolder(folder, task, pkg) {
  return pkg ? join(codeFolder(folder, task), pkg) : codeFolder(folder, task)
}

// Makes the folder of a task, or brings an existing one up to date: the worktree of the hub at the default
// branch, the worktree of the repository on task/<id>, the files of `repos.<name>.copy` and the setup of
// factory.json, the skills of the hub, and the settings of each session folder. For a task whose `source`
// is a pull request of the repository, a new task/<id> starts from the head of that pull request, so the
// commits of the contributor stay (state-machine.md, "A pull request of a contributor").
export function prepareTask(name, hub, task, branch) {
  const folder = taskFolder(name, task.id)
  mkdirSync(folder, { recursive: true })
  const hubTree = hubFolder(folder)
  // a hub worktree with commits that are not on the default branch keeps them: the worker pushes them
  // (pushHandBack) before it prepares the next session
  const ahead = existsSync(hubTree) && Number(git(['rev-list', '--count', `${branch}..HEAD`], hubTree, { check: false }).out) > 0
  if (ahead) log(`${name}: the hub worktree of ${task.id} has commits that are not on ${branch}, so it is not reset`)
  else hubWorktree(hub, hubTree, branch)
  const factory = factoryOf(hubTree)
  const main = join(hub, 'repos', task.repo)
  if (!existsSync(main)) sh('npx', ['-y', '@dean0x/mars', 'clone'], hub, { timeout: LONG_MS })
  const tree = codeFolder(folder, task)
  const taskBranch = `task/${task.id}`
  git(['fetch', '--quiet', 'origin'], main)
  if (!existsSync(tree)) {
    const local = git(['rev-parse', '--verify', '--quiet', taskBranch], main, { check: false }).ok
    const remote = git(['rev-parse', '--verify', '--quiet', `origin/${taskBranch}`], main, { check: false }).ok
    let base = git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], main, { check: false }).out || 'origin/main'
    const pull = task.source?.match(/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/)
    if (!local && !remote && pull && pull[1] === repoSlugs(hub)[task.repo]) {
      git(['fetch', '--quiet', 'origin', `pull/${pull[2]}/head`], main)
      base = git(['rev-parse', 'FETCH_HEAD'], main).out
    }
    if (local) git(['worktree', 'add', '--quiet', tree, taskBranch], main)
    else git(['worktree', 'add', '--quiet', '-b', taskBranch, tree, remote ? `origin/${taskBranch}` : base], main)
  } else {
    // a later session of the task: take the commits that a person or another machine pushed to task/<id>
    git(['merge', '--quiet', '--ff-only', `origin/${taskBranch}`], tree, { check: false })
  }
  for (const file of factory.repos?.[task.repo]?.copy ?? []) {
    if (existsSync(join(main, file)) && !existsSync(join(tree, file))) cpSync(join(main, file), join(tree, file))
  }
  const setup = factory.repos?.[task.repo]?.setup
  if (setup) {
    const result = sh('sh', ['-c', setup], tree, { check: false, timeout: LONG_MS })
    if (!result.ok) log(`${name}: setup of ${task.repo} for ${task.id} failed, the sessions go on:\n${result.err || result.out}`)
  }
  copySkills(name, hubTree, tree)
  for (const pkg of task.packages.length ? task.packages : [null]) {
    const at = sessionFolder(folder, task, pkg)
    if (!existsSync(at)) throw new Error(`${task.id} names the package ${pkg}, and ${task.repo} has no folder ${pkg}`)
    writeSettings(hubTree, tree, at)
  }
  return folder
}

// Copies each skill of the hub into .claude/skills and .agents/skills of the repository, so that each agent
// finds them from each folder of the repository. They are copies, not links: Antigravity skips a skill whose
// folder is a link. Each session of a task gets the skills of the hub as they are at its start. A skill that
// the repository itself has, with the same name, is not copied.
function copySkills(name, hubTree, tree) {
  const from = join(hubTree, '.claude/skills')
  if (!existsSync(from)) return
  for (const dir of ['.claude/skills', '.agents/skills']) {
    mkdirSync(join(tree, dir), { recursive: true })
    for (const skill of readdirSync(from)) {
      if (!existsSync(join(from, skill, 'SKILL.md'))) continue
      const to = join(tree, dir, skill)
      if (existsSync(to) && git(['ls-files', '--error-unmatch', join(dir, skill)], tree, { check: false }).ok) {
        log(`${name}: the repository has its own skill ${skill} in ${dir}, so the skill of the hub is not copied`)
        continue
      }
      rmSync(to, { recursive: true, force: true })
      cpSync(join(from, skill), to, { recursive: true, dereference: true })
      exclude(tree, `/${dir}/${skill}/`)
    }
  }
}

// Claude Code reads the settings of the folder that a session starts in, and of no parent folder. The
// settings of the hub (.claude/settings.json) go to .claude/settings.local.json of each session folder: its
// deny rules and its rules for commands as they are, and its rules for edits of the hub and of repos/ as
// rules for the worktrees of the task. The other agents have no such file: their mode gives their limits.
function writeSettings(hubTree, tree, at) {
  const path = join(hubTree, '.claude/settings.json')
  if (!existsSync(path)) return
  const settings = JSON.parse(readFileSync(path, 'utf8'))
  const rewrite = (rule) => {
    const edit = rule.match(/^(Edit|Write|Read)\(\/(repos\/\*\*|tasks\/\*\*|explorations\/\*\*)\)$/)
    if (!edit) return [rule]
    if (edit[2] === 'repos/**') return [`${edit[1]}(/${tree}/**)`]
    return [`${edit[1]}(/${hubTree}/${edit[2]})`]
  }
  const permissions = settings.permissions ?? {}
  const local = {
    ...settings,
    permissions: { ...permissions, allow: (permissions.allow ?? []).flatMap(rewrite), deny: permissions.deny ?? [] },
  }
  mkdirSync(join(at, '.claude'), { recursive: true })
  writeFileSync(join(at, '.claude/settings.local.json'), `${JSON.stringify(local, null, 2)}\n`)
  const relative = at === tree ? '' : `/${at.slice(tree.length + 1)}`
  exclude(tree, `${relative}/.claude/settings.local.json`)
}

// adds a pattern to the exclude file of a repository, which each of its worktrees shares
function exclude(tree, pattern) {
  const path = resolve(tree, git(['rev-parse', '--git-common-dir'], tree).out, 'info/exclude')
  const lines = existsSync(path) ? readFileSync(path, 'utf8').split('\n') : []
  if (lines.includes(pattern)) return
  mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, `${pattern}\n`)
}

// Removes the folder of a task: its worktrees, its folder and the local task/<id> branch when each of its
// commits is on origin. A folder of the earlier layout (.factory/<kind>/<id>, a worktree of the hub with
// repos/<repo> inside) is removed too.
export function removeTask(hub, folder, task) {
  const repos = [task?.repo, ...(task?.invalidRepos ?? [])].filter(Boolean)
  for (const repo of repos) {
    const main = join(hub, 'repos', repo)
    for (const tree of [join(folder, repo), join(folder, 'repos', repo)]) {
      if (existsSync(tree)) git(['worktree', 'remove', '--force', tree], main, { check: false })
    }
    if (task && ['done', 'discarded'].includes(task.status)) removeBranch(hub, repo, task)
  }
  for (const tree of [hubFolder(folder), folder]) {
    if (existsSync(join(tree, '.git'))) git(['worktree', 'remove', '--force', tree], hub, { check: false })
  }
  rmSync(folder, { recursive: true, force: true })
  git(['worktree', 'prune'], hub, { check: false })
}

// Deletes the local task/<id> branch of a repository. A task that is `done` was accepted by the merge of its
// pull request, and a squash merge leaves the commits of the branch on no branch of origin, so its branch
// goes. A task that is `discarded` keeps its branch while it has commits that are not on origin's task/<id>.
function removeBranch(hub, repo, task) {
  const branch = `task/${task.id}`
  const main = join(hub, 'repos', repo)
  if (!existsSync(main) || !git(['rev-parse', '--verify', '--quiet', branch], main, { check: false }).ok) return
  git(['fetch', '--quiet', 'origin'], main, { check: false })
  if (task.status === 'done' || git(['merge-base', '--is-ancestor', branch, `origin/${branch}`], main, { check: false }).ok) {
    git(['branch', '--quiet', '-D', branch], main)
  } else {
    log(`${basename(hub)}: kept ${branch} in repos/${repo}: it has commits that are not on origin`)
  }
}

// The side effects of a change of status, as state-machine.md gives them: commit, push with a rebase when
// the push is rejected, then sync the issue. A rebase that conflicts on the status line means someone else
// changed the status, and the change is dropped.
export function setStatus(folder, task, from, to, message, branch) {
  const path = join(folder, 'tasks', task.file)
  const src = readFileSync(path, 'utf8')
  if (!new RegExp(`^status: ${from}$`, 'm').test(src)) return false
  writeFileSync(path, src.replace(new RegExp(`^status: ${from}$`, 'm'), `status: ${to}`))
  git(['add', join('tasks', task.file)], folder)
  git(['commit', '--quiet', '-m', message], folder)
  for (let attempt = 0; attempt < 3; attempt++) {
    if (git(['push', '--quiet', 'origin', 'HEAD:main'], folder, { check: false }).ok) {
      syncIssue('', folder, task, branch)
      return true
    }
    git(['fetch', '--quiet', 'origin'], folder)
    if (!git(['rebase', '--quiet', branch], folder, { check: false }).ok) {
      git(['rebase', '--abort'], folder, { check: false })
      return false
    }
  }
  return false
}

// Pushes the hub commits that a session of the worker left in its folder because it ended before it pushed,
// or its push was rejected when the default branch moved: the commits on top of the default branch that
// change only the task's own file or its screenshots (tasks/<id>/), when `accept` takes the task's status in
// them. It rebases and pushes, three times at most, as setStatus does. A rebase that conflicts drops them,
// for the person. The repositories of the task under repos/ are never touched. Returns whether it pushed.
export function pushHandBack(name, task, folder, branch, kind, accept) {
  if (!folder || !existsSync(folder)) return false
  git(['fetch', '--quiet', 'origin'], folder, { check: false })
  const ahead = git(['rev-list', '--count', `${branch}..HEAD`], folder, { check: false })
  if (!ahead.ok || Number(ahead.out) === 0) return false
  const changed = git(['diff', '--name-only', `${branch}...HEAD`], folder).out.split('\n').filter(Boolean)
  const own = (file) => file === `tasks/${task.file}` || file.startsWith(`tasks/${task.id}/`)
  if (!changed.length || !changed.every(own)) return false
  const status = git(['show', `HEAD:tasks/${task.file}`], folder, { check: false }).out.match(/^status:\s*(\S+)/m)?.[1]
  if (!status || !accept(status)) return false

  log(`${name}: ${task.id}'s ${kind} session ended before it pushed its hand-back (${status}); pushing it`)
  if (DRY) return true
  for (let attempt = 0; attempt < 3; attempt++) {
    const rebase = git(['-c', 'commit.gpgsign=false', 'rebase', '--quiet', branch], folder, { check: false })
    if (!rebase.ok) {
      git(['rebase', '--abort'], folder, { check: false })
      return false
    }
    if (git(['push', '--quiet', 'origin', `HEAD:${branch.replace(/^origin\//, '')}`], folder, { check: false }).ok) {
      syncIssue(name, folder, task, branch)
      return true
    }
    git(['fetch', '--quiet', 'origin'], folder, { check: false })
  }
  return false
}

// Syncs the issue of a task (scripts/sync-issues.mjs of the hub). A sync that creates the issue writes its URL
// in the task file: the URL is committed and pushed, so that a later sync does not create a second issue.
// A push that is rejected is tried again after a rebase, three times at most.
function syncIssue(name, folder, task, branch) {
  if (!existsSync(join(folder, 'scripts/sync-issues.mjs'))) return
  const sync = sh('node', ['scripts/sync-issues.mjs', task.id], folder, { check: false })
  if (!sync.ok) return log(`${name}: ${task.id}: the issue sync failed: ${sync.err || sync.out}`)
  const file = join('tasks', task.file)
  if (git(['status', '--porcelain', '--', file], folder).out === '') return
  git(['add', file], folder)
  git(['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', `chore: link the issue of ${task.id}`], folder)
  for (let attempt = 0; attempt < 3; attempt++) {
    if (git(['push', '--quiet', 'origin', `HEAD:${branch.replace(/^origin\//, '')}`], folder, { check: false }).ok) return
    git(['fetch', '--quiet', 'origin'], folder, { check: false })
    if (!git(['rebase', '--quiet', branch], folder, { check: false }).ok) {
      git(['rebase', '--abort'], folder, { check: false })
      return log(`${name}: ${task.id}: the link of its issue could not be pushed`)
    }
  }
}

// a change of status in a short-lived worktree of the hub
export function changeStatus(hub, task, branch, from, to, message) {
  if (DRY) return log(`would set ${task.id} from ${from} to ${to}`) ?? true
  const folder = join(hub, '.factory/status', task.id)
  if (existsSync(folder)) git(['worktree', 'remove', '--force', folder], hub, { check: false })
  hubWorktree(hub, folder, branch)
  try {
    return setStatus(folder, task, from, to, message, branch)
  } finally {
    git(['worktree', 'remove', '--force', folder], hub, { check: false })
  }
}

// ---- sessions -------------------------------------------------------------------------------------------

// the sessions of Paseo, and a test for a session that still runs
export function sessions() {
  const agents = JSON.parse(paseo(['ls', '-a', '--json']).out)
  // `paseo run --quiet` prints an id that a full id starts with
  return (id) => agents.some((agent) => id && agent.id.startsWith(id) && agent.status === 'running')
}

// Resolves the provider of a session by stage:
// - build: task.provider -> build.providers.build -> build.provider -> 'claude'
// - triage / accept: build.providers.<stage> -> task.provider -> build.provider -> 'claude'
// - score: override (scorer.provider) -> build.providers.score -> build.provider -> 'claude' (independent of task.provider)
export function resolveProvider(factory, task, stage = 'build', override = null) {
  if (override) return override
  const stageProvider = factory.build?.providers?.[stage]
  if (stage === 'score') return stageProvider ?? factory.build?.provider ?? 'claude'
  if (stage === 'build') return task?.provider ?? stageProvider ?? factory.build?.provider ?? 'claude'
  return stageProvider ?? task?.provider ?? factory.build?.provider ?? 'claude'
}

// a Paseo session that starts in `folder`, for a task: in a folder of the repository (build, triage, score),
// or in the hub worktree (accept). Its provider comes from resolveProvider(), and its mode is the one
// `build.modes` gives that provider, so nobody answers its prompts. `build.thinking` is one level for each
// provider, or one for all; a provider with none gets no thinking option, so the effort comes from the
// settings of the person, or from the model (Antigravity).
export function startSession(folder, hubTree, title, prompt, task, { stage = 'build', provider: providerOverride = null } = {}) {
  const factory = factoryOf(hubTree)
  const provider = resolveProvider(factory, task, stage, providerOverride)
  const name = provider.split('/')[0]
  const mode = factory.build?.modes?.[name] ?? factory.build?.mode ?? 'auto'
  const levels = factory.build?.thinking
  const thinking = typeof levels === 'object' ? levels?.[name] : levels
  if (DRY) return log(`would start the session "${title}" in ${folder} with ${provider} in ${mode}`)
  // a session in a folder of the hub (accept) gets the links of the hub; a session in a repository uses
  // the instructions and the skills of the repository
  if (existsSync(join(folder, 'tasks'))) linkForAgents(folder)
  return paseo([
    'run', '--no-wait', '--quiet',
    ...Object.entries(SESSION_ENV).flatMap(([key, value]) => ['--env', `${key}=${value}`]),
    '--cwd', folder,
    '--provider', provider,
    '--mode', mode,
    ...(thinking ? ['--thinking', thinking] : []),
    '--title', title,
    prompt,
  ]).out
}

// Claude Code reads CLAUDE.md and .claude/skills; the other agents read AGENTS.md and .agents/skills. A hub
// commits the second two as links to the first two (scripts/update-skills.mjs makes them). A hub that does
// not have them yet gets them in the session's folder, and git ignores them there.
function linkForAgents(folder) {
  const missing = [['AGENTS.md', 'CLAUDE.md'], ['.agents/skills', '.claude/skills']]
    .filter(([link, target]) => existsSync(join(folder, target)) && !lstatSync(join(folder, link), { throwIfNoEntry: false }))
  if (missing.length === 0) return
  const exclude = resolve(folder, git(['rev-parse', '--git-path', 'info/exclude'], folder).out)
  const excluded = existsSync(exclude) ? readFileSync(exclude, 'utf8').split('\n') : []
  mkdirSync(dirname(exclude), { recursive: true })
  for (const [link, target] of missing) {
    mkdirSync(dirname(join(folder, link)), { recursive: true })
    symlinkSync(join(folder, target), join(folder, link))
    if (!excluded.includes(`/${link}`)) appendFileSync(exclude, `/${link}\n`)
  }
}

// ---- reports --------------------------------------------------------------------------------------------

// Each report opens its own issue in the fleet repository, titled with the hub, the machine and the first
// line of the report. A person closes a problem when it is handled; a report that is no problem is closed
// at once. A report that cannot reach GitHub stays in the log, returns false, and does not stop the poll.
export function report(name, message, { problem = true } = {}) {
  const firstLine = message.split('\n')[0]
  log(`${name}: ${firstLine}`)
  if (DRY) return false
  if (!FLEET_REPO) return true
  const gh = (args) => sh('gh', [...args, '--repo', FLEET_REPO], HOME, { check: false })
  const created = gh(['issue', 'create', '--title', reportTitle(name, firstLine), '--body', message])
  if (!created.ok) return log(`${name}: the report did not reach GitHub: ${created.err || created.out}`) ?? false
  if (!problem) gh(['issue', 'close', created.out.trim()])
  return true
}

export function reportOnce(hubState, key, name, message) {
  if (hubState.notified[key]) return
  hubState.notified[key] = new Date().toISOString()
  report(name, message)
}

// `<hub> on <machine>: <text>`, with the Markdown marks of the text removed, and at most 100 characters of it
export function reportTitle(name, text) {
  const plain = text.replace(/[*`]/g, '')
  return `${name} on ${HOST}: ${plain.length > 100 ? `${plain.slice(0, 99)}…` : plain}`
}

// where a session opens an issue for a fault outside its task, or null for a fleet that is not on GitHub
export function reportTarget(name) {
  return FLEET_REPO ? { repo: FLEET_REPO, titlePrefix: reportTitle(name, '') } : null
}
