# Verification

- Each track ships a `node:test` file that passes with `node --test <file>` and no network or `node_modules`.
- Pure regressions: `node --test test/native-control.test.mjs test/quote-selection.test.mjs`.
- Readiness is claimed only after the exact integration revision passes all checks.
- State clearly what was not verified (real hosts, devices, paid services).
