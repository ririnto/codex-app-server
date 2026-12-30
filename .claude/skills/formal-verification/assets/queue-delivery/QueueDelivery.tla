------------------------------ MODULE QueueDelivery ------------------------------
EXTENDS Naturals, FiniteSets

CONSTANT Messages
VARIABLES states, attempts, nativeStatus, observed, writer, closed, invalidStart
vars == <<states, attempts, nativeStatus, observed, writer, closed, invalidStart>>

Init == /\ states = [m \in Messages |-> "queued"]
        /\ attempts = [m \in Messages |-> 0]
        /\ nativeStatus = "active"
        /\ observed = "unknown"
        /\ writer = "none"
        /\ closed = FALSE
        /\ invalidStart = FALSE

NativeChange(status) ==
    /\ nativeStatus' = status
    /\ UNCHANGED <<states, attempts, observed, writer, closed, invalidStart>>

Acquire ==
    /\ ~closed
    /\ writer = "none"
    /\ writer' = "reading"
    /\ observed' = "unknown"
    /\ UNCHANGED <<states, attempts, nativeStatus, closed, invalidStart>>

Read ==
    /\ writer = "reading"
    /\ observed' = nativeStatus
    /\ writer' = "ready"
    /\ UNCHANGED <<states, attempts, nativeStatus, closed, invalidStart>>

Release ==
    /\ writer = "ready"
    /\ writer' = "none"
    /\ UNCHANGED <<states, attempts, nativeStatus, observed, closed, invalidStart>>

Start(m) ==
    /\ ~closed
    /\ writer = "ready"
    /\ observed = "idle"
    /\ states[m] = "queued"
    /\ \A earlier \in Messages : earlier < m => states[earlier] # "queued"
    /\ states' = [states EXCEPT ![m] = "delivering"]
    /\ attempts' = [attempts EXCEPT ![m] = @ + 1]
    /\ writer' = "delivering"
    /\ invalidStart' = (invalidStart \/ observed # "idle")
    /\ UNCHANGED <<nativeStatus, observed, closed>>

Acknowledge(m) ==
    /\ writer = "delivering"
    /\ states[m] = "delivering"
    /\ states' = [states EXCEPT ![m] = "started"]
    /\ writer' = "none"
    /\ UNCHANGED <<attempts, nativeStatus, observed, closed, invalidStart>>

Stop ==
    /\ ~closed
    /\ closed' = TRUE
    /\ states' = [m \in Messages |-> IF states[m] = "queued" THEN "refused" ELSE states[m]]
    /\ UNCHANGED <<attempts, nativeStatus, observed, writer, invalidStart>>

Reject(m) ==
    /\ writer = "delivering"
    /\ states[m] = "delivering"
    /\ closed' = TRUE
    /\ states' = [i \in Messages |-> IF i = m \/ states[i] = "queued" THEN "refused" ELSE states[i]]
    /\ writer' = "none"
    /\ UNCHANGED <<attempts, nativeStatus, observed, invalidStart>>

Cancel(m) ==
    /\ states[m] = "queued"
    /\ states' = [states EXCEPT ![m] = "refused"]
    /\ UNCHANGED <<attempts, nativeStatus, observed, writer, closed, invalidStart>>

Next ==
    \/ \E status \in {"idle", "active", "unknown"} : NativeChange(status)
    \/ Acquire
    \/ Read
    \/ Release
    \/ Stop
    \/ \E m \in Messages : Start(m) \/ Acknowledge(m) \/ Reject(m) \/ Cancel(m)

Spec == Init /\ [][Next]_vars
NoUnobservedStart == ~invalidStart
AtMostOneAttempt == \A m \in Messages : attempts[m] <= 1
ClosedHasNoPending == closed => \A m \in Messages : states[m] # "queued"
OneDelivery == Cardinality({m \in Messages : states[m] = "delivering"}) <= 1
==============================================================================
