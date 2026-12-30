---- MODULE Disclosure ----
EXTENDS Naturals
CONSTANT Fault

\* A legacy project lookup or a team lookup from another conversation. The source's capture scope stays fixed, even if
\* the project owner enables parent-wide knowledge after the fact.
VARIABLES phase, scope, linked, verified, revision, member, shared, first, second
inputs == <<scope, linked>>
checks == <<verified, revision, member, shared, first, second>>
vars == <<phase, inputs, checks>>

Init ==
  /\ phase = "requested"
  /\ scope \in {"parent", "organization", "thread", "personal", "history"}
  /\ linked \in BOOLEAN
  /\ verified \in BOOLEAN
  /\ revision = 0
  /\ member = TRUE /\ shared = TRUE /\ first = TRUE /\ second = TRUE

\* Check the access decision separately from the implementation guards.
\* The two sources must both still be available to the current audience.
Permitted ==
  /\ scope \in {"parent","organization","history"} /\ linked
  /\ verified /\ member /\ shared /\ first /\ second

Allow ==
  /\ (scope # "thread" \/ Fault = "thread")
  /\ (scope # "personal" \/ Fault = "personal")
  \* History needs a matching MCP citation receipt. Raw archive output cannot prove this link.
  /\ (linked \/ Fault = "parent" \/ (scope = "history" /\ Fault = "unbound"))
  /\ (verified \/ Fault = "review")
  /\ (member \/ Fault = "member")
  /\ (shared \/ Fault = "policy")
  /\ (first \/ Fault = "first")
  /\ (second \/ Fault = "second")

\* Reads record the selected revision. Model revision numbers are
\* relative to the value returned by this initial lookup.
Read ==
  /\ phase = "requested"
  /\ phase' = IF Allow THEN "queued" ELSE "rejected"
  /\ UNCHANGED <<inputs, checks>>

Pending == phase = "queued" /\ UNCHANGED <<phase, inputs>>

Narrow ==
  /\ Pending
  /\ shared /\ shared' = FALSE
  /\ UNCHANGED <<verified, revision, member, first, second>>

LoseRole ==
  /\ Pending
  /\ member /\ member' = FALSE
  /\ UNCHANGED <<verified, revision, shared, first, second>>

LoseFirst ==
  /\ Pending
  /\ first /\ first' = FALSE
  /\ UNCHANGED <<verified, revision, member, shared, second>>

LoseSecond ==
  /\ Pending
  /\ second /\ second' = FALSE
  /\ UNCHANGED <<verified, revision, member, shared, first>>

\* A successful resolution verifies a newer revision. The writer may
\* still hold an old response that no longer matches the record.
Dispute ==
  /\ Pending
  /\ verified /\ revision = 0
  /\ verified' = FALSE /\ revision' = 1
  /\ UNCHANGED <<member, shared, first, second>>

Resolve ==
  /\ Pending
  /\ ~verified /\ revision = 1
  /\ verified' = TRUE /\ revision' = 2
  /\ UNCHANGED <<member, shared, first, second>>

Change == Narrow \/ LoseRole \/ LoseFirst \/ LoseSecond \/ Dispute \/ Resolve

Send ==
  /\ phase = "queued"
  /\ phase' = IF Allow /\ (revision = 0 \/ Fault = "revision")
              THEN "delivered" ELSE "withheld"
  /\ UNCHANGED <<inputs, checks>>

\* A fresh model request may proceed only without the invalidated citation.
Rebuild ==
  /\ phase = "queued" /\ scope = "history" /\ ~first
  /\ phase' = "recovered"
  /\ linked' = (Fault = "stale-history")
  /\ UNCHANGED <<scope, checks>>

Elapse ==
  /\ phase = "queued" /\ scope = "history"
  /\ phase' = IF Fault = "forget-dialogue" THEN "forgotten" ELSE "continued"
  /\ linked' = (Fault = "carry-history")
  /\ UNCHANGED <<scope, checks>>

Terminal == phase \in {"delivered", "rejected", "withheld", "recovered", "continued", "forgotten"}
Advance == Read \/ Send \/ Rebuild \/ Elapse
Next == Advance \/ Change \/ (Terminal /\ UNCHANGED vars)
Unfair == Init /\ [][Next]_vars
Spec == Unfair /\ WF_vars(Advance)

\* A queued response may go stale. We check successful retrieval at
\* revision zero and recheck the exact revision for every delivery.
Safe ==
  /\ (phase = "queued" => scope \in {"parent","organization","history"} /\ linked /\ (verified \/ revision # 0))
  /\ (phase \in {"recovered","continued"} => ~linked)
  /\ phase # "forgotten"
  /\ (phase = "delivered" => Permitted /\ revision = 0)
Progress == <>Terminal
====
