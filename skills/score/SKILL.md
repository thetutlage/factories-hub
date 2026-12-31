---
name: score
description: Score — grade a pull request in review against a hub scorer in scorers/<slug>/ (config.json + rubrics/*.json) using prepare -> isolated reviewer -> deterministic score script, then record the result in the task and pull request.
---

# Score

Grade a pull request of a change task in `review` using the deterministic scorer pipeline in this folder. Direct the steps below. Do not compute scores yourself, do not change repository code, and do not change the task's `status`.

The request gives the hub folder `<hub>`, the code folder `<code>`, the task id `<id>`, the scorer slug `<slug>`, and the pull request URL `<prUrl>`.

## 1. Prepare the run

Run the prepare script from the code folder. It prints JSON with `runDir` and `results`:

```sh
node .claude/skills/score/scripts/score.mjs prepare --hub <hub> --code <code> --task <id> --scorer <slug> --pr <prUrl>
```

## 2. Run the isolated judge

Start one subagent with a fresh context window. Give it only this instruction, with `<runDir>` from step 1:

> "Follow `.claude/skills/score/reviewer.md`. Each `./` path in it starts at `<runDir>`. Write only `<runDir>/results.json`."

If the current harness cannot start a subagent, follow `.claude/skills/score/reviewer.md` directly and write only `<runDir>/results.json`.

## 3. Compute the score

Run the score script. It validates `<runDir>/results.json`, computes the weighted `0-100` score, prints the Markdown report, and writes `<runDir>/report.md` and `<runDir>/summary.json`:

```sh
node .claude/skills/score/scripts/score.mjs score --run-dir <runDir>
```

## 4. Record (observe-only)

1. Read `taskLine` from `<runDir>/summary.json`. In `<hub>/tasks/<file>`, add a `## Scores` section right before `## Review` if it does not exist, and append `taskLine`.
2. Commit only the task file in `<hub>` and push to the default branch (`git -C <hub> push origin HEAD:main`). When the push is rejected, run `git -C <hub> fetch origin` and `git -C <hub> rebase origin/main`, then push again. Do not change `status:` and do not touch code files.
3. Post the report verbatim as one comment on the pull request:

```sh
gh pr comment <prUrl> --body-file <runDir>/report.md
```

## Hand back

One line: `<id> <slug>: <score>/100 (<verdict>)`.
