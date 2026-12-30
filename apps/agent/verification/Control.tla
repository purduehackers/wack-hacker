---- MODULE Control ----
EXTENDS Naturals

\* One event within its deduplication window. A new lease can take over at
\* any boundary. The first task belongs to speaker 1 on branch 1. A later
\* task can reuse the same owner and session with a new source and turn.
CONSTANT Fault
VARIABLES reports, lease, admissions, phase, task, revision, correction, actor, branch, bad
vars == <<reports, lease, admissions, phase, task, revision, correction, actor, branch, bad>>

Init ==
  /\ lease = 1 /\ admissions = 0 /\ phase = "idle"
  /\ task = 1 /\ revision = 0
  /\ correction = "none" /\ actor = 0 /\ branch = 0
  /\ reports = 0 /\ bad = FALSE

Restart ==
  /\ lease = 1
  /\ lease' = 2
  /\ UNCHANGED <<reports, admissions, phase, task, revision, correction, actor, branch, bad>>

\* Reads and writes in ledger.admit are one atomic operation. A receipt
\* covers the source after it leaves the pending hash.
Admit(writer) ==
  /\ (writer = lease \/ Fault = "lease")
  /\ (admissions = 0 \/ (admissions = 1 /\ Fault = "duplicate"))
  /\ admissions' = admissions + 1
  /\ phase' = "received"
  /\ bad' = (bad \/ writer # lease)
  /\ UNCHANGED <<reports, lease, task, revision, correction, actor, branch>>

Terminal == {"delivered", "retired", "uncertain"}

\* The gateway retires a live turn without rendering its text when
\* its owner or destination loses access before the next poll.
LoseDestination ==
  /\ phase = "running"
  /\ phase' = "retired"
  /\ UNCHANGED <<reports, lease, admissions, task, revision, correction, actor, branch, bad>>

\* Paint checks how terminal receipts arise. Waiting in running, retries
\* with the same source and polls without progress are stuttering steps.
Advance ==
  /\ \/ /\ phase = "received"
        /\ phase' \in {"ready", "paint", "retired"}
     \/ /\ phase = "ready"
        /\ phase' \in {"running", "paint", "retired"}
     \/ /\ phase = "running"
        /\ phase' = "paint"
     \/ /\ phase = "paint"
        /\ phase' \in Terminal
  /\ reports' = IF phase' = "ready" THEN 1 ELSE reports
  /\ UNCHANGED <<lease, admissions, task, revision, correction, actor, branch, bad>>

\* This single control pins task 1 at revision 0. A contribution from
\* another speaker or branch must never become a command for this task.
Pin ==
  /\ phase = "running" /\ task = 1 /\ revision = 0
  /\ correction = "none"
  /\ actor' \in {1, 2} /\ branch' \in {1, 2}
  /\ correction' \in {"pinned", "stop"}
  /\ UNCHANGED <<reports, lease, admissions, phase, task, revision, bad>>

ReplaceTask ==
  /\ phase = "running" /\ task = 1
  /\ task' = 2 /\ revision' = 0
  /\ UNCHANGED <<reports, lease, admissions, phase, correction, actor, branch, bad>>

CompetingAmendment ==
  /\ phase = "running" /\ revision = 0
  /\ revision' = 1
  /\ UNCHANGED <<reports, lease, admissions, phase, task, correction, actor, branch, bad>>

\* Stop is also pinned. A revision change within this same turn does
\* not prevent the requester from cancelling it. Effect checks the race
\* between the cancellation and dispatch of an authorized operation.
Stop ==
  /\ phase = "running" /\ correction = "stop"
  /\ (actor = 1 \/ Fault = "stop-actor")
  /\ branch = 1
  /\ (task = 1 \/ Fault = "stop-turn")
  /\ phase' = "paint" /\ correction' = "cancelled"
  /\ bad' = (bad \/ actor # 1 \/ branch # 1 \/ task # 1)
  /\ UNCHANGED <<reports, lease, admissions, task, revision, actor, branch>>

Record ==
  /\ phase = "running" /\ correction = "pinned"
  /\ (actor = 1 \/ Fault = "actor")
  /\ (branch = 1 \/ Fault = "branch")
  /\ (task = 1 \/ Fault = "task")
  /\ (revision = 0 \/ Fault = "revision")
  /\ correction' = "recorded" /\ revision' = 1
  /\ bad' = (bad \/ actor # 1 \/ branch # 1 \/ task # 1 \/ revision # 0)
  /\ UNCHANGED <<reports, lease, admissions, phase, task, actor, branch>>

\* An accepted change can miss the last step. Only a later execution
\* step on the pinned turn can establish application of this change.
Apply ==
  /\ phase = "running" /\ correction = "recorded"
  /\ (task = 1 \/ Fault = "turn")
  /\ correction' = "applied"
  /\ bad' = (bad \/ task # 1)
  /\ UNCHANGED <<reports, lease, admissions, phase, task, revision, actor, branch>>

Project(reader) ==
  /\ phase = "running" /\ correction \in {"recorded","applied"}
  /\ (reader = 1 \/ Fault = "reader") /\ (task = 1 \/ Fault = "projection")
  /\ correction' = "projected" /\ bad' = (bad \/ reader # 1 \/ task # 1)
  /\ UNCHANGED <<reports, lease, admissions, phase, task, revision, actor, branch>>

\* Reservation, not proof of delivery. Bound the trace to the work opener
\* and one distinct lookup result. Another poll cannot repeat that result.
Report(confirmed, waiting) ==
  /\ (phase = "running" \/ (phase = "paint" /\ Fault = "late-report"))
  /\ (reports = 1 \/ (reports = 2 /\ Fault = "duplicate-report"))
  /\ (confirmed \/ Fault = "unconfirmed-report")
  /\ (~waiting \/ Fault = "blocked-report")
  /\ reports' = 2
  /\ bad' = (bad \/ phase # "running" \/ reports # 1 \/ ~confirmed \/ waiting)
  /\ UNCHANGED <<lease, admissions, phase, task, revision, correction, actor, branch>>

Next ==
  \/ Restart \/ Admit(1) \/ Admit(2) \/ Advance \/ LoseDestination
  \/ Pin \/ ReplaceTask \/ CompetingAmendment \/ Record \/ Apply \/ Stop
  \/ Report(TRUE, FALSE) \/ Report(FALSE, FALSE) \/ Report(TRUE, TRUE)
  \/ Project(1) \/ Project(2) \/ UNCHANGED vars

\* After the one handoff a worker keeps its lease. A continuously
\* available worker eventually observes an Eve or Discord outcome.
Unfair == Init /\ [][Next]_vars
Spec == Unfair /\ WF_vars(Advance)
Safe == ~bad /\ admissions <= 1
Progress == (admissions = 1) ~> (phase \in Terminal)
====
