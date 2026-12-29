---- MODULE Trigger ----
EXTENDS Naturals, FiniteSets
CONSTANT Fault

\* Follow a single admitted occurrence through the writer. Its original
\* plan and source coordinates never change in storage. Each element of
\* changed represents a difference in the next independent source read.
VARIABLES phase, kind, anchored, changed, sent
origin == <<kind, anchored>>
vars == <<phase, origin, changed, sent>>

Init ==
    /\ phase = "scheduled"
    /\ kind \in {"provider-event", "commitment-due", "reminder"}
    /\ anchored \in BOOLEAN
    /\ anchored => kind = "provider-event"
    /\ changed = {}
    /\ sent = FALSE

Terminal == phase \in {"completed", "cancelled", "skipped", "unknown"}
Current == changed = {}
Policy == "policy" \notin changed
Move(toPhase) ==
    /\ phase' = toPhase
    /\ UNCHANGED <<origin, changed, sent>>

Due == phase = "scheduled" /\ Move("eligible")
Claim == phase = "eligible" /\ Move("claimed")
Investigate == phase = "claimed" /\ Move("investigating")
Prepare == phase = "investigating" /\ Current /\ Move("prepared")
Submit == phase = "prepared" /\ Current /\ Move("submitted")

\* The source may change while a provider read, the model or SQL runs.
\* Two changes suffice to exercise a correction racing with a plan edit.
Drift(field) ==
    /\ phase \in {"investigating", "prepared", "submitted"} /\ ~sent
    /\ Cardinality(changed) < 2 /\ field \notin changed
    /\ changed' = changed \cup {field}
    /\ UNCHANGED <<origin, phase, sent>>

RevisePlan == Policy /\ Drift("policy")
Redirect == "destination" \notin changed /\ Drift("destination")
Reschedule == "time" \notin changed /\ Drift("time")
Resolve == "missing" \notin changed /\ Drift("missing")
SwapKind == "kind" \notin changed /\ Drift("kind")
ChangeOwner == kind # "provider-event" /\ Drift("owner")
InsertSpeaker == kind = "provider-event" /\ Drift("speaker")
UpdateListing == kind = "provider-event" /\ Drift("listing")
HumanResponse == kind = "provider-event" /\ Drift("response")
DeleteQuestion == anchored /\ Drift("deleted")
ReplaceQuestion == anchored /\ Drift("question")
EditQuestion == anchored /\ Drift("edited")
LoseRole == anchored /\ Drift("role")
OptOut == anchored /\ Drift("optout")
AmendCommitment == kind = "commitment-due" /\ Drift("commitment")
EditReminder == kind = "reminder" /\ Drift("reminder")

\* A missing or revised source before submission gives a skipped receipt.
\* An invalidated grant, or a late change after submission, cancels work.
Skip ==
    /\ phase \in {"investigating", "prepared"} /\ Policy /\ ~Current
    /\ phase' = "skipped"
    /\ UNCHANGED <<origin, changed, sent>>

Withdraw ==
    /\ ~sent /\ ~Current
    /\ phase = "submitted" \/ (phase \in {"investigating", "prepared"} /\ ~Policy)
    /\ phase' = "cancelled"
    /\ UNCHANGED <<origin, changed, sent>>

\* Reconstruct the original routine type and coordinates independently
\* of the provider, commitment or reminder read. Provider events have no
\* human principal. A calendar question pins a source and requires the
\* author's current organizer role. Other triggers pin an owner.
\* IF keeps these independent guards out of the checker's disjunction
\* expansion while preserving both values for each changed coordinate.
Checked(field) == IF field \in changed THEN Fault = field ELSE TRUE
Identity ==
    /\ Checked("kind") /\ Checked("destination") /\ Checked("time")
    /\ IF kind = "provider-event" THEN Checked("speaker") ELSE Checked("owner")
Source ==
    /\ Checked("missing")
    /\ anchored => (Checked("deleted") /\ Checked("question") /\ Checked("edited")
                    /\ Checked("role") /\ Checked("optout"))
    /\ CASE kind = "provider-event" -> (Checked("listing") /\ Checked("response"))
         [] kind = "commitment-due" -> Checked("commitment")
         [] OTHER -> Checked("reminder")

\* Only the writer can release a prepared response to Discord.
Release ==
    /\ phase = "submitted" /\ ~sent
    /\ Checked("policy") /\ Identity /\ Source
    /\ sent' = TRUE
    /\ UNCHANGED <<phase, origin, changed>>

Acknowledge == phase = "submitted" /\ sent /\ Move("completed")
Timeout == phase = "submitted" /\ Move("unknown")

Advance ==
    \/ Due \/ Claim \/ Investigate \/ Prepare \/ Submit
    \/ Skip \/ Withdraw \/ Release \/ Acknowledge \/ Timeout
Environment ==
    \/ RevisePlan \/ Redirect \/ Reschedule \/ Resolve \/ SwapKind \/ ChangeOwner
    \/ InsertSpeaker \/ UpdateListing \/ HumanResponse \/ AmendCommitment \/ EditReminder
    \/ DeleteQuestion \/ ReplaceQuestion \/ EditQuestion \/ LoseRole \/ OptOut
Next == Advance \/ Environment \/ (Terminal /\ UNCHANGED vars)

Unfair == Init /\ [][Next]_vars
Spec == Unfair /\ WF_vars(Advance)
Safe ==
    /\ (sent => changed = {})
    /\ (phase = "completed" => sent)
    /\ (phase \in {"skipped", "cancelled"} => ~sent)
Progress == <>Terminal
====
