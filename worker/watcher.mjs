// The watcher: looks at the pull requests of each change task in `review`, by the rules of "The watcher
// script" in state-machine.md. Each pull request merged: the task goes to `accepting`, and an accept
// session starts. A pull request closed with no merge: the task goes back to `draft`. A change on an open
// pull request: a triage session starts, at once for a submitted review, and for other changes once they
// are 5 minutes old. A task in `blocked` waits on the person, who can answer on its pull request: a change
// on its open pull requests starts a triage too. The activity of the factory itself is
// not a change, so the replies and comments of its own sessions do not start a triage. A triage session
// that ended before it pushed its hand-back gets it pushed, as a build does.
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DRY, FACTORY_LOGIN, changeStatus, codeFolder, git, hubFolder, hubWorktree, log, prepareTask, pushHandBack, reportOnce, reportTarget, repoSlugs, sessionFolder, sh, startSession, taskFolder } from './lib.mjs'

const QUIET_MS = 5 * 60 * 1000
const FAILED = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'NEUTRAL', 'ERROR'])

export function watcher(context) {
  const { hubState, tasks } = context
  hubState.accepts ??= {}
  hubState.watch ??= {}
  cleanUp(context)
  for (const task of tasks.filter((t) => ['review', 'blocked', 'accepting'].includes(t.status))) {
    try {
      if (task.status === 'review') review(context, task)
      else if (task.status === 'blocked') blocked(context, task)
      else accepting(context, task)
    } catch (error) {
      log(`${context.name}: ${task.id}: ${error.message}`)
    }
  }
}

function review(context, task) {
  const { name, hub, hubState, branch } = context
  const prs = pullRequests(hub, task)
  if (!prs) return

  const open = prs.filter((pr) => pr.state === 'OPEN')
  if (open.length) return triage(context, task, open)

  const closed = prs.filter((pr) => pr.state === 'CLOSED')
  // the pull request of a contributor, closed by its author or the person: the task ends with it
  if (task.source && closed.some((pr) => pr.url.replace(/\/$/, '') === task.source)) {
    changeStatus(hub, task, branch, 'review', 'discarded', `chore: discard ${task.id}, its pull request ${task.source} was closed`)
    return
  }
  if (closed.length) {
    const key = `closed-${task.id}-${closed.map((pr) => pr.number).join('-')}`
    if (hubState.notified[key]) return
    if (!changeStatus(hub, task, branch, 'review', 'draft', `chore: set ${task.id} back to draft, its pull request was closed`)) return
    return reportOnce(hubState, key, name, `${task.id}: ${closed.map((pr) => pr.url).join(', ')} was closed with no merge. The worker set the task back to \`draft\`. Change it and probe it again, or discard it.`)
  }

  if (!changeStatus(hub, task, branch, 'review', 'accepting', `chore: accept ${task.id}, each of its pull requests is merged`)) return
  startAccept(context, task, prs)
}

// a task in blocked: the person can answer its questions on its open pull requests, and triage records it
function blocked(context, task) {
  const prs = pullRequests(context.hub, task)
  if (!prs) return
  const open = prs.filter((pr) => pr.state === 'OPEN')
  if (open.length) triage(context, task, open)
}

// a task in accepting: its accept session runs, or ended, or never started on this machine
function accepting(context, task) {
  const { name, hubState, running } = context
  const accept = hubState.accepts[task.id]
  if (!accept) {
    const prs = pullRequests(context.hub, task)
    if (prs) startAccept(context, task, prs)
    return
  }
  if (!running(accept.agent)) {
    reportOnce(hubState, `stale-accept-${task.id}`, name, `${task.id} is still \`accepting\`, but its accept session has ended. Look at the session in Paseo, then run the accept skill for it.`)
  }
}

// Accept changes only the hub, so its session starts in the hub worktree of the folder of the task.
function startAccept({ name, hub, hubState, branch }, task, prs) {
  const folder = taskFolder(name, task.id)
  const hubTree = hubFolder(folder)
  if (DRY) return log(`would accept ${task.id}: ${prs.map((pr) => pr.url).join(', ')}`)
  mkdirSync(folder, { recursive: true })
  hubWorktree(hub, hubTree, branch)
  const agent = startSession(hubTree, hubTree, `${name} accept ${task.id}`, `Use the accept skill for ${task.id}. The hub is at ${hubTree}, the folder you start in. The person merged each of its pull requests: ${prs.map((pr) => pr.url).join(', ')}. Its status is accepting.`, task, { stage: 'accept' })
  hubState.accepts[task.id] = { agent, folder, started: new Date().toISOString() }
  log(`${name}: ${task.id} is merged, started its accept in session ${agent}`)
}

// ---- triage ---------------------------------------------------------------------------------------------

function triage({ name, hub, hubState, branch, running }, task, prs) {
  const watch = (hubState.watch[task.id] ??= {})
  if (watch.agent && running(watch.agent)) return
  if (Object.values(hubState.scores?.[task.id] ?? {}).some((entry) => entry.agent && running(entry.agent))) return
  // the last triage ended before it pushed: push it, and look again at the next poll
  if (watch.agent && pushTriage(name, hub, task, branch)) return

  const { key, changes, reviewed } = fingerprint(hub, task, prs, watch.triagedAt)
  if (!changes.length || key === watch.triaged) return delete watch.pending
  // a submitted review is a finished batch. Other changes must stay the same for 5 minutes, so a person
  // who writes several comments is not cut off.
  if (!reviewed) {
    if (watch.pending?.key !== key) return void (watch.pending = { key, since: Date.now() })
    if (Date.now() - watch.pending.since < QUIET_MS) return
  }

  log(`${name}: triage of ${task.id} for ${changes.length} changes`)
  if (DRY) return log(`would start triage of ${task.id}:\n${changes.map((change) => `  - ${change}`).join('\n')}`)
  // triage judges the changes against the instructions of the code, so it starts where the build starts:
  // in the folder of the first package of the task, or at the root of the repository
  // A task written before `repo:` with more than one repository has no code folder: its triage starts in
  // the hub worktree, as before.
  let folder, cwd, where
  if (task.repo) {
    folder = prepareTask(name, hub, task, branch)
    const pkg = task.packages[0] ?? null
    cwd = sessionFolder(folder, task, pkg)
    where = [
      `The hub is at ${hubFolder(folder)}. The code is the repository ${task.repo}, at ${codeFolder(folder, task)}, on the branch task/${task.id}.`,
      pkg ? `You start in the folder of its package ${pkg}. Its packages: ${task.packages.join(', ')}.` : 'You start at the root of the repository.',
    ]
  } else {
    folder = taskFolder(name, task.id)
    mkdirSync(folder, { recursive: true })
    hubWorktree(hub, hubFolder(folder), branch)
    cwd = hubFolder(folder)
    where = [`The hub is at ${cwd}, the folder you start in.`]
  }
  const target = reportTarget(name)
  const prompt = [
    `Use the triage skill for ${task.id}. Its pull requests: ${prs.map((pr) => pr.url).join(', ')}.`,
    ...where,
    task.status === 'blocked' ? `${task.id} is blocked on the questions under its \`## Questions\`. The changes can answer them.` : '',
    'The changes since the last triage:',
    ...changes.map((change) => `- ${change}`),
    target
      ? `Report a fault outside the task as a new issue: gh issue create --repo ${target.repo} --title '${target.titlePrefix}${task.id}: <the fault in a few words>' --body '<what failed, and the cause>'.`
      : '',
  ].filter(Boolean).join('\n')
  watch.triagedAt = new Date().toISOString()
  watch.agent = startSession(cwd, hubFolder(folder), `${name} triage ${task.id}`, prompt, task, { stage: 'triage' })
  watch.triaged = key
  delete watch.pending
  log(`${name}: started the triage of ${task.id} in session ${watch.agent}`)
}

const PR_QUERY = `query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $number) {
  mergeable
  reviews(last: 50) { nodes { id url state submittedAt author { login } } }
  comments(last: 50) { nodes { id url createdAt author { login } } }
  reviewThreads(last: 100) { nodes { comments(last: 20) { nodes { id url createdAt author { login } } } } }
  commits(last: 1) { nodes { commit { oid committedDate author { user { login } } committer { user { login } }
    statusCheckRollup { contexts(first: 100) { nodes { __typename ... on CheckRun { name conclusion detailsUrl } ... on StatusContext { context state targetUrl } } } } } } }
} } }`

// What changed on the pull requests since the last triage started, without the factory's own activity:
// reviews, comments, a commit of a person, failed checks of the head commit, and a merge conflict. A person
// can comment while a rework waits or builds, so the time is the start of the last triage, not the last
// change to `review`. With no triage yet, it is the last change to the task's status (`review` or
// `blocked`). The key is the same while nothing new comes.
export function fingerprint(hub, task, prs, triagedAt) {
  const since = Date.parse(triagedAt) || Date.parse(git(['log', '-1', '--format=%cI', '-G', `^status: ${task.status}$`, '--', join('tasks', task.file)], hub).out) || 0
  const isPerson = (author) => author && author.login.replace(/\[bot\]$/, '') !== FACTORY_LOGIN
  const ids = []
  const changes = []
  let reviewed = false
  for (const pr of prs) {
    const [owner, repo] = pr.repo.split('/')
    const out = sh('gh', ['api', 'graphql', '-f', `query=${PR_QUERY}`, '-f', `owner=${owner}`, '-f', `repo=${repo}`, '-F', `number=${pr.number}`], hub).out
    const data = JSON.parse(out).data.repository.pullRequest

    const activity = [
      ...data.reviews.nodes.filter((r) => r.state !== 'PENDING').map((r) => ({ ...r, at: r.submittedAt, kind: `a review (${r.state.toLowerCase()})` })),
      ...data.comments.nodes.map((c) => ({ ...c, at: c.createdAt, kind: 'a comment' })),
      ...data.reviewThreads.nodes.flatMap((t) => t.comments.nodes).map((c) => ({ ...c, at: c.createdAt, kind: 'a review comment' })),
    ]
    for (const item of activity) {
      if (!isPerson(item.author) || Date.parse(item.at) <= since) continue
      ids.push(item.id)
      changes.push(`${item.kind} by ${item.author.login}: ${item.url}`)
      if (item.kind.startsWith('a review (')) reviewed = true
    }

    const commit = data.commits.nodes[0]?.commit
    if (!commit) continue
    // the factory commits with a person as the author (`commitAuthor` of the config) and itself as the
    // committer, so the committer tells a commit of the factory from a commit of a person
    const author = commit.author?.user
    const committer = commit.committer?.user
    if (author && isPerson(author) && (!committer || isPerson(committer)) && Date.parse(commit.committedDate) > since) {
      ids.push(commit.oid)
      changes.push(`a commit by ${author.login} on ${pr.url}: ${commit.oid.slice(0, 7)}`)
    }
    for (const check of commit.statusCheckRollup?.contexts.nodes ?? []) {
      const result = check.__typename === 'CheckRun' ? check.conclusion : check.state
      if (!FAILED.has(result)) continue
      const label = check.name ?? check.context
      ids.push(`${commit.oid}:${label}:${result}`)
      changes.push(`the check "${label}" is ${result.toLowerCase()} on ${commit.oid.slice(0, 7)}: ${check.detailsUrl ?? check.targetUrl ?? pr.url}`)
    }
    if (data.mergeable === 'CONFLICTING') {
      ids.push(`${commit.oid}:conflict`)
      changes.push(`${pr.url} has a merge conflict with its base branch`)
    }
  }
  // ids[i] is the id of changes[i]
  return { key: JSON.stringify([...ids].sort()), ids, changes, reviewed }
}

// ---- pull requests --------------------------------------------------------------------------------------

// the pull requests of the task: `pull_requests` of the task, or the newest pull request of task/<id> in
// the repository of the task (in each repository of a task written before `repo:`). null when one is missing.
export function pullRequests(hub, task) {
  if (task.prs.length) {
    return task.prs.map((url) => {
      const pr = JSON.parse(sh('gh', ['pr', 'view', url, '--json', 'number,state,url,headRefOid'], hub).out)
      return { ...pr, repo: url.match(/github\.com\/([^/]+\/[^/]+)\//)[1] }
    })
  }
  const slugs = repoSlugs(hub)
  const prs = []
  for (const repo of task.repo ? [task.repo] : task.invalidRepos ?? []) {
    if (!slugs[repo]) return null
    const list = sh('gh', ['pr', 'list', '--repo', slugs[repo], '--head', `task/${task.id}`, '--state', 'all', '--limit', '1', '--json', 'number,state,url,headRefOid'], hub)
    const pr = JSON.parse(list.out)[0]
    if (!pr) return null
    prs.push({ ...pr, repo: slugs[repo] })
  }
  return prs.length ? prs : null
}

// The hub commits that the last triage of a task left in its folder, pushed. A triage of the earlier layout
// has its own folder, .factory/triage/<id>.
function pushTriage(name, hub, task, branch) {
  const trees = [hubFolder(taskFolder(name, task.id)), join(hub, '.factory/triage', task.id)]
  return trees.some((tree) => existsSync(tree) && pushHandBack(name, task, tree, branch, 'triage', () => true))
}

// Pushes the hand-back of each triage of a task that left review and blocked. worker.mjs removes the folder
// of a task when it is done or discarded.
function cleanUp({ name, hub, hubState, tasks, branch, running }) {
  for (const [id, watch] of Object.entries(hubState.watch)) {
    const task = tasks.find((t) => t.id === id)
    if (['review', 'blocked'].includes(task?.status) || running(watch.agent)) continue
    if (task && watch.agent && pushTriage(name, hub, task, branch)) continue
    delete watch.agent
    if (!task || ['done', 'discarded'].includes(task.status)) delete hubState.watch[id]
  }
}
