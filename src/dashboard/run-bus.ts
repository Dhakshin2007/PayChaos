import { EventEmitter } from "node:events";

export type RunBusEvent =
  | { type: "log"; line: string }
  | { type: "done"; result: unknown }
  | { type: "error"; message: string };

const emitters = new Map<string, EventEmitter>();
// Buffers every event per run so a client that connects to the SSE
// stream AFTER the run has already finished (a real race on fast,
// sub-100ms scenarios) still gets full replay instead of silently
// missing the "done" event and hanging forever.
const buffers = new Map<string, RunBusEvent[]>();
const finished = new Set<string>();

export function getRunEmitter(runId: string): EventEmitter {
  let em = emitters.get(runId);
  if (!em) {
    em = new EventEmitter();
    em.setMaxListeners(50);
    emitters.set(runId, em);
  }
  return em;
}

export function publish(runId: string, event: RunBusEvent) {
  const buf = buffers.get(runId) ?? [];
  buf.push(event);
  buffers.set(runId, buf);
  if (event.type === "done" || event.type === "error") finished.add(runId);
  getRunEmitter(runId).emit("event", event);
}

/** Replays everything published so far for this run, in order. */
export function replay(runId: string): RunBusEvent[] {
  return buffers.get(runId) ?? [];
}

export function isFinished(runId: string): boolean {
  return finished.has(runId);
}

export function cleanup(runId: string) {
  // Give any slow SSE subscriber a moment to catch the final event
  // before we drop the emitter and buffer.
  setTimeout(() => {
    emitters.delete(runId);
    buffers.delete(runId);
    finished.delete(runId);
  }, 30_000);
}
