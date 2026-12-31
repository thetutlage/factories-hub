// The builder: takes the next `ready` change task of a hub by the rule of "Build" in state-machine.md,
// claims it on GitHub, prepares the folder of the task (lib.mjs, "the folder of a task"), and builds it with
// one Paseo session for each of its packages, in their order, each started in the folder of its package. A
// task with no packages gets one session at the root of its repository. One build at a time in each hub,
// or up to `build.parallel` of factory.json when no two of them share a repository.
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DRY, HOST, codeFolder, factoryOf, hubFolder, hubWorktree, log, prepareTask, pushHandBack, reportOnce, reportTarget, sessionFolder, setStatus, startSession, taskFolder } from './lib.mjs'

const CHANGES = fileURLToPath(new URL('changes.mjs', import.meta.url))

export function builder({ name, hub, hubState, tasks, branch, running }) {
  // each claimed task and each session that is still running takes a slot, and its repository
  const busy = new Map()
  let handedBack = false
  for (const claimed of tasks.filter((task) => task.status === 'building')) {
    const build = hubState.builds[claimed.id]
    // a build that never started was reported when it failed
    if (build?.agent && !running(build.agent)) {
      // the session of a package ended: push what it left, and start the next package at the next poll
      if (handBack(name, claimed, build, branch)) {
        handedBack = true
        continue
      }
      const steps = stepsOf(claimed)
      if (stepDone(build) && build.step + 1 < steps.length) {
        if (DRY) {
          log(`would start the session of ${steps[build.step + 1]} for ${claimed.id}`)
          busy.set(claimed.id, claimed.repo)
          continue
        }
        try {
          prepareTask(name, hub, claimed, branch)
          startStep(name, hubState, claimed, build.folder, build.step + 1)
        } catch (error) {
          reportOnce(hubState, `step-${claimed.id}-${build.step + 1}`, name, `${claimed.id} could not start its session for ${steps[build.step + 1]}:\n\n\`\`\`\n${error.message.slice(-1500)}\n\`\`\`\n\nFix the cause, then set the task back to \`ready\`.`)
        }
      } else {
        const which = claimed.packages.length ? ` for ${steps[build.step ?? 0]}` : ''
        reportOnce(hubState, `stale-${claimed.id}-${build.step ?? 0}`, name, `${claimed.id} is still \`building\`, but its session${which} has ended without handing back. Look at the session in Paseo, then set the task's status.`)
      }
    }
    busy.set(claimed.id, claimed.repo)
  }
  for (const [id, build] of Object.entries(hubState.builds)) {
    if (!busy.has(id) && running(build.agent)) busy.set(id, tasks.find((task) => task.id === id)?.repo)
  }
  // a hand-back changed the hub: the next poll reads it before it claims a task
  if (handedBack || busy.size >= slotsOf(hub)) return

  const task = nextTask(name, hub, hubState, tasks, new Set(busy.values()))
  if (task) build(name, hub, hubState, task, branch)
}

// the packages of a task in the order of their sessions, or one session at the root of the repository
const stepsOf = (task) => (task.packages.length ? task.packages : [null])
// the file that the session of a package writes when its part is done, in the folder of the task
const stepFile = (folder, index) => join(folder, 'steps', String(index + 1))
function stepDone(build) {
  if (!build.folder || build.step === undefined) return false
  const file = stepFile(build.folder, build.step)
  return existsSync(file) && readFileSync(file, 'utf8').trim() === 'done'
}

// `build.parallel` of factory.json: how many builds run at the same time. One when it is not set.
function slotsOf(hub) {
  const parallel = factoryOf(hub).build?.parallel
  return Number.isInteger(parallel) && parallel > 1 ? parallel : 1
}

// A session hands back by its status: anything but `building` in its own commits. The session of a package
// that is not the last one keeps `building`, and hands back with its step file.
function handBack(name, task, build, branch) {
  if (!build.folder) return false
  // a build of the earlier layout: the hub worktree is the folder itself
  const hubTree = existsSync(hubFolder(build.folder)) ? hubFolder(build.folder) : build.folder
  return pushHandBack(name, task, hubTree, branch, 'build', (status) => status !== 'building' || stepDone(build))
}

// rework first, then the lowest number; each dependency done, only the repositories of build.repos, and
// no repository that a running build uses. A task that does not give one repository is reported once.
function nextTask(name, hub, hubState, tasks, busyRepos) {
  const allowed = factoryOf(hub).build?.repos
  const done = new Set(tasks.filter((task) => task.status === 'done').map((task) => task.id))
  return tasks
    .filter((task) => task.status === 'ready' && task.deps.every((dep) => done.has(dep)))
    .filter((task) => {
      if (task.repo) return true
      const which = task.invalidRepos ? `gives ${task.invalidRepos.length} repositories (${task.invalidRepos.join(', ')})` : 'gives no repository'
      reportOnce(hubState, `repo-${task.id}`, name, `${task.id} ${which}. A task changes one repository: split it into one task for each repository, or set \`repo:\`. The worker does not build it.`)
      return false
    })
    .filter((task) => !allowed || allowed.includes(task.repo))
    .filter((task) => !busyRepos.has(task.repo))
    .sort((a, b) => Number(b.rework) - Number(a.rework) || a.number - b.number)[0]
}

function build(name, hub, hubState, task, branch) {
  const folder = taskFolder(name, task.id)
  log(`${name}: building ${task.id}${task.rework ? ' (rework)' : ''} in ${folder}`)
  if (DRY) return log(`would claim ${task.id}, prepare ${folder} and start the session of ${stepsOf(task)[0] ?? 'the repository'}`)

  mkdirSync(folder, { recursive: true })
  hubWorktree(hub, hubFolder(folder), branch)
  if (!setStatus(hubFolder(folder), task, 'ready', 'building', `chore: claim ${task.id} for a build on ${HOST}`, branch)) {
    return log(`${name}: ${task.id} was claimed elsewhere`)
  }
  // a new build of the task: its earlier reports may come again, and each package is built again
  for (const key of Object.keys(hubState.notified)) {
    if (key.startsWith(`stale-${task.id}-`) || key.startsWith(`step-${task.id}-`) || key === `start-${task.id}`) delete hubState.notified[key]
  }
  rmSync(join(folder, 'steps'), { recursive: true, force: true })

  // after the claim, a failure leaves the task "building" with no session, so it is reported
  try {
    prepareTask(name, hub, task, branch)
    startStep(name, hubState, task, folder, 0)
  } catch (error) {
    hubState.builds[task.id] = { agent: null, folder, step: 0, started: new Date().toISOString() }
    reportOnce(hubState, `start-${task.id}`, name, `${task.id} is claimed, but its build could not start:\n\n\`\`\`\n${error.message.slice(-1500)}\n\`\`\`\n\nFix the cause, then set the task back to \`ready\`.`)
  }
}

// starts the session of one package of the task, in the folder of the package
function startStep(name, hubState, task, folder, index) {
  const steps = stepsOf(task)
  const pkg = steps[index]
  const last = index === steps.length - 1
  mkdirSync(join(folder, 'steps'), { recursive: true })
  const target = reportTarget(name)
  const prompt = [
    `Use the build skill to build ${task.id}. The worker claimed it for this run, so its status is building.`,
    `The hub is at ${hubFolder(folder)}. The code is the repository ${task.repo}, at ${codeFolder(folder, task)}, on the branch task/${task.id}.`,
    pkg
      ? `This session builds the part of the task in the package ${pkg}, and you start in its folder. It is session ${index + 1} of ${steps.length}, for the packages ${steps.join(', ')}, in this order.`
      : 'This session builds the whole task, and you start at the root of the repository.',
    last
      ? 'This is the last session of the build: it runs each check of the repository, opens or updates the pull request, and hands the task back.'
      : `This is not the last session. When your part is done and the task is still building, write the word done to ${stepFile(folder, index)}. The worker then starts the session of ${steps[index + 1]}.`,
    `The command that prints the changes on its pull requests since the last triage: node '${CHANGES}' '${name}' '${task.id}'`,
    target
      ? `Report a fault outside the task as a new issue: gh issue create --repo ${target.repo} --title '${target.titlePrefix}${task.id}: <the fault in a few words>' --body '<what failed, and the cause>'.`
      : '',
  ].filter(Boolean).join('\n')
  const agent = startSession(sessionFolder(folder, task, pkg), hubFolder(folder), `${name} ${task.id}${pkg ? ` ${pkg}` : ''}`, prompt, task, { stage: 'build' })
  hubState.builds[task.id] = { agent, folder, step: index, started: new Date().toISOString() }
  log(`${name}: started ${task.id}${pkg ? ` (${pkg}, ${index + 1} of ${steps.length})` : ''} in session ${agent}`)
}
