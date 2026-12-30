namespace IdleEvidence

inductive ThreadStatus where
  | idle | other
  deriving DecidableEq

inductive TurnStatus where
  | inProgress | completed | failed | interrupted | other
  deriving DecidableEq

abbrev Turns := Option (List (Option TurnStatus))

def lastStatus (turns : Turns) : Option TurnStatus :=
  (turns.bind List.getLast?).join

def terminal (status : Option TurnStatus) : Bool :=
  status == some .completed || status == some .failed || status == some .interrupted

def evidence (status : Option ThreadStatus) (turns : Turns) : Bool :=
  if (status.isSome && status != some .idle) || lastStatus turns == some .inProgress then false
  else status == some .idle || (turns.isSome && (turns == some [] || terminal (lastStatus turns)))

theorem active_thread_blocks (turns : Turns) : evidence (some .other) turns = false := by
  simp [evidence]

theorem active_last_turn_blocks (status : Option ThreadStatus) (turns : Turns)
    (h : lastStatus turns = some .inProgress) : evidence status turns = false := by
  simp [evidence, h]

theorem unknown_thread_requires_turn_evidence (turns : Turns) :
    evidence none turns = true ↔ turns = some [] ∨ terminal (lastStatus turns) = true := by
  cases turns with
  | none => simp [evidence, lastStatus, terminal]
  | some history =>
    cases history with
    | nil => simp [evidence, lastStatus]
    | cons first rest =>
      cases h : lastStatus (some (first :: rest)) with
      | none => simp [evidence, h, terminal]
      | some last =>
        cases last <;> simp [evidence, h, terminal]

#print axioms active_thread_blocks
#print axioms active_last_turn_blocks
#print axioms unknown_thread_requires_turn_evidence

end IdleEvidence
