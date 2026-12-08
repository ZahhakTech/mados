---------------------------- MODULE Engine ----------------------------
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS
    Runners,
    Lease,
    Stall,
    Lag,
    Quarantine,
    MaxTime,
    MaxCrashes,
    MaxDeliveries,
    Purpose,
    NoFence,
    NoWatchdog,
    NoOperationId,
    EnrolPerVersion,
    LiveVersion

ASSUME Lease \in Nat \ {0} /\ Stall \in Nat /\ Lag \in Nat /\ Quarantine \in Nat
ASSUME Purpose \in {"transactional", "marketing"}

None == "none"

Steps == << <<"tool", "send">>, <<"send", "tool">> >>
NSteps == 2
MaxEnrollments == 2
Enrollments == 1..MaxEnrollments
Refs == Enrollments \X (1..NSteps)

VARIABLES
    now,
    live,
    delivered,
    keys,
    enr,
    ops,
    effects,
    received,
    outcome,
    ran,
    rs,
    crashes

vars == <<now, live, delivered, keys, enr, ops, effects, received, outcome, ran, rs, crashes>>

Idle == [phase |-> "idle", e |-> 0, fence |-> 0, step |-> 0, leaseEnd |-> 0, checkedAt |-> 0, resend |-> FALSE]
NoRow == [exists |-> FALSE, version |-> 0, step |-> 0, fence |-> 0, leaseEnd |-> 0, owner |-> None, sending |-> FALSE, markedAt |-> 0]

Init ==
    /\ now = 0
    /\ live = 1
    /\ delivered = 0
    /\ keys = {}
    /\ enr = [e \in Enrollments |-> NoRow]
    /\ ops = {}
    /\ effects = [k \in Refs |-> 0]
    /\ received = {}
    /\ outcome = [k \in Refs |-> None]
    /\ ran = {}
    /\ rs = [r \in Runners |-> Idle]
    /\ crashes = 0

StepsOf(e) == IF LiveVersion THEN Steps[live] ELSE Steps[enr[e].version]
Done(e) == enr[e].exists /\ enr[e].step > NSteps
Kind(e) == StepsOf(e)[enr[e].step]
Fenced(r) == NoFence \/ enr[rs[r].e].fence = rs[r].fence
Received(k) == {w \in received : w[1] = k}
Visible(k) == \E w \in Received(k) : w[2] + Lag <= now

Tick == now < MaxTime /\ now' = now + 1 /\ UNCHANGED <<live, delivered, keys, enr, ops, effects, received, outcome, ran, rs, crashes>>

Publish == live = 1 /\ live' = 2 /\ UNCHANGED <<now, delivered, keys, enr, ops, effects, received, outcome, ran, rs, crashes>>

Deliver ==
    /\ delivered < MaxDeliveries
    /\ delivered' = delivered + 1
    /\ LET key == IF EnrolPerVersion THEN live ELSE "workflow"
           free == {e \in Enrollments : ~enr[e].exists}
       IN IF key \notin keys /\ free # {}
          THEN LET e == CHOOSE x \in free : \A y \in free : x <= y
               IN /\ keys' = keys \cup {key}
                  /\ enr' = [enr EXCEPT ![e] = [NoRow EXCEPT !.exists = TRUE, !.version = live, !.step = 1]]
          ELSE UNCHANGED <<keys, enr>>
    /\ UNCHANGED <<now, live, ops, effects, received, outcome, ran, rs, crashes>>

Claim(r, e) ==
    /\ rs[r].phase = "idle"
    /\ enr[e].exists /\ ~Done(e)
    /\ enr[e].owner = None \/ now >= enr[e].leaseEnd
    /\ ~enr[e].sending \/ now >= enr[e].markedAt + Quarantine
    /\ enr' = [enr EXCEPT ![e].fence = @ + 1, ![e].leaseEnd = now + Lease, ![e].owner = r]
    /\ rs' = [rs EXCEPT ![r] = [Idle EXCEPT !.phase = IF enr[e].sending THEN "lookup" ELSE "claimed",
                                             !.e = e, !.fence = enr[e].fence + 1, !.step = enr[e].step,
                                             !.leaseEnd = now + Lease]]
    /\ UNCHANGED <<now, live, delivered, keys, ops, effects, received, outcome, ran, crashes>>

Advance(e) == [enr EXCEPT ![e].step = @ + 1, ![e].sending = FALSE, ![e].owner = None, ![e].fence = @ + 1]
AdvanceFrom(e, s) == [enr EXCEPT ![e].step = s + 1, ![e].sending = FALSE, ![e].owner = None, ![e].fence = @ + 1]

RunTool(r) ==
    LET e == rs[r].e  k == <<e, rs[r].step>> IN
    /\ rs[r].phase = "claimed"
    /\ ~NoOperationId
    /\ StepsOf(e)[rs[r].step] = "tool"
    /\ IF Fenced(r)
       THEN /\ effects' = IF k \in ops THEN effects ELSE [effects EXCEPT ![k] = @ + 1]
            /\ ops' = ops \cup {k}
            /\ enr' = AdvanceFrom(e, rs[r].step)
            /\ ran' = ran \cup {<<e, rs[r].step, "tool">>}
       ELSE UNCHANGED <<effects, ops, enr, ran>>
    /\ rs' = [rs EXCEPT ![r] = Idle]
    /\ UNCHANGED <<now, live, delivered, keys, received, outcome, crashes>>

ToolEffect(r) ==
    LET e == rs[r].e  k == <<e, rs[r].step>> IN
    /\ rs[r].phase = "claimed"
    /\ NoOperationId
    /\ StepsOf(e)[rs[r].step] = "tool"
    /\ effects' = [effects EXCEPT ![k] = @ + 1]
    /\ ran' = ran \cup {<<e, rs[r].step, "tool">>}
    /\ rs' = [rs EXCEPT ![r].phase = "effected"]
    /\ UNCHANGED <<now, live, delivered, keys, enr, ops, received, outcome, crashes>>

ToolComplete(r) ==
    /\ rs[r].phase = "effected"
    /\ enr' = IF Fenced(r) THEN AdvanceFrom(rs[r].e, rs[r].step) ELSE enr
    /\ rs' = [rs EXCEPT ![r] = Idle]
    /\ UNCHANGED <<now, live, delivered, keys, ops, effects, received, outcome, ran, crashes>>

MarkSending(r) ==
    LET e == rs[r].e IN
    /\ rs[r].phase = "claimed"
    /\ StepsOf(e)[rs[r].step] = "send"
    /\ IF Fenced(r)
       THEN /\ enr' = [enr EXCEPT ![e].sending = TRUE, ![e].markedAt = now]
            /\ rs' = [rs EXCEPT ![r].phase = "marked"]
            /\ ran' = ran \cup {<<e, rs[r].step, "send">>}
       ELSE /\ rs' = [rs EXCEPT ![r] = Idle]
            /\ UNCHANGED <<enr, ran>>
    /\ UNCHANGED <<now, live, delivered, keys, ops, effects, received, outcome, crashes>>

Check(r) ==
    /\ rs[r].phase = "marked"
    /\ rs' = [rs EXCEPT ![r] = IF now < rs[r].leaseEnd THEN [@ EXCEPT !.phase = "checked", !.checkedAt = now] ELSE Idle]
    /\ UNCHANGED <<now, live, delivered, keys, enr, ops, effects, received, outcome, ran, crashes>>

Write(r) ==
    /\ rs[r].phase = "checked"
    /\ NoWatchdog \/ now <= rs[r].checkedAt + Stall
    /\ received' = received \cup {<<<<rs[r].e, rs[r].step>>, now>>}
    /\ rs' = [rs EXCEPT ![r].phase = "written"]
    /\ UNCHANGED <<now, live, delivered, keys, enr, ops, effects, outcome, ran, crashes>>

WatchdogKill(r) ==
    /\ rs[r].phase = "checked"
    /\ ~NoWatchdog
    /\ now > rs[r].checkedAt + Stall
    /\ rs' = [rs EXCEPT ![r] = Idle]
    /\ UNCHANGED <<now, live, delivered, keys, enr, ops, effects, received, outcome, ran, crashes>>

Record(r) ==
    LET e == rs[r].e  k == <<e, rs[r].step>> IN
    /\ rs[r].phase = "written"
    /\ IF Fenced(r)
       THEN /\ outcome' = [outcome EXCEPT ![k] = IF rs[r].resend THEN "resent" ELSE "sent"]
            /\ enr' = AdvanceFrom(e, rs[r].step)
       ELSE UNCHANGED <<outcome, enr>>
    /\ rs' = [rs EXCEPT ![r] = Idle]
    /\ UNCHANGED <<now, live, delivered, keys, ops, effects, received, ran, crashes>>

CutBeforeRecord(r) ==
    /\ rs[r].phase = "checked" /\ crashes < MaxCrashes
    /\ crashes' = crashes + 1
    /\ rs' = [rs EXCEPT ![r] = Idle]
    /\ UNCHANGED <<now, live, delivered, keys, enr, ops, effects, received, outcome, ran>>

AnswerLost(r) ==
    /\ rs[r].phase = "written" /\ crashes < MaxCrashes
    /\ crashes' = crashes + 1
    /\ rs' = [rs EXCEPT ![r] = Idle]
    /\ UNCHANGED <<now, live, delivered, keys, enr, ops, effects, received, outcome, ran>>

Lookup(r) ==
    LET e == rs[r].e  k == <<e, rs[r].step>> IN
    /\ rs[r].phase = "lookup"
    /\ IF ~Fenced(r)
       THEN UNCHANGED <<enr, outcome>> /\ rs' = [rs EXCEPT ![r] = Idle]
       ELSE IF Visible(k)
       THEN /\ outcome' = [outcome EXCEPT ![k] = "found"]
            /\ enr' = AdvanceFrom(e, rs[r].step)
            /\ rs' = [rs EXCEPT ![r] = Idle]
       ELSE IF Purpose = "transactional"
       THEN
            /\ enr' = [enr EXCEPT ![e].markedAt = now]
            /\ rs' = [rs EXCEPT ![r].phase = "marked", ![r].resend = TRUE]
            /\ UNCHANGED outcome
       ELSE /\ outcome' = [outcome EXCEPT ![k] = "unknown"]
            /\ enr' = AdvanceFrom(e, rs[r].step)
            /\ rs' = [rs EXCEPT ![r] = Idle]
    /\ UNCHANGED <<now, live, delivered, keys, ops, effects, received, ran, crashes>>

Crash(r) ==
    /\ rs[r].phase # "idle" /\ crashes < MaxCrashes
    /\ crashes' = crashes + 1
    /\ rs' = [rs EXCEPT ![r] = Idle]
    /\ UNCHANGED <<now, live, delivered, keys, enr, ops, effects, received, outcome, ran>>

Next ==
    \/ Tick \/ Publish \/ Deliver
    \/ \E r \in Runners :
        \/ \E e \in Enrollments : Claim(r, e)
        \/ RunTool(r) \/ ToolEffect(r) \/ ToolComplete(r)
        \/ MarkSending(r) \/ Check(r) \/ Write(r) \/ WatchdogKill(r) \/ Record(r)
        \/ CutBeforeRecord(r) \/ AnswerLost(r) \/ Lookup(r) \/ Crash(r)
    \/ (now = MaxTime /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ now \in 0..MaxTime
    /\ live \in {1, 2}
    /\ \A k \in Refs : effects[k] \in Nat /\ outcome[k] \in {None, "sent", "resent", "found", "unknown"}

EffectAtMostOnce == \A k \in Refs : effects[k] <= 1

EffectNotLost ==
    \A e \in Enrollments : Done(e) => \A s \in 1..NSteps : StepsOf(e)[s] = "tool" => effects[<<e, s>>] = 1

SendAtMostOnce == \A k \in Refs : Cardinality(Received(k)) <= 1

Truthful ==
    /\ \A k \in Refs : outcome[k] \in {"sent", "resent", "found"} => Received(k) # {}
    /\ \A e \in Enrollments : Done(e) => \A s \in 1..NSteps : StepsOf(e)[s] = "send" => outcome[<<e, s>>] # None

OneEnrollmentPerEvent == Cardinality({e \in Enrollments : enr[e].exists}) <= 1

PinnedVersion == \A x \in ran : Steps[enr[x[1]].version][x[2]] = x[3]

Safety == TypeOK /\ EffectAtMostOnce /\ EffectNotLost /\ SendAtMostOnce /\ Truthful /\ OneEnrollmentPerEvent /\ PinnedVersion

NothingFinishes == \A e \in Enrollments : ~Done(e)
NothingResent == \A k \in Refs : outcome[k] # "resent"
NothingFound == \A k \in Refs : outcome[k] # "found"
NoWatchdogKill == \A r \in Runners : ~(rs[r].phase = "checked" /\ now > rs[r].checkedAt + Stall)

Symmetry == Permutations(Runners)
=============================================================================
