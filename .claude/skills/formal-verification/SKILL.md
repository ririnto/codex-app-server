---
name: formal-verification
description: Check queued turn delivery and idle evidence when changing thread ownership, receipt transitions, cancellation, or native status parsing.
disable-model-invocation: true
---

# Formal verification

Run `pnpm formal` after installing frozen dependencies.
It checks the TLA+ model, Lean kernel, and actual disposable native socket replays independently.
A missing solver or sandbox failure is not a passed check.

## Coverage

Last confirmed source correspondence: `88ec05ec707990927c796238e1f92a6f5d24591d`.

| Property | Formal check | Production source | Runtime evidence |
| --- | --- | --- | --- |
| An acknowledged queued message starts only with observed idle evidence and is attempted at most once. | [QueueDelivery.tla](assets/queue-delivery/QueueDelivery.tla) | `lib/queue.ts`: `deliver`, `prepareDelivery`, `isThreadIdle` | `tests/server.test.ts`: generated queue batches, unknown status, replacement turn |
| Cancellation or unconfirmed delivery cannot start another queued message from the closed queue. | `ClosedHasNoPending`, `AtMostOneAttempt` | `lib/queue.ts`: `stop`, `deliver`, `enqueueMessage` | Writer refusal with a second queued message, lost delivery receipt |
| Non-idle thread status or an in-progress last turn defeats idle evidence, and absent thread status requires positive turn history evidence. | [IdleEvidence.lean](assets/idle-evidence/IdleEvidence.lean) | `lib/queue.ts`: `isThreadIdle` | Unknown and active string/object status through actual socket-backed MCP calls |

The model begins with two acknowledged queued messages.
`Acquire` abstracts the process-local writer lock and `Read` records the latest `thread/read` observation.
`Start` combines the synchronous owner and idle guards with publication of the delivering receipt immediately before the native request.
`Acknowledge` and `Reject` model success or a native or transport failure.
`Stop` refuses pending records without assuming an in-flight delivery was not sent.
`Cancel` represents a cancelled queued record removed before acknowledgment.
External native status changes may occur independently of a read.
The model therefore checks observed idle evidence, not an atomic native compare-and-start across processes.
It does not prove eventual delivery, queue capacity, native daemon authorization, or the JavaScript runtime.

The Lean theorem covers arbitrary finite histories of optional last-turn status.
Thread statuses other than idle and turn statuses outside the explicit terminal set are collapsed into the respective other constructors.
Missing histories and missing status are kept distinct.
The model does not prove JSON parsing, transport ordering, or native state consistency.
Tests drive the actual MCP process and a disposable socket rather than a configured daemon.

## Negative controls and maintenance

In disposable copies, drop the idle guard from TLA+ `Start`, or retain queued records in `Reject`.
Reset an acknowledged record to queued while open, or allow a second start while the writer is delivering.
The corresponding four invariants must fail.
Remove the active-last-turn guard from Lean and require the blocked proof to fail.
In actual runtime copies, remove the corresponding in-progress check or omit `stop` after a rejected start.
The contradictory idle-status test or writer-refusal batch test must fail.
Restore the sources and confirm the same checks pass.
Use Pstack `/statechart` to inspect shortest invariant counterexamples and the successful state graph.
If a counterexample reproduces against production, report the defect rather than weakening the property.

Read covered source changes from the recorded commit, including moved functions and their callers.
Update the model, proof, and replay together when semantics change.
Advance correspondence only after both solvers, actual runtime replay, and negative controls pass.
Use Pstack `/maintain-formal-verification-skill` to reconcile drift.
