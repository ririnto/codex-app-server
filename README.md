---
description: >-
  Stdio MCP access to the running Codex app-server.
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
      version: 1.32.2
      url: https://github.com/modelcontextprotocol/typescript-sdk/tree/v1.x
    Node.js system certificates:
      url: https://nodejs.org/docs/latest-v24.x/api/cli.html#node_use_system_ca1
    Claude Code plugin MCP:
      url: https://code.claude.com/docs/en/mcp.md
    Claude Code Monitor:
      url: https://code.claude.com/docs/en/tools-reference.md#monitor-tool
    Codex native status broadcasts:
      version: rust-v0.162.1
      url: https://raw.githubusercontent.com/openai/codex/rust-v0.162.1/codex-rs/app-server/src/thread_status.rs
---

# Codex App-Server

Use this plugin to inspect Codex threads, deliver authorized messages, and watch for completion through an existing [Codex app-server](https://developers.openai.com/codex/app-server/).
The plugin connects to the daemon's Unix control socket.
It never starts a daemon.

## Install in Claude Code

Use a platform with Unix sockets, npm, and the [supported Node.js version](package.json).
Install the Codex CLI that matches the running daemon.
Before installing, review the [socket and executable trust boundary](SECURITY.md#runtime-boundary).

```sh
claude plugin marketplace add ririnto/codex-app-server
claude plugin install codex-app-server@codex-app-server
```

The shared marketplace selects the plugin from its own checkout.
Claude Code needs the native [.mcp.json](.mcp.json) to discover the server, while both hosts use the portable [plugin manifest](plugin.json).

## Install in Codex

Use the shared marketplace.

```sh
codex plugin marketplace add https://github.com/ririnto/codex-app-server.git
codex plugin add codex-app-server@codex-app-server
```

The portable MCP configuration uses the same bundled launcher and local Unix socket.
The plugin does not start a daemon or grant authority to modify threads.

### Verify the installation

Start a fresh host session or reload plugins.
In Claude Code, run `claude plugin details codex-app-server@codex-app-server`.
In Codex, run `codex plugin list --json` and inspect the plugin in the host.
Check for one `codex-app-server` MCP server and the `thread-control` skill.
Use `codex_methods` to check CLI discovery without opening the daemon socket.
For an authorized connection check, use `codex_threads` and inspect the target with `codex_tail`.

## Runtime

### Choose the socket and CLI

Set `CODEX_APP_SERVER_SOCKET` to the daemon's control socket if it uses a custom path.
Otherwise the plugin looks for `app-server-control/app-server-control.sock` under `CODEX_HOME`, which defaults to `~/.codex`.
If discovery fails, check that `codex` on `PATH` matches the selected daemon or set `CODEX_BIN` to the matching executable.
A successful schema lookup alone does not establish socket access.

### Check the launcher

[Claude Code](https://code.claude.com/docs/en/plugins/manifest-reference#mcpservers) expands `CLAUDE_PLUGIN_ROOT` in the [MCP configuration](.mcp.json).
The equivalent launch command is useful for checking the resolved path.

```sh
NODE_USE_SYSTEM_CA=1 /bin/sh "${CLAUDE_PLUGIN_ROOT}/skills/thread-control/scripts/run-installed.sh" "${CLAUDE_PLUGIN_ROOT}" codex-app-server
```

The [launcher](skills/thread-control/scripts/run-installed.sh) prefers the matching executable on `PATH`.
Check which executable the host resolves if an update appears to have no effect.
[`NODE_USE_SYSTEM_CA=1`](https://nodejs.org/docs/latest-v24.x/api/cli.html#node_use_system_ca1) adds system certificates to Node.js's bundled certificates.

If the executable is absent, [`npm exec`](https://docs.npmjs.com/cli/v11/commands/npm-exec) supplies Husky and `npm-run-all2` for the local package's `prepare` script.
[`run-s`](https://github.com/bcomnes/npm-run-all2/blob/master/docs/run-s.md) runs Husky before building the runtime in `dist/`.
Both commands send output to stderr so stdout carries only protocol traffic.
The inner npm command uses [`--install-links`](https://docs.npmjs.com/cli/v11/using-npm/config#install-links) to install a copy with its runtime dependencies in the npm cache.
This path needs registry access unless the dependencies are cached.
It requires neither a prior checkout install nor a pnpm workspace.

For a direct checkout launcher, replace `node server.mjs` or `node monitor.mjs` with `node server.ts` or `node monitor.ts`.
For an installed package, use the executables or `dist/server.js` and `dist/monitor.js`.

## Components

Use the curated tools for thread operations.
For an unfamiliar native method, [inspect its installed schema](#installed-version-catalog) before calling it.

| Task | Tool |
| --- | --- |
| Find a stored, non-archived thread without repairing rollout metadata. | `codex_threads` |
| Read recent messages, turn IDs, and status without resuming a thread. | `codex_tail` |
| List a page of thread IDs in daemon memory. | `codex_loaded` |
| Create a thread with an optional name or first turn. | `codex_start` |
| Copy history into a new thread without starting a turn. | `codex_fork` |
| Start a fresh turn or queue text while the thread is busy. | `codex_send` |
| Queue text by default or steer a supported active turn explicitly. | `codex_steer` |
| Inspect local delivery counts and exceptions. | `codex_queue_summary` |
| Inspect receipts or cancel undelivered messages. | `codex_queue` |
| Interrupt the inspected active turn by ID. | `codex_interrupt` |
| Change the display name. | `codex_rename` |
| Read, set, or clear a goal. | `codex_goal` |
| Request compaction without waiting for completion. | `codex_compact` |
| Call a configured MCP tool in an ephemeral thread. | `codex_mcp_tool` |
| Refresh native tools and inspect their parameter schemas. | `codex_methods` |
| Submit a native request subject to the method policy. | `codex_<method>` |

`codex_mcp_tool` uses the working directory Claude Code supplies to the server.
Authorize the selected tool and arguments before calling it because it can write.

## Running threads and queues

A mutation requires a direct human instruction or an assigned contract covering the thread and operation.
Read the latest turn first and keep one writer per thread across hosts.
On an active-writer error, let the owner release the thread.
Never remove writer locks or force a second writer.

### Choose how to send

- For a fresh turn on an idle thread, use `codex_send`.
- To add text to an active turn, verify provider support and use `codex_steer` with `mode: "steer"`.
- To wait for a fresh turn, use the queue only when the [delivery workflow](skills/thread-control/SKILL.md#read-steer-and-verify-delivery) permits it.
- To interrupt authorized work, verify provider support before using `codex_interrupt`.

`codex_send` queues text when it cannot establish that the thread is idle or an existing queue owns delivery.
Native `turn/start` can steer an active turn and has no idle-only precondition.
The plugin serializes its own writes per thread, but other hosts must coordinate with the writer.

`codex_steer` and `codex_interrupt` read the last turn ID and require `inProgress`.
Explicit steering sends `expectedTurnId` so a replacement turn cannot receive stale input.
Interruption sends the inspected ID to `turn/interrupt`.
The plugin sends no provider WebSocket messages directly.

`codex_steer` defaults to `mode: "queue"`.
An existing queue or a known `unsupported websocket request type: response.interrupt` error can select the queue even in explicit steering mode.
The process remembers these refusals from steering and interruption for up to 128 threads.
Each refusal refreshes the entry, and the oldest entry expires first when the cache fills.
The adapter still checks the thread's history after eviction.

### Verify the result

| Result | What to check |
| --- | --- |
| `queued` | Keep the message ID, thread ID, and reason, then inspect the existing receipt. |
| `steered` | Check the tail for the expected input and any later provider failure. |
| `started` | Follow the returned turn ID to its terminal status. |
| `interrupted` | Verify the turn stopped after the daemon acknowledged cancellation. |
| `refused` | Inspect the reason and thread before deciding whether a resend is safe. |

A failed or ambiguous steer returns a refusal without retrying the text.
An acknowledgment alone cannot establish completion.
If a new thread's naming or first turn fails, inspect the returned thread ID before creating another thread.
`codex_start` reports an explicit first-turn rejection from the daemon.
If the start acknowledgment is lost, check the thread's tail before retrying.

For an idle send, set a positive `wait_seconds` to wait for the matching turn on the same connection.
The default returns after the start acknowledgment.
The plugin subscribes before dispatch so it can match a completion that arrives before the acknowledgment.
Check the tail after `waitTimedOut` or `connectionClosed` before considering another send.
Failed and interrupted turns return no final message.

### Inspect or cancel a queue

Pass the authorized `thread_id` to `codex_queue_summary` in the MCP process that accepted the text.
It reports the latest batch without contacting the daemon or exposing text, thread and turn IDs, or raw errors.

- `counts` includes only observed states.
- `unfinished` lists receipt IDs in order for `queued`, `delivering`, `started`, and `unconfirmed` messages.
- `waitingMs` measures the time since enqueue for each queued message.
- `exceptions` gives reason codes for refused, failed, or interrupted messages.

An empty summary means this process has no matching receipts.
Use `codex_queue` for detailed receipts without queued text.
If the start acknowledgment was lost, the summary says `unconfirmed` even though the detailed receipt says `refused`.
Check the tail before another send.
A rejected start has reason `startRejected`, while `failed` requires an observed failed turn.

Use `codex_queue` with `action: "cancel"` to refuse pending messages and close the queue connection.
Cancelling an individual send or queued steer before its receipt returns removes only that operation's undelivered text, including during setup and resume.
Earlier acknowledged messages remain queued.
Neither cancellation interrupts or retries a dispatched turn.

Queues expire after 30 minutes.
Each process holds up to 128 thread entries, retiring closed queues as needed.
A thread can have up to 32 pending messages and 32 retained receipts for its latest batch.
Stopping the process loses both pending text and receipts.

### Delivery and completion states

The queue resumes its thread on a separate connection and buffers early completion notifications.
It rechecks the last turn before each `turn/start`, including when a replacement turn takes over.
Messages start in insertion order, each after the preceding turn ends.
A rejected or unconfirmed start, writer error, or socket loss stops the batch without a retry.
Closing a queue freezes the last observed state of any started receipt.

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

For a send with a completion wait, the caller observes a separate sequence.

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

## Installed-version catalog

Use `codex_methods` with `method` for one schema, `prefix` for a method family, or `kind` for a protocol direction.
These filters affect discovery results only.
Use the host's [MCP tool search](https://code.claude.com/docs/en/mcp) to load individual tools on demand.
The installed CLI determines the number and size of schemas.
The plugin adds no tool count limit, catalog paging, or output truncation.

At startup, the server runs `codex --version` and `codex app-server generate-json-schema` in a temporary output directory.
It removes the generated files after reading them.
Each `ClientRequest` gets its own tool with the native parameter schema and reachable definitions.
`ClientNotification`, `ServerRequest`, and `ServerNotification` are discovery-only.
There is no generic `codex_call` or need to set the former `CODEX_APP_SERVER_METHODS` allowlist.

### Stable tool names

Replace slashes between alphanumeric segments with underscores and prepend `codex_`, preserving case.
For example, `thread/goal/get` becomes `codex_thread_goal_get` and `fs/readFile` becomes `codex_fs_readFile`.

Look up the name in `codex_methods` if a method contains punctuation or underscores, collides with a curated tool, or exceeds 128 characters after conversion.
These methods and names in the reserved `codex_method_` namespace use that prefix plus the full SHA-256 digest of the method name.
Adding other methods does not rename existing tools.
A duplicate derived name rejects the whole catalog update.

Pass object parameters directly.
For null, scalar, or union parameters, put the native value in `params` when required by the schema.
The adapter unwraps it without changing the value.
For MCP SDK compatibility, the [schema converter](lib/schema.ts) represents boolean property schemas `true` and `false` as `{}` and `{ "not": {} }`.

### Refresh and host loading

MCP `tools/list` and `codex_methods` regenerate the catalog and compare the CLI version and schema hash.
Concurrent refreshes share generation.
A change to either value replaces the native registrations together and emits `notifications/tools/list_changed`.
An unchanged catalog keeps its registrations.
There is no background polling or persistent schema cache.

Before opening a socket, a native call checks the CLI version and validates the complete `ClientRequest`.
A changed version triggers a refresh before dispatch.
For a schema change within the same version, request a new tool list or run `codex_methods`.

If generation exceeds 30 seconds, a definition is missing, or derivation fails, check stderr and the discovery error.
The last successful registrations remain available, but validation still needs the current schema.
If the first refresh fails, you can still use curated adapters and retry discovery.
The plugin refuses invalid or unverifiable native requests without opening a socket or rewriting parameters.

### Safety and failure behavior

Only methods on the [reviewed read list](lib/catalog.ts) receive `readOnlyHint: true` and `destructiveHint: false`.
The plugin treats unknown methods as mutating and sets the opposite hints.
Neither a tool description nor an annotation grants permission.

The [method policy](lib/policy.ts) reserves usage reads for the explicitly designated coordinating session.
Do not delegate usage or monitoring duties.
It refuses `account/rateLimitResetCredit/consume` before validation or connection.
For `thread/archive`, `thread/unarchive`, and `thread/delete`, use the native CLI and [retirement checks](skills/thread-control/references/lifecycle.md).
The client refuses server-initiated requests, including approvals.

### Connection lifetimes

Inspection and immediate operations close their connection after the result.
MCP cancellation prevents pending dispatch after preparation and closes owned immediate or command connections.

- A native `command/exec` keeps its connection so you can write, resize, or terminate by process ID while it runs.
- The daemon applies its default command timeout unless you pass `timeoutMs` or `disableTimeout`.
- Other native requests use a five-minute client deadline.
- The final command result includes streamed `command/exec/outputDelta` entries in `notifications`.
- A filesystem watch keeps its connection until native unwatch, socket loss, or MCP transport closure.

Watch changes arrive as MCP logging notifications without retained history.
Filesystem watches require legacy MCP because [MCP 2026-07-28 limits logging notifications to the current request](https://modelcontextprotocol.io/specification/2026-07-28/server/utilities/logging#requesting-log-messages).
Intake follows stdout backpressure.
Closing the MCP transport cancels pending writes and releases owned sockets.

## Curated adapters and models

Prefer curated adapters for active-turn guards and queue handling.
They accept reviewed source kinds and goal statuses.
For a new enum value or native parameter, inspect the per-method tool and its authorization requirements first.

Inspect the parameters for `model/list` with `codex_methods` or host tool search, then use `codex_model_list` for the running daemon's model catalog.
For CLI diagnostics, `codex debug models` returns the raw catalog and `--bundled` skips refresh.
Use `codex app-server generate-json-schema` or `codex app-server generate-ts` to inspect protocol schemas.

## Thread status monitor

Start a watch explicitly with the [Claude Code Monitor tool](https://code.claude.com/docs/en/tools-reference#monitor-tool).
Installing the plugin or loading the skill starts no watch.
Follow [Monitor setup](skills/thread-control/references/monitor.md) to select authorized threads, filter events, set a deadline, and stop or re-arm the watch.

To watch one authorized thread for up to five minutes from the repository root, replace `AUTHORIZED_THREAD_ID` in this command.

```sh
NODE_USE_SYSTEM_CA=1 /bin/sh ./skills/thread-control/scripts/run-installed.sh . codex-thread-monitor --thread AUTHORIZED_THREAD_ID --timeout-seconds 300
```

The monitor writes one JSON event per line without resuming threads, starting turns, or acquiring a writer.
An idle event alone cannot prove a successful turn.
Check the [terminal event](skills/thread-control/references/monitor.md#interpret-terminal-events) against the thread tail and any delivery receipt.
If the connection closes, [identify the error source](skills/thread-control/references/monitor.md#distinguish-error-sources) before restarting.

## Thread-control skill

Use the [packaged workflow](skills/thread-control/SKILL.md) to confirm ownership, steer an active turn, verify delivery, or retire a thread.
Only load the monitor or retirement procedure when you need it.
The skill follows the [Agent Skills specification](https://agentskills.io/specification).

## Development

Use the Node.js and pnpm versions in [package.json](package.json).
Install locked dependencies and run the checks from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm check
claude plugin validate .
claude plugin validate plugin.json
```

Installation runs `prepare`.
After changing runtime sources, use `pnpm build` to regenerate the JavaScript entry points and internal imports in `dist/`.
The [runtime build](release/build-runtime.ts) uses Node.js type stripping without a separate compiler.

Run `node --test tests/server.test.ts` for targeted runtime verification.
The suite packs the npm executables and exercises them with a disposable socket and isolated npm cache.
The [public workflow](.github/workflows/check.yml) runs the aggregate checks on Linux and the runtime suite on macOS.
Local checks remain required if hosted checks are unavailable.

See the [contributor instructions](AGENTS.md#validation) for check selection, the [staged hook](.husky/check-staged.ts) for affected paths, and [Contributing](CONTRIBUTING.md#verification) for verification evidence.
See [Security](SECURITY.md) for private reporting and [Third-party notices](THIRD_PARTY_NOTICES.md) for attribution.

## Version updates

The repository's marketplaces follow `main`.
Use the sequence for your installed host.
For maintainer version checks, see [Update plugin versions](CONTRIBUTING.md#update-plugin-versions).

### Claude Code

```sh
claude plugin marketplace update codex-app-server
claude plugin uninstall codex-app-server@codex-app-server
claude plugin install codex-app-server@codex-app-server
```

### Codex

```sh
codex plugin marketplace upgrade codex-app-server
```

[Verify the installation](#verify-the-installation) after reloading plugins or starting a new session.
