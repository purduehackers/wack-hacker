---- MODULE Effect ----
EXTENDS Naturals
CONSTANT Fault

\* One gateway or provider write. The adapter reports the effect. Verdex sets the risk and the approver.
\* Revision 0 binds the original session, turn, interaction, call, provider,
\* exact content, arguments and destination. Any change advances the revision.
VARIABLES phase, effect, risk, policy, grants, revision, expired, approver, sends, receipt, resume, access
scope == <<effect, risk, policy>>
record == <<phase, scope, grants, revision, expired, approver, sends, receipt>>
reader == <<resume, access>>
vars == <<record, reader>>

\* Owner and peer grants denote current organizer roles. The audience
\* grant means that the destination is still authorized for this write.
Init ==
  /\ phase = "proposed"
  /\ effect \in {"communication", "write", "destructive"}
  /\ risk = IF effect = "destructive" THEN (IF Fault = "unsafe-delete" THEN "write" ELSE "high-impact") ELSE effect
  /\ policy = (IF risk = "high-impact" /\ Fault # "role-bypass" THEN "second-party" ELSE "requester")
  /\ grants = {"owner", "peer", "provider", "audience", "turn"}
  /\ revision = 0
  /\ expired = FALSE
  /\ approver = "none"
  /\ sends = 0
  /\ receipt = FALSE
  /\ resume = "waiting"
  /\ access = TRUE

Move(to) ==
  /\ phase' = to
  /\ UNCHANGED <<scope, grants, revision, expired, approver, sends, receipt, reader>>

Permitted == {"owner", "provider", "audience", "turn"} \subseteq grants

Evaluate ==
  /\ phase = "proposed"
  /\ Move(IF Permitted THEN "pending" ELSE "denied")

Revoke ==
  /\ phase \in {"proposed", "pending", "authorized"}
  /\ \E grant \in (grants \ {"turn"}) : grants' = grants \ {grant}
  /\ UNCHANGED <<phase, scope, revision, expired, approver, sends, receipt, reader>>

Edit ==
  /\ phase \in {"pending", "authorized"}
  /\ revision = 0
  /\ revision' = 1
  /\ UNCHANGED <<phase, scope, grants, expired, approver, sends, receipt, reader>>

Tick ==
  /\ phase \in {"pending", "authorized"}
  /\ ~expired
  /\ expired' = TRUE
  /\ UNCHANGED <<phase, scope, grants, revision, approver, sends, receipt, reader>>

Decide ==
  /\ phase = "pending"
  /\ Permitted /\ revision = 0 /\ ~expired
  /\ \E actor \in {"owner", "peer"} :
       /\ actor \in grants
       /\ ((actor = "owner") = (policy = "requester") \/ Fault = policy)
       /\ approver' = actor
  /\ UNCHANGED <<scope, grants, revision, expired, sends, receipt, reader>>

Approve == Decide /\ phase' = "authorized"
Decline == Decide /\ phase' = "denied"

\* invalidateTurn competes with the dispatch reservation. Cancellation
\* cannot erase an executing or unknown receipt after dispatch wins.
Cancel ==
  /\ phase \in {"pending", "authorized"}
  /\ phase' = "invalidated"
  /\ grants' = grants \ {"turn"}
  /\ UNCHANGED <<scope, revision, expired, approver, sends, receipt, reader>>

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
     \/ (sends = 1 /\ resume = "crashed" /\ Fault = "retry")
  /\ ({"owner", "provider"} \subseteq grants \/ Fault = "permission")
  /\ (approver \in grants \/ Fault = "approver")
  /\ ("audience" \in grants \/ Fault = "audience")
  /\ (revision = 0 \/ Fault = "revision" \/ (risk = "communication" /\ Fault = "content"))
  /\ (~expired \/ Fault = "expiry")
  /\ sends < 2
  /\ sends' = sends + 1
  /\ phase' = "executing"
  /\ UNCHANGED <<scope, grants, revision, expired, approver, receipt, reader>>

\* A timeout or crash before receipt persistence leaves an unknown result.
\* Only a verified provider acknowledgement can commit a success receipt.
Commit(outcome) ==
  /\ phase' = outcome
  /\ receipt' = (outcome = "confirmed")
  /\ UNCHANGED <<scope, grants, revision, expired, approver, sends, reader>>

Settle ==
  /\ phase = "executing"
  /\ \/ \E outcome \in {"confirmed", "failed", "unknown"} : Commit(outcome)
     \/ /\ Fault = "unverified"
        /\ Move("confirmed")

Reconcile ==
  /\ phase = "unknown"
  /\ \E outcome \in {"confirmed", "failed"} : Commit(outcome)

\* The gateway can disappear after SQL settlement and before session.respond.
\* A replacement worker reads the same record. It must never send the write.
Settled == phase \in {"confirmed", "failed", "unknown"}
Answerable == Settled \/ (phase = "denied" /\ approver # "none")
Crash ==
  /\ Answerable /\ resume = "waiting"
  /\ resume' = "crashed"
  /\ UNCHANGED <<record, access>>

\* The owner, destination and second approver must still be authorized
\* when recovery resumes Eve. Losing access never erases a committed result.
LoseAccess ==
  /\ Settled /\ resume \in {"waiting", "crashed"} /\ access
  /\ access' = FALSE
  /\ UNCHANGED <<record, resume>>

\* The response to Eve reflects the committed outcome at the time of resume.
\* Reconciliation can later resolve an unknown result without another turn.
Resume ==
  /\ resume \in {"waiting", "crashed"}
  /\ (Answerable \/ (phase = "authorized" /\ Fault = "resume"))
  /\ resume' = CASE ~access /\ Fault # "resume-permission" -> "closed"
                  [] phase = "unknown" /\ Fault = "receipt" -> "confirmed"
                  [] OTHER -> phase
  /\ UNCHANGED <<record, access>>

Finished ==
  \/ phase \in {"expired", "invalidated"}
  \/ (phase = "denied" /\ approver = "none")
  \/ resume \in {"confirmed", "failed", "unknown", "denied", "closed"}

Resolve == Invalidate \/ Dispatch
Next ==
  \/ Evaluate \/ Revoke \/ Edit \/ Tick \/ Approve \/ Decline \/ Cancel
  \/ Resolve \/ Settle \/ Reconcile \/ Crash \/ LoseAccess \/ Resume
  \/ (Finished /\ UNCHANGED vars)

\* A surviving worker sweeps deadlines and resumes Eve. Each provider call
\* returns or times out. Neither a human decision nor reconciliation is required.
Unfair == Init /\ [][Next]_vars
Spec ==
  /\ Unfair
  /\ WF_vars(Evaluate) /\ WF_vars(Tick) /\ WF_vars(Resolve) /\ WF_vars(Settle)
  /\ WF_vars(Resume)

Safe ==
  /\ sends <= 1
  /\ ((phase = "executing" \/ Settled) = (sends = 1))
  /\ (sends > 0 =>
       /\ Permitted /\ approver \in grants
       /\ approver = (IF effect = "destructive" THEN "peer" ELSE "owner")
       /\ revision = 0 /\ ~expired)
  /\ (receipt = (phase = "confirmed"))
  /\ (resume = "confirmed" => receipt /\ sends = 1)
  /\ (resume = "unknown" => Settled)
  /\ (resume = "closed" => ~access)
  /\ (resume \notin {"waiting", "crashed", "closed"} => access)
  /\ (resume \notin {"waiting", "crashed", "unknown", "closed"} =>
       resume \in {"confirmed", "failed", "denied"} /\ resume = phase)

Progress == <>Finished
====
