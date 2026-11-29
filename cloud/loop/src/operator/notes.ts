// The operator's notes for a Dev session (CYC-487): queued as events (`operator_note_queued`, `id` the action row's), sent
// at the front of the session's next turn, then `operator_note_delivered`. Events are only ever appended, so the
// engine's own saves of the run record cannot lose a note.

/** The events `pendingNotes` reads: a Dev turn asks the store for these only, not the whole log. */
export const NOTE_EVENTS = [
  "operator_note_queued",
  "operator_note_delivered",
  "operator_note_revoked",
];

/** The notes queued for `run` that no turn has taken yet and nobody has taken back: `id` is the action row's. */
export const pendingNotes = (
  events: { run: string; kind: string }[],
  run: string,
): { id: number; text: string }[] => {
  const queued = new Map<number, string>();
  for (const e of events) {
    if (e.run !== run) continue;
    const { id, text } = e as unknown as { id?: unknown; text?: unknown };
    if (typeof id !== "number") continue;
    if (e.kind === "operator_note_queued" && typeof text === "string") queued.set(id, text);
    else if (e.kind === "operator_note_delivered" || e.kind === "operator_note_revoked")
      queued.delete(id);
  }
  return [...queued].map(([id, text]) => ({ id, text }));
};

/** The notes as the first lines of Dev's prompt; empty when none. */
export const notesPrompt = (notes: { text: string }[]): string =>
  notes.map((n) => `${n.text}\n\n`).join("");

/** The turn that carried the notes is over: they are not sent again. */
export const markDelivered = async (
  store: { event: (run: string, kind: string, data?: Record<string, number>) => Promise<void> },
  run: string,
  notes: { id: number }[],
): Promise<void> => {
  for (const note of notes) await store.event(run, "operator_note_delivered", { id: note.id });
};
