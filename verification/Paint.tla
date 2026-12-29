---- MODULE Paint ----
EXTENDS Naturals

\* A stable nonce identifies a single Discord create. Before the 90 s
\* boundary a repeated create returns the original message. Only a card
\* with an acknowledged message ID can advance to an edit.
CONSTANT Fault
VARIABLES phase, desired, claim, applied, remote, copies, window, lost, crash, bad, writer, renderer
vars == <<phase, desired, claim, applied, remote, copies, window, lost, crash, bad, writer, renderer>>

Init ==
  /\ writer = 1 /\ renderer = 0
  /\ phase = "pending" /\ desired = 1 /\ claim = 0
  /\ applied = 0 /\ remote = 0 /\ copies = 0
  /\ window = "new" /\ lost = FALSE /\ crash = FALSE /\ bad = FALSE

Settled == phase \in {"applied", "uncertain", "retired"}

\* The second revision closes an approval. A stale button may still
\* appear on Discord, but must lose authority at once on the server.
Supersede ==
  /\ desired = 1 /\ phase \notin {"uncertain", "retired"}
  /\ desired' = 2 /\ window' = "new"
  /\ phase' = CASE applied = 1 -> "pending"
                [] window = "new" -> "retired"
                [] OTHER -> "uncertain"
  /\ UNCHANGED <<claim, applied, remote, copies, lost, crash, bad, writer, renderer>>

Click ==
  /\ remote = 1 /\ applied = 1
  /\ (desired = 1 \/ Fault = "button")
  /\ bad' = (bad \/ desired # 1)
  /\ UNCHANGED <<phase, desired, claim, applied, remote, copies, window, lost, crash, writer, renderer>>

Claim ==
  /\ phase = "pending"
  /\ phase' = "claimed"
  \* A renderer can still hold an old snapshot. Only the current
  \* desired revision can win the compare-and-swap for a claim.
  /\ \E snapshot \in 1..desired :
       /\ snapshot = desired \/ Fault = "revision"
       /\ claim' = snapshot
  /\ window' = IF window = "new" THEN "open" ELSE window
  /\ renderer' = writer
  /\ UNCHANGED <<desired, applied, remote, copies, lost, crash, bad, writer>>

\* A lease can expire during authorization or after Discord accepts
\* the write. Once the claim timeout elapses, the new writer competes
\* for the exact same target and nonce. Elapsed models its hard deadline.
Handoff ==
  /\ writer = 1 /\ phase \in {"claimed", "sent"}
  /\ writer' = 2
  /\ UNCHANGED <<phase, desired, claim, applied, remote, copies, window, lost, crash, bad, renderer>>

Reclaim ==
  /\ writer # renderer /\ phase \in {"claimed", "sent"} /\ window = "open"
  /\ phase' = "claimed"
  /\ renderer' = writer
  /\ UNCHANGED <<desired, claim, applied, remote, copies, window, lost, crash, bad, writer>>

Elapsed ==
  /\ ~Settled /\ window = "open"
  /\ window' = "expired"
  /\ UNCHANGED <<phase, desired, claim, applied, remote, copies, lost, crash, bad, writer, renderer>>

\* Dispatch is serialized per target. The provider commits at Send.
\* A later event observes the reply or the loss of acknowledgement.
Send ==
  /\ phase = "claimed"
  /\ (window = "open" \/ Fault = "window")
  /\ (renderer = writer \/ Fault = "fence")
  /\ copies' = IF applied > 0 THEN copies
               ELSE IF (Fault = "nonce" /\ lost)
                    \/ (Fault = "reclaim-nonce" /\ writer = 2)
                    \/ window = "expired" THEN copies + 1 ELSE 1
  /\ remote' = IF applied = 0 /\ copies = 1 THEN remote ELSE claim
  /\ phase' = "sent"
  /\ bad' = (bad \/ claim # desired \/ window = "expired" \/ renderer # writer)
  /\ UNCHANGED <<desired, claim, applied, window, lost, crash, writer, renderer>>

Acknowledge ==
  /\ phase = "sent" /\ window = "open"
  /\ (renderer = writer \/ Fault = "stale-ack")
  /\ bad' = (bad \/ renderer # writer)
  /\ applied' = remote
  /\ phase' = IF remote = desired THEN "applied" ELSE "pending"
  /\ UNCHANGED <<desired, claim, remote, copies, window, lost, crash, writer, renderer>>

LoseAck ==
  /\ phase = "sent" /\ ~lost
  /\ lost' = TRUE
  /\ phase' = IF Fault = "ack" THEN "applied" ELSE "pending"
  /\ UNCHANGED <<desired, claim, applied, remote, copies, window, crash, bad, writer, renderer>>

Crash ==
  /\ phase \in {"claimed", "sent"} /\ ~crash
  /\ crash' = TRUE /\ phase' = "abandoned"
  /\ UNCHANGED <<desired, claim, applied, remote, copies, window, lost, bad, writer, renderer>>

Recover ==
  /\ phase = "abandoned"
  /\ phase' = "pending"
  /\ UNCHANGED <<desired, claim, applied, remote, copies, window, lost, crash, bad, writer, renderer>>

Finish ==
  /\ \/ /\ phase \in {"claimed", "pending", "sent"} /\ window = "expired"
        /\ phase' = "uncertain"
     \/ /\ phase \in {"claimed", "pending"}
        /\ phase' = "retired"
  /\ UNCHANGED <<desired, claim, applied, remote, copies, window, lost, crash, bad, writer, renderer>>

Sweep == Claim \/ Reclaim \/ Send \/ Acknowledge \/ Recover \/ Finish
Next == Sweep \/ Handoff \/ Supersede \/ Click \/ Elapsed \/ LoseAck \/ Crash \/ UNCHANGED vars

\* One crash, one lost acknowledgement and one supersession. A surviving
\* worker eventually reclaims abandoned work and Discord resolves attempts.
Unfair == Init /\ [][Next]_vars
Spec == Unfair /\ WF_vars(Sweep)
Safe ==
  /\ ~bad /\ copies <= 1 /\ applied <= remote /\ remote <= desired
  /\ (phase = "applied" => applied = desired)
  /\ (desired = 2 /\ applied = 0 => phase \in {"uncertain", "retired"})
Progress ==
  /\ (~Settled ~> Settled)
  /\ ((phase = "abandoned") ~> (phase # "abandoned"))
====
