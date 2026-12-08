---------------------------- MODULE OutboxTrace ----------------------------
EXTENDS Outbox, TLC

CONSTANT Log

VARIABLE l

traceVars == <<vars, l>>

ConsistentSnap(s) ==
    /\ s.xmin <= s.xmax
    /\ \A x \in s.xip : s.xmin <= x /\ x < s.xmax
    /\ \A t \in Txns :
        /\ tx[t].state \in {"committed", "aborted"} => VisibleIn(tx[t].xid, s)
        /\ tx[t].state = "running" => ~VisibleIn(tx[t].xid, s)

Uid(r) == r.uid

Match(e) ==
    CASE e.op = "begin"       -> BeginAt(e.txn, e.xid)
      [] e.op = "insert"      -> /\ tx[e.txn].xid = e.xid
                                 /\ tx[e.txn].k + 1 = e.k
                                 /\ InsertAt(e.txn, e.seq)
      [] e.op = "commit"      -> Commit(e.txn)
      [] e.op = "abort"       -> Abort(e.txn)
      [] e.op = "connect"     -> /\ db.pos = e.pos
                                 /\ Connect
      [] e.op = "poll"        -> /\ IF relay.mem.hasTarget THEN e.target = relay.mem.target
                                                           ELSE ConsistentSnap(e.target)
                                 /\ PollAt(e.target)
                                 /\ [i \in 1..Len(relay'.batch) |-> Uid(relay'.batch[i])] = e.rows
      [] e.op = "publish"     -> /\ relay.batch # << >>
                                 /\ Uid(Head(relay.batch)) = e.uid
                                 /\ PublishOne
      [] e.op = "publishFail" -> PublishFails
      [] e.op = "save"        -> /\ relay.next = e.pos
                                 /\ SaveWrite
      [] e.op = "nosave"      -> SkipSave
      [] e.op = "crash"       -> Crash
      [] e.op = "deliver"     -> \E m \in inflight :
                                     /\ m.uid = e.uid
                                     /\ Receive(m, e.ack)
                                     /\ (applied'[e.uid] > applied[e.uid]) = e.applied

TraceInit == Init /\ l = 1

TraceNext == l <= Len(Log) /\ LET e == TLCEval(Log[l]) IN Match(e) /\ l' = l + 1

TraceSpec == TraceInit /\ [][TraceNext]_traceVars

CanContinue == l > Len(Log) \/ ENABLED TraceNext

NotDone == l <= Len(Log)
=============================================================================
