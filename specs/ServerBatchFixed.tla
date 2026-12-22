---- MODULE ServerBatchFixed ----
EXTENDS Naturals

VARIABLES tableExists, committedCount, actor1, actor2, lockHolder

Init ==
  /\ tableExists = FALSE
  /\ committedCount = 0
  /\ actor1 = "idle"
  /\ actor2 = "idle"
  /\ lockHolder = 0

\* Serialized mutation queue (lockHolder = 0 -> acquire) + post-await re-verification!
Actor1Preflight ==
  /\ actor1 = "idle"
  /\ lockHolder = 0
  /\ IF tableExists THEN
       /\ actor1' = "rejected"
       /\ UNCHANGED lockHolder
     ELSE
       /\ actor1' = "authorized"
       /\ lockHolder' = 1
  /\ UNCHANGED <<tableExists, committedCount, actor2>>

Actor2Preflight ==
  /\ actor2 = "idle"
  /\ lockHolder = 0
  /\ IF tableExists THEN
       /\ actor2' = "rejected"
       /\ UNCHANGED lockHolder
     ELSE
       /\ actor2' = "authorized"
       /\ lockHolder' = 2
  /\ UNCHANGED <<tableExists, committedCount, actor1>>

\* Synchronous server.insert() can still run even while an async authorize holds the client queue!
SyncServerInsert ==
  /\ ~tableExists
  /\ tableExists' = TRUE
  /\ committedCount' = committedCount + 1
  /\ UNCHANGED <<actor1, actor2, lockHolder>>

Actor1Commit ==
  /\ actor1 = "authorized"
  /\ lockHolder = 1
  /\ lockHolder' = 0
  /\ IF tableExists THEN
       \* Re-verify state synchronously right before commit -> rejects cleanly!
       /\ actor1' = "rejected"
       /\ UNCHANGED <<tableExists, committedCount>>
     ELSE
       /\ tableExists' = TRUE
       /\ committedCount' = committedCount + 1
       /\ actor1' = "committed"
  /\ UNCHANGED actor2

Actor2Commit ==
  /\ actor2 = "authorized"
  /\ lockHolder = 2
  /\ lockHolder' = 0
  /\ IF tableExists THEN
       /\ actor2' = "rejected"
       /\ UNCHANGED <<tableExists, committedCount>>
     ELSE
       /\ tableExists' = TRUE
       /\ committedCount' = committedCount + 1
       /\ actor2' = "committed"
  /\ UNCHANGED actor1

Next ==
  \/ Actor1Preflight
  \/ Actor2Preflight
  \/ SyncServerInsert
  \/ Actor1Commit
  \/ Actor2Commit

NoDuplicateInsertCommit == committedCount <= 1
====
