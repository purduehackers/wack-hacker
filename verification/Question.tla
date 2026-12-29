---- MODULE Question ----
EXTENDS Naturals
CONSTANT Fault

\* One answer to a delivered prompt. A second message may race for
\* the reservation. Eve independently authenticates the current turn.
VARIABLES phase, issue, contested, holder, writes
vars == <<phase, issue, contested, holder, writes>>
Init ==
  /\ phase = "open"
  /\ issue \in {"none", "speaker", "thread", "reference"}
  /\ contested = FALSE /\ holder = "none" /\ writes = 0

Terminal == phase \in {"ignored", "rejected", "answered"}
Move(next) ==
  /\ phase' = next
  /\ UNCHANGED <<issue, contested, holder, writes>>

Ignore == phase = "open" /\ issue # "none" /\ Move("ignored")
Reserve ==
  /\ phase = "open"
  /\ (issue # "speaker" \/ Fault = "speaker")
  /\ (issue # "thread" \/ Fault = "thread")
  /\ (issue # "reference" \/ Fault = "reference")
  /\ phase' = "reserved" /\ holder' = "first"
  /\ UNCHANGED <<issue, contested, writes>>

Compete ==
  /\ phase = "reserved" /\ ~contested
  /\ contested' = TRUE
  /\ holder' = IF Fault = "reservation" THEN "second" ELSE holder
  /\ UNCHANGED <<phase, issue, writes>>

\* The prompt identity pins the session, turn, source and interaction.
\* A newly opened approval cannot consume this text, even a literal yes.
Invalidate(reason) ==
  /\ issue = "none"
  /\ issue' = reason
  /\ UNCHANGED <<phase, contested, holder, writes>>
Expire == phase = "reserved" /\ Invalidate("expired")
Supersede == phase = "reserved" /\ Invalidate("stale")
Revoke == phase = "reserved" /\ Invalidate("revoked")
RequireApproval == phase = "reserved" /\ Invalidate("approval")

Reject == phase = "reserved" /\ issue # "none" /\ Move("rejected")
Respond ==
  /\ phase = "reserved"
  /\ (issue # "expired" \/ Fault = "expiry")
  /\ (issue # "stale" \/ Fault = "prompt")
  /\ (issue # "revoked" \/ Fault = "audience")
  /\ (issue # "approval" \/ Fault = "approval")
  /\ phase' = "submitted" /\ writes' = writes + 1
  /\ UNCHANGED <<issue, contested, holder>>

Acknowledge == phase = "submitted" /\ Move("answered")
LoseAck == phase = "submitted" /\ Move("unknown")
\* A lost reply to session.respond leaves the original owner pinned.
\* The same idempotency key resolves to the existing answer.
Retry ==
  /\ phase = "unknown"
  /\ phase' = "answered"
  /\ writes' = IF Fault = "idempotency" THEN writes + 1 ELSE writes
  /\ UNCHANGED <<issue, contested, holder>>

Advance == Ignore \/ Reserve \/ Reject \/ Respond \/ Acknowledge \/ LoseAck \/ Retry
Next ==
  \/ Advance \/ Compete \/ Expire \/ Supersede \/ Revoke \/ RequireApproval
  \/ (Terminal /\ UNCHANGED vars)
Unfair == Init /\ [][Next]_vars
Spec == Unfair /\ WF_vars(Advance)
Safe ==
  /\ holder # "second"
  /\ (issue \in {"speaker", "thread", "reference"} => holder = "none")
  /\ (writes > 0 => issue = "none" /\ holder = "first")
  /\ (phase = "answered" => writes = 1)
  /\ writes <= 1
Progress == <>Terminal
====
