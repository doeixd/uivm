---- MODULE OfflineQueueFixed ----
EXTENDS Naturals, Sequences

VARIABLES online, queue, inFlight, nextSeq, serverCommitted, wireToServer, wireAck, outOfOrder, spuriousConflict

Contains(seq, val) == \E i \in 1..Len(seq): seq[i] = val

Init ==
  /\ online = TRUE
  /\ queue = <<1>>
  /\ inFlight = <<>>
  /\ nextSeq = 2
  /\ serverCommitted = <<>>
  /\ wireToServer = <<>>
  /\ wireAck = <<>>
  /\ outOfOrder = FALSE
  /\ spuriousConflict = FALSE

\* Fixed: NEVER bypass a non-empty queue! Always append to queue, and if online flush in FIFO order.
ClientMutate ==
  /\ nextSeq <= 2
  /\ nextSeq' = nextSeq + 1
  /\ IF online /\ Len(queue) = 0 THEN
       /\ inFlight' = Append(inFlight, nextSeq)
       /\ wireToServer' = Append(wireToServer, nextSeq)
       /\ UNCHANGED queue
     ELSE IF online /\ Len(queue) > 0 THEN
       /\ LET all == Append(queue, nextSeq) IN
          /\ inFlight' = inFlight \o all
          /\ wireToServer' = wireToServer \o all
          /\ queue' = <<>>
     ELSE
       /\ queue' = Append(queue, nextSeq)
       /\ UNCHANGED <<inFlight, wireToServer>>
  /\ UNCHANGED <<online, serverCommitted, wireAck, outOfOrder, spuriousConflict>>

StartupFlush ==
  /\ online = TRUE
  /\ Len(queue) > 0
  /\ inFlight' = inFlight \o queue
  /\ wireToServer' = wireToServer \o queue
  /\ queue' = <<>>
  /\ UNCHANGED <<online, nextSeq, serverCommitted, wireAck, outOfOrder, spuriousConflict>>

DropConnection ==
  /\ online = TRUE
  /\ online' = FALSE
  /\ wireToServer' = <<>>
  /\ wireAck' = <<>>
  /\ queue' = inFlight \o queue
  /\ inFlight' = <<>>
  /\ UNCHANGED <<nextSeq, serverCommitted, outOfOrder, spuriousConflict>>

Reconnect ==
  /\ online = FALSE
  /\ online' = TRUE
  /\ inFlight' = inFlight \o queue
  /\ wireToServer' = wireToServer \o queue
  /\ queue' = <<>>
  /\ UNCHANGED <<nextSeq, serverCommitted, wireAck, outOfOrder, spuriousConflict>>

\* Fixed: server caches recent clientSeq acks and replays idempotently!
ServerProcess ==
  /\ Len(wireToServer) > 0
  /\ LET s == Head(wireToServer) IN
     /\ wireToServer' = Tail(wireToServer)
     /\ IF Contains(serverCommitted, s) THEN
          \* Idempotent ack replay — no conflict, no re-execution!
          /\ wireAck' = Append(wireAck, s)
          /\ UNCHANGED <<serverCommitted, outOfOrder, spuriousConflict>>
        ELSE
          /\ outOfOrder' = (outOfOrder \/ (Len(serverCommitted) > 0 /\ serverCommitted[Len(serverCommitted)] > s))
          /\ serverCommitted' = Append(serverCommitted, s)
          /\ wireAck' = Append(wireAck, s)
          /\ UNCHANGED spuriousConflict
  /\ UNCHANGED <<online, queue, inFlight, nextSeq>>

ClientReceiveAck ==
  /\ Len(wireAck) > 0
  /\ LET s == Head(wireAck) IN
     /\ wireAck' = Tail(wireAck)
     /\ inFlight' = SelectSeq(inFlight, LAMBDA x: x /= s)
  /\ UNCHANGED <<online, queue, nextSeq, serverCommitted, wireToServer, outOfOrder, spuriousConflict>>

Next ==
  \/ ClientMutate
  \/ StartupFlush
  \/ DropConnection
  \/ Reconnect
  \/ ServerProcess
  \/ ClientReceiveAck

FifoOrderPreserved == ~outOfOrder
NoSpuriousReplayConflict == ~spuriousConflict
====
