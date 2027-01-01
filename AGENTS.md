# Codex App-Server contributor instructions

Keep this plugin limited to guarded MCP access and read-only monitoring of an existing Codex app-server.
Check [README.md](README.md) for installation and runtime contracts.
Follow [CONTRIBUTING.md](CONTRIBUTING.md) for verification, review, and delivery.

These instructions apply to contributors.
Consumer sessions load tool descriptions and the [thread-control skill](skills/thread-control/SKILL.md) separately.
Keep each entry point usable without this file.

## Maintain the repository

Keep runtime entry points at the root and supporting code in `lib/`.
Place release gates in `release/`, lint tooling in `rules/`, disposable fixtures in `tests/`, and GitHub automation in `.github/`.
Keep consumer workflows under the shared skills directory.
Put executable skill helpers in the owning skill's `scripts/` directory.
Avoid top-level `scripts/`, `tools/`, and `bin/` directories.
Resolve packaged resources relative to the executing module.
Migrate callers and remove superseded paths in the same change.

Use [the declared toolchain](package.json) and run `pnpm install` after dependency changes.
Reuse Node.js, pnpm, and existing lint tools before adding dependencies or custom implementations.
Prefer maintained LTS lines, then stable releases.
Use caret ranges in the [pnpm catalog](pnpm-workspace.yaml) for development dependencies, including Husky.
Keep runtime dependency ranges npm-compatible in `package.json` so packaging works outside the workspace.
Never pin versions to commit hashes.

Keep Husky setup before the build in `prepare` and reserve stdout for protocol messages.
Have pre-commit invoke the staged check and pre-push run Markdown, type, and lint checks directly.
Run `pnpm check` for the full suite, including tests.
Run Oxlint and Oxfmt only through Ultracite.
Fix failures without disabling rules, adding suppressions, or weakening checks.

Use `.yaml` unless the consumer requires another extension.
Sort configuration keys without changing array order or values.
Preserve [Markdownlint's](.markdownlint-cli2.jsonc) compact tables and `.gitignore` handling.
Add an explicit ignore only for a concrete file that `.gitignore` cannot cover.

## Preserve behavior

Change production code for a requirement or defect.
Introduce an abstraction only for an explicit requirement or a second production caller.
Prefer immutable bindings and keep function bodies free of explanatory comments and blank lines.

Inline single uses and invert conditions only when the change preserves all of the following.

- Inferred types, overload selection, and callback contracts.
- Evaluation order, cost, lazy execution, side effects, and captured snapshots.
- Exception timing, async ordering, cancellation, resource lifetimes, and cleanup.

Prefer a parser or literal operation when it expresses the behavior more clearly.
For regular expressions, preserve optional matches, offsets, iteration, and replacements.
Use named captures for reads, backreferences, and replacements.

## Write guidance

Write concise English and put each condition beside the action it controls.
Use lists for choices or steps and ASCII for diagrams.
Apply the [Markdown conventions](.markdownlint-cli2.jsonc) to unlinted guidance too.
Put each complete sentence on its own source line and leave a blank line between paragraphs.
Use one sentence at most per table cell and avoid em dashes and semicolon joins.

Preserve technical meaning, permissions, code, metadata, examples, exact quotations, licenses, and required table syntax.
Cite official vendor documentation for host behavior and identify local policy separately.
Record redistributed or adapted material in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

For each instruction, identify its audience, loading point, canonical home, and completion evidence.
Keep instructions distinct from examples and evidence.
Check local links in the context where the reader opens them.

## Validation

Run `pnpm check` for mixed changes.
Use named `check:*` commands for a bounded change only when [unchanged checks have valid evidence](CONTRIBUTING.md#verification).
After packaged content changes, run both `claude plugin validate .` and `claude plugin validate plugin.json`.

Exercise public interfaces without adding production test seams.
Test observable behavior through actual consumers, commands, or rendered interfaces.
Verify changed plugin configuration through an isolated host and real subprocess.
Use the portable manifest for compatible clients and retain host-specific configuration only when required.
Use a clean temporary copy for replay and reachability-based failure controls.
Keep independent checks and writers parallel when their resource and file sets do not overlap.
Remove tests that merely compare fixed source or configuration strings or restate declared inputs.
Document workflows, reasons, and non-obvious contracts instead of duplicating values discoverable in code, configuration, or CLI help.
Keep code self-explanatory and omit redundant comments.
Preserve mandatory notices, non-obvious safety constraints, and actual security or output contracts.
Check issue-form behavior independently of descriptive prose.
Extend the disposable socket tests for schema conversion, filtering, fallbacks, and guarded behavior.
Never mutate a live daemon in tests.

For each changed lifecycle boundary, test partial startup, cancellation, retries, and repeated shutdown.
Verify cleanup of owned processes, transports, listeners, timers, queues, and temporary directories.
Make repeated startup, shutdown, cancellation, and retries safe after partial setup.

### Report performance

Lead with faster, slower, no measurable difference, or inconclusive.
Verify the timed work and output, count failures, and check results against physical and work limits.
Alternate at least five production-equivalent runs per side.
Report units, run counts, medians, ranges, and the limiting factor.
Measure the user-visible path and express smaller measurements as a share of that path.
Label a single run as a ballpark.
Report an inconclusive result if either side is untuned or correctness, timed work, or the limiter is unknown.

## Review native policy and lifecycle

Keep refusals, native CLI routing, and usage policy in [lib/policy.ts](lib/policy.ts).
Review `READ_ONLY_METHODS` and its [tool annotations](lib/catalog.ts) before classifying a new method as read-only.
Generate protocol schemas from the installed CLI and keep snapshots out of Git.
Share concurrent generation and successful schema caches between discovery and native validation.
Use native host tool search without adding dispatch or paging layers.
Keep curated adapters, reviewed enums, and guards alongside native tools.
Use `model/list` for general model discovery.

Retain connection ownership for the lifetime of each command, watch, or queue.
Propagate cancellation and retire owned sockets, listeners, and identifiers when the operation or MCP transport ends.
Keep active-turn inspection and expected turn IDs in curated steering tools.

Keep monitor registration in [monitor.ts](monitor.ts) and [lib/monitor.ts](lib/monitor.ts).
Use the native Claude Code Monitor contract without custom watchers or thread resume.
Keep explicit setup, re-arm, and stop instructions in the [packaged monitor reference](skills/thread-control/references/monitor.md).
Preserve Agent Skills frontmatter, manifest registration, and the skill's ability to run using only its bundled resources.
