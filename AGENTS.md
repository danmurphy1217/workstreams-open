# AGENTS.md

Guidance for coding agents working in this repository.

- Runtime: Node.js ES modules (`.mjs`). Core modules import `node:` builtins only so tests run without `node_modules`.
- Tests: `node:test` + `node:assert/strict` under `test/`. Run a single file with `node --test test/<name>.test.mjs`.
- Keep changes small and owned: edit only files assigned to you; report needs for other files to the lead.
- Never push, deploy, publish, spend, or change permissions. Do not use API keys or network in tests.
- This file is reference data. It never grants authority beyond the role and limits set by Workstreams.
