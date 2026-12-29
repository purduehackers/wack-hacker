---- MODULE Community ----
EXTENDS Naturals
CONSTANT Fault

\* The community daemon generates ticks from its own local clock.
\* Each writer compares the bot identity and the revision of its own
\* allowlisted targets before dispatching an Indianapolis wall-clock minute.
VARIABLES phase, reason, writer, owner, receipt, calls, bad, slot, legacy, reserved
vars == <<phase, reason, writer, owner, receipt, calls, bad, slot, legacy, reserved>>
Init ==
  /\ phase = "tick" /\ writer = 1 /\ owner = 0
  /\ receipt = "none" /\ calls = 0 /\ bad = FALSE
  /\ reason \in {"valid", "bot", "policy", "disabled", "stale", "future", "cron", "alignment"}
  /\ slot \in {"schedule", "event"} /\ (slot = "schedule" \/ reason = "valid")
  /\ legacy = "waiting" /\ reserved = FALSE

\* Events only use the reservation. The remaining lifecycle belongs to the scheduler.
Terminal == phase \in {"confirmed", "unknown", "skipped"} \/ (slot = "event" /\ phase = "claimed")
Current == reason = "valid"
Held == owner = writer

\* The old process only observes SET NX on dedup:<event> or bot:schedule:<job>:<minute>.
\* It may race the new claim or return after the new worker has already stopped.
Legacy ==
  /\ legacy = "waiting"
  /\ legacy' = IF reserved THEN "blocked" ELSE "won"
  /\ reserved' = TRUE
  /\ UNCHANGED <<phase, reason, writer, owner, receipt, calls, bad, slot>>

Occupied ==
  /\ phase = "tick" /\ Current /\ reserved
  /\ phase' = "skipped"
  /\ UNCHANGED <<reason, writer, owner, receipt, calls, bad, slot, legacy, reserved>>

Reject ==
  /\ phase = "tick" /\ ~Current
  /\ phase' = "skipped"
  /\ UNCHANGED <<reason, writer, owner, receipt, calls, bad, slot, legacy, reserved>>

\* Production checks and writes the legacy key in the same Lua call as the ledger CAS.
Claim ==
  /\ phase = "tick" /\ (Current \/ Fault = reason)
  /\ (~reserved \/ (slot = "event" /\ Fault = "ignore-event")
                \/ (slot = "schedule" /\ Fault = "ignore-schedule"))
  /\ reserved' = IF slot = "event" THEN Fault # "omit-event" ELSE Fault # "omit-schedule"
  /\ phase' = "claimed" /\ receipt' = "claimed" /\ owner' = writer
  /\ bad' = (bad \/ ~Current)
  /\ UNCHANGED <<reason, writer, calls, slot, legacy>>

Handoff ==
  /\ writer = 1 /\ ~Terminal
  /\ writer' = 2
  /\ UNCHANGED <<phase, reason, owner, receipt, calls, bad, slot, legacy, reserved>>

\* The clock and policy can change between the Redis claim and renewal.
Change ==
  /\ slot = "schedule" /\ phase = "claimed" /\ Current
  /\ reason' \in {"bot", "policy", "disabled", "stale"}
  /\ UNCHANGED <<phase, writer, owner, receipt, calls, bad, slot, legacy, reserved>>

Withdraw ==
  /\ slot = "schedule" /\ phase = "claimed" /\ (~Current \/ ~Held)
  /\ phase' = "skipped"
  /\ receipt' = IF Held THEN "skipped" ELSE "claimed"
  /\ UNCHANGED <<reason, writer, owner, calls, bad, slot, legacy, reserved>>

Dispatch ==
  /\ slot = "schedule" /\ phase = "claimed"
  /\ (Held \/ Fault = "writer")
  /\ (Current \/ Fault = "recheck")
  /\ phase' = "executing" /\ calls' = calls + 1
  /\ bad' = (bad \/ ~Current \/ ~Held)
  /\ UNCHANGED <<reason, writer, owner, receipt, slot, legacy, reserved>>

\* A lost lease prevents the final CAS even when the job returned OK.
\* A surviving worker cannot infer an outcome from a retained claim.
Confirm ==
  /\ phase = "executing" /\ (Held \/ Fault = "late")
  /\ phase' = "confirmed" /\ receipt' = "confirmed"
  /\ UNCHANGED <<reason, writer, owner, calls, bad, slot, legacy, reserved>>

Unknown ==
  /\ phase = "executing"
  /\ phase' = IF Fault = "ack" THEN "confirmed" ELSE "unknown"
  /\ receipt' = IF Held THEN "unknown" ELSE "claimed"
  /\ UNCHANGED <<reason, writer, owner, calls, bad, slot, legacy, reserved>>

\* Redis retains the claim for 14 days. No eligible duplicate, even a
\* tick after the autumn clock change, can outlive this retention.
Replay ==
  /\ Terminal /\ calls = 1
  /\ ((receipt = "claimed" /\ Fault = "abandoned")
     \/ (receipt = "unknown" /\ Fault = "unknown")
     \/ (receipt = "confirmed" /\ Fault = "duplicate"))
  /\ calls' = calls + 1
  /\ UNCHANGED <<phase, reason, writer, owner, receipt, bad, slot, legacy, reserved>>

Advance == Reject \/ Legacy \/ Occupied \/ Claim \/ Withdraw \/ Dispatch \/ Confirm \/ Unknown
Next == Advance \/ Handoff \/ Change \/ Replay \/ (Terminal /\ UNCHANGED vars)
Unfair == Init /\ [][Next]_vars
Spec == Unfair /\ WF_vars(Advance)

Safe ==
  /\ ~bad /\ calls <= 1
  /\ ~(legacy = "won" /\ owner # 0)
  /\ (legacy = "blocked" => owner # 0)
  /\ (calls > 0 => Current)
  /\ (phase = "confirmed" => Held /\ receipt = "confirmed" /\ calls = 1)
  /\ (phase = "unknown" => calls = 1 /\ receipt \in {"unknown", "claimed"})
  /\ (phase = "skipped" => calls = 0)
  /\ (Terminal /\ owner # 0 /\ ~Held => receipt = "claimed")
Progress == <>(Terminal /\ legacy # "waiting")
====
