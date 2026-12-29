---- MODULE Routine ----
EXTENDS Naturals

\* One occurrence pinned to policy revision 0. Two workers share the same
\* receipt and a two-post channel budget with competing occurrences.
CONSTANT Fault
VARIABLES phase, worker, sends, spent, enabled, revision, grant, answered, window
context == <<spent, enabled, revision, grant, answered, window>>
vars == <<phase, worker, sends, context>>
Limit == 2

Init ==
    /\ phase = "scheduled"
    /\ worker = 1
    /\ sends = 0
    /\ spent = 0
    /\ enabled = TRUE
    /\ revision = 0
    /\ grant = TRUE
    /\ answered = FALSE
    /\ window = "open"

Terminal == phase \in {"completed", "unknown", "failed", "skipped", "cancelled", "expired"}
Relevant == enabled /\ revision = 0 /\ grant /\ ~answered /\ window = "open"
Eligible == Relevant /\ spent < Limit

Move(fromPhase, toPhase) ==
    /\ phase = fromPhase
    /\ phase' = toPhase
    /\ UNCHANGED <<worker, sends, context>>

Admit == Eligible /\ Move("scheduled", "eligible")
Claim == Eligible /\ Move("eligible", "claimed")
Investigate == Eligible /\ Move("claimed", "investigating")
Prepare == Eligible /\ Move("investigating", "prepared")

\* The triggering speaker is an organizer. Only the routine's own grant
\* permits delivery. Reserve the budget and record submission atomically.
SpeakerGrant == TRUE
Publish ==
    /\ phase = "prepared"
    /\ (enabled \/ Fault = "disabled")
    /\ (revision = 0 \/ Fault = "policy")
    /\ (grant \/ (Fault = "principal" /\ SpeakerGrant))
    /\ (~answered \/ Fault = "relevance")
    /\ (window = "open" \/ Fault = "window")
    /\ (spent < Limit \/ Fault = "budget")
    /\ phase' = "submitted"
    /\ sends' = sends + 1
    /\ spent' = spent + 1
    /\ UNCHANGED <<worker, enabled, revision, grant, answered, window>>

Settle ==
    /\ phase = "submitted"
    /\ phase' \in {"completed", "unknown", "failed"}
    /\ UNCHANGED <<worker, sends, context>>

\* A skipped record retains the policy, budget and relevance that caused it.
Skip ==
    /\ ~Terminal /\ phase # "submitted" /\ ~Eligible
    /\ phase' = CASE ~enabled -> "cancelled"
                  [] window = "expired" -> "expired"
                  [] OTHER -> "skipped"
    /\ UNCHANGED <<worker, sends, context>>

Crash ==
    /\ worker = 1
    /\ phase \in {"claimed", "investigating", "prepared"}
    /\ phase' = "abandoned"
    /\ UNCHANGED <<worker, sends, context>>

\* The replacement worker can reclaim abandoned work. Redelivery after
\* submission, including a lost acknowledgement, must find the receipt.
Recover ==
    /\ worker = 1
    /\ phase \in {"abandoned", "submitted", "unknown", "completed", "failed"}
    /\ (sends = 0 \/ Fault = "duplicate")
    /\ worker' = 2
    /\ phase' = "eligible"
    /\ UNCHANGED <<sends, context>>

\* Interleave any of these changes before submission. Freeze the context
\* there so the invariant sees the actual decision, even after settlement.
Pending == ~Terminal /\ sends = 0 /\ UNCHANGED <<phase, worker, sends>>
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
Advance == Admit \/ Claim \/ Investigate \/ Prepare \/ Publish \/ Settle \/ Skip \/ Recover
Next == Advance \/ Crash \/ Environment \/ (Terminal /\ UNCHANGED vars)
Unfair == Init /\ [][Next]_vars
\* Eventually an available worker runs, abandoned leases expire, and each
\* submission receives a provider result or times out to unknown.
Spec == Unfair /\ WF_vars(Advance)

Safe ==
    /\ sends <= 1
    /\ sends <= spent /\ spent <= Limit
    /\ sends > 0 => Relevant
    /\ phase \in {"submitted", "completed", "unknown", "failed"} => sends = 1
Progress == <>Terminal
====
