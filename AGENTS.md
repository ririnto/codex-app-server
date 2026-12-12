# Codex App-Server contributor instructions

Keep the plugin scoped to guarded MCP access and read-only status monitoring of the existing Codex app-server.
Use [README.md](README.md) for installation and runtime contracts and [CONTRIBUTING.md](CONTRIBUTING.md) for delivery and verification.
Consumer guidance is separate in `skills/thread-control/` and the MCP tool descriptions.
These instructions govern contributors and are not injected into consumer sessions.

## Maintain the repository

Keep root runtime entry points, supporting code in `lib/`, release gates in `release/`, lint tooling in `rules/`, disposable fixtures in `tests/`, and GitHub automation in `.github/`.
Keep native monitor registration in `monitor.ts` and `lib/monitor.ts`, release gates in `release/`, and disposable fixtures in `tests/`.
Keep consumer workflows in `skills/` and declare that directory in both host manifests.
Keep executable skill helpers in the owning skill's `scripts/` directory instead of adding top-level `scripts/`, `tools/`, or `bin/` directories.
Move consumers and remove superseded paths together.
Resolve packaged resources relative to the executing module.
Use Ultracite as the only caller of Oxlint and Oxfmt.
Use `.yaml` unless the consuming platform needs another extension.

Use the declared Node.js and pnpm versions and run `pnpm install` after dependency changes.
Keep runtime dependencies npm-compatible and share development versions through caret ranges in the pnpm catalog.
Use caret `^x.y.z` ranges in pnpm catalogs and never pin versions with a commit hash.
Keep runtime dependency versions in `package.json` so packaging needs no workspace configuration.
Prefer maintained LTS lines, then stable releases, and reuse existing tools before adding dependencies.
Use existing Node.js, pnpm, and lint tools before adding packages or custom implementations.
Declare Husky as a catalog-backed development dependency, run `husky` and the package build from `prepare`, and keep real hooks under `.husky/`.
Have the hooks invoke the package's pre-commit and pre-push scripts.
Do not disable rules, add suppressions, or weaken checks to land a change.
Keep explicit Markdownlint ignores empty unless `.gitignore` cannot cover a concrete file.
Keep `.markdownlint-cli2.jsonc` set to `gitignore: true` and compact table-column style.
Sort configuration keys without changing array order or values.

## Preserve behavior

Change production code for a real requirement or defect and add abstractions only for a requirement or a second production caller.
Test public interfaces without production test seams, and test issue-form behavior without pinning descriptive prose.
Inline single uses and prefer condition inversion only when types, cost, evaluation order, effects, timing, and cleanup stay unchanged.
Preserve evaluation order, side effects, cost, inferred types, overload selection, lazy execution, and callback contracts.
Preserve exceptions, captured snapshots, resource lifetimes, cancellation, and cleanup semantics.
Preserve regex behavior, including optional matches, offsets, iteration, and replacement semantics, and refer to captures by name in reads, backreferences, and replacements.
Prefer a parser or literal operation when it expresses the behavior more clearly.
Use multiline JSDoc for exported declarations and public members, and keep function bodies free of explanatory inline comments and blank lines.
Prefer immutable bindings and preserve exception timing, async ordering, and cleanup semantics.

## Write guidance

Write concise English, use lists for scannable enumerations, and keep conditions next to their actions.
Apply the Markdown prose conventions to unlinted guidance too.
Write complete prose sentences, one sentence per source line, and separate paragraphs with blank lines.
Do not join sentences with semicolons or use em dashes.
Use at most one sentence per table cell.
Use ASCII diagrams and verify local Markdown links.
Preserve technical meaning, permissions, metadata, examples, exact quotations, and licenses.
Preserve technical meaning, permissions, code, metadata, exact quotations, licenses, and required table syntax.
Cite official vendor documentation for technical claims and distinguish local rules from host contracts.
Record redistributed or adapted material in `THIRD_PARTY_NOTICES.md`.
When editing instructions, identify audience, loading point, canonical home, and completion evidence.
Separate instructions, evidence, and examples without assuming that independently loaded contexts see each other.

## Validation

Run `pnpm check` for mixed changes or use named `check:*` commands when unchanged checks have valid proof.
Run `claude plugin validate .` and `claude plugin validate .claude-plugin/plugin.json` after packaged-content changes.
Exercise native behavior with the existing disposable socket fixtures, without mutating a live daemon.
Extend the existing disposable-socket tests for schema conversion, filtering, fallback, and guarded behavior.
Check cleanup for every changed lifecycle boundary, including partial startup, repeated shutdown, and cancellation.
Check process, transport, listener, timer, queue, and temporary-directory cleanup on changed lifecycle boundaries.
Make startup, shutdown, cancellation, and retry operations idempotent after partial setup, so repeated cleanup converges without orphaning owned resources.

### Report performance

Lead with faster, slower, no measurable difference, or inconclusive.
Verify timed work and output correctness, count failures, and report units, run count, range, and the limiter.
Alternate at least five runs per side for comparisons and report each median and range under production-equivalent settings.
Check results against physical and work limits.
Measure the user-visible path and express micro measurements as its share.
Label a one-run ballpark and call the result inconclusive when a side is untuned or correctness, timed work, or the limiter is unknown.

## Review native policy and lifecycle

Keep method policy in `lib/policy.ts`, including refusals, native CLI routing, and usage rules.
Review `READ_ONLY_METHODS` and the annotations in `lib/catalog.ts` before classifying an unfamiliar method as read-only.
Generate protocol schemas from the installed CLI rather than committing a snapshot.
Keep concurrent discovery and validation generation shared, and use native host tool search instead of building another dispatch or paging layer.
Share concurrent generation and successful schema caches between discovery and native validation.
Keep reviewed curated adapter enums and use `model/list` for general model discovery.
Preserve curated adapters and their guards alongside native methods.

Retain connection ownership through native command, watch, and queue lifecycles.
Propagate cancellation and retire owned sockets, listeners, and identifiers when operations or MCP transport end.
Keep active-turn inspection and expected turn IDs in the curated steering tools.
Keep watches on the native Claude Code Monitor contract, without ad-hoc watchers or thread resume.
Keep explicit watch setup, re-arm, and stop guidance in `skills/thread-control/`, registered in both host manifests.
Keep the thread-control skill and its conditional monitor setup self-contained in `skills/thread-control/`.
Preserve valid Agent Skills frontmatter and manifest registration.
