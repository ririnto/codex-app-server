---
description: >-
  Stdio MCP access to the running Codex app-server for Claude Code and Codex.
metadata:
  reference:
    Codex app-server:
      url: https://developers.openai.com/codex/app-server/
    Codex turn requests:
      version: rust-v0.162.1
      url: https://raw.githubusercontent.com/openai/codex/rust-v0.162.1/codex-rs/app-server/src/request_processors/turn_processor.rs
    npm exec:
      url: https://docs.npmjs.com/cli/v11/commands/npm-exec
    npm install-links:
      url: https://docs.npmjs.com/cli/v11/using-npm/config#install-links
    MCP TypeScript SDK:
      version: 1.32.1
      url: https://github.com/modelcontextprotocol/typescript-sdk/tree/v1.x
    Node.js system certificates:
      url: https://nodejs.org/docs/latest-v24.x/api/cli.html#node_use_system_ca1
    Codex plugin MCP loading:
      url: https://raw.githubusercontent.com/openai/codex/main/codex-rs/codex-mcp/src/plugin_config.rs
    Claude Code plugin MCP:
      url: https://code.claude.com/docs/en/mcp.md
    Codex MCP tool discovery:
      url: https://developers.openai.com/codex/mcp/
    Claude Code Monitor:
      url: https://code.claude.com/docs/en/tools-reference.md#monitor-tool
    Codex native status broadcasts:
      version: rust-v0.162.1
      url: https://raw.githubusercontent.com/openai/codex/rust-v0.162.1/codex-rs/app-server/src/thread_status.rs
---

# Codex App-Server

This plugin exposes the running Codex app-server through guarded stdio MCP tools and an installed-version method catalog.
The packaged `thread-control` skill provides the authorized thread workflow and native monitor setup.
Server instructions and tool descriptions preserve safety notes at the point of each call.

Install `codex-app-server` from the Sinon marketplace in Claude Code:

```sh
claude plugin marketplace add ririnto/sinon
claude plugin install codex-app-server@sinon
```

In Codex, install `codex-app-server` from the Sinon repository marketplace and trust its MCP server:

```sh
codex plugin marketplace add ririnto/sinon
codex plugin add codex-app-server@sinon
```

This repository is also its own marketplace, so either host can install the plugin directly from it:

```sh
claude plugin marketplace add ririnto/codex-app-server
claude plugin install codex-app-server@codex-app-server
```

```sh
codex plugin marketplace add ririnto/codex-app-server
codex plugin add codex-app-server@codex-app-server
```

The plugin name stays `codex-app-server` in both marketplaces, and only the marketplace suffix separates the two install names.
Both installs provide the same MCP server, so keep one `codex-app-server` installation at a time.

## Runtime

Use Node.js 24.22.3 or newer on the 24.x line, npm, and a platform supporting Unix sockets.
The Codex app-server daemon must already be running with its Unix control socket available.
The plugin starts no daemon.
Authorized messages can wait in a process-local queue for the active turn to end.

Each tool call connects to `CODEX_APP_SERVER_SOCKET` when set.
Otherwise, it uses `app-server-control/app-server-control.sock` under `CODEX_HOME`, defaulting to `~/.codex`.
Inspection and immediate calls initialize their own connection and close it after the result.
Native commands retain their connection while execution is pending, allowing concurrent write, resize, and terminate tools for that process ID.
For `command/exec`, the app-server applies its default timeout, an explicit `timeoutMs`, or `disableTimeout` as requested.
Other native requests keep the client's five-minute deadline.
Streamed command output is returned as native `command/exec/outputDelta` entries in the final result's `notifications` array.
Filesystem watches keep their connections until native unwatch, socket loss, or MCP transport closure.
Watch changes use standard MCP logging notifications without retaining event history.
Native watch intake follows stdout backpressure, and transport closure cancels pending writes and retires owned sockets.
MCP cancellation prevents dispatch after preparation and closes owned immediate or command connections.
Queued delivery keeps a separate connection until its batch ends, is cancelled, expires, or loses the socket.
The runtime keeps the existing MCP SDK v1 API.
Upstream maintains v1 for bug fixes and security updates for at least six months after the July 27, 2026 v2 release.
Server-initiated requests, including approval requests, receive a refusal from this client.

Claude Code expands `CLAUDE_PLUGIN_ROOT` to the installed plugin root and launches:

```sh
NODE_USE_SYSTEM_CA=1 /bin/sh "${CLAUDE_PLUGIN_ROOT}/skills/thread-control/scripts/run-installed.sh" "${CLAUDE_PLUGIN_ROOT}" codex-app-server
```

Codex resolves `cwd: "./"` relative to the installed plugin root and launches this command there:

```sh
NODE_USE_SYSTEM_CA=1 /bin/sh ./skills/thread-control/scripts/run-installed.sh . codex-app-server
```

Codex's native manifest loader does not expand Claude path placeholders in MCP arguments.
`codex_mcp_tool` roots its ephemeral thread at the server's working directory, which is the installed package for Codex.
Claude Code uses the working directory supplied by its host.

The launcher runs `codex-app-server` from `PATH` when available.
Otherwise, an outer npm command supplies Husky while an inner npm command packs the local package.
The local package's `prepare` lifecycle builds the JavaScript runtime in `dist/` before the inner command installs its execution-cache packages.
The generated `dist/package.json` resolves the same internal imports to JavaScript that the source package resolves to TypeScript.
Change direct checkout launchers from `node server.mjs` or `node monitor.mjs` to `node server.ts` or `node monitor.ts`.
Change direct installed-file launchers to `dist/server.js` or `dist/monitor.js`, or use the matching npm executable.
The outer package provides Husky without a contributor install.
The build uses Node.js 24 type stripping and needs no compiler or runtime dependencies.
The inner npm command installs a copy of the local package and its declared dependencies into its execution cache.
The `--install-links` option installs file dependencies as packages instead of symlinking them.
Husky only configures repository hooks during preparation and is not a plugin runtime dependency.
The copied server resolves dependencies there, without requiring repository-local `node_modules` or a preparatory install.
The standalone npm manifest uses npm-compatible dependency versions and requires no pnpm workspace catalog at runtime.
The npm fallback requires registry access unless the dependencies are already cached.
`NODE_USE_SYSTEM_CA=1` enables Node.js system certificates alongside bundled certificates.

## Components

| Tool | Operation |
| --- | --- |
| `codex_threads` | List stored, non-archived threads using state metadata without rollout repair. |
| `codex_tail` | Read trailing messages with each turn's ID and status without resuming the thread. |
| `codex_start` | Create a thread and optionally name it or send its first turn. |
| `codex_send` | Start an idle thread turn or queue text until active work ends. |
| `codex_steer` | Queue text by default or explicitly steer a supported active turn with its expected turn ID. |
| `codex_queue` | Inspect queue delivery receipts or cancel undelivered messages. |
| `codex_interrupt` | Read the active turn and interrupt it by ID. |
| `codex_fork` | Copy a thread's history into a new thread without starting a turn. |
| `codex_rename` | Set a thread's display name. |
| `codex_goal` | Read, set, or clear a thread's goal. |
| `codex_loaded` | List a page of thread IDs loaded in daemon memory. |
| `codex_compact` | Request context compaction without waiting for completion. |
| `codex_mcp_tool` | Call a configured MCP tool inside a temporary ephemeral thread. |
| `codex_methods` | Refresh native tools and discover installed-version methods and parameter schemas. |
| `codex_<method>` | Send one native ClientRequest with its generated parameter schema, or return its safety refusal. |

`codex_steer` and `codex_interrupt` refuse when the last turn is not `inProgress`.
They read the turn ID themselves.
The daemon checks `expectedTurnId` for explicit steering, preventing a stale read from steering a replacement turn.
Native `turn/start` can steer an active turn, so `codex_send` now checks status before choosing a fresh turn or a queue.
Native `turn/interrupt` submits the cancellation operation with the inspected active turn ID.
The plugin does not send provider WebSocket messages directly.

## Running Threads And Queues

`codex_send` queues active-thread text without sending `turn/start` or `turn/steer` to the active turn.
`codex_steer` defaults to `mode: "queue"` for the same reason.
A queued result contains `status: "queued"`, a message ID, a thread ID, and a reason.
Cancelling a send or queued steer before its receipt returns removes that operation's undelivered text, including during queue initialization, resume, and delivery preparation.
Previously acknowledged messages remain queued, and a turn whose start was already dispatched is not interrupted or retried.
Queued delivery resumes the thread to receive completion notifications and rechecks its last turn before each fresh `turn/start`.
Messages deliver in insertion order, waiting for each delivered turn to end before starting the next message.
Completion notifications are buffered through the delivery request, including completion before its response arrives.
A replacement active turn keeps the queue waiting.

Use `mode: "steer"` only after verifying provider support for active input.
Accepted input returns `status: "steered"`, which acknowledges app-server acceptance rather than turn completion.
A known `unsupported websocket request type: response.interrupt` error in thread history selects the queue even in explicit steering mode.
The process also remembers refusals from steering or interruption responses for up to 128 thread IDs.
A new refusal refreshes its ID, and exceeding the limit evicts the oldest remembered ID.
An evicted ID may be steered again unless its thread history still contains the refusal.
An unsupported or ambiguous steering response returns `status: "refused"` without retrying or resending its text.
Provider errors can arrive after steering acceptance, so inspect the thread afterward when using explicit steering.
Native interruption returns `status: "interrupted"` on acknowledgment or `status: "refused"` with its failure reason.

Inspect delivery with `codex_queue` and the thread ID.
Receipts distinguish queued, delivering, started, completed, failed, interrupted, and refused messages, without returning queued text.
Use `action: "cancel"` to refuse undelivered messages and close the queue connection.
Cancellation does not interrupt a turn already started.
An interrupted socket makes any in-flight delivery unconfirmed and is never retried automatically.
Writer errors stop the remaining batch without deleting locks, forcing another writer, or repeating a write.
Queues expire after 30 minutes, accept up to 32 pending messages per thread, and retain up to 32 receipts for the latest batch per thread.
The process holds at most 128 thread queue entries, retiring closed entries when necessary.
Pending messages and receipts are lost when this MCP process stops.

Curated send, steer, interrupt, and queue delivery serialize writes per thread inside this process.
Keep one writer per thread across hosts as well.
The native fresh-turn request has no idle-only precondition, so external writers must coordinate before queued delivery.
On an active-writer error, let the existing writer release the thread instead of deleting its lock.
Read the thread first and use these tools only under authorized instructions.

### Delivery And Completion States

A queued message follows these states while the plugin owns its delivery connection.
The plugin rechecks the thread before starting the next message.
A failed or unconfirmed start stops the batch without a retry.
A closed queue keeps any started receipt without observing its later outcome.

```mermaid
stateDiagram-v2
    [*] --> Queued: Message accepted
    Queued --> Queued: Thread still active
    Queued --> Delivering: Thread observed idle
    Queued --> Refused: Cancel, deadline, or connection failure
    Delivering --> Started: Start acknowledged
    Delivering --> Refused: Start fails or is unconfirmed
    Started --> Completed: Open queue reads completed turn
    Started --> Failed: Open queue reads failed turn
    Started --> Interrupted: Open queue reads interrupted turn
    Started --> Started: Queue closes before terminal observation
    Completed --> [*]
    Failed --> [*]
    Interrupted --> [*]
    Refused --> [*]
```

The generated queue property checks that each message in a successful batch starts once and in insertion order after the thread becomes idle.
It exercises the real MCP server with a disposable socket.

A caller who requests a completion wait follows this separate lifecycle.
The plugin subscribes before sending the start request, so completion can arrive before the acknowledgment.

```mermaid
stateDiagram-v2
    [*] --> Starting: Subscribe and request start
    Starting --> Waiting: Start acknowledged
    Starting --> Starting: Buffer notifications
    Starting --> Failed: Start request fails
    Waiting --> Waiting: Unrelated notification
    Waiting --> Finished: Matching turn completes
    Waiting --> TimedOut: Deadline expires
    Waiting --> ConnectionClosed: Socket closes
    Finished --> [*]
    TimedOut --> [*]
    ConnectionClosed --> [*]
    Failed --> [*]
```

The generated completion property varies the acknowledgment position among notifications.
It checks that another turn cannot complete the caller's wait and that the matching answer survives early delivery.

## Installed-Version Catalog

At startup, the server runs `codex --version` and `codex app-server generate-json-schema` into a disposable directory.
It reads ClientRequest, ClientNotification, ServerRequest, and ServerNotification, then removes the generated files.
Every ClientRequest method becomes an individual MCP tool with its native parameter schema, including reachable definitions.
Object parameters become direct tool arguments.
Boolean property schemas become equivalent object schemas because the MCP SDK requires object-valued top-level property definitions.
`true` becomes `{}`, and `false` becomes `{ "not": {} }`, preserving validation semantics.
Null, scalar, and union parameters use a `params` argument containing the native value and schema.
The wrapper requires `params` only when the native request requires it, and dispatch unwraps it without transforming the value.
Notifications and server requests remain discovery-only.
The plugin provides no generic `codex_call` escape hatch.
The former `CODEX_APP_SERVER_METHODS` allowlist is removed, so no configuration change is needed for new methods.

Set `CODEX_BIN` to an executable path when `codex` is unavailable through `PATH`.
The executable must match the daemon version, especially when the socket points to another installation.
No daemon schema-discovery request is needed, and generation never starts a daemon.

### Stable Tool Names

For methods with alphanumeric path segments, prepend `codex_` and replace slashes with underscores, preserving case.
For example, `thread/goal/get` becomes `codex_thread_goal_get` and `fs/readFile` becomes `codex_fs_readFile`.
A name containing punctuation or literal underscores uses `codex_method_` followed by its full SHA-256 method-name digest.
The same fallback covers curated-name collisions, the reserved `codex_method_` namespace, and readable names exceeding 128 characters.
This mapping stays stable when other methods are added or removed.
Duplicate derived names reject the catalog atomically instead of overwriting another tool.

Curated names such as `codex_threads`, `codex_send`, and `codex_goal` continue working with their existing guards.
Their native methods also have individual tools accepting the full native parameter schema.
Use `codex_methods` with `method` to inspect one schema or `prefix` to filter discovery.
Use `kind` to inspect any of the four protocol directions.
These discovery filters do not restrict the registered tool list.

### Refresh And Host Loading

Each MCP `tools/list` request and `codex_methods` call regenerates discovery and compares the CLI version and schema hash.
Concurrent refreshes share generation, and unchanged schemas retain their registrations.
Changed schemas atomically replace the native tools and emit `notifications/tools/list_changed`.
The installed MCP SDK supports this notification, so refresh works without restarting or updating the plugin.
Refresh is driven by host listing or explicit discovery, with no background polling.
A schema-only change within the same CLI version is detected at the next discovery or listing.
Native calls also recheck the CLI version, refresh changed registrations, and validate their full ClientRequest envelope before opening a socket.
A version change encountered during a call updates validation and emits the tool-list notification before dispatch.

The installed Codex 0.162.1 schema contains 105 ClientRequest methods.
It produces 119 tools: 105 native methods, 13 curated adapters, and `codex_methods`.
Four native methods are refusal-only tools.
Schema parameters and descriptions increase the full catalog size as Codex adds methods.
Use the host's native deferred tool loading and tool search to load individual schemas on demand.
Claude Code's `ToolSearch` defers MCP definitions by default on supported configurations.
Codex hosts manage native tool discovery and long output storage themselves.
The plugin adds no tool-count caps, custom catalog paging, output truncation, or host configuration changes.

### Safety And Failure Behavior

Every native description names its method, read or mutating class, authorization requirements, and thread writer rules.
Read-only annotations use the existing reviewed allowlist, and unknown methods remain mutating regardless of their names.
`readOnlyHint` is true and `destructiveHint` is false for reviewed reads.
All other native tools carry `readOnlyHint: false` and `destructiveHint: true` conservatively.
Annotations describe behavior and do not authorize calls.
Mutations require a direct human instruction or assigned contract authorizing the operation.
Keep one writer per thread, inspect it before steering, and never force another writer or delete writer locks.
Prefer curated send, steer, and interrupt adapters for their active-turn guards and queue handling.

`account/rateLimitResetCredit/consume` is listed but always refused before validation or connecting.
`thread/archive`, `thread/unarchive`, and `thread/delete` are also refusal-only tools and require the native CLI.
Usage tools retain the Orchestrator-only authorization notes.
Server-initiated requests, including approvals, remain refused by the connection layer.
Invalid parameters and unavailable native validation return errors without connecting or altering supplied parameters.

A failed generation or catalog derivation reports its reason on stderr and preserves the last successful native registrations.
Discovery returns that refresh error instead of advertising unregistered tools.
Without a successful catalog, the 13 curated adapters and discovery tool remain available.
Native calls still require current schema validation, even after a failed refresh.
The generator has a 30-second deadline and writes no persistent schema cache.
Missing parameter definitions and duplicate names cause an explicit catalog error.
They never gain a generic dispatch bypass.

## Curated Adapters And Models

Curated thread tools keep reviewed source-kind and goal-status enums, convenience parameters, and active-turn guards.
Use the native per-method tools for new parameters and enum values after inspecting their descriptions and authorization notes.
Policy sets and read-only annotations remain reviewed local rules because schemas do not establish authorization or safety.

Use `codex_model_list` for the running app-server's model catalog.
Inspect its parameters with `codex_methods` or the host's native tool search first.
For CLI diagnostics, `codex debug models` returns raw model catalog JSON, and `--bundled` skips refresh.
Use `codex app-server generate-json-schema` or `codex app-server generate-ts` for native protocol schemas.

## Thread Status Monitor

Start an explicit watch with the packaged `codex-thread-monitor` executable through the host's native Monitor tool or managed background-command facility.
This plugin registers no automatic monitors, so session startup and skill invocation do not start a watch.
Use the same local npm package execution as the MCP server, without an external watch script.

Select authorized threads through repeatable `--thread` arguments or `CODEX_APP_SERVER_MONITOR_THREADS` in the watch command's environment.
The environment variable accepts comma-separated IDs.
Explicit arguments take precedence.
Without selected threads, the executable exits successfully without connecting.
Use `*` to watch all native status broadcasts, with silent baselines covering every loaded-thread page.
Pagination follows native cursors without a custom page cap, and repeated cursors produce an inspection error.
Set `CODEX_APP_SERVER_MONITOR_STATUSES` to select statuses, defaulting to `active,idle,failed,systemError`.
Use `--status notLoaded` or the environment variable to select events whose current status is `notLoaded`.
Events with `previous: null` are excluded by default, including wildcard events for newly observed threads.
Pass `--include-initial` to include unknown-previous events and diagnostic startup status snapshots.
Idle and active events with a previous `notLoaded` state are excluded by default, including terminal idle events.
Pass `--include-previous-not-loaded` to include those events under the selected status filters.
Unnamed threads are excluded by default, including their failed turns and thread systemError events.
Pass `--include-unnamed` to include them under the selected status and previous-state filters.
Names must contain a non-whitespace character.
Name, current-status, unknown-previous, and previous-notLoaded selections are independent.
Only `--include-initial` exposes diagnostic startup status snapshots, and no opt-in replays historical turn results.
Fresh `failed` and thread `systemError` events remain visible after `notLoaded`, under their name, status, and unknown-previous filters.
Loading activity does not establish completion, while native failures can arrive without an observed active state.
Filtered states remain recorded, preserving genuine `active`-to-`idle` completions after loading.
Transport, inspection, and capability diagnostics remain visible independently of thread name and status filters.
These environment variables configure the runtime and do not change plugin installation.

The monitor emits JSON lines with `event: "threadStatus"`, `threadId`, `threadName`, `status`, and `previous`.
Existing statuses and terminal turns establish silent startup baselines and deduplication state.
Thread names come from native metadata reads at emission, reflecting renames.
Unnamed events use null when explicitly included.
Filtered states and terminal identities remain recorded, so naming a thread later does not replay suppressed activity.
It filters unrelated threads and repeated statuses.
Native `thread/status/changed` broadcasts provide idle, active, notLoaded, and systemError.
Idle transitions inspect the latest turn without item contents to discover subsequent terminal outcomes.
New failures emit `turnError` with status `failed`.
New completed or interrupted turns emit `turnCompleted` with status `idle` and their native `turnStatus`.
Terminal events follow name, status, and previous-state filters, including the failure exception for previous `notLoaded` states.
Unnamed child failures remain suppressed because they describe excluded threads, rather than the monitor connection.
When a thread rejects `thread/turns/list` as unsupported, that thread's later turn reads use `thread/read` with turn history instead, still reporting failed turns, while other threads keep the paginated read.
When both turn reads are refused for a thread, one `capability` `systemError` event with a null thread ID reports the limitation for the whole run.
A transient rejection for a thread whose rollout file is still empty or whose history is not materialized yet defers its inspection instead of emitting an error, retried on that thread's next status change.
At most 128 threads stay deferred.
Past that cap, the monitor drops the oldest deferred thread silently and inspects it at its next idle transition.
The monitor drops a thread from the deferral immediately when it leaves daemon memory.
After a method-not-supported rejection, the fallback reads that thread's full turn history through `thread/read` with turn history on each idle transition, so its read cost grows with the thread's length.
Distinct terminal turns emit their ID and native error details, including consecutive failures with unchanged thread status.
Repeated sightings of the same terminal turn remain quiet.
The startup terminal identity remains remembered through later inspections.
Each terminal event includes `finalMessage` from that exact turn, using only an agent message marked `final_answer`.
Missing final answers and unknown phases use null, without substituting progress or another turn's answer.
Item reads follow every native page for the event's turn ID, falling back to correlated full-history reads when unsupported.
Final messages are neither cached nor truncated.
Final-message read failures preserve selected events and report `enrichmentError`, with unavailable values set to null.
Failed name reads produce an `inspection` diagnostic by default because the thread name cannot be established.
It includes `sourceEvent`, the originating `turnId` when available, and `nativeError` when the original event reports a failure.
With `--include-unnamed`, failed name reads preserve the original event with null `threadName` and `enrichmentError`.
Suppressed unnamed terminal events do not fetch final messages.
Initial status reads exclude turn history.
Terminal turn and error notifications also expose failures when the daemon sends them to this connection.
Transient errors marked `willRetry` do not produce terminal failures.
Native events are serialized behind silent baseline reads.
Notifications arriving during initialization remain observable under the selected filters and cannot be erased by later baselines.
Per-thread ingress observations preserve unaffected baselines and identify startup notifications already buffered behind backpressure.
Only startup notification observations can bypass a matching silent terminal baseline.
Event intake follows stdout backpressure, and a separate read-only inspection socket prevents paused event delivery from blocking inspection responses.
Cancellation retires both sockets and releases pending stdout drains.
The monitor never resumes a thread, starts a turn, responds to an approval, or claims a writer.
Server requests retain the connection-layer refusal and cannot become monitor events.

For an explicit native Monitor tool call, set the host deadline and run `codex-thread-monitor` through the same launcher.
This repository-relative example also runs outside Claude Code:

```sh
NODE_USE_SYSTEM_CA=1 /bin/sh ./skills/thread-control/scripts/run-installed.sh . codex-thread-monitor --thread AUTHORIZED_THREAD_ID --timeout-seconds 300
```

The host's native Monitor tool owns its watch deadline and cancellation.
Outside Claude Code, use the same executable with repeatable `--thread` and `--status` arguments.
An optional `--timeout-seconds` accepts a positive deadline up to 1800 seconds.
SIGINT, SIGTERM, and deadlines close the watcher connection and exit successfully, including during initialization.
Socket loss emits a transport event with `status: "systemError"` and `threadId: null`, then exits with code 1.
Transport errors remain distinct from thread systemError transitions.
Inspection errors emit an `inspection` systemError event for the affected thread and leave other watches running.
A thread with no supported turn read emits one `capability` systemError event with a null thread ID per run instead of per-thread inspection errors.
An initial loaded-list error uses a null thread ID and leaves wildcard broadcasts running.
The command does not reconnect or poll, and the host can start a new watch when needed.

## Thread-Control Skill

The Thread Control skill activates for authorized thread inspection, steering, monitoring, and retirement.
It requires reading and verifying the tail, explicit `mode: "steer"` for active input, and queueing only after a delivery refusal is understood.
Lease and writer rules preserve the current owner, and cleanup archives before separately authorized permanent deletion.
The skill loads its monitor reference and ready-to-use native Monitor input only when monitoring is needed.
Orchestrators use the packaged monitor with wildcard status filters and re-arm explicit watches at their 30-minute deadline only while the assignment remains active.
The skill bundles the launcher used by the monitor and the MCP server.
The layout and frontmatter follow the [Agent Skills specification](https://agentskills.io/specification).

## Package Contents

Thread cleanup uses native `codex archive`, `codex unarchive`, and `codex delete` with `--remote unix://`.
The plugin adds no dedicated cleanup tools.

- `.codex-plugin/plugin.json` declares Codex identity, the MCP configuration path, and `skills/`.
- `.agents/plugins/marketplace.json` declares the Codex catalog for installing this repository as its own marketplace.
- `mcp.json` and `.mcp.json` register the Codex and Claude Code stdio server.
- `package.json` declares the executable and its MCP SDK, WebSocket, and schema dependencies.
- `server.ts` creates the MCP server, retains shared instructions, registers the feature modules, and starts stdio transport.
- `lib/connection.ts` owns control-socket transport, JSON-RPC requests, and connection cleanup.
- `monitor.ts` parses monitor configuration and emits JSON lines.
- `lib/monitor.ts` watches native status broadcasts and terminal failures.
- `lib/thread-tools.ts` registers thread inspection and steering tools, including turn completion handling.
- `lib/mcp-tool.ts` registers the configured MCP tool proxy.
- `lib/native-session.ts` owns command and watch connection lifetimes, streaming output, and MCP shutdown cleanup.
- `lib/session-transport.ts` extends SDK stdio lifecycle handling to retire native resources and cancel pending stdout drains.
- `skills/thread-control/` contains the activated workflow, conditional monitor reference, and ready-to-use Monitor input asset.
- `lib/turn-tools.ts` owns active-turn guards for steering and interruption.
- `lib/turn.ts` shares turn-start and buffered completion handling.
- `lib/queue.ts` owns message delivery, receipts, deadlines, and process-local writer serialization.
- `lib/thread-admin.ts` registers small thread administration tools.
- `lib/catalog.ts` converts, filters, and exposes installed-version method schemas.
- `lib/schema.ts` owns schema generation, version and hash caching, parameter schemas, and native ClientRequest validation.
- `lib/policy.ts` owns refusal, native CLI, and usage policies.
- `AGENTS.md` records catalog and policy maintenance requirements.
- `tests/` verifies the stdio server against a disposable Unix-socket fixture.
- `.claude-plugin/plugin.json` declares Claude Code identity, MCP configuration, and skills.
- `.claude-plugin/marketplace.json` declares the Claude Code catalog for installing this repository as its own marketplace.
- `release/` contains the npm runtime build and repository release-version and issue-form validation.
- `rules/` contains custom Markdown and workflow validation rules.

## Development

Use the Node.js engine range declared in `package.json` and the pnpm version declared in `package.json`.
Install locked dependencies and run the aggregate gate.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm check
claude plugin validate .
claude plugin validate .claude-plugin/plugin.json
```

The aggregate gate runs the disposable-socket runtime suite, release-version checks, issue-form validation, validation fixtures, the Markdown profile, the script suffix check, and Ultracite.
The Git hooks run `pnpm pre-commit` and `pnpm pre-push` directly.
Use `node --test tests/server.test.ts` for runtime changes and named `check:*` commands for bounded changes.
Runtime tests pack the real npm executable and launch it from a disposable directory with an isolated npm cache.
The fixtures exercise transport, catalogs, queues, monitors, cancellation, and shutdown without mutating a live daemon.
Public CI runs the aggregate gate on Linux and the runtime suite on macOS.
Local passing checks remain required when hosted execution is unavailable.

Oxfmt excludes `**/*.md` files.
Markdownlint checks Markdown prose and local links.
Run `pnpm check:typescript-scripts` to check script suffixes.
Record a host-required `.cjs` or `.mjs` path and its reason in `rules/typescript-script-allowlist.json`.
Keep the `trailingComma: "none"` option in `oxfmt.config.ts`.
The `npm-run-all2` package provides the existing `run-p` and `run-s` script commands.

Keep runtime dependencies npm-compatible and development dependencies in the pnpm catalog.
The npm package retains its compatible package version because `npm pack` requires a name and version.
Both host manifests and both marketplace catalogs declare the plugin's calendar release version.
The Markdown gate's TOML parser override selects a patched release.
See [AGENTS.md](AGENTS.md), [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for repository contracts.

## Version Updates

Use `yyyy.MM.dd-seq` for the plugin release version, for example `2026.11.27-1`.
Pad the year, month, and day to four, two, and two digits, respectively.
Use `1` for the first release of a day and increment the unpadded sequence for each subsequent release that day.
Keep the same version in `.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`, `.claude-plugin/marketplace.json`, and `.agents/plugins/marketplace.json`.
The npm package version serves executable packaging rather than the host release identifier.

1. Update both host manifests and both marketplace catalogs with the same release version.
2. Run the relevant checks and both native plugin validators.
3. Inspect the complete diff, confirm version parity, and publish the authorized working branch.
4. Obtain independent review and merge the ordinary pull request into `main`.
5. Verify the named upstream `main` branch before updating installed consumers.

The Sinon marketplace follows this repository's `main` branch and preserves the `codex-app-server@sinon` install name.
For Claude Code, update the marketplace before reinstalling the changed source.

```sh
claude plugin marketplace update sinon
claude plugin uninstall codex-app-server@sinon
claude plugin install codex-app-server@sinon
```

Start a new host session after reinstalling, or use the host's reload command yourself.
For Codex, refresh the Sinon marketplace and reinstall the same qualified plugin name.

```sh
codex plugin marketplace upgrade sinon
codex plugin remove codex-app-server@sinon
codex plugin add codex-app-server@sinon
codex plugin list --marketplace sinon --json
```

Start a new session and trust the MCP server before checking its loaded version and tools.

The self-marketplace follows the same `main` branch under the `codex-app-server@codex-app-server` install name.
For Claude Code, update the self-marketplace and reinstall the same qualified plugin name.

```sh
claude plugin marketplace update codex-app-server
claude plugin uninstall codex-app-server@codex-app-server
claude plugin install codex-app-server@codex-app-server
```

For Codex, upgrade the self-marketplace and reinstall the same qualified plugin name.

```sh
codex plugin marketplace upgrade codex-app-server
codex plugin remove codex-app-server@codex-app-server
codex plugin add codex-app-server@codex-app-server
codex plugin list --marketplace codex-app-server --json
```
