---- MODULE Effect ----
EXTENDS Naturals
CONSTANT Fault

\* One privileged write. The owner's identity and approval policy are fixed.
\* Revision 0 is the card's original session, turn, interaction, call, provider,
\* arguments and destination. A change to any of them advances the revision.
VARIABLES phase, policy, grants, revision, expired, approver, sends
vars == <<phase, policy, grants, revision, expired, approver, sends>>

\* Owner and peer grants denote their current organizer roles. The audience
\* grant means that the destination is still restricted to organizers.
Init ==
  /\ phase = "proposed"
  /\ policy \in {"requester", "second-party"}
  /\ grants = {"owner", "peer", "provider", "audience", "turn"}
  /\ revision = 0
  /\ expired = FALSE
  /\ approver = "none"
  /\ sends = 0

Move(to) ==
  /\ phase' = to
  /\ UNCHANGED <<policy, grants, revision, expired, approver, sends>>

Permitted == {"owner", "provider", "audience", "turn"} \subseteq grants

Evaluate ==
  /\ phase = "proposed"
  /\ Move(IF Permitted THEN "pending" ELSE "denied")

Revoke ==
  /\ phase \in {"proposed", "pending", "authorized"}
  /\ \E grant \in (grants \ {"turn"}) : grants' = grants \ {grant}
  /\ UNCHANGED <<phase, policy, revision, expired, approver, sends>>

Edit ==
  /\ phase \in {"pending", "authorized"}
  /\ revision = 0
  /\ revision' = 1
  /\ UNCHANGED <<phase, policy, grants, expired, approver, sends>>

Tick ==
  /\ phase \in {"pending", "authorized"}
  /\ ~expired
  /\ expired' = TRUE
  /\ UNCHANGED <<phase, policy, grants, revision, approver, sends>>

Approve ==
  /\ phase = "pending"
  /\ Permitted /\ revision = 0 /\ ~expired
  /\ \E actor \in {"owner", "peer"} :
       /\ actor \in grants
       /\ ((actor = "owner") = (policy = "requester") \/ Fault = policy)
       /\ approver' = actor
  /\ phase' = "authorized"
  /\ UNCHANGED <<policy, grants, revision, expired, sends>>

Decline ==
  /\ phase = "pending"
  /\ Move("denied")

\* invalidateTurn competes with the dispatch reservation. Cancellation
\* cannot erase an executing or unknown receipt after dispatch wins.
Cancel ==
  /\ phase \in {"pending", "authorized"}
  /\ phase' = "invalidated"
  /\ grants' = grants \ {"turn"}
  /\ UNCHANGED <<policy, revision, expired, approver, sends>>

Invalidate ==
  /\ phase \in {"pending", "authorized"}
  /\ (~Permitted \/ revision # 0 \/ expired
      \/ (phase = "authorized" /\ approver \notin grants))
  /\ Move(IF phase = "pending" /\ expired THEN "expired" ELSE "invalidated")

\* The reservation and authorization check are atomic. Freeze the observed
\* preconditions at dispatch so later receipt handling cannot hide a bad send.
Dispatch ==
  /\ \/ phase = "authorized"
     \/ (phase = "unknown" /\ Fault = "unknown")
     \/ (phase = "invalidated" /\ "turn" \notin grants /\ Fault = "cancel")
  /\ ({"owner", "provider", approver} \subseteq grants \/ Fault = "permission")
  /\ ("audience" \in grants \/ Fault = "audience")
  /\ (revision = 0 \/ Fault = "revision")
  /\ (~expired \/ Fault = "expiry")
  /\ sends < 2
  /\ sends' = sends + 1
  /\ phase' = "executing"
  /\ UNCHANGED <<policy, grants, revision, expired, approver>>

\* A timeout or crash before receipt persistence leaves an unknown result.
\* Reconciliation requires evidence of success or definitive absence.
Settle ==
  /\ phase = "executing"
  /\ \E outcome \in {"confirmed", "failed", "unknown"} : Move(outcome)

Reconcile ==
  /\ phase = "unknown"
  /\ \E outcome \in {"confirmed", "failed"} : Move(outcome)

Finished ==
  phase \in {"denied", "expired", "invalidated", "confirmed", "failed", "unknown"}

Resolve == Invalidate \/ Dispatch
Next ==
  \/ Evaluate \/ Revoke \/ Edit \/ Tick \/ Approve \/ Decline \/ Cancel
  \/ Resolve \/ Settle \/ Reconcile
  \/ (Finished /\ UNCHANGED vars)

\* Assume the scheduler runs the deadline sweep and the worker, and each
\* provider call gets a receipt or reaches its timeout. No human is required.
Unfair == Init /\ [][Next]_vars
Spec ==
  /\ Unfair
  /\ WF_vars(Evaluate) /\ WF_vars(Tick) /\ WF_vars(Resolve) /\ WF_vars(Settle)

Safe ==
  /\ sends <= 1
  /\ (sends > 0 =>
       /\ Permitted /\ approver \in grants
       /\ approver = (IF policy = "requester" THEN "owner" ELSE "peer")
       /\ revision = 0 /\ ~expired)

Progress == <>Finished
====
