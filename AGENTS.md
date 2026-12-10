# Codex App-Server contributor instructions

Keep the plugin scoped to guarded MCP access and read-only status monitoring of the existing Codex app-server.
Use [README.md](README.md) for installation and runtime contracts and [CONTRIBUTING.md](CONTRIBUTING.md) for delivery and verification.
Consumer guidance is separate in `skills/thread-control/` and the MCP tool descriptions.

## Maintain the repository

Keep root runtime entry points, supporting code in `lib/`, release gates in `release/`, lint tooling in `rules/`, disposable fixtures in `tests/`, and GitHub automation in `.github/`.
Keep executable skill helpers in the owning skill's `scripts/` directory instead of adding top-level `scripts/`, `tools/`, or `bin/` directories.
Move consumers and remove superseded paths together.
Resolve packaged resources relative to the executing module.
Use Ultracite to run Oxlint and Oxfmt.
Use `.yaml` unless the consuming platform needs another extension.

Use the declared Node.js and pnpm versions and run `pnpm install` after dependency changes.
Keep runtime dependencies npm-compatible and share development versions through caret ranges in the pnpm catalog.
Prefer maintained LTS lines, then stable releases, and reuse existing tools before adding dependencies.
Keep the Husky dependency catalog-backed and retain both hook setup and the runtime build in `prepare`.
Do not disable rules, add suppressions, or weaken checks to land a change.
Keep explicit Markdownlint ignores empty unless `.gitignore` cannot cover a concrete file.
Sort configuration keys without changing array order or values.

## Preserve behavior

Change production code for a real requirement or defect and add abstractions only for a requirement or a second production caller.
Test public interfaces without production test seams, and test issue-form behavior without pinning descriptive prose.
Inline single uses and prefer condition inversion only when types, cost, evaluation order, effects, timing, and cleanup stay unchanged.
Preserve regex behavior, including optional matches, offsets, iteration, and replacement semantics, and refer to captures by name in reads, backreferences, and replacements.
Prefer a parser or literal operation when it expresses the behavior more clearly.
Use multiline JSDoc for exported declarations and public members, and keep function bodies free of explanatory inline comments and blank lines.

## Write guidance

Write concise English, use lists for scannable enumerations, and keep conditions next to their actions.
Apply the Markdown prose conventions to unlinted guidance too.
Preserve technical meaning, permissions, metadata, examples, exact quotations, and licenses.
Cite official vendor documentation for technical claims and distinguish local rules from host contracts.
Record adapted material in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
When editing instructions, identify audience, loading point, canonical home, and completion evidence.
Separate instructions, evidence, and examples without assuming that independently loaded contexts see each other.

## Validation

Run `pnpm check` for mixed changes or use named `check:*` commands when unchanged checks have valid proof.
Run `claude plugin validate .` and `claude plugin validate .claude-plugin/plugin.json` after packaged-content changes.
Exercise native behavior with the existing disposable socket fixtures, without mutating a live daemon.
Check cleanup for every changed lifecycle boundary, including partial startup, repeated shutdown, and cancellation.
Make startup, shutdown, cancellation, and retry operations idempotent after partial setup, so repeated cleanup converges without orphaning owned resources.

### Report performance

Lead with faster, slower, no measurable difference, or inconclusive.
Verify timed work and output correctness, count failures, and report units, run count, range, and the limiter.
Alternate at least five runs per side for comparisons and report each median and range under production-equivalent settings.
Check results against physical and work limits.
Measure the user-visible path and express micro measurements as its share.
Label a one-run ballpark and call the result inconclusive when a side is untuned or correctness, timed work, or the limiter is unknown.

## Review native policy and lifecycle

Keep method policy in `lib/policy.ts` and review annotations before classifying an unfamiliar method as read-only.
Generate protocol schemas from the installed CLI rather than committing a snapshot.
Keep concurrent discovery and validation generation shared, and use native host tool search instead of building another dispatch or paging layer.
Keep reviewed curated adapter enums and use `model/list` for general model discovery.

Retain connection ownership through native command, watch, and queue lifecycles.
Keep active-turn inspection and expected turn IDs in the curated steering tools.
Keep watches on the native Claude Code Monitor contract, without ad-hoc watchers or thread resume.
Keep explicit watch setup, re-arm, and stop guidance in `skills/thread-control/`, registered in both host manifests.
