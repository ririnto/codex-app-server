# Monitor setup

Use the [Claude Code Monitor tool](https://code.claude.com/docs/en/tools-reference#monitor-tool) for an explicit, read-only watch.
The plugin starts no automatic watches.
Do not delegate monitoring duties.

## Start a watch

1. Confirm which threads the assignment covers and when monitoring must stop.
2. Load the [Monitor input](../assets/monitor.json) and select the authorized threads and statuses.
3. Resolve `CLAUDE_PLUGIN_ROOT` to the installed plugin directory, two levels above this skill directory.
4. Replace both occurrences of `${CLAUDE_PLUGIN_ROOT}` in the input with that root, preserving shell and JSON quoting.
5. Set the host and executable deadlines, then submit the input to Monitor.

Claude Code does not expand variables in an arbitrary JSON asset.
If the host supplies no root variable, derive the path from the installed skill.
Keep the packaged launcher in the input.
It prefers `codex-thread-monitor` on `PATH` and falls back to the local npm package.
Do not replace it with a custom watcher.

When explicitly authorized to watch all loaded threads and later broadcasts, the Orchestrator uses this command to watch for idle states and failures.

```sh
NODE_USE_SYSTEM_CA=1 /bin/sh "${CLAUDE_PLUGIN_ROOT}/skills/thread-control/scripts/run-installed.sh" "${CLAUDE_PLUGIN_ROOT}" codex-thread-monitor --thread '*' --status idle --status failed --status systemError --timeout-seconds 1800
```

For a custom endpoint, set `CODEX_APP_SERVER_SOCKET` in the watch command's environment to the exact Unix socket path used by the MCP server.
The watch starts no daemon, resumes no threads, takes no writer lease, and refuses server-initiated requests.

## Select watched threads

For a limited assignment, replace `--thread '*'` with one `--thread AUTHORIZED_THREAD_ID` per authorized thread.
Explicit arguments override the comma-separated `CODEX_APP_SERVER_MONITOR_THREADS` in the watch environment.
Without selected threads, the executable exits successfully without connecting.

Keep the wildcard in `--thread '*'` quoted to prevent shell expansion.
The monitor reads every page of loaded threads for its baseline and receives later broadcasts.
Stored threads outside daemon memory are absent from that baseline.
Seeing a thread grants no authority to steer or delete it.

## Select status events

Repeat `--status` to override the comma-separated `CODEX_APP_SERVER_MONITOR_STATUSES`.
Without either selection the monitor includes `active`, `idle`, `failed`, and `systemError`.
Keep `failed` and `systemError` when waiting for completion so silence cannot hide a failure.

Each of these options changes a separate filter.

| To observe | Add |
| --- | --- |
| Threads whose names are missing, empty, or whitespace only, including child failures | `--include-unnamed` |
| Startup status snapshots and events with `previous: null`, including new wildcard threads | `--include-initial` |
| Active or idle events after `notLoaded`, including terminal idle events | `--include-previous-not-loaded` |
| A thread leaving daemon memory | `--status notLoaded` alongside the other selected statuses |

A fresh failed turn or thread `systemError` can follow `notLoaded` without an observed active state.
These failures bypass only the previous-`notLoaded` filter.
Name, current status, and unknown previous state still apply.
Neither previous-state option selects the current `notLoaded` state.

The monitor records filtered states and terminal identities.
A subsequent active-to-idle transition remains observable, but a rename cannot replay suppressed events.
Only `--include-initial` exposes startup status snapshots.
No option replays historical turn results.

## Set the deadline and re-arm watches

The [host deadline](https://code.claude.com/docs/en/tools-reference#monitor-tool) defaults to five minutes and allows up to 30 minutes.
In a single-prompt non-interactive run, the maximum is ten minutes.
For a shorter watch, adjust both Monitor's `timeout_ms` and the command's `--timeout-seconds` in the input.
Use milliseconds for the host and seconds for the executable.
The executable accepts positive deadlines up to 1800 seconds.

After the deadline, verify that the assignment and lease remain active and the old watch has stopped.
Re-arm one owned watch with the same authorized selection.
Avoid overlapping watches and automatic restart loops.

## Stop owned watches

Stop the owned watch through the host's task cancellation tool when the assignment ends, the lease expires, the targets retire, or monitoring is cancelled.
SIGINT, SIGTERM, and the executable deadline end the watch successfully, including during initialization.
Cancellation closes the event and inspection sockets and releases pending stdout writes.
The monitor never reconnects or polls.
After socket loss, inspect the failure and re-arm only once the authorized connection is available.

## Interpret status events

Each stdout line contains one JSON event.
A `threadStatus` event reports `threadId`, `threadName`, `status`, and `previous`.
The monitor reads the current name at emission, including renames.
With `--include-unnamed`, a missing name appears as null and empty or whitespace-only names stay as strings.

An `active` thread has work in progress.
An `idle` thread has stopped being active.
Use the event to trigger a fresh tail and receipt check before claiming delivery or completion.
An idle or loading transition alone cannot establish success.

Startup reads establish silent baselines for status and terminal identity.
Initial status reads exclude turn history.
The monitor buffers notifications received during initialization and tracks their arrival per thread.
Only startup observations can override a matching silent terminal baseline.
Confirmed historical results and repeated observations of the same state or terminal turn stay quiet.
A separate read-only inspection socket lets reads complete when stdout backpressure pauses event intake.

## Interpret terminal events

| Event | Meaning |
| --- | --- |
| `turnCompleted` | A completed or interrupted turn reports `status: "idle"`, the exact `turnId`, and native `turnStatus`. |
| `turnError` | A failed turn reports `status: "failed"`, the thread and turn IDs, and the native error when available. |

The monitor checks the latest turn on idle transitions and listens for terminal notifications and errors.
Consecutive failures with different turn IDs can appear without a status change.
Errors marked `willRetry` are transient.
For errors such as `model_not_found`, preserve the native details and inspect the affected thread.
Report the failure before changing the model or retrying under the assignment.

`finalMessage` contains only the corresponding turn's last agent message marked `final_answer`.
A missing answer or unknown phase yields null.
The monitor reads all item pages for that turn, falling back to matching full-history reads if necessary.
It neither truncates nor caches final messages.
Suppressed unnamed events skip this read.
If the read fails, the event keeps any native failure and reports `enrichmentError` with unavailable values set to null.

### Handle incomplete history

If a thread rejects `thread/turns/list` as unsupported, only that thread switches to `thread/read` with turn history.
Each subsequent idle transition reads its full history, so inspection costs grow with thread length.
If both methods fail as unsupported, terminal notifications can still report failures.

An empty or unmaterialized rollout defers inspection until the thread's next status change.
The monitor tracks up to 128 deferred threads.
It drops the oldest entry silently at capacity and inspects that thread at its next idle transition.
Leaving daemon memory clears the deferral immediately.

## Distinguish error sources

Transport, inspection, and capability diagnostics remain visible regardless of name and status filters.
Server-initiated requests never become status or completion events.

| Event with `systemError` | What to do |
| --- | --- |
| `threadStatus` | Inspect the affected thread's native state. |
| `inspection` | Check the failed read while other watches continue. |
| `capability` | Check turn-read support after this once-per-run diagnostic with a null thread ID. |
| `transport` | Check configuration, initialization, or socket loss after the monitor exits with code 1 and a null thread ID. |

An initial loaded-list failure has a null thread ID and leaves wildcard broadcasts running.
A repeated pagination cursor raises an inspection error without discarding threads already found.

When a name read fails, the default `inspection` event identifies the `sourceEvent` and retains `turnId` and `nativeError` when available.
With `--include-unnamed`, the monitor preserves the original event with a null `threadName` and an `enrichmentError`.
