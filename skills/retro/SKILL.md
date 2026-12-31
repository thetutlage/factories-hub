---
name: retro
description: Retro — review a completed task, pull request, or session to propose targeted improvements to checks, review rules, skills, or context pointers. Use after a rough build, rework loop, or failed score.
---

# Retro

Conduct a retrospective to improve the coding agent's environment for future runs. Propose changes; do not edit files until the person picks which candidates to apply.

## 1. Read the style guide and primary sources

1. Read the `writing-for-agents` skill first so you know how to distinguish sharp context pointers from bloat and no-ops.
2. Read the primary record of the task or session the person names:
   - the task file in `tasks/` (including `## Implementation decisions`, `## Evidence`, `## Scores`, `## Review`, and any `## Rework` history in git);
   - the pull request diff, review comments, and check runs (`gh pr view`, `gh pr diff`, `gh pr checks`);
   - session logs or transcripts when available.

Trace every candidate you propose to a specific moment in that record. Discard any candidate without evidence from the run.

## 2. Classify candidates

Evaluate what went wrong across these categories, preferring deterministic checks over prose rules:

- **Automated checks (highest leverage):** Could a linter rule, type check, test, or CI guardrail have caught the mistake mechanically? Check `package.json` scripts and CI workflows first so you do not reinvent an existing check. A mechanical violation (banned API, naming pattern, import boundary, missing check) gets a deterministic check, not a prose rule.
- **Review and scorer rubrics:** Was the failure a genuine judgement call (spec drift, over-engineering, missing edge-case test) that belongs in a scorer under `scorers/<slug>/scorer.md` or in the repository's review harness? Remember: the implementation agent runs under high context pressure, while the review/scorer agent reads only the diff and spec.
- **Navigation and context pointers:** Did the agent guess from memory or miss a file because a pointer was missing or weakly worded? Fix the pointer or wire `research` rather than pasting large docs into `CLAUDE.md`.
- **No-ops and sediment:** Look for rules in `CLAUDE.md`, `AGENTS.md`, or skills that the agent already obeys by default or that contradict each other. Propose deleting them.
- **Information access:** Was a runtime fact, log, or check output unavailable to the agent?

## 3. Present candidates

List the candidates in order of severity. For each one, state:

1. **The specific moment** in the task, PR, or session record.
2. **The category** (automated check, scorer/review rubric, context pointer, prune no-op, information access).
3. **The smallest concrete change** and the exact file it touches.

Wait for the person to pick which candidates to apply.
