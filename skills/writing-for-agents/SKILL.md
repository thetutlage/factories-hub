---
name: writing-for-agents
description: Writing for agents — style guide for authoring and pruning skills, CLAUDE.md, AGENTS.md, and scorer rubrics. Use when creating or editing agent instructions or running a retro.
---

# Writing for agents

Use this reference whenever you write or edit a skill, `CLAUDE.md`, `AGENTS.md`, or a scorer rubric.

## Context pointers and the two loads

Every line spends one of two budgets:

- **Context load:** always-loaded tokens (`CLAUDE.md`, `AGENTS.md`, skill descriptions) paid on every turn whether or not the rule fires. Keep always-loaded files tiny.
- **Cognitive load:** what the person must know exists and when to reach for it.

Push branch-specific reference out of `CLAUDE.md` behind a **context pointer**: state what the file holds and the exact trigger condition for reading it. Front-load the trigger word, and list one trigger per distinct branch.

## Information hierarchy

1. **In-file steps:** the ordered actions the agent performs.
2. **In-file reference:** flat rules consulted on demand while running the file.
3. **Disclosed reference:** separate files reached by a context pointer only on the branch that needs them.

Do not bury steps under long reference blocks.

## Checkable completion criteria

End every phase or step on a concrete, checkable completion criterion (for example "one command run at least once that reproduces the symptom" or "every modified file passes lint and typecheck"), not a vague bound ("be thorough", "check everything").

## Positive phrasing over negation

Steering by prohibition activates the forbidden behaviour ("do not invent options" drags inventing options into attention). State the positive target behaviour ("read the installed `.d.ts` before writing an option name"). Keep a prohibition only for a hard guardrail, and pair it with the positive target.

## Pruning and single source of truth

- Keep each rule in one authoritative file. Duplicating the same rule in two places causes drift and wastes context load.
- Do not cache facts the environment already holds (`package.json` scripts, directory trees, `--help` output). Write down the unwritten convention, the reason behind a choice, or the non-obvious gotcha.
- Hunt **no-ops**: delete any sentence that does not change behaviour relative to the model's default.
- Prefer deterministic checks (lint, typecheck, tests) over prose rules for every mechanical requirement. Reserve prose rules for judgement calls.
