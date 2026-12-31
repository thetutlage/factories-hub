---
name: research
description: Research — verify APIs, options, types, and runtime behaviour against primary sources before designing or writing code. Use before probing or building a task that wraps a dependency, uses a runtime API, or integrates with another system.
---

# Research

Run this skill in a **fresh-context subagent** so prior assumptions do not carry over.

1. Read **primary sources only**: installed `.d.ts` and `.js` files in `node_modules/`, the source of the repository, official docs, or specs. Do not write an option name, a type, or a lifecycle claim from memory.
2. When runtime behaviour matters (errors, aborts, streams, hooks, retries), run a small `node -e` check against the installed package to prove it.
3. Check the built-ins of the target runtime (for example Node.js `>=24`) and the helpers of the wrapped package before proposing custom plumbing.
4. Return concise findings. Cite the exact file path (with line numbers) or official URL for each claim. When the caller gives a path, write the findings there as a Markdown file.
