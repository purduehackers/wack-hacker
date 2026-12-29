---- MODULE Community ----
EXTENDS Naturals
CONSTANT Fault

\* The community daemon generates ticks from its own local clock.
\* Each writer compares the bot identity and the revision of its own
\* allowlisted targets before dispatching an Indianapolis wall-clock minute.
VARIABLES phase, reason, writer, owner, receipt, calls, bad
vars == <<phase, reason, writer, owner, receipt, calls, bad>>
Init ==
  /\ phase = "tick" /\ writer = 1 /\ owner = 0
  /\ receipt = "none" /\ calls = 0 /\ bad = FALSE
  /\ reason \in {"valid", "bot", "policy", "disabled", "stale", "future", "cron", "alignment"}

Terminal == phase \in {"confirmed", "unknown", "skipped"}
Current == reason = "valid"
Held == owner = writer

Reject ==
  /\ phase = "tick" /\ ~Current
  /\ phase' = "skipped"
  /\ UNCHANGED <<reason, writer, owner, receipt, calls, bad>>

\* The key contains the schedule name and minute, not the deployment.
\* A second tick can only win if the old writer did not win the claim.
Claim ==
  /\ phase = "tick" /\ (Current \/ Fault = reason)
  /\ phase' = "claimed" /\ receipt' = "claimed" /\ owner' = writer
  /\ bad' = (bad \/ ~Current)
  /\ UNCHANGED <<reason, writer, calls>>

Handoff ==
  /\ writer = 1 /\ ~Terminal
  /\ writer' = 2
  /\ UNCHANGED <<phase, reason, owner, receipt, calls, bad>>

\* The clock and policy can change between the Redis claim and renewal.
Change ==
  /\ phase = "claimed" /\ Current
  /\ reason' \in {"bot", "policy", "disabled", "stale"}
  /\ UNCHANGED <<phase, writer, owner, receipt, calls, bad>>

Withdraw ==
  /\ phase = "claimed" /\ (~Current \/ ~Held)
  /\ phase' = "skipped"
  /\ receipt' = IF Held THEN "skipped" ELSE "claimed"
  /\ UNCHANGED <<reason, writer, owner, calls, bad>>

Dispatch ==
  /\ phase = "claimed"
  /\ (Held \/ Fault = "writer")
  /\ (Current \/ Fault = "recheck")
  /\ phase' = "executing" /\ calls' = calls + 1
  /\ bad' = (bad \/ ~Current \/ ~Held)
  /\ UNCHANGED <<reason, writer, owner, receipt>>

\* A lost lease prevents the final CAS even when the job returned OK.
\* A surviving worker cannot infer an outcome from a retained claim.
Confirm ==
  /\ phase = "executing" /\ (Held \/ Fault = "late")
  /\ phase' = "confirmed" /\ receipt' = "confirmed"
  /\ UNCHANGED <<reason, writer, owner, calls, bad>>

Unknown ==
  /\ phase = "executing"
  /\ phase' = IF Fault = "ack" THEN "confirmed" ELSE "unknown"
  /\ receipt' = IF Held THEN "unknown" ELSE "claimed"
  /\ UNCHANGED <<reason, writer, owner, calls, bad>>

\* Redis retains the claim for 14 days. No eligible duplicate, even a
\* tick after the autumn clock change, can outlive this retention.
Replay ==
  /\ Terminal /\ calls = 1
  /\ ((receipt = "claimed" /\ Fault = "abandoned")
     \/ (receipt = "unknown" /\ Fault = "unknown")
     \/ (receipt = "confirmed" /\ Fault = "duplicate"))
  /\ calls' = calls + 1
  /\ UNCHANGED <<phase, reason, writer, owner, receipt, bad>>

Advance == Reject \/ Claim \/ Withdraw \/ Dispatch \/ Confirm \/ Unknown
Next == Advance \/ Handoff \/ Change \/ Replay \/ (Terminal /\ UNCHANGED vars)
Unfair == Init /\ [][Next]_vars
Spec == Unfair /\ WF_vars(Advance)

Safe ==
  /\ ~bad /\ calls <= 1
  /\ (calls > 0 => Current)
  /\ (phase = "confirmed" => Held /\ receipt = "confirmed" /\ calls = 1)
  /\ (phase = "unknown" => calls = 1 /\ receipt \in {"unknown", "claimed"})
  /\ (phase = "skipped" => calls = 0)
  /\ (Terminal /\ owner # 0 /\ ~Held => receipt = "claimed")
Progress == <>Terminal
====
