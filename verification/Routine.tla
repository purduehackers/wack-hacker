---- MODULE Routine ----
EXTENDS Naturals, FiniteSets

\* One occurrence pinned to policy revision 0. Two workers share the same
\* receipt and a two-post channel budget with competing occurrences.
CONSTANT Fault
VARIABLES phase, worker, sends, sender, charges, spent, enabled, revision, grant, answered, window
policy == <<enabled, revision, grant, answered, window>>
context == <<sender, charges, spent, policy>>
vars == <<phase, worker, sends, context>>
Limit == 2

Init ==
    /\ phase = "scheduled"
    /\ worker = 1
    /\ sends = 0
    /\ sender = 0
    /\ charges = {}
    /\ spent = 0
    /\ enabled = TRUE
    /\ revision = 0
    /\ grant = TRUE
    /\ answered = FALSE
    /\ window = "open"

Terminal == phase \in {"completed", "unknown", "failed", "skipped", "cancelled", "expired"}
Claimed == phase \in {"claimed", "investigating", "prepared"}
Relevant == enabled /\ revision = 0 /\ grant /\ ~answered /\ window = "open"
Reserved == charges # {}
Eligible == Relevant /\ (Reserved \/ spent < Limit)

Move(fromPhase, toPhase) ==
    /\ phase = fromPhase
    /\ phase' = toPhase
    /\ UNCHANGED <<worker, sends, context>>

Admit == Eligible /\ Move("scheduled", "eligible")
Claim == Eligible /\ Move("eligible", "claimed")
Investigate == Eligible /\ Move("claimed", "investigating")
Prepare == Eligible /\ Move("investigating", "prepared")

\* Redis reserves the daily budget before SQL records submission. A
\* replacement worker inherits the reservation for this occurrence.
Reserve ==
    /\ phase = "prepared" /\ Relevant
    /\ (~Reserved \/ (worker \notin charges /\ Fault = "double-charge"))
    /\ (spent < Limit \/ Fault = "budget")
    /\ charges' = charges \cup {worker}
    /\ spent' = spent + 1
    /\ UNCHANGED <<phase, worker, sends, sender, policy>>

Submit == Relevant /\ Reserved /\ Move("prepared", "submitted")

\* A person can answer while the SQL commit is in flight. Even after
\* submission the gateway can withdraw without ever calling Discord.
Withdraw ==
    /\ sends = 0 /\ ~Relevant
    /\ Move("submitted", "cancelled")

\* The triggering speaker is an organizer. Only the routine's own grant
\* permits delivery. Freeze the decision at the call to Discord.
SpeakerGrant == TRUE
Publish ==
    /\ phase = "submitted"
    /\ sender # worker
    /\ (enabled \/ Fault = "disabled")
    /\ (revision = 0 \/ Fault = "policy")
    /\ (grant \/ (Fault = "principal" /\ SpeakerGrant))
    /\ (~answered \/ Fault = "relevance")
    /\ (window = "open" \/ Fault = "window")
    /\ sends' = sends + 1
    /\ sender' = worker
    /\ UNCHANGED <<phase, worker, charges, spent, policy>>

Acknowledge == sends = 1 /\ Move("submitted", "completed")

\* A lost lease after submission cannot tell whether the request was
\* sent. In either case the SQL record becomes unknown and blocks replay.
Timeout ==
    /\ phase = "submitted"
    /\ phase' = "unknown"
    /\ UNCHANGED <<worker, sends, context>>

Skip ==
    /\ ~Terminal /\ phase # "submitted" /\ ~Eligible
    /\ phase' = CASE ~enabled -> "cancelled"
                  [] window = "expired" -> "expired"
                  [] OTHER -> "skipped"
    /\ UNCHANGED <<worker, sends, context>>

Fail ==
    /\ Claimed /\ sends = 0
    /\ phase' = "failed"
    /\ UNCHANGED <<worker, sends, context>>

Crash ==
    /\ worker = 1 /\ Claimed
    /\ phase' = "abandoned"
    /\ UNCHANGED <<worker, sends, context>>

Recover ==
    /\ worker = 1
    /\ phase = "abandoned"
       \/ (Fault = "duplicate" /\ sends = 1 /\ phase \in {"submitted", "unknown", "completed"})
    /\ worker' = 2
    /\ phase' = "claimed"
    /\ UNCHANGED <<sends, context>>

Pending == ~Terminal /\ sends = 0 /\ UNCHANGED <<phase, worker, sends, sender, charges>>
HumanAnswers ==
    /\ Pending /\ ~answered
    /\ answered' = TRUE
    /\ UNCHANGED <<spent, enabled, revision, grant, window>>
Disable ==
    /\ Pending /\ enabled
    /\ enabled' = FALSE
    /\ UNCHANGED <<spent, revision, grant, answered, window>>
Revise ==
    /\ Pending /\ revision = 0
    /\ revision' = 1
    /\ UNCHANGED <<spent, enabled, grant, answered, window>>
Revoke ==
    /\ Pending /\ grant
    /\ grant' = FALSE
    /\ UNCHANGED <<spent, enabled, revision, answered, window>>
Close ==
    /\ Pending /\ window = "open"
    /\ window' \in {"expired", "cooldown", "opted-out"}
    /\ UNCHANGED <<spent, enabled, revision, grant, answered>>
Compete ==
    /\ Pending /\ spent < Limit
    /\ spent' = spent + 1
    /\ UNCHANGED <<enabled, revision, grant, answered, window>>

Environment == HumanAnswers \/ Disable \/ Revise \/ Revoke \/ Close \/ Compete
Advance ==
    \/ Admit \/ Claim \/ Investigate \/ Prepare \/ Reserve \/ Submit
    \/ Withdraw \/ Publish \/ Acknowledge \/ Timeout \/ Skip \/ Fail \/ Recover
Next == Advance \/ Crash \/ Environment \/ (Terminal /\ UNCHANGED vars)
Unfair == Init /\ [][Next]_vars
\* Eventually an available worker runs, abandoned leases expire, and each
\* submission receives a provider result or times out to unknown.
Spec == Unfair /\ WF_vars(Advance)

Safe ==
    /\ sends <= 1
    /\ Cardinality(charges) <= 1 /\ Cardinality(charges) <= spent /\ spent <= Limit
    /\ sends <= Cardinality(charges)
    /\ (sends > 0 => Relevant /\ Reserved)
    /\ (phase \in {"submitted", "completed", "unknown"} => Reserved)
    /\ (phase = "completed" => sends = 1)
    /\ (phase \in {"cancelled", "skipped", "expired", "failed"} => sends = 0)
Progress == <>Terminal
====
