---- MODULE Ownership ----
EXTENDS Naturals
CONSTANT Fault

\* Both Discord sessions receive the same application event. One modeled event
\* is one responsibility: replying to a mention and reacting to an attached
\* ship are distinct responsibilities, even if they share a message ID.
VARIABLES event, phase, gateway, community, calls, bad
vars == <<event, phase, gateway, community, calls, bad>>
Init ==
  /\ event \in {"chat", "review", "command", "autocomplete", "button", "ship", "unknown"}
  /\ phase = "open" /\ gateway = 1 /\ community = 1
  /\ calls = 0 /\ bad = FALSE

ForGateway == event \in {"chat", "review"}
ForCommunity == event \in {"command", "button", "ship"}
Terminal == phase # "open"

\* Each lease can expire once, independently of whether admission already ran.
RestartGateway ==
  /\ gateway = 1 /\ gateway' = 2
  /\ community' = IF Fault = "coupled-gateway" THEN 0 ELSE community
  /\ UNCHANGED <<event, phase, calls, bad>>
RestartCommunity ==
  /\ community = 1 /\ community' = 2
  /\ gateway' = IF Fault = "coupled-community" THEN 0 ELSE gateway
  /\ UNCHANGED <<event, phase, calls, bad>>

\* A Redis receipt for a message or command survives lease transfer. For
\* reviews the exclusive receipt is Discord's successful initial response.
Agent ==
  /\ (~Terminal \/ (phase = "agent" /\ gateway = 2 /\ Fault = "agent-replay"))
  /\ (ForGateway \/ Fault = "agent-route")
  /\ \E writer \in {1, 2}:
        /\ (writer = gateway \/ (writer < gateway /\ Fault = "agent-lease"))
        /\ bad' = (bad \/ writer # gateway)
  /\ phase' = "agent" /\ calls' = calls + 1
  /\ UNCHANGED <<event, gateway, community>>
Bot ==
  /\ (~Terminal \/ (phase = "bot" /\ community = 2 /\ Fault = "bot-replay"))
  /\ (ForCommunity \/ Fault = "bot-route")
  /\ \E writer \in {1, 2}:
        /\ (writer = community \/ (writer < community /\ Fault = "bot-lease"))
        /\ bad' = (bad \/ writer # community)
  /\ phase' = "bot" /\ calls' = calls + 1
  /\ UNCHANGED <<event, gateway, community>>
Ignore ==
  /\ ~Terminal /\ ~ForCommunity /\ ~ForGateway
  /\ phase' = "ignored"
  /\ UNCHANGED <<event, gateway, community, calls, bad>>

Advance == Agent \/ Bot \/ Ignore
Next == Advance \/ RestartGateway \/ RestartCommunity \/ (Terminal /\ UNCHANGED vars)
Unfair == Init /\ [][Next]_vars
Spec == Unfair /\ WF_vars(Advance)
Safe ==
  /\ ~bad /\ calls <= 1
  /\ gateway \in {1, 2} /\ community \in {1, 2}
  /\ (phase = "agent" => ForGateway /\ calls = 1)
  /\ (phase = "bot" => ForCommunity /\ calls = 1)
  /\ (phase = "ignored" => event \in {"unknown", "autocomplete"} /\ calls = 0)
Progress == <>Terminal
====
