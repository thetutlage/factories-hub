---
name: diagnosing-bugs
description: Diagnosing bugs — disciplined reproduction, minimisation, and root-cause loop for bugs and performance regressions. Use before editing code on a bug-fix task or when investigating a failure.
---

# Diagnosing bugs

Follow these phases in order on every bug-fix task. Skip a phase only when the task already gives a verified, minimal reproduction.

Redact every secret (`<REDACTED>`) in any command, log, or output you show or record.

## Phase 1: Build a tight red-capable feedback loop

Do not read code to build theories before you have a failing loop. Construct one fast, deterministic command that triggers the exact symptom (in order of preference):

1. Failing unit, integration, or e2e test at the real seam.
2. Small script (`node -e`, curl/HTTP request, or CLI invocation with a fixture).
3. Replay of a captured payload, trace, or event log.
4. Minimal throwaway harness calling the affected module directly.
5. For flaky or timing bugs: loop or stress the trigger until the reproduction rate is high enough to debug reliably.

Tighten the loop so it runs in seconds, asserts the exact symptom (not just "did not crash"), and behaves deterministically.

**Completion criterion:** You have run one command at least once that goes **red** on the exact reported symptom. If you cannot build a loop, stop (in a build, follow the stop rule and list what you tried).

## Phase 2: Reproduce and minimise

Confirm the failing loop matches the reported symptom, not a nearby unrelated error. Then shrink the reproduction by cutting inputs, config, and steps one at a time, re-running after each cut, until every remaining element is load-bearing.

## Phase 3: Hypothesise

Generate **3 to 5 ranked, falsifiable hypotheses** before editing or instrumenting code. Each hypothesis must state a prediction:

> "If `<X>` is the cause, then `<changing Y>` will make the bug disappear (or `<changing Z>` will change the failure to `<W>`)."

Discard any hypothesis that cannot make a falsifiable prediction.

## Phase 4: Instrument and isolate

Test one variable at a time against your ranked predictions.

- Tag any temporary debug log with a unique prefix such as `[DEBUG-a4f2]` so one grep removes every trace before commit.
- For performance regressions, measure first (`performance.now()`, profiler, query plan) and bisect before changing code.

## Phase 5: Fix and add a regression test

1. Confirm there is a correct seam for a regression test (one that exercises the real failure pattern at the call site). If no clean seam exists, note it under `## Discovered work`.
2. Turn the minimised reproduction into a failing regression test and watch it fail.
3. Apply the minimal fix.
4. Watch the regression test pass, then re-run the original un-minimised Phase 1 loop and the full check suite.

## Phase 6: Cleanup

Before committing:

- Original reproduction no longer fails.
- Regression test passes.
- Zero `[DEBUG-...]` logs or throwaway harness files remain (`git status` and `grep`).
- State the confirmed root cause in the commit message and under `## Evidence`.
