---- MODULE Access ----
EXTENDS Naturals
CONSTANT Fault
VARIABLES phase, staff, private, internal, revoked
vars == <<phase, staff, private, internal, revoked>>

Init ==
  /\ phase = "requested" /\ revoked = FALSE
  /\ staff \in BOOLEAN /\ private \in BOOLEAN /\ internal \in BOOLEAN

Investigate ==
  /\ phase = "requested"
  /\ phase' = IF (~internal \/ staff \/ Fault = "role") /\
                 (~internal \/ private \/ Fault # "room-gate")
              THEN "searched" ELSE "denied"
  /\ UNCHANGED <<staff, private, internal, revoked>>

Widen ==
  /\ phase = "searched" /\ private /\ private' = FALSE
  /\ UNCHANGED <<phase, staff, internal, revoked>>

Revoke ==
  /\ phase = "searched" /\ staff /\ staff' = FALSE /\ revoked' = TRUE
  /\ UNCHANGED <<phase, private, internal>>

Disclose ==
  /\ phase = "searched"
  /\ phase' = IF ~internal \/ ((staff \/ Fault = "stale") /\ (private \/ Fault = "audience"))
              THEN "delivered" ELSE "withheld"
  /\ UNCHANGED <<staff, private, internal, revoked>>

Terminal == phase \in {"denied", "delivered", "withheld"}
Advance == Investigate \/ Disclose
Next == Advance \/ Widen \/ Revoke \/ (Terminal /\ UNCHANGED vars)
Unfair == Init /\ [][Next]_vars
Spec == Unfair /\ WF_vars(Advance)
Safe ==
  /\ (phase = "denied" => internal /\ ~staff)
  /\ (phase = "delivered" /\ internal => staff /\ private)
  /\ (phase = "withheld" => internal /\ ~(staff /\ private))
  /\ (phase = "searched" /\ internal /\ ~staff => revoked)
Progress == <>Terminal
====
