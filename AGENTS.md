# Codex App-Server repository instructions

These instructions govern contributors and are not injected into consumer sessions.
Keep the plugin scoped to guarded MCP access and read-only status monitoring for the existing Codex app-server.
Use [README.md](README.md) for installation and runtime contracts.
Use [CONTRIBUTING.md](CONTRIBUTING.md) for contribution procedures and verification evidence.

## Organize repository resources

Keep runtime entry points at repository root and supporting runtime modules in `lib/`.
Keep native monitor registration in `monitor.ts` and `lib/monitor.ts`, release gates in `release/`, and disposable fixtures in `tests/`.
Keep lint rules and their check scripts in `rules/`.
Keep GitHub automation in `.github/`.
Keep consumer workflows in `skills/` and declare that directory in both host manifests.
Put skill-owned executable helpers in the owning skill's `scripts/` directory when helpers are needed.
Do not introduce generic top-level `scripts/`, `tools/`, or `bin/` directories.
Update consumers and remove superseded paths together.
Add abstractions only for a requirement or another real caller.

## Manage dependencies and tools

Use the Node.js engine range declared in `package.json` and the pnpm version declared in `package.json`.
Run `pnpm install` after dependency changes and keep the lockfile consistent.
Keep runtime dependencies npm-compatible because installed plugins use local `npm exec` packaging.
Store shared development dependency versions in `pnpm-workspace.yaml` and reference its catalogs.
Use caret `^x.y.z` ranges in pnpm catalogs and never pin versions with a commit hash.
Keep runtime dependency versions in `package.json` so packaging needs no workspace configuration.
Prefer maintained LTS dependency lines and use stable releases when no LTS line exists.
Use existing Node.js, pnpm, and lint tools before adding packages or custom implementations.

## Resolve resources and run lint

Resolve packaged resources from the executing module rather than the caller's working directory.
Use Ultracite as the only caller of Oxlint and Oxfmt.

## Preserve regular expression behavior

Use named regex capture groups and access full matches or subgroups by name.
Use named regex backreferences and replacement references instead of positional references.
Preserve match selection, optional groups, flags, Unicode behavior, iteration, offsets, replacement semantics, and failure behavior when changing regular expressions.
Prefer an existing parser or literal operation when it expresses the requirement more clearly.

## Preserve production behavior

Change production code only for real product requirements or actual defects.
Inline single-use variables and logic when lint permits and behavior remains unchanged.
Preserve evaluation order, side effects, cost, inferred types, overload selection, lazy execution, and callback contracts.
Preserve exceptions, captured snapshots, resource lifetimes, cancellation, and cleanup semantics.
Do not create hypothetical production helpers, expose internals, or add test seams for test convenience.
Adapt tests to actual production interfaces and behavior.
Test references do not establish production reuse.

## Measure and report performance

Lead with a verdict of faster, slower, no measurable difference, or inconclusive.
Report the measurement with its unit, run count, range, and the limiter that explains the result.
Count failures and verify that outputs are correct.
For comparisons, alternate at least five runs per side and report the median and range.
Use production-equivalent settings for each side and check results against physical and work limits.
Measure the end-to-end path a user waits on and report each micro result as a share of that path.
Confirm that the work ran inside the timed region.
Identify any one-run ballpark as one run.
Call the result inconclusive when a side is untuned or correctness, timed work, or the limiter cannot be established.

## Maintain configuration and hooks

Keep `.markdownlint-cli2.jsonc` set to `gitignore: true` and compact table-column style.
Sort configuration object keys and preserve array order and values.
Keep explicit Markdownlint ignores empty unless a concrete file cannot be covered by `.gitignore`.
Declare Husky as a catalog-backed development dependency, run `husky` and the package build from `prepare`, and keep real hooks under `.husky/`.
Have the hooks invoke the package's pre-commit and pre-push scripts.
Do not disable rules, add suppressions, or weaken configuration to make checks pass.

## Write and structure code

Use multiline JSDoc for exported declarations and public class members.
Keep function bodies free of explanatory inline comments and blank lines.
Prefer immutable bindings and preserve exception timing, async ordering, and cleanup semantics.
Prefer condition inversion over mid-function exits when behavior stays intact, subject to lint and formatter output.
Use `.yaml` unless the consuming platform requires another filename.

## Write documentation and instructions

Write repository guidance and agent-to-agent communication in concise English.
Write complete prose sentences, one sentence per source line, and separate paragraphs with blank lines.
Do not join sentences with semicolons or use em dashes.
Use at most one sentence per table cell.
Use lists for enumerations that readers need to scan.
Preserve technical meaning, permissions, code, metadata, exact quotations, licenses, and required table syntax.
Keep conditions and exceptions beside their governed action.
Use ASCII diagrams and verify local Markdown links.
Use official vendor documentation for technical claims and identify repository preferences as local rules.
Record redistributed or adapted material in `THIRD_PARTY_NOTICES.md`.
Identify the audience, loading point, canonical home, and completion evidence when editing instructions.
Separate instructions, supplied evidence, and examples while preserving constraints needed by independent loading contexts.

## Validation

### Validate changes

Run `pnpm check` for mixed changes and repository-wide validation.
Use named `check:*` commands for bounded changes whose unaffected proof remains valid.
Run `claude plugin validate .` and `claude plugin validate .claude-plugin/plugin.json` after packaged-content changes.
Keep live-daemon mutations out of tests and use the existing disposable Unix-socket fixtures.
Check process, transport, listener, timer, queue, and temporary-directory cleanup on changed lifecycle boundaries.
Make startup, shutdown, cancellation, and retry operations idempotent after partial setup, so repeated cleanup converges without orphaning owned resources.

## Publish releases and changes

Host manifest and package versions follow [the release procedure](README.md#version-updates).
Publish authorized changes through the workflow in [CONTRIBUTING.md](CONTRIBUTING.md#commits-and-pull-requests).

## Generate and expose protocol schemas

Keep protocol schemas generated from the installed Codex CLI rather than committing a snapshot.
Share concurrent generation and successful schema caches between discovery and native validation.
Validate native ClientRequest parameters before connecting and preserve refusal-first behavior.
Keep all other protocol directions discovery-only.
Refresh tools on discovery when CLI versions or schema hashes change, and notify the host with tools/list_changed.
Keep reviewed curated adapter enums and prefer model/list for generic model discovery.
Expose every ClientRequest as a native-schema tool, retaining refusal-only tools for blocked methods.
Preserve curated adapters and their guards alongside native methods.
Use native host tool search without custom tool caps, paging, or generic dispatch.
Unknown methods must retain mutating annotations until their behavior is reviewed.
Keep active-turn inspection and expected turn IDs in the curated steering tools.

## Manage connection-scoped operations

Keep connection-scoped commands and watches attached to their originating sockets.
Return streamed command output and forward filesystem changes through native MCP logging.
Propagate cancellation and retire owned sockets, listeners, and identifiers when operations or MCP transport end.
Propagate watch backpressure to native input and cancel pending stdout drains during transport closure.

## Enforce method policy

Maintain shared method policy in `lib/policy.ts`.
Refused methods may have discoverable tools, but their callbacks must refuse before validation or connecting.
Keep thread archive, unarchive, and delete on the native CLI.
Server-initiated approvals remain refused by `lib/connection.ts`.

## Test protocol and issue behavior

Extend the existing disposable-socket tests for schema conversion, filtering, fallback, and guarded behavior.
Test issue-form structure and behavior without pinning exact descriptive prose.

## Deliver active-thread messages

Keep active-thread sends on the process-local queue unless supported steering is explicitly selected.
Recheck idle state before queued delivery and preserve native writer refusals without retries.
Keep delivery receipts bounded and close queue connections on cancellation, timeout, or transport closure.
Never interpret refused server requests as completion notifications.

## Monitor thread status

Keep packaged monitors on the native Claude Code Monitor contract.
Use read-only native status notifications and event-driven reads, without resuming watched threads.
Keep transport failures distinct from thread systemError and terminal failed outcomes.
Never interpret refused server requests as status notifications.

## Maintain the thread-control skill

Keep the thread-control skill and its conditional monitor setup self-contained in `skills/thread-control/`.
Preserve valid Agent Skills frontmatter and manifest registration.
Wildcard monitor snapshots must follow every loaded-thread page and report distinct turn errors without repeating unchanged states.
Use the packaged native monitor rather than ad-hoc watchers, and keep re-arm and stop rules with the skill.
