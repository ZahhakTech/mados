------------------------------- MODULE Outbox -------------------------------
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
    Writes,
    BatchSize,
    MaxFaults,
    MaxPromotions,
    Variant

Variants == {"none", "memory-position", "past-oldest-running", "no-receipts",
             "txid-ids", "events-own-txn", "stuck-batch"}

ASSUME Variant \in Variants
ASSUME BatchSize \in Nat \ {0} /\ MaxFaults \in Nat /\ MaxPromotions \in Nat

W11 == <<1, 1>>
W21 == <<2, 1>>
W211 == <<2, 1, 1>>
W221 == <<2, 2, 1>>

Txns == 1..Len(Writes)
Uids == UNION { {<<t, k>> : k \in 1..Writes[t]} : t \in Txns }

Max2(a, b) == IF a >= b THEN a ELSE b
SetMax(S) == CHOOSE x \in S : \A y \in S : y <= x
SetMin(S) == CHOOSE x \in S : \A y \in S : x <= y

FirstXid == 3
Beginning == [xmin |-> FirstXid, xmax |-> FirstXid, xip |-> {}]

VisibleIn(x, s) == x < s.xmax /\ x \notin s.xip

NoAfter == <<0, 0>>
StartPosition == [base |-> Beginning, hasTarget |-> FALSE, target |-> Beginning, after |-> NoAfter]

VARIABLES
    db,
    replica,
    tx,
    relay,
    inflight,
    published,
    receipts,
    applied,
    processed,
    faults,
    promotions

vars == <<db, replica, tx, relay, inflight, published, receipts, applied, processed, faults, promotions>>

Finished == {x \in FirstXid..(db.nextXid - 1) : x \notin db.running}
Xmax == IF Finished = {} THEN FirstXid ELSE SetMax(Finished) + 1
Snap == [xmin |-> SetMin({x \in db.running : x < Xmax} \cup {Xmax}),
         xmax |-> Xmax,
         xip  |-> {x \in db.running : x < Xmax}]

IdOf(u, x, q) == IF Variant = "txid-ids" THEN <<x, q>> ELSE u

-----------------------------------------------------------------------------

XipOf(s) == IF Variant = "past-oldest-running" THEN {} ELSE s.xip
InRange(x, base) == x \in XipOf(base) \/ x >= base.xmax
Later(r, a) == r.xid > a[1] \/ (r.xid = a[1] /\ r.seq > a[2])
Key(r) == <<r.xid, r.seq>>
Before(a, b) == a.xid < b.xid \/ (a.xid = b.xid /\ a.seq < b.seq)

Selected(p, s) == {r \in db.rows : InRange(r.xid, p.base) /\ Later(r, p.after) /\ VisibleIn(r.xid, s)}

FirstRows(S, n) ==
    LET k == IF Cardinality(S) < n THEN Cardinality(S) ELSE n
    IN [i \in 1..k |-> CHOOSE r \in S : Cardinality({o \in S : Before(o, r)}) = i - 1]

Committed(r) == r.xid \notin db.running

Pending(r, p) ==
    IF p.hasTarget
    THEN IF VisibleIn(r.xid, p.target)
         THEN InRange(r.xid, p.base) /\ Later(r, p.after)
         ELSE InRange(r.xid, p.target)
    ELSE InRange(r.xid, p.base)

-----------------------------------------------------------------------------
Init ==
    /\ db = [gen |-> 0, nextXid |-> FirstXid, nextSeq |-> 1, running |-> {}, rows |-> {}, pos |-> StartPosition]
    /\ replica = [nextXid |-> FirstXid, nextSeq |-> 1, rows |-> {}, pos |-> StartPosition]
    /\ tx = [t \in Txns |-> [state |-> "idle", xid |-> 0, gen |-> 0, k |-> 0]]
    /\ relay = [pc |-> "down", gen |-> 0, mem |-> StartPosition, keep |-> FALSE,
                batch |-> << >>, found |-> 0, next |-> StartPosition]
    /\ inflight = {}
    /\ published = {}
    /\ receipts = {}
    /\ applied = [u \in Uids |-> 0]
    /\ processed = {}
    /\ faults = 0
    /\ promotions = 0

-----------------------------------------------------------------------------

BeginAt(t, x) ==
    /\ tx[t].state = "idle"
    /\ x >= db.nextXid
    /\ db' = [db EXCEPT !.nextXid = x + 1, !.running = @ \cup {x}]
    /\ tx' = [tx EXCEPT ![t] = [state |-> "running", xid |-> x, gen |-> db.gen, k |-> 0]]
    /\ UNCHANGED <<replica, relay, inflight, published, receipts, applied, processed, faults, promotions>>

InsertAt(t, q) ==
    /\ tx[t].state = "running"
    /\ tx[t].gen = db.gen
    /\ tx[t].k < Writes[t]
    /\ q >= db.nextSeq
    /\ LET k   == tx[t].k + 1
           own == Variant = "events-own-txn"
           x   == IF own THEN db.nextXid ELSE tx[t].xid
           r   == [xid |-> x, seq |-> q, uid |-> <<t, k>>, id |-> IdOf(<<t, k>>, x, q)]
       IN /\ db' = [db EXCEPT !.rows = @ \cup {r}, !.nextSeq = q + 1,
                              !.nextXid = IF own THEN @ + 1 ELSE @]
          /\ tx' = [tx EXCEPT ![t].k = k]
    /\ UNCHANGED <<replica, relay, inflight, published, receipts, applied, processed, faults, promotions>>

Commit(t) ==
    /\ tx[t].state = "running"
    /\ tx[t].gen = db.gen
    /\ tx[t].k = Writes[t]
    /\ db' = [db EXCEPT !.running = @ \ {tx[t].xid}]
    /\ tx' = [tx EXCEPT ![t].state = "committed"]
    /\ UNCHANGED <<replica, relay, inflight, published, receipts, applied, processed, faults, promotions>>

Abort(t) ==
    /\ tx[t].state = "running"
    /\ tx[t].gen = db.gen
    /\ db' = [db EXCEPT !.running = @ \ {tx[t].xid}, !.rows = {r \in @ : r.xid # tx[t].xid}]
    /\ tx' = [tx EXCEPT ![t].state = "aborted"]
    /\ UNCHANGED <<replica, relay, inflight, published, receipts, applied, processed, faults, promotions>>

-----------------------------------------------------------------------------

Dropped(keepMemory) ==
    [pc |-> "down", gen |-> relay.gen,
     mem |-> IF keepMemory THEN relay.mem ELSE StartPosition,
     keep |-> keepMemory, batch |-> << >>, found |-> 0, next |-> StartPosition]

Connect ==
    /\ relay.pc = "down"
    /\ relay' = [relay EXCEPT !.pc = "idle", !.gen = db.gen,
                              !.mem = IF relay.keep THEN relay.mem ELSE db.pos,
                              !.keep = (Variant = "memory-position")]
    /\ UNCHANGED <<db, replica, tx, inflight, published, receipts, applied, processed, faults, promotions>>

PollAt(s) ==
    /\ relay.pc = "idle"
    /\ relay.gen = db.gen
    /\ LET p     == relay.mem
           t     == IF p.hasTarget THEN p.target ELSE s
           batch == FirstRows(Selected(p, t), BatchSize)
           full  == Len(batch) = BatchSize
           next  == IF full
                    THEN [p EXCEPT !.hasTarget = TRUE, !.target = t,
                                   !.after = IF Variant = "stuck-batch" THEN p.after ELSE Key(batch[Len(batch)])]
                    ELSE [base |-> t, hasTarget |-> FALSE, target |-> Beginning, after |-> NoAfter]
       IN relay' = [relay EXCEPT !.pc = "publish", !.batch = batch, !.found = Len(batch), !.next = next]
    /\ db' = [db EXCEPT !.nextXid = Max2(@, s.xmax)]
    /\ UNCHANGED <<replica, tx, inflight, published, receipts, applied, processed, faults, promotions>>

PublishOne ==
    /\ relay.pc = "publish"
    /\ relay.batch # << >>
    /\ LET r == Head(relay.batch) IN
       /\ inflight' = inflight \cup {[uid |-> r.uid, id |-> r.id]}
       /\ published' = published \cup {r.uid}
    /\ relay' = [relay EXCEPT !.batch = Tail(@)]
    /\ UNCHANGED <<db, replica, tx, receipts, applied, processed, faults, promotions>>

PublishFails ==
    /\ relay.pc = "publish"
    /\ relay.found > 0
    /\ faults < MaxFaults
    /\ faults' = faults + 1
    /\ relay' = [relay EXCEPT !.pc = "idle", !.batch = << >>, !.found = 0, !.next = StartPosition]
    /\ UNCHANGED <<db, replica, tx, inflight, published, receipts, applied, processed, promotions>>

SaveWrite ==
    /\ relay.pc = "publish"
    /\ relay.batch = << >>
    /\ relay.gen = db.gen
    /\ db' = [db EXCEPT !.pos = relay.next]
    /\ relay' = [relay EXCEPT !.pc = "idle", !.mem = relay.next, !.found = 0, !.next = StartPosition]
    /\ UNCHANGED <<replica, tx, inflight, published, receipts, applied, processed, faults, promotions>>

SkipSave ==
    /\ relay.pc = "publish"
    /\ relay.batch = << >>
    /\ relay.found = 0
    /\ relay' = [relay EXCEPT !.pc = "idle", !.mem = relay.next, !.found = 0, !.next = StartPosition]
    /\ UNCHANGED <<db, replica, tx, inflight, published, receipts, applied, processed, faults, promotions>>

StaleFails ==
    /\ relay.pc \in {"idle", "publish"}
    /\ relay.gen # db.gen
    /\ relay.pc = "publish" => relay.batch = << >>
    /\ relay' = Dropped(Variant = "memory-position")
    /\ UNCHANGED <<db, replica, tx, inflight, published, receipts, applied, processed, faults, promotions>>

Crash ==
    /\ relay.pc # "down"
    /\ faults < MaxFaults
    /\ faults' = faults + 1
    /\ relay' = Dropped(FALSE)
    /\ UNCHANGED <<db, replica, tx, inflight, published, receipts, applied, processed, promotions>>

-----------------------------------------------------------------------------

Replicate ==
    /\ promotions < MaxPromotions
    /\ LET copy == [nextXid |-> db.nextXid, nextSeq |-> db.nextSeq,
                    rows |-> {r \in db.rows : Committed(r)}, pos |-> db.pos]
       IN /\ copy # replica
          /\ replica' = copy
    /\ UNCHANGED <<db, tx, relay, inflight, published, receipts, applied, processed, faults, promotions>>

Promote ==
    /\ promotions < MaxPromotions
    /\ promotions' = promotions + 1
    /\ db' = [gen |-> db.gen + 1, nextXid |-> replica.nextXid, nextSeq |-> replica.nextSeq,
              running |-> {}, rows |-> replica.rows, pos |-> replica.pos]
    /\ tx' = [t \in Txns |-> IF tx[t].state = "running" THEN [tx[t] EXCEPT !.state = "aborted"] ELSE tx[t]]
    /\ UNCHANGED <<replica, relay, inflight, published, receipts, applied, processed, faults>>

-----------------------------------------------------------------------------

Receive(m, ack) ==
    /\ m \in inflight
    /\ LET fresh == Variant = "no-receipts" \/ m.id \notin receipts IN
       /\ applied' = IF fresh THEN [applied EXCEPT ![m.uid] = @ + 1] ELSE applied
       /\ receipts' = IF Variant = "no-receipts" THEN receipts ELSE receipts \cup {m.id}
    /\ processed' = processed \cup {m.uid}
    /\ inflight' = IF ack THEN inflight \ {m} ELSE inflight
    /\ UNCHANGED <<db, replica, tx, relay, published, faults, promotions>>

-----------------------------------------------------------------------------
WriterStep ==
    \E t \in Txns : BeginAt(t, db.nextXid) \/ InsertAt(t, db.nextSeq) \/ Commit(t) \/ Abort(t)

RelayStep == Connect \/ PollAt(Snap) \/ PublishOne \/ SaveWrite \/ SkipSave \/ StaleFails

FaultStep == Crash \/ PublishFails \/ Replicate \/ Promote

ConsumerStep == \E m \in inflight : Receive(m, TRUE)

Next == WriterStep \/ RelayStep \/ FaultStep \/ ConsumerStep \/ (\E m \in inflight : Receive(m, FALSE))

Fairness == WF_vars(RelayStep) /\ WF_vars(ConsumerStep)

Spec == Init /\ [][Next]_vars
FairSpec == Spec /\ Fairness

-----------------------------------------------------------------------------

TypeOK ==
    /\ db.running \subseteq FirstXid..(db.nextXid - 1)
    /\ relay.pc \in {"down", "idle", "publish"}
    /\ published \subseteq Uids
    /\ processed \subseteq published
    /\ applied \in [Uids -> Nat]
    /\ \A t \in Txns : tx[t].state \in {"idle", "running", "committed", "aborted"}

NoPublishBeforeCommit == \A u \in published : tx[u[1]].state = "committed"

NoLoss ==
    \A r \in db.rows :
        Committed(r) =>
            \/ r.uid \in published
            \/ /\ Pending(r, db.pos)
               /\ (relay.pc # "down" /\ relay.gen = db.gen) => Pending(r, relay.mem)

Quiescent ==
    /\ db.running = {}
    /\ relay.pc = "idle"
    /\ relay.gen = db.gen
    /\ ~relay.mem.hasTarget
    /\ Selected(relay.mem, Snap) = {}
    /\ inflight = {}

AtLeastOnce == Quiescent => \A r \in db.rows : r.uid \in processed

ExactlyOnce ==
    /\ \A u \in Uids : applied[u] <= 1
    /\ Quiescent => \A u \in published : applied[u] = 1

InDb(u) == \E r \in db.rows : r.uid = u /\ Committed(r)

EventuallyPublished == \A u \in Uids : InDb(u) ~> (u \in published \/ ~InDb(u))

EventuallyDelivered == \A u \in Uids : InDb(u) ~> (u \in processed \/ ~InDb(u))

Bounded == \A u \in Uids : applied[u] <= 2
=============================================================================
