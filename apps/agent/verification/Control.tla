---- MODULE Control ----
EXTENDS Naturals

\* One event within its deduplication window. A new lease can take over at
\* any boundary. The first task belongs to speaker 1 on branch 1. A later
\* task can reuse the same owner and session with a new source and turn.
CONSTANT Fault
VARIABLES parallel, reviewed, lease, admissions, phase, task, revision, correction, actor, branch, bad
vars == <<parallel, reviewed, lease, admissions, phase, task, revision, correction, actor, branch, bad>>

Init ==
  /\ lease = 1 /\ admissions = 0 /\ phase = "idle"
  /\ task = 1 /\ revision = 0
  /\ correction = "none" /\ actor = 0 /\ branch = 0
  /\ parallel = FALSE
  /\ reviewed = 0 /\ bad = FALSE

Restart ==
  /\ lease = 1
  /\ lease' = 2
  /\ UNCHANGED <<parallel, reviewed, admissions, phase, task, revision, correction, actor, branch, bad>>

\* Reads and writes in ledger.admit are one atomic operation. A receipt
\* covers the source after it leaves the pending hash.
Admit(writer) ==
  /\ (writer = lease \/ Fault = "lease")
  /\ (admissions = 0 \/ (admissions = 1 /\ Fault = "duplicate"))
  /\ admissions' = admissions + 1
  /\ phase' = "received"
  /\ bad' = (bad \/ writer # lease)
  /\ UNCHANGED <<parallel, reviewed, lease, task, revision, correction, actor, branch>>

Terminal == {"delivered", "retired", "uncertain"}

\* The gateway retires a live turn without rendering its text when
\* its owner or destination loses access before the next poll.
LoseDestination ==
  /\ phase = "running"
  /\ phase' = "retired"
  /\ UNCHANGED <<parallel, reviewed, lease, admissions, task, revision, correction, actor, branch, bad>>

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
  /\ reviewed' = IF phase' = "running" THEN 1 ELSE reviewed
  /\ UNCHANGED <<parallel, lease, admissions, task, revision, correction, actor, branch, bad>>

\* Actor 1 owns the task. Actor 2 is a peer. Actor 3 is an organizer.
\* Only the requester can change the objective.
Pin ==
  /\ phase = "running" /\ task = 1 /\ revision = 0
  /\ correction = "none"
  /\ actor' \in {1, 2, 3} /\ branch' \in {1, 2}
  /\ correction' \in {"pinned", "stop"}
  /\ UNCHANGED <<parallel, reviewed, lease, admissions, phase, task, revision, bad>>

ReplaceTask ==
  /\ phase = "running" /\ task = 1
  /\ task' = 2 /\ revision' = 0
  /\ UNCHANGED <<parallel, reviewed, lease, admissions, phase, correction, actor, branch, bad>>

CompetingAmendment ==
  /\ phase = "running" /\ revision = 0
  /\ revision' = 1
  /\ UNCHANGED <<parallel, reviewed, lease, admissions, phase, task, correction, actor, branch, bad>>

\* An accepted stop is a request. Only the terminal outcome confirms it.
Stop(receipt) ==
  /\ phase = "running" /\ correction = "stop"
  /\ (actor \in {1, 3} \/ Fault = "stop-actor")
  /\ (branch = 1 \/ Fault = "stop-branch")
  /\ (task = 1 \/ Fault = "stop-turn")
  /\ (receipt \/ Fault = "stop-receipt")
  /\ correction' = "requested"
  /\ bad' = (bad \/ actor = 2 \/ branch # 1 \/ task # 1 \/ ~receipt)
  /\ UNCHANGED <<parallel, reviewed, lease, admissions, phase, task, revision, actor, branch>>

Cancelled ==
  /\ phase = "running" /\ correction = "requested" /\ task = 1
  /\ phase' = "paint" /\ correction' = "cancelled"
  /\ UNCHANGED bad
  /\ UNCHANGED <<parallel, reviewed, lease, admissions, task, revision, actor, branch>>

Record ==
  /\ phase = "running" /\ correction = "pinned"
  /\ (actor = 1 \/ Fault = "actor")
  /\ (branch = 1 \/ Fault = "branch")
  /\ (task = 1 \/ Fault = "task")
  /\ (revision = 0 \/ Fault = "revision")
  /\ correction' = "recorded" /\ revision' = 1
  /\ bad' = (bad \/ actor # 1 \/ branch # 1 \/ task # 1 \/ revision # 0)
  /\ UNCHANGED <<parallel, reviewed, lease, admissions, phase, task, actor, branch>>

\* An accepted change can miss the last step. Only a later execution
\* step on the pinned turn can establish application of this change.
Apply ==
  /\ phase = "running" /\ correction = "recorded"
  /\ (task = 1 \/ Fault = "turn")
  /\ correction' = "applied"
  /\ bad' = (bad \/ task # 1)
  /\ UNCHANGED <<parallel, reviewed, lease, admissions, phase, task, revision, actor, branch>>

Project(reader) ==
  /\ phase = "running" /\ correction \in {"recorded","applied"}
  /\ (reader = 1 \/ Fault = "reader") /\ (task = 1 \/ Fault = "projection")
  /\ correction' = "projected" /\ bad' = (bad \/ reader # 1 \/ task # 1)
  /\ UNCHANGED <<parallel, reviewed, lease, admissions, phase, task, revision, actor, branch>>

\* The opener and three distinct result batches exercise both model choices across a handoff.
\* A decision consumes the batch even if the model selects silence.
Report(id, confirmed, waiting, selected) ==
  /\ (phase = "running" \/ (phase = "paint" /\ Fault = "late-report"))
  /\ correction # "requested"
  /\ (id = reviewed + 1 \/ (id = reviewed /\ Fault = "duplicate-report"))
  /\ (confirmed \/ Fault = "unconfirmed-report")
  /\ (~waiting \/ Fault = "blocked-report")
  /\ (selected \/ Fault = "ignored-silence")
  /\ reviewed' = id
  /\ bad' = (bad \/ phase # "running" \/ id <= reviewed \/ ~confirmed \/ waiting \/ ~selected)
  /\ UNCHANGED <<parallel, lease, admissions, phase, task, revision, correction, actor, branch>>

Skip ==
  /\ phase = "running" /\ correction # "requested" /\ reviewed < 4
  /\ reviewed' = reviewed + 1
  /\ UNCHANGED <<parallel, lease, admissions, phase, task, revision, correction, actor, branch, bad>>

\* A second request must leave the first session available for a targeted stop.
Isolate(separate) ==
  /\ phase = "running" /\ task = 1 /\ ~parallel
  /\ (separate \/ Fault = "session-collision")
  /\ parallel' = TRUE
  /\ bad' = (bad \/ ~separate)
  /\ UNCHANGED <<reviewed, lease, admissions, phase, task, revision, correction, actor, branch>>

Next ==
  \/ Isolate(TRUE) \/ Isolate(FALSE)
  \/ Restart \/ Admit(1) \/ Admit(2) \/ Advance \/ LoseDestination
  \/ Pin \/ ReplaceTask \/ CompetingAmendment \/ Record \/ Apply
  \/ Stop(TRUE) \/ Stop(FALSE) \/ Cancelled
  \/ \E id \in 2..4 :
       \/ Report(id, TRUE, FALSE, TRUE) \/ Report(id, FALSE, FALSE, TRUE)
       \/ Report(id, TRUE, TRUE, TRUE) \/ Report(id, TRUE, FALSE, FALSE)
  \/ Skip
  \/ Project(1) \/ Project(2) \/ UNCHANGED vars

\* After the one handoff a worker keeps its lease. A continuously
\* available worker eventually observes an Eve or Discord outcome.
Unfair == Init /\ [][Next]_vars
Spec == Unfair /\ WF_vars(Advance)
Safe == ~bad /\ admissions <= 1
Progress == (admissions = 1) ~> (phase \in Terminal)
====
