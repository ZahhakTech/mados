------------------------------- MODULE Wallet -------------------------------
EXTENDS Integers, FiniteSets

CONSTANTS
    Workers,
    Subs,
    Funding,
    CwStart,
    Price,
    Markup,
    Actuals,
    Chunk,
    Ops,
    JobRounds,
    MaxTries,
    MaxFaults,
    Variant

Variants == {"none", "check-then-charge", "refill-inside", "no-op-key"}

ASSUME Variant \in Variants
ASSUME Workers \subseteq Nat \ {0} /\ Subs \subseteq Nat \ {0}
ASSUME \A a \in Actuals : a \in 0..Price

JOBS == 0
Procs == Workers \cup {JOBS}
NONE == -1

ACCT == <<"acct", 0>>
Slice(s) == <<"slice", s>>
Cw(s) == <<"cw", s>>
Slices == {Slice(s) : s \in Subs}
Cws == {Cw(s) : s \in Subs}
Rows == {ACCT} \cup Slices \cup Cws
NOROW == <<"none", 0>>

OpIds == Workers \X (1..Ops)

RECURSIVE SumOf(_, _)
SumOf(f, S) == IF S = {} THEN 0 ELSE LET x == CHOOSE x \in S : TRUE IN f[x] + SumOf(f, S \ {x})

Min(a, b) == IF a <= b THEN a ELSE b
Zero == [r \in Rows |-> 0]

VARIABLES
    avail,
    resv,
    spent,
    rebilled,
    owner,
    pendA,
    pendR,
    pendSpent,
    pc,
    sub,
    done,
    tries,
    seen,
    resN,
    faults,
    deadlocks,
    jround,
    jsub

vars == <<avail, resv, spent, rebilled, owner, pendA, pendR, pendSpent, pc, sub, done,
          tries, seen, resN, faults, deadlocks, jround, jsub>>

Op(w) == <<w, done[w] + 1>>

TypeOK ==
    /\ avail \in [Rows -> Int] /\ resv \in [Rows -> Int]
    /\ owner \in [Rows -> Procs \cup {NONE}]
    /\ resN \in [OpIds -> Nat]
    /\ done \in [Workers -> 0..Ops]

Init ==
    /\ avail = [r \in Rows |-> IF r = ACCT THEN Funding ELSE IF r \in Cws THEN CwStart ELSE 0]
    /\ resv = Zero
    /\ spent = 0 /\ rebilled = 0
    /\ owner = [r \in Rows |-> NONE]
    /\ pendA = [p \in Procs |-> Zero] /\ pendR = [p \in Procs |-> Zero]
    /\ pendSpent = [p \in Procs |-> <<0, 0>>]
    /\ pc = [p \in Procs |-> IF p = JOBS THEN "jIdle" ELSE "idle"]
    /\ sub = [w \in Workers |-> CHOOSE s \in Subs : TRUE]
    /\ done = [w \in Workers |-> 0]
    /\ tries = [w \in Workers |-> 0]
    /\ seen = [w \in Workers |-> 0]
    /\ resN = [o \in OpIds |-> 0]
    /\ faults = 0 /\ deadlocks = 0
    /\ jround = 0 /\ jsub = CHOOSE s \in Subs : TRUE

Free(p, r) == owner[r] \in {NONE, p}
Lock(p, R) == [r \in Rows |-> IF r \in R THEN p ELSE owner[r]]
Unlocked(p) == [r \in Rows |-> IF owner[r] = p THEN NONE ELSE owner[r]]
Cur(p, r) == avail[r] + pendA[p][r]

AddA(p, r, d) == [pendA EXCEPT ![p][r] = @ + d]

Commit(p) ==
    /\ avail' = [r \in Rows |-> avail[r] + pendA[p][r]]
    /\ resv' = [r \in Rows |-> resv[r] + pendR[p][r]]
    /\ spent' = spent + pendSpent[p][1]
    /\ rebilled' = rebilled + pendSpent[p][2]
    /\ owner' = Unlocked(p)
    /\ pendA' = [pendA EXCEPT ![p] = Zero]
    /\ pendR' = [pendR EXCEPT ![p] = Zero]
    /\ pendSpent' = [pendSpent EXCEPT ![p] = <<0, 0>>]

Rollback(p) ==
    /\ owner' = Unlocked(p)
    /\ pendA' = [pendA EXCEPT ![p] = Zero]
    /\ pendR' = [pendR EXCEPT ![p] = Zero]
    /\ pendSpent' = [pendSpent EXCEPT ![p] = <<0, 0>>]
    /\ UNCHANGED <<avail, resv, spent, rebilled>>

Want(p) ==
    IF p = JOBS THEN
        CASE pc[p] = "jAcct" -> ACCT
          [] pc[p] = "cAcct" -> ACCT
          [] pc[p] = "cSlice" -> Slice(jsub)
          [] OTHER -> NOROW
    ELSE
        CASE pc[p] \in {"rSlice", "sSlice", "fSlice"} -> Slice(sub[p])
          [] pc[p] \in {"rCw", "sCw"} -> Cw(sub[p])
          [] pc[p] \in {"fAcct", "rAcct"} -> ACCT
          [] OTHER -> NOROW

Waits(p, q) == Want(p) # NOROW /\ owner[Want(p)] = q /\ q # p

RECURSIVE Reach(_, _, _)
Reach(p, q, n) == n > 0 /\ (Waits(p, q) \/ \E m \in Procs : Waits(p, m) /\ Reach(m, q, n - 1))
InCycle(p) == Reach(p, p, Cardinality(Procs))

Restart(p) ==
    IF p = JOBS THEN IF pc[p] \in {"cAcct", "cSlice"} THEN "cAcct" ELSE "jAcct"
    ELSE CASE pc[p] \in {"rSlice", "rCw", "rAcct"} -> "rSlice"
           [] pc[p] \in {"fAcct", "fSlice"} -> "fAcct"
           [] OTHER -> "sSlice"

DeadlockAbort(p) ==
    /\ InCycle(p)
    /\ Rollback(p)
    /\ deadlocks' = deadlocks + 1
    /\ pc' = [pc EXCEPT ![p] = Restart(p)]
    /\ UNCHANGED <<sub, done, tries, seen, resN, faults, jround, jsub>>

Next1(w) == [done EXCEPT ![w] = @ + 1]

Start(w) ==
    /\ pc[w] = "idle" /\ done[w] < Ops
    /\ \E s \in Subs : sub' = [sub EXCEPT ![w] = s]
    /\ pc' = [pc EXCEPT ![w] = IF Variant = "check-then-charge" THEN "rPeek" ELSE "rSlice"]
    /\ tries' = [tries EXCEPT ![w] = 0]
    /\ UNCHANGED <<avail, resv, spent, rebilled, owner, pendA, pendR, pendSpent, done, seen, resN, faults, deadlocks, jround, jsub>>

Peek(w) ==
    /\ pc[w] = "rPeek"
    /\ seen' = [seen EXCEPT ![w] = avail[Slice(sub[w])]]
    /\ pc' = [pc EXCEPT ![w] = "rSlice"]
    /\ UNCHANGED <<avail, resv, spent, rebilled, owner, pendA, pendR, pendSpent, sub, done, tries, resN, faults, deadlocks, jround, jsub>>

ReserveSlice(w) ==
    LET r == Slice(sub[w])
        covers == IF Variant = "check-then-charge" THEN seen[w] >= Price ELSE Cur(w, r) >= Price
    IN
    /\ pc[w] = "rSlice" /\ Free(w, r)
    /\ IF resN[Op(w)] > 0 /\ Variant # "no-op-key" THEN
          /\ Rollback(w)
          /\ pc' = [pc EXCEPT ![w] = "sSlice"]
       ELSE IF covers THEN
          /\ owner' = Lock(w, {r})
          /\ pendA' = AddA(w, r, -Price)
          /\ pendR' = [pendR EXCEPT ![w][r] = @ + Price]
          /\ pc' = [pc EXCEPT ![w] = "rCw"]
          /\ UNCHANGED <<avail, resv, spent, rebilled, pendSpent>>
       ELSE IF Variant = "refill-inside" /\ tries[w] < MaxTries THEN
          /\ owner' = Lock(w, {r})
          /\ pc' = [pc EXCEPT ![w] = "rAcct"]
          /\ UNCHANGED <<avail, resv, spent, rebilled, pendA, pendR, pendSpent>>
       ELSE IF tries[w] < MaxTries THEN
          /\ Rollback(w)
          /\ pc' = [pc EXCEPT ![w] = "fAcct"]
       ELSE
          /\ Rollback(w)
          /\ pc' = [pc EXCEPT ![w] = "idle"]
    /\ done' = IF pc'[w] = "idle" THEN Next1(w) ELSE done
    /\ UNCHANGED <<sub, tries, seen, resN, faults, deadlocks, jround, jsub>>

ReserveAcct(w) ==
    LET r == Slice(sub[w])
        m == Min(Chunk, avail[ACCT])
    IN
    /\ pc[w] = "rAcct" /\ Free(w, ACCT)
    /\ tries' = [tries EXCEPT ![w] = @ + 1]
    /\ IF Cur(w, r) + m >= Price THEN
          /\ owner' = Lock(w, {ACCT})
          /\ pendA' = [pendA EXCEPT ![w][ACCT] = @ - m, ![w][r] = @ + m - Price]
          /\ pendR' = [pendR EXCEPT ![w][r] = @ + Price]
          /\ pc' = [pc EXCEPT ![w] = "rCw"]
          /\ UNCHANGED <<avail, resv, spent, rebilled, pendSpent, done>>
       ELSE
          /\ Rollback(w)
          /\ pc' = [pc EXCEPT ![w] = "idle"]
          /\ done' = Next1(w)
    /\ UNCHANGED <<sub, seen, resN, faults, deadlocks, jround, jsub>>

ReserveCw(w) ==
    LET c == Cw(sub[w])
        pa == [pendA EXCEPT ![w][c] = @ - Price * Markup]
        pr == [pendR EXCEPT ![w][c] = @ + Price * Markup]
    IN
    /\ pc[w] = "rCw" /\ Free(w, c)
    /\ IF Cur(w, c) >= Price * Markup THEN
          /\ avail' = [r \in Rows |-> avail[r] + pa[w][r]]
          /\ resv' = [r \in Rows |-> resv[r] + pr[w][r]]
          /\ owner' = Unlocked(w)
          /\ pendA' = [pendA EXCEPT ![w] = Zero]
          /\ pendR' = [pendR EXCEPT ![w] = Zero]
          /\ UNCHANGED <<spent, rebilled, pendSpent>>
          /\ resN' = [resN EXCEPT ![Op(w)] = @ + 1]
          /\ \/ /\ pc' = [pc EXCEPT ![w] = "sSlice"]
                /\ UNCHANGED faults
             \/ /\ faults < MaxFaults
                /\ faults' = faults + 1
                /\ pc' = [pc EXCEPT ![w] = IF Variant = "check-then-charge" THEN "rPeek" ELSE "rSlice"]
          /\ UNCHANGED done
       ELSE
          /\ Rollback(w)
          /\ pc' = [pc EXCEPT ![w] = "idle"]
          /\ done' = Next1(w)
          /\ UNCHANGED <<resN, faults>>
    /\ UNCHANGED <<sub, tries, seen, deadlocks, jround, jsub>>

TakeBack(p, R) ==
    [r \in Rows |-> IF r = ACCT THEN pendA[p][r] + SumOf([x \in R |-> avail[x]], R)
                    ELSE IF r \in R THEN pendA[p][r] - avail[r] ELSE pendA[p][r]]

Idle(p, R) == \A x \in R : owner[x] = NONE /\ avail[x] > 0

RefillAcct(w) ==
    /\ pc[w] = "fAcct" /\ Free(w, ACCT)
    /\ \E lower \in SUBSET {Slice(s) : s \in {t \in Subs : t < sub[w]}} :
          /\ Idle(w, lower)
          /\ (lower # {} => avail[ACCT] < Chunk)
          /\ owner' = Lock(w, {ACCT} \cup lower)
          /\ pendA' = [pendA EXCEPT ![w] = TakeBack(w, lower)]
    /\ pc' = [pc EXCEPT ![w] = "fSlice"]
    /\ UNCHANGED <<avail, resv, spent, rebilled, pendR, pendSpent, sub, done, tries, seen, resN, faults, deadlocks, jround, jsub>>

RefillSlice(w) ==
    LET r == Slice(sub[w]) IN
    /\ pc[w] = "fSlice" /\ Free(w, r)
    /\ \E upper \in SUBSET {Slice(s) : s \in {t \in Subs : t > sub[w]}} :
          /\ Idle(w, upper)
          /\ (upper # {} => avail[ACCT] < Chunk)
          /\ LET back == TakeBack(w, upper)
                 m == Min(Chunk, avail[ACCT] + back[ACCT])
                 moved == [back EXCEPT ![ACCT] = @ - m, ![r] = @ + m]
                 gotAny == m > 0 \/ back[ACCT] > 0
             IN
             /\ avail' = [x \in Rows |-> avail[x] + moved[x]]
             /\ owner' = Unlocked(w)
             /\ pendA' = [pendA EXCEPT ![w] = Zero]
             /\ tries' = [tries EXCEPT ![w] = @ + 1]
             /\ IF gotAny THEN
                   /\ pc' = [pc EXCEPT ![w] = IF Variant = "check-then-charge" THEN "rPeek" ELSE "rSlice"]
                   /\ UNCHANGED done
                ELSE
                   /\ pc' = [pc EXCEPT ![w] = "idle"]
                   /\ done' = Next1(w)
    /\ UNCHANGED <<resv, spent, rebilled, pendR, pendSpent, sub, seen, resN, faults, deadlocks, jround, jsub>>

SettleSlice(w) ==
    LET r == Slice(sub[w]) IN
    /\ pc[w] = "sSlice" /\ Free(w, r)
    /\ \E a \in Actuals :
          /\ owner' = Lock(w, {r})
          /\ pendA' = AddA(w, r, Price - a)
          /\ pendR' = [pendR EXCEPT ![w][r] = @ - Price]
          /\ pendSpent' = [pendSpent EXCEPT ![w] = <<a, a * Markup>>]
    /\ pc' = [pc EXCEPT ![w] = "sCw"]
    /\ UNCHANGED <<avail, resv, spent, rebilled, sub, done, tries, seen, resN, faults, deadlocks, jround, jsub>>

SettleCw(w) ==
    LET c == Cw(sub[w]) IN
    /\ pc[w] = "sCw" /\ Free(w, c)
    /\ LET pa == [pendA EXCEPT ![w][c] = @ + Price * Markup - pendSpent[w][2]]
           pr == [pendR EXCEPT ![w][c] = @ - Price * Markup]
       IN
       /\ avail' = [x \in Rows |-> avail[x] + pa[w][x]]
       /\ resv' = [x \in Rows |-> resv[x] + pr[w][x]]
    /\ spent' = spent + pendSpent[w][1]
    /\ rebilled' = rebilled + pendSpent[w][2]
    /\ owner' = Unlocked(w)
    /\ pendA' = [pendA EXCEPT ![w] = Zero]
    /\ pendR' = [pendR EXCEPT ![w] = Zero]
    /\ pendSpent' = [pendSpent EXCEPT ![w] = <<0, 0>>]
    /\ resN' = [resN EXCEPT ![Op(w)] = @ - 1]
    /\ pc' = [pc EXCEPT ![w] = "idle"]
    /\ done' = Next1(w)
    /\ UNCHANGED <<sub, tries, seen, faults, deadlocks, jround, jsub>>

JobStart ==
    /\ pc[JOBS] = "jIdle" /\ jround < JobRounds
    /\ \/ pc' = [pc EXCEPT ![JOBS] = "jAcct"] /\ UNCHANGED jsub
       \/ \E s \in Subs : pc' = [pc EXCEPT ![JOBS] = "cAcct"] /\ jsub' = s
    /\ UNCHANGED <<avail, resv, spent, rebilled, owner, pendA, pendR, pendSpent, sub, done, tries, seen, resN, faults, deadlocks, jround>>

Sweep ==
    /\ pc[JOBS] = "jAcct" /\ Free(JOBS, ACCT)
    /\ \E R \in SUBSET Slices :
          /\ Idle(JOBS, R)
          /\ LET back == TakeBack(JOBS, R) IN avail' = [x \in Rows |-> avail[x] + back[x]]
    /\ pc' = [pc EXCEPT ![JOBS] = "jIdle"]
    /\ jround' = jround + 1
    /\ UNCHANGED <<resv, spent, rebilled, owner, pendA, pendR, pendSpent, sub, done, tries, seen, resN, faults, deadlocks, jsub>>

CoverAcct ==
    /\ pc[JOBS] = "cAcct" /\ Free(JOBS, ACCT)
    /\ owner' = Lock(JOBS, {ACCT})
    /\ pc' = [pc EXCEPT ![JOBS] = "cSlice"]
    /\ UNCHANGED <<avail, resv, spent, rebilled, pendA, pendR, pendSpent, sub, done, tries, seen, resN, faults, deadlocks, jround, jsub>>

CoverSlice ==
    LET r == Slice(jsub)
        m == Min(Chunk, avail[ACCT])
    IN
    /\ pc[JOBS] = "cSlice" /\ Free(JOBS, r)
    /\ avail' = [avail EXCEPT ![ACCT] = @ - m, ![r] = @ + m]
    /\ owner' = Unlocked(JOBS)
    /\ pc' = [pc EXCEPT ![JOBS] = "jIdle"]
    /\ jround' = jround + 1
    /\ UNCHANGED <<resv, spent, rebilled, pendA, pendR, pendSpent, sub, done, tries, seen, resN, faults, deadlocks, jsub>>

Finished == (\A w \in Workers : pc[w] = "idle" /\ done[w] = Ops) /\ pc[JOBS] = "jIdle" /\ jround = JobRounds

Next ==
    \/ \E w \in Workers : Start(w) \/ Peek(w) \/ ReserveSlice(w) \/ ReserveAcct(w) \/ ReserveCw(w)
                          \/ RefillAcct(w) \/ RefillSlice(w) \/ SettleSlice(w) \/ SettleCw(w)
    \/ JobStart \/ Sweep \/ CoverAcct \/ CoverSlice
    \/ \E p \in Procs : DeadlockAbort(p)
    \/ (Finished /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars

NoOverspend == \A r \in Rows : avail[r] >= 0 /\ resv[r] >= 0

HardLimit ==
    /\ spent + SumOf(resv, Slices) <= Funding
    /\ avail[ACCT] + SumOf(avail, Slices) + SumOf(resv, Slices) + spent = Funding
    /\ SumOf(avail, Cws) + SumOf(resv, Cws) + rebilled = CwStart * Cardinality(Subs)

ReservedIsOpen ==
    \A s \in Subs :
        LET mine == {o \in OpIds : resN[o] > 0 /\ sub[o[1]] = s /\ o[2] = done[o[1]] + 1} IN
        /\ resv[Slice(s)] = Price * SumOf(resN, mine)
        /\ resv[Cw(s)] = Price * Markup * SumOf(resN, mine)

OnePerOp == \A o \in OpIds : resN[o] <= 1

NoDeadlock == deadlocks = 0

ReservationSparesAccount == \A w \in Workers : owner[ACCT] = w => pc[w] = "fSlice"

=============================================================================
