---- MODULE CutParamsFixed ----
EXTENDS Naturals, Sequences

VARIABLES clientParam, clientEpoch, awaiting, displayedParam, serverParam, serverEpoch, toServer, toClient

Params == {1, 2, 3}
MaxEpoch == 3

Init ==
  /\ clientParam = 1
  /\ clientEpoch = 0
  /\ awaiting = FALSE
  /\ displayedParam = 1
  /\ serverParam = 1
  /\ serverEpoch = 0
  /\ toServer = <<>>
  /\ toClient = <<>>

ClientUpdateParams(p) ==
  /\ p /= clientParam
  /\ clientEpoch < MaxEpoch
  /\ Len(toServer) < 2
  /\ clientParam' = p
  /\ clientEpoch' = clientEpoch + 1
  /\ awaiting' = TRUE
  /\ toServer' = Append(toServer, [param |-> p, epoch |-> clientEpoch + 1])
  /\ UNCHANGED <<displayedParam, serverParam, serverEpoch, toClient>>

ServerBroadcast ==
  /\ Len(toClient) < 2
  /\ toClient' = Append(toClient, [param |-> serverParam, epoch |-> serverEpoch])
  /\ UNCHANGED <<clientParam, clientEpoch, awaiting, displayedParam, serverParam, serverEpoch, toServer>>

ServerHandleUpdate ==
  /\ Len(toServer) > 0
  /\ Len(toClient) < 2
  /\ LET msg == Head(toServer) IN
     /\ serverParam' = msg.param
     /\ serverEpoch' = msg.epoch
     /\ toServer' = Tail(toServer)
     /\ toClient' = Append(toClient, [param |-> msg.param, epoch |-> msg.epoch])
  /\ UNCHANGED <<clientParam, clientEpoch, awaiting, displayedParam>>

ClientReceiveFrame ==
  /\ Len(toClient) > 0
  /\ LET frame == Head(toClient) IN
     /\ toClient' = Tail(toClient)
     /\ IF frame.epoch < clientEpoch THEN
          \* Ignore stale frame from an earlier paramEpoch!
          UNCHANGED <<awaiting, displayedParam>>
        ELSE
          /\ awaiting' = FALSE
          /\ displayedParam' = frame.param
  /\ UNCHANGED <<clientParam, clientEpoch, serverParam, serverEpoch, toServer>>

Next ==
  \/ \E p \in Params: ClientUpdateParams(p)
  \/ ServerBroadcast
  \/ ServerHandleUpdate
  \/ ClientReceiveFrame

SettledMatchesCurrentParam ==
  awaiting \/ (displayedParam = clientParam)
====
