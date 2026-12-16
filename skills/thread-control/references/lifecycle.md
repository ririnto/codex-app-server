# Native thread retirement

Retire only an authorized thread whose work has ended and whose writer has released it.
Keep the current thread and any unfinished work.

## Check ownership and scope

1. Read the latest request and outcome, then resolve pending queue receipts.
2. Inspect the installed `codex archive --help` and `codex delete --help` for the operations you need.
3. Identify all affected threads, including descendants the backend may change.
4. Check each thread's writer, queued work, and authority for the proposed action.
5. Identify worktree consumers and preserve unique changes, transcripts, and recovery state.

If the affected set, ownership, preservation, or native effects remain uncertain, keep the thread and report the gap.

## Archive before deletion

Use the native CLI with the same daemon and transport you inspected.
The plugin refuses archive, unarchive, and delete through MCP.
For a custom socket, use `--remote unix://SOCKET_PATH` with the path from `CODEX_APP_SERVER_SOCKET`.
Keep private IDs and socket paths out of tracked files and reports.

```sh
codex archive --remote unix:// AUTHORIZED_THREAD_ID
```

If a writer blocks the archive, preserve the refusal and wait for that host to release the thread.
Inspect the current `thread/list` schema with `codex_methods`, then use the native tool to list archived threads.
Check the metadata and archived inventory for the exact parent and each affected descendant.
A parent receipt alone cannot establish descendant outcomes or filesystem cleanup.
For an authorized restore, check `codex unarchive --help`, use the same transport, and verify the restored identity in the active inventory.

## Delete authorized threads

Proceed only after verifying the archive and obtaining explicit human authority for permanent deletion of every affected identity.
Confirm that nobody needs the transcripts or recovery state.
Preserve any action-time confirmation the installed CLI requires.

```sh
codex delete --remote unix:// AUTHORIZED_THREAD_ID
```

Verify that every affected identity is absent from fresh active and archived inventories.
Verify that protected threads and preserved associations remain accessible.
A transport, permission, or database error leaves the result unverified.
Report any effects you could not confirm.

## Retire associated resources

Thread retirement grants no authority to delete a Project, Session, attachment, or physical worktree.
Check ownership and the native lifecycle contract for each resource separately.

Before removing a completed task's worktree, verify that retained Git history contains all required source.
Check dirty, untracked, and required ignored files and identify active process consumers.
Stop only task-owned watchers and descendants.
Verify that their processes have ended and their sockets have closed.
