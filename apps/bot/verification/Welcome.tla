---- MODULE Welcome ----
EXTENDS Naturals
CONSTANT Fault
VARIABLES phase, greetings, reminders, bad
vars == <<phase, greetings, reminders, bad>>
Init ==
  /\ phase = "waiting" /\ greetings = 0 /\ reminders = 0 /\ bad = FALSE

Claim ==
  /\ phase = "waiting" \/ (Fault = "duplicate" /\ phase = "active")
  /\ \E screened \in BOOLEAN:
      /\ screened \/ Fault = "screening"
      /\ bad' = (bad \/ ~screened)
  /\ phase' = "sending"
  /\ UNCHANGED <<greetings, reminders>>
Deliver ==
  /\ phase = "sending"
  /\ greetings' = greetings + 1 /\ phase' = "active"
  /\ UNCHANGED <<reminders, bad>>
Forward ==
  /\ phase = "active" /\ phase' = "forwarded"
  /\ UNCHANGED <<greetings, reminders, bad>>
Project ==
  /\ phase \in {"active","forwarded"} \/ (Fault = "late" /\ phase = "stopped")
  /\ phase' = "project"
  /\ bad' = (bad \/ phase = "stopped")
  /\ UNCHANGED <<greetings, reminders>>
Post ==
  /\ phase \in {"active","forwarded","project"} /\ phase' = "posted"
  /\ UNCHANGED <<greetings, reminders, bad>>
Stop ==
  /\ phase \in {"waiting","sending","active","forwarded","project"} /\ phase' = "stopped"
  /\ UNCHANGED <<greetings, reminders, bad>>
Remind ==
  /\ \/ phase = "project"
     \/ (Fault = "ignored" /\ phase = "active")
     \/ (Fault = "posted" /\ phase = "posted")
     \/ (Fault = "stopped" /\ phase = "stopped")
     \/ (Fault = "repeat" /\ phase = "reminded")
  /\ \E due \in BOOLEAN:
       /\ due \/ Fault = "early"
       /\ bad' = (bad \/ ~due \/ phase # "project")
  /\ phase' = "reminded" /\ reminders' = reminders + 1
  /\ UNCHANGED greetings

Terminal == phase \in {"posted","stopped","reminded"}
Advance == Claim \/ Deliver \/ Forward \/ Project \/ Post \/ Stop \/ Remind
Next == Advance \/ (Terminal /\ UNCHANGED vars)
Unfair == Init /\ [][Next]_vars
Spec == Unfair /\ WF_vars(Advance)
Safe == ~bad /\ greetings <= 1 /\ reminders <= greetings
Progress == <>Terminal
====
