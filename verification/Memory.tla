---- MODULE Memory ----
EXTENDS FiniteSets, Naturals
CONSTANT Fault

\* One candidate, up to two source IDs. Public evidence may be cited
\* anywhere. Other sources require their own destination and membership.
Destinations == {"public", "organizers", "project", "member"}
Sources == Destinations \cup {"receipt"}
Readers(id) ==
    CASE id = "public"  -> Destinations
      [] id = "receipt" -> {"organizers"}
      [] OTHER          -> {id}

VARIABLES phase, first, second, support, canWrite, sourceLive, member, queued, leaked, lifetime
vars == <<phase, first, second, support, canWrite, sourceLive, member, queued, leaked, lifetime>>

Init ==
    /\ first \in Sources
    /\ phase \in {"candidate", "labeled", "abstained"}
    /\ phase = "candidate" \/ first # "receipt"
    /\ lifetime = "timed"
    /\ second = first
    /\ support = 1
    /\ canWrite = FALSE
    /\ sourceLive = TRUE
    /\ member = TRUE
    /\ queued = ""
    /\ leaked = FALSE

\* An implicit, eligible observation can enter review only with the model's label.
Classify ==
    /\ phase \in {"labeled", "abstained"}
    /\ phase' = IF (phase = "labeled" /\ Fault # "veto") \/ Fault = "invent"
                THEN "candidate" ELSE "discarded"
    /\ leaked' = ((phase' = "candidate") # (phase = "labeled"))
    /\ UNCHANGED <<first, second, support, canWrite, sourceLive, member, queued, lifetime>>

\* Capture assigns a finite review deadline. A clock step crosses it.
\* A late sweep cannot extend eligibility for review, recall or delivery.
Pending == phase \in {"candidate", "review"}
Tracked == Pending \/ phase \in {"verified", "disputed"}
Due == Tracked /\ lifetime = "elapsed"
Tick ==
    /\ Tracked /\ lifetime = "timed"
    /\ lifetime' = "elapsed"
    /\ UNCHANGED <<phase, first, second, support, canWrite, sourceLive, member, queued, leaked>>

Expire ==
    /\ Due
    /\ phase' = IF phase = "candidate" THEN "discarded" ELSE "expired"
    /\ UNCHANGED <<first, second, support, canWrite, sourceLive, member, queued, leaked, lifetime>>

\* Merge follows the derived record. RetireInput follows a source row
\* redacted in the same transaction. These are two views of the merge.
Merge(id) ==
    /\ phase = "candidate" /\ ~Due
    /\ Readers(first) \cap Readers(id) # {}
    /\ second' = id
    /\ support' = IF Fault = "duplicate" THEN support + 1 ELSE Cardinality({first, id})
    /\ phase' = "review"
    /\ UNCHANGED <<first, canWrite, sourceLive, member, queued, leaked, lifetime>>

RetireInput(id) ==
    /\ phase = "candidate" /\ ~Due
    /\ Readers(first) \cap Readers(id) # {}
    /\ phase' = "merged"
    /\ UNCHANGED <<first, second, support, canWrite, sourceLive, member, queued, leaked, lifetime>>

\* Only knowledge operations survive validation, even if a proposal
\* tries to change operational permissions.
Dream(op) ==
    /\ phase = "candidate" /\ ~Due
    /\ op \in {"discard", "review"} \/ Fault = "authority"
    /\ phase' = IF op = "review" THEN "review" ELSE "discarded"
    /\ canWrite' = (op = "authorize")
    /\ UNCHANGED <<first, second, support, sourceLive, member, queued, leaked, lifetime>>

\* A confirmed receipt can pass validation directly. Synthesized claims
\* require human review, even if one input was a receipt.
Review ==
    /\ ((phase = "candidate" /\ first = "receipt") \/ phase = "review")
    /\ ~Due
    /\ phase' \in IF phase = "candidate" THEN {"verified"} ELSE {"verified", "rejected"}
    \* Verified commitments and observations retain the deadline.
    /\ lifetime' \in IF phase' = "verified" THEN {"timed", "permanent"} ELSE {lifetime}
    /\ UNCHANGED <<first, second, support, canWrite, sourceLive, member, queued, leaked>>

Invalidate ==
    /\ phase = "verified" /\ ~Due
    /\ phase' \in {"disputed", "superseded", "revoked"}
    /\ UNCHANGED <<first, second, support, canWrite, sourceLive, member, queued, leaked, lifetime>>

Resolve ==
    /\ phase = "disputed" /\ ~Due
    /\ phase' \in {"verified", "superseded", "revoked"}
    /\ UNCHANGED <<first, second, support, canWrite, sourceLive, member, queued, leaked, lifetime>>

\* The archive or Discord can revoke access before a local cleanup runs.
RevokeSource ==
    /\ phase = "verified"
    /\ sourceLive
    /\ sourceLive' = FALSE
    /\ UNCHANGED <<phase, first, second, support, canWrite, member, queued, leaked, lifetime>>

LoseMembership ==
    /\ member
    /\ member' = FALSE
    /\ UNCHANGED <<phase, first, second, support, canWrite, sourceLive, queued, leaked, lifetime>>

Audience ==
    IF Fault = "visibility" THEN Readers(first) \cup Readers(second)
    ELSE Readers(first) \cap Readers(second)

CanRead(d) ==
    /\ phase = "verified" \/ (Fault = "review" /\ phase = "review")
       \/ (Fault = "revoked" /\ phase = "revoked")
       \/ (Fault = "merged" /\ phase = "merged")
    /\ sourceLive \/ Fault = "source"
    /\ ~Due \/ Fault = "expiry"
    /\ d \in Audience
    /\ d = "public" \/ member \/ Fault = "membership"

\* Audit each disclosure against the original sources at that instant.
Permitted(d) ==
    /\ phase = "verified"
    /\ lifetime # "elapsed"
    /\ sourceLive
    /\ \A id \in {first, second} : d \in Readers(id)
    /\ d = "public" \/ member

Read(d) ==
    /\ queued = ""
    /\ CanRead(d)
    /\ queued' = d
    /\ leaked' = (leaked \/ ~Permitted(d))
    /\ UNCHANGED <<phase, first, second, support, canWrite, sourceLive, member, lifetime>>

Deliver ==
    /\ queued # ""
    /\ CanRead(queued) \/ Fault = "delivery"
    /\ queued' = ""
    /\ leaked' = (leaked \/ ~Permitted(queued))
    /\ UNCHANGED <<phase, first, second, support, canWrite, sourceLive, member, lifetime>>

\* An empty plan, an undersized batch and a failed plan all stutter.
\* The hourly schedule sweeps expired records independently of planning.
Schedule ==
    \/ Expire
    \/ \E id \in Sources : Merge(id)
    \/ \E id \in Sources : RetireInput(id)
    \/ \E op \in {"discard", "review", "authorize"} : Dream(op)
Next ==
    \/ Classify
    \/ Tick \/ Schedule
    \/ Review \/ Invalidate \/ Resolve \/ RevokeSource \/ LoseMembership
    \/ \E d \in Destinations : Read(d)
    \/ Deliver
    \/ UNCHANGED vars

Unfair == Init /\ [][Next]_vars /\ WF_vars(Tick)
Spec == Unfair /\ WF_vars(Schedule)
Safe == ~leaked /\ ~canWrite /\ support = Cardinality({first, second})
Progress ==
    /\ (Pending ~> ~Pending)
    /\ (Due ~> (phase \in {"discarded", "expired"}))
====
