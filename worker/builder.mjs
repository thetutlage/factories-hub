// The builder: takes the next `ready` change task of a hub by the rule of "Build" in state-machine.md,
// claims it on GitHub, prepares a build folder of worktrees, and starts one Paseo session in it with the
// build skill. One build at a time in each hub, or up to `build.parallel` of factory.json when no two of
// them share a repository.
import { appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DRY, HOST, factoryOf, git, hubWorktree, log, pushHandBack, removeFolder, repoSlugs, reportOnce, reportTarget, setStatus, sh, startSession } from './lib.mjs'

const CHANGES = fileURLToPath(new URL('changes.mjs', import.meta.url))

export function builder({ name, hub, hubState, tasks, branch, running }) {
  cleanUp(hub, hubState, tasks, running)

  // each claimed task and each session that is still running takes a slot, and its repositories
  const busy = new Map()
  let handedBack = false
  for (const claimed of tasks.filter((task) => task.status === 'building')) {
    const build = hubState.builds[claimed.id]
    // a build that never started was reported when it failed
    if (build?.agent && !running(build.agent)) {
      // a session that could not push its hand-back (Codex in auto-review may not push the default branch)
      if (handBack(name, claimed, build, branch)) {
        handedBack = true
        continue
      }
      reportOnce(hubState, `stale-${claimed.id}`, name, `${claimed.id} is still \`building\`, but its session has ended. Look at the session in Paseo, then set the task's status.`)
    }
    busy.set(claimed.id, claimed.repos)
  }
  for (const [id, build] of Object.entries(hubState.builds)) {
    if (!busy.has(id) && running(build.agent)) busy.set(id, tasks.find((task) => task.id === id)?.repos ?? [])
  }
  // a hand-back changed the hub: the next poll reads it before it claims a task
  if (handedBack || busy.size >= slotsOf(hub)) return

  const task = nextTask(hub, tasks, new Set([...busy.values()].flat()))
  if (task) build(name, hub, hubState, task, branch)
}

// `build.parallel` of factory.json: how many builds run at the same time. One when it is not set.
function slotsOf(hub) {
  const parallel = factoryOf(hub).build?.parallel
  return Number.isInteger(parallel) && parallel > 1 ? parallel : 1
}

// A build hands back by its status: anything but `building` in its own commits.
function handBack(name, task, build, branch) {
  return pushHandBack(name, task, build.folder, branch, 'build', (status) => status !== 'building')
}

// rework first, then the lowest number; each dependency done, only the repositories of build.repos, and
// no repository that a running build uses
function nextTask(hub, tasks, busyRepos) {
  const allowed = factoryOf(hub).build?.repos
  const done = new Set(tasks.filter((task) => task.status === 'done').map((task) => task.id))
  return tasks
    .filter((task) => task.status === 'ready' && task.deps.every((dep) => done.has(dep)))
    .filter((task) => !allowed || task.repos.every((repo) => allowed.includes(repo)))
    .filter((task) => !task.repos.some((repo) => busyRepos.has(repo)))
    .sort((a, b) => Number(b.rework) - Number(a.rework) || a.number - b.number)[0]
}

function build(name, hub, hubState, task, branch) {
  const folder = join(hub, '.factory/builds', task.id)
  log(`${name}: building ${task.id}${task.rework ? ' (rework)' : ''} in ${folder}`)
  if (DRY) return log(`would claim ${task.id}, prepare ${folder} and start a session`)

  hubWorktree(hub, folder, branch)
  if (!setStatus(folder, task, 'ready', 'building', `chore: claim ${task.id} for a build on ${HOST}`, branch)) {
    log(`${name}: ${task.id} was claimed elsewhere`)
    return removeFolder(hub, folder, task)
  }
  // a new build of the task: its earlier reports may come again
  delete hubState.notified[`stale-${task.id}`]
  delete hubState.notified[`start-${task.id}`]

  // after the claim, a failure leaves the task "building" with no session, so it is reported
  try {
    prepare(name, hub, task, folder)
    const target = reportTarget(name)
    const prompt = [
      `Use the build skill to build ${task.id}. The worker claimed it for this run, so its status is building.`,
      `The command that prints the changes on its pull requests since the last triage: node '${CHANGES}' '${name}' '${task.id}'`,
      target
        ? `Report a fault outside the task as a new issue: gh issue create --repo ${target.repo} --title '${target.titlePrefix}${task.id}: <the fault in a few words>' --body '<what failed, and the cause>'.`
        : '',
    ].filter(Boolean).join('\n')
    const agent = startSession(folder, `${name} ${task.id}`, prompt, task)
    hubState.builds[task.id] = { agent, folder, started: new Date().toISOString() }
    log(`${name}: started ${task.id} in session ${agent}`)
  } catch (error) {
    hubState.builds[task.id] = { agent: null, folder, started: new Date().toISOString() }
    reportOnce(hubState, `start-${task.id}`, name, `${task.id} is claimed, but its build could not start:\n\n\`\`\`\n${error.message.slice(-1500)}\n\`\`\`\n\nFix the cause, then set the task back to \`ready\`.`)
  }
}

// a worktree of each repository of the task on task/<id>, with the copied files and the setup of factory.json.
// For a task whose `source` is a pull request of the repository, a new task/<id> starts from the head of that
// pull request, so the commits of the contributor stay (state-machine.md, "A pull request of a contributor").
function prepare(name, hub, task, folder) {
  const factory = factoryOf(folder)
  const slugs = repoSlugs(hub)
  if (task.repos.some((repo) => !existsSync(join(hub, 'repos', repo)))) sh('npx', ['-y', '@dean0x/mars', 'clone'], hub)
  for (const repo of task.repos) {
    const main = join(hub, 'repos', repo)
    const tree = join(folder, 'repos', repo)
    const taskBranch = `task/${task.id}`
    git(['fetch', '--quiet', 'origin'], main)
    if (!existsSync(tree)) {
      const local = git(['rev-parse', '--verify', '--quiet', taskBranch], main, { check: false }).ok
      const remote = git(['rev-parse', '--verify', '--quiet', `origin/${taskBranch}`], main, { check: false }).ok
      let base = git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], main, { check: false }).out || 'origin/main'
      const pull = task.source?.match(/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/)
      if (!local && !remote && pull && pull[1] === slugs[repo]) {
        git(['fetch', '--quiet', 'origin', `pull/${pull[2]}/head`], main)
        base = git(['rev-parse', 'FETCH_HEAD'], main).out
      }
      if (local) git(['worktree', 'add', '--quiet', tree, taskBranch], main)
      else git(['worktree', 'add', '--quiet', '-b', taskBranch, tree, remote ? `origin/${taskBranch}` : base], main)
    }
    for (const file of factory.repos?.[repo]?.copy ?? []) {
      if (existsSync(join(main, file)) && !existsSync(join(tree, file))) cpSync(join(main, file), join(tree, file))
    }
    const setup = factory.repos?.[repo]?.setup
    if (setup) {
      const result = sh('sh', ['-c', setup], tree, { check: false })
      if (!result.ok) log(`${name}: setup of ${repo} for ${task.id} failed, the build continues:\n${result.err || result.out}`)
    }
    linkSkills(name, folder, repo, tree)
  }
}

// The session starts in the build folder, and an agent loads skills only from the folder a session starts
// in, so the skills of a repository (its own, or ones its setup installs) are linked into the build
// folder's .claude/skills, which the hub's .agents/skills links to. A repository keeps them in
// .claude/skills, in .agents/skills, or in both, and a skill that is in both is linked once. A skill of
// the hub keeps its name; git ignores the links.
function linkSkills(name, folder, repo, tree) {
  const sources = ['.claude/skills', '.agents/skills'].map((dir) => join(tree, dir)).filter((dir) => existsSync(dir))
  if (sources.length === 0) return
  const to = join(folder, '.claude/skills')
  const exclude = resolve(folder, git(['rev-parse', '--git-path', 'info/exclude'], folder).out)
  const excluded = existsSync(exclude) ? readFileSync(exclude, 'utf8').split('\n') : []
  mkdirSync(to, { recursive: true })
  mkdirSync(dirname(exclude), { recursive: true })
  for (const from of sources) {
    for (const skill of readdirSync(from)) {
      if (!existsSync(join(from, skill, 'SKILL.md'))) continue
      const link = join(to, skill)
      // a rework build of the task finds the links of its first build, and a skill in both folders of the
      // repository finds the link of the first folder
      if (existsSync(link) && lstatSync(link).isSymbolicLink() && realpathSync(link) === realpathSync(join(from, skill))) continue
      if (existsSync(link)) {
        log(`${name}: the skill ${skill} of ${repo} has the name of a skill in the build folder, and is not linked`)
        continue
      }
      symlinkSync(join(from, skill), link)
      if (!excluded.includes(`/.claude/skills/${skill}`)) appendFileSync(exclude, `/.claude/skills/${skill}\n`)
    }
  }
}

// removes the build folders of finished tasks
function cleanUp(hub, hubState, tasks, running) {
  for (const [id, build] of Object.entries(hubState.builds)) {
    const task = tasks.find((t) => t.id === id)
    if (!['done', 'discarded'].includes(task?.status) || running(build.agent)) continue
    log(`${basename(hub)}: ${id} is ${task.status}, removing its build folder`)
    if (!DRY) {
      removeFolder(hub, build.folder, task)
      removeBranches(hub, task)
    }
    delete hubState.builds[id]
  }
}

// deletes the local task/<id> branch of each repository when each of its commits is on origin's task/<id>
function removeBranches(hub, task) {
  const branch = `task/${task.id}`
  for (const repo of task.repos) {
    const main = join(hub, 'repos', repo)
    if (!existsSync(main) || !git(['rev-parse', '--verify', '--quiet', branch], main, { check: false }).ok) continue
    git(['fetch', '--quiet', 'origin'], main, { check: false })
    if (git(['merge-base', '--is-ancestor', branch, `origin/${branch}`], main, { check: false }).ok) {
      git(['branch', '--quiet', '-D', branch], main)
    } else {
      log(`${basename(hub)}: kept ${branch} in repos/${repo}: it has commits that are not on origin`)
    }
  }
}
