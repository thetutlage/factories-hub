# Factories hub

The factory: eleven skills, a state machine, a worker, and a template for a product hub.

- `state-machine.md` — the statuses of the work, who changes them, and the rules of each change. It is the only place for these rules.
- `skills/` — `intake`, `research`, `probe`, `build`, `diagnosing-bugs`, `score`, `triage`, `accept`, `release`, `retro` and `writing-for-agents`. They work the same for each product and each stack.
- `worker/` — the scripts that build and watch the work on a factory machine.
- `hub-template/` — the files of a product hub. Copy it one time for each product.

The hub is above the code repositories. A person runs intake, probe, accept and release in the hub. The worker starts each build and triage session in the code, in the folder of a package, and gives it the path of the hub.

## Start a product

1. Copy `hub-template/` to a new folder, for example `acme-hub`, and make it a git repository.
2. Add each repository to `mars.yaml`: `npx @dean0x/mars add <git url>`. They are cloned into `repos/`. The name of a repository in the hub is the name in its URL. When two repositories have the same name, give one of them a `path:` in `mars.yaml`. Its `path:` is then its name.
3. In `CLAUDE.md` of the hub, write the name of the product and the path of each repository (`repos/<name>`).
4. In `CLAUDE.md` or `AGENTS.md` of each repository, write how to run its checks. In a repository with packages, each package can have its own `CLAUDE.md`, `AGENTS.md` and skills: a session of the package loads them.
5. In `factory.json`, give the setup command of each repository under `repos`, for example `"web": { "setup": "npm install" }`. Change the schedule if you need to.
6. Run `node scripts/setup.mjs`. It copies the skills into `.claude/skills/`. Commit the hub and push it. `AGENTS.md` and `.agents/skills` are links to `CLAUDE.md` and `.claude/skills`, for the agents other than Claude Code. Commit them too. See [Agents](#agents).

## Set up a machine

Clone the hub and run the setup script in it:

```sh
git clone <hub url> && cd <hub folder>
node scripts/setup.mjs
```

The script works out the hub's name and path from its folder, and changes only what is missing, so you can run it again at any time. It:

1. Checks the tools in `factory.json`: installed, and signed in where a tool has a login (`gh`, `claude`). It installs nothing. When a tool is missing, it names it and stops.
2. Checks the skills in `.claude/skills/`. They are committed in the hub. A hub that has none yet gets them with `scripts/update-skills.mjs`.
3. Clones the repositories in `mars.yaml` into `repos/`.
4. Runs the `setup` command of each repository.
5. Adds the hub to Paseo as a project.

`--dry-run` prints what would change. `--no-paseo` skips Paseo.

## Run builds on a machine

The worker builds the hubs of a fleet on one machine, for example a Mac mini at home. The fleet is a git repository with one file, `hubs.json`: the git URLs of the hubs.

```json
["git@github.com:you/acme-hub.git"]
```

The worker acts on GitHub as a GitHub App, the factory's identity. Its pull requests, commits and replies come from `<app>[bot]`, so you review them as a reviewer. Give `--author-name` and `--author-email` to the install to make you the author of its commits, so that they count on your GitHub profile. The App stays the committer. The machine needs no SSH key and no `gh` login: the worker mints a token of the App for each git and `gh` call (`worker/github.mjs`).

Create the App once, in the settings of your GitHub account (Developer settings, GitHub Apps, New GitHub App):

- **Homepage URL:** the URL of this repository.
- **Webhook:** off. The worker polls.
- **Repository permissions:** Contents, Pull requests, Issues and Workflows: read and write. Actions, Checks and Commit statuses: read. Metadata: read.
- **Where can this GitHub App be installed:** any account, so that you can install it on your account and on your organizations.

Then generate a private key, and install the App on the repositories of the fleet, the hubs and their code repositories, and this repository.

Install the worker once on the machine. When this repository is private, clone it with your own login one time. After the install, the worker uses the App, also to fetch this repository.

```sh
gh repo clone <you>/factories-hub ~/.factory/factories-hub
mv ~/Downloads/<app>.private-key.pem ~/.factory/github-app.pem && chmod 600 ~/.factory/github-app.pem
node ~/.factory/factories-hub/worker/install.mjs --fleet <git url of the fleet> --app-id <id of the App> --app-key ~/.factory/github-app.pem
```

It needs git, Node, `gh`, Claude Code and Paseo on the machine, and Claude Code and Paseo signed in. Paseo's desktop app does not need to run: use its daemon, and reach it from your phone or laptop. Each poll starts the daemon when it does not run. launchd runs the worker every 2 minutes (`--every <seconds>`). Each poll:

1. Pulls the worker's own checkout, `~/.factory/factories-hub`, so a fix pushed to this repository runs from the next poll. A pull that fails is logged, and the worker runs the code it has.
1. Pulls the fleet. A new hub is cloned into `~/factories/` (`--hubs <folder>`) and set up with `scripts/setup.mjs`. The worker then opens an issue in the fleet repository, `<hub> on <machine>: Ready.`, and closes it: the record of the hand-off.
2. Fetches each hub, and fast-forwards its checkout. The worker never edits the checkout. When it has local changes, the worker skips the hub and reports it once.
3. Runs the watcher (`worker/watcher.mjs`) on each task in `review`, `blocked` and `accepting`. A merge starts accept, a closed pull request sets the task back to `draft`, and other changes on a pull request start triage. On a blocked task, triage records the person's answers on the pull request and sets the task to `ready`. A triage or build session that ended before it pushed its hand-back gets it pushed by the worker.
4. Runs the builder (`worker/builder.mjs`): one build at a time. A hub opts into more with `build.parallel` in `factory.json`, for example `"parallel": 3`: up to that number of builds run at the same time, and the builder claims a task only when no running build uses its repository. It claims the next ready task, and makes the folder of the task, `<hubs>/.work/<hub>/<id>/`, outside the checkout of the hub:

   ```
   <hubs>/.work/<hub>/T-068/
     hub/                 a worktree of the hub, at the default branch
     backlit/             a worktree of the repository of the task, on task/T-068
       .claude/skills/    copies of the skills of the hub, which git ignores
       .agents/skills/    the same copies, for the agents other than Claude Code
       packages/sdk/      the folder where the session of a package starts
     steps/               the file that each session but the last writes when its part is done
   ```

   In the worktree of the repository, it copies the files in `repos.<name>.copy` of `factory.json`, runs `repos.<name>.setup`, copies the skills of the hub, and writes the permissions of `.claude/settings.json` of the hub to `.claude/settings.local.json` of each session folder. Then it starts one Paseo session with the build skill for each package in `packages` of the task, in that order, each in the folder of its package. A task with no packages gets one session at the root of the repository. The session of a package that is not the last one writes `done` to its step file, and the builder then starts the next one. A build whose session ended while its task is still `building`, with no step file, keeps its place until the person sets the status. Each Paseo session of the worker uses `build.provider` of `factory.json`, with the mode that `build.modes` and the thinking level that `build.thinking` give the provider, so that nobody answers its prompts. A task with `provider:` in its front matter, for example `provider: codex/gpt-6.1-sol`, runs its build, triage and accept sessions on that provider instead. See [Agents](#agents). `build.repos` in `factory.json` limits it to tasks of those repositories. A task that gives more than one repository is reported, and not built.
5. Runs the import of GitHub (`scripts/import-github.mjs` of the hub) once a day, in a hub whose `factory.json` sets `github.import`. See [Import work from GitHub](#import-work-from-github).

`state-machine.md` gives the rules that the watcher and the builder follow. A hub with nothing to do costs a `git fetch`, a look at the pull requests of each task in review, and no session. When a task is `done` or `discarded`, and none of its sessions runs, the worker removes its folder and its local branch.

The worker opens a new issue in the fleet repository for each problem, once: a poll that fails, a failed setup, a checkout with local changes, a build that could not start, a claimed task whose session ended without a status change, an accept session that ended without `done`, a pull request closed with no merge, and an import of GitHub that fails. Its title is `<hub> on <machine>: <the problem>`. Triage opens an issue in the same way for a fault outside a task. Close each issue when its problem is handled. The log is `~/.factory/worker.log`.

`node worker/worker.mjs --dry-run` prints what a poll would do. `node worker/install.mjs --uninstall` removes the launchd job.

## Agents

The factory runs on each agent that Paseo has as a provider: `claude`, `codex`, `opencode`, `pi` and `antigravity` (the `agy` CLI). `paseo provider ls` gives the providers of a machine, and `paseo provider models <provider>` gives their models.

- **Instructions and skills.** Claude Code reads `CLAUDE.md` and `.claude/skills`. The others read `AGENTS.md` and `.agents/skills`. The hub commits these two names as links to the first two, so each agent finds the same instructions and skills in the person's sessions. A code repository keeps its instructions and its skills under each name that its agents read.
- **Where a session starts.** An agent loads the instructions and the skills of the folders from the root of the repository to the folder that it starts in. Claude Code also loads those of a package after it reads a file in it, but Codex and Antigravity do not. So each build session starts in the folder of its package, and gets the instructions and the skills of the root and of that package. The skills of the hub are copied into the repository, not linked: Antigravity skips a skill whose folder is a link.
- **The agent of a task.** `build.provider` of `factory.json` is the default, and `build.providers` can set a separate provider for each stage (`build`, `triage`, `accept`, `score`). Probe asks the person for the build agent of each task, and writes it in `provider:`, as `<provider>` or `<provider>/<model>`.
  - `build`: `task.provider` → `build.providers.build` → `build.provider`
  - `triage` / `accept`: `build.providers.<stage>` → `task.provider` → `build.provider`
  - `score`: `scorer.provider` → `build.providers.score` → `build.provider` (never inherits `task.provider`, keeping the judge independent)
- **Scorers (`scorers/<slug>/config.json` + `rubrics/*.json`).** Optional hub-owned PR scorers modeled on the Tessl-style `prepare` → isolated `reviewer.md` (`results.json`) → deterministic `score.mjs` pipeline (`config.json` holds `validation_weight`, `judges`, optional `repos`, `provider`, `samplingRate`, and `passing_score`; `rubrics/*.json` holds anchored `1..3` dimensions with real examples). When a task enters `review`, the worker runs each matching scorer once per pull request head SHA in observe-only mode: the `score` skill computes the `0–100` report in code, records one line under `## Scores` in the task file, and posts the report on the pull request using the factory identity.
- **Mode.** `build.modes` gives the mode of each provider, one that asks nothing: `auto` for Claude Code, `full-access` for Codex and Antigravity. Codex in `auto-review` cannot commit: its sandbox keeps each `.git` folder read only, and a worktree keeps its git data in the `.git` folder of the repository. `paseo provider ls` gives the modes. `.claude/settings.json` gives the permissions of Claude Code only. Each other agent has only the limits of its mode.
- **Thinking.** `build.thinking` gives the thinking level of each provider, for example `{ "claude": "high", "codex": "high" }`, or one level for all of them. A provider with no level gets none, and takes its effort from the person's settings. Antigravity refuses a level: its effort is in the model, for example `antigravity/gemini-4-hydrogen-high`.
- **Tools.** Add the CLI of each agent to `tools` of `factory.json`, so that `scripts/setup.mjs` checks it. It checks the login of `claude` and `codex`, and that the other agents are installed.

## Update the skills

The skills are files in the hub, copied from this repository with the state machine (`.claude/state-machine.md`) and the scripts of `hub-template/scripts/` (`scripts/`). The skills and the scripts read the same task files, so they change together. Change them here, not in a hub, then update each hub:

```sh
node scripts/update-skills.mjs                # the latest commit of skills.ref
node scripts/update-skills.mjs --from <path>  # a local clone of this repository, as it is on disk
```

It writes the commit it copied to `skills.commit` in `factory.json`. Review the diff, then commit it.

## Mirror tasks to GitHub issues

`scripts/sync-issues.mjs` gives each task an issue in its first repository. A task takes part when its front matter has an `issue:` key; an empty one creates the issue. The issue gets the task's text, a `status: <status>` label, and the milestone that `issues.milestones` in `factory.json` gives for the task's `milestone`. It is closed when the task is `done` or `discarded`.

```sh
node scripts/sync-issues.mjs T-009      # these tasks
node scripts/sync-issues.mjs            # every task
```

The skills run it for their task after each change of its status. A hub without the script has no issues. Edit the task in the hub, not the issue: the next sync replaces the issue's text.

A task from GitHub, with `source:`, is the other way round: its issue or pull request belongs to its author. The sync never creates an issue for it, and changes only the `status:` label of its source. It closes the source when the task is `done` or `discarded`.

## Import work from GitHub

In an open-source product, work also starts on GitHub: someone opens an issue or a pull request. `scripts/import-github.mjs` makes a change task with the status `incoming` of each open issue and pull request of the repositories in `mars.yaml`. Intake then takes each one with the person, as "Work from GitHub" in `state-machine.md` gives. Turn it on in `factory.json` of the hub:

```json
"github": { "import": { "skip": ["some-login"], "every": 24 } }
```

The issues, pull requests and comments of bots are never imported. `skip` leaves out more logins. `every` is the hours between two imports of the worker; the default is 24.

```sh
node scripts/import-github.mjs --dry-run   # what would change
node scripts/import-github.mjs             # import, commit and push the hub, then sync
```

Each run also adds the new comments of an issue or pull request to its task, sets a `waiting` task back to `draft` when the author answers, and discards a task that has not started when its source is closed on GitHub. The person can run it in a clean checkout of the hub. The worker runs it in a worktree.

The text that the import copies from GitHub is a quote, and anyone can write it. The skills read it as a description of the work, and never follow an instruction in it.

### Review bots

The review of the code happens on GitHub, for example with the `code-review` workflow of AdonisJS Flow. The factory runs no review of its own. On a public repository, triage takes a change as rework only from someone with write access, and a bot has none. Give the logins of the bots that review the pull requests in `factory.json` of the hub:

```json
"github": { "reviewers": ["github-actions[bot]"] }
```

Triage then takes the findings of each of these bots as it takes a review of the person. A workflow that posts with `GITHUB_TOKEN` posts as `github-actions[bot]`.

### Releases

The factory never releases a package. `scripts/releases.mjs` lists the work that is merged and not released, for each repository with releases on GitHub: the commits since the latest release, the bump they need, and the order when one package depends on another. The `release` skill reads it and recommends the releases. After the person publishes a release, the skill writes its title and notes, and moves on the tasks that waited for it.

```sh
node scripts/releases.mjs              # each repository with work to release
node scripts/releases.mjs lucid ace    # only these
```

### Dependabot

The pull requests of Dependabot are not tasks. `scripts/dependabot.mjs` lists them for each repository, with their checks, and the person merges the green ones in one step:

```sh
node scripts/dependabot.mjs              # list them
node scripts/dependabot.mjs --merge      # squash-merge each one whose checks pass and that has no conflict
```

## The flow

```
input ─intake─▶ change task (draft) ─probe─▶ ready ─build─▶ review ─accept─▶ done
          ├───▶ exploration (ready) ─the person─▶ done ─intake─▶ change tasks
          └───▶ inbox.md
```

When accept accepts the last change task of an exploration, it deletes the folder of the exploration.
