---- MODULE Native ----
EXTENDS Naturals
CONSTANT Fault

\* One shared computer, two callers and one logical mutation.
VARIABLES phase, member, same, active, runs, saved, violation
vars == <<phase, member, same, active, runs, saved, violation>>

Init ==
  /\ phase = "idle" /\ member = TRUE /\ same \in BOOLEAN
  /\ active = 0 /\ runs = 0 /\ saved = FALSE /\ violation = FALSE

Reserve ==
  /\ phase = "idle" /\ phase' = "running" /\ active' = 1
  /\ UNCHANGED <<member, same, runs, saved, violation>>

Contend ==
  /\ phase = "running" /\ active = 1
  /\ active' = IF Fault = "lock" THEN 2 ELSE 1
  /\ UNCHANGED <<phase, member, same, runs, saved, violation>>

Revoke ==
  /\ phase \in {"running","completed"} /\ member /\ member' = FALSE
  /\ UNCHANGED <<phase, same, active, runs, saved, violation>>

Dispatch ==
  /\ phase = "running" /\ runs = 0
  /\ (same \/ Fault = "binding") /\ (member \/ Fault = "role")
  /\ runs' = 1 /\ violation' = (~same \/ ~member)
  /\ UNCHANGED <<phase, member, same, active, saved>>

Finish(result) ==
  /\ phase = "running" /\ phase' = result /\ active' = 0
  /\ UNCHANGED <<member, same, runs, violation>>

Decline ==
  /\ runs = 0 /\ (~member \/ ~same)
  /\ Finish(IF ~same THEN "unavailable" ELSE "denied")
  /\ UNCHANGED saved

Snapshot ==
  /\ runs = 1 /\ Finish("completed") /\ saved' = TRUE

Lose ==
  /\ runs = 1 /\ Finish(IF Fault = "snapshot" THEN "completed" ELSE "unknown")
  /\ UNCHANGED saved

Retry ==
  /\ phase \in {"completed","unknown"}
  /\ runs' = IF Fault = "replay" THEN runs+1 ELSE runs
  /\ UNCHANGED <<phase, member, same, active, saved, violation>>

Export ==
  /\ phase = "completed"
  /\ \E intact \in BOOLEAN:
      /\ phase' = IF (intact \/ Fault = "digest") /\ (member \/ Fault = "audience")
                  THEN "attached" ELSE "withheld"
      /\ violation' = (violation \/ ((phase' = "attached") # (member /\ intact)))
  /\ UNCHANGED <<member, same, active, runs, saved>>

ExportAway ==
  /\ phase = "completed"
  /\ \E intact \in BOOLEAN:
      /\ phase' = IF (intact \/ Fault = "digest") /\ (member \/ Fault = "audience") /\ Fault # "channel"
                  THEN "attached" ELSE "withheld"
      /\ violation' = (violation \/ ((phase' = "attached") # (member /\ intact)))
  /\ UNCHANGED <<member, same, active, runs, saved>>

Advance == Reserve \/ Dispatch \/ Decline \/ Snapshot \/ Lose
Next == Advance \/ Export \/ ExportAway \/ Revoke \/ Contend \/ Retry \/ UNCHANGED vars
Unfair == Init /\ [][Next]_vars
Spec == Unfair /\ WF_vars(Advance)
Safe == ~violation /\ runs <= 1 /\ active <= 1 /\ (phase = "completed" => saved)
Progress == <>(phase \in {"completed","unknown","denied","unavailable"})
====
