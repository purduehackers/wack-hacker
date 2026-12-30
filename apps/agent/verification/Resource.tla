---- MODULE Resource ----
CONSTANT Fault
VARIABLES phase, role, scope, owner, moved
vars == <<phase, role, scope, owner, moved>>

Init ==
  /\ phase = "start"
  /\ role \in {"member","organizer","admin","routine"}
  /\ scope \in {"public","personal","team","admin"}
  /\ owner \in BOOLEAN /\ moved = FALSE

Move ==
  /\ phase = "start" /\ ~moved /\ moved' = TRUE
  /\ UNCHANGED <<phase, role, scope, owner>>

Revoke ==
  /\ phase = "start" /\ role \in {"organizer","admin"} /\ role' = "member"
  /\ UNCHANGED <<phase,scope,owner,moved>>

Check ==
  /\ phase = "start"
  /\ phase' = IF (owner \/ Fault = "owner") /\ (role # "routine" \/ Fault = "routine")
        /\ (~moved \/ Fault # "channel")
        /\ (scope = "public" \/ scope = "personal" \/ role = "admin"
           \/ (role = "organizer" /\ (scope = "team" \/ Fault = "admin"))
           \/ (role = "member" /\ Fault = "role"))
     THEN (IF scope = "admin" THEN "approval" ELSE "allowed") ELSE "denied"
  /\ UNCHANGED <<role,scope,owner,moved>>

\* A team change has already been approved by its owner. Recheck before dispatch.
Execute ==
  /\ phase = "start" /\ scope = "team" /\ owner /\ role # "routine"
  /\ phase' = IF (role # "member" \/ Fault = "stale-write") /\ (~moved \/ Fault # "write-room")
               THEN "executed" ELSE "denied"
  /\ UNCHANGED <<role,scope,owner,moved>>

\* An acknowledged provider success must survive a change of Discord destination.
Confirm ==
  /\ phase = "executed"
  /\ phase' = IF moved /\ Fault = "lost-receipt" THEN "discarded" ELSE "confirmed"
  /\ UNCHANGED <<role,scope,owner,moved>>

Terminal == phase # "start" /\ phase # "executed"
Next == Move \/ Revoke \/ Check \/ Execute \/ Confirm \/ (Terminal /\ UNCHANGED vars)
Unfair == Init /\ [][Next]_vars
Spec == Unfair /\ WF_vars(Check \/ Confirm)
Eligible == owner /\ role # "routine" /\
  (scope = "public" \/ scope = "personal" \/ (scope = "team" /\ role # "member") \/ (scope = "admin" /\ role = "admin"))
Safe == phase # "discarded" /\ (phase # "start" => ((phase # "denied") = Eligible /\ (phase = "approval" => scope = "admin")))
Progress == <>Terminal
====
