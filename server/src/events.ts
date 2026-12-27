import { EventEmitter } from "node:events";

/** In-process pub/sub per user, read by the SSE endpoint. Assumes a single server instance. */
const bus = new EventEmitter();
bus.setMaxListeners(0);
export type LiveEvent = { type: "cart" | "order"; data: unknown };
export const publish = (userId: string, e: LiveEvent) => void bus.emit(userId, e);
export function subscribe(userId: string, fn: (e: LiveEvent) => void) {
  bus.on(userId, fn);
  return () => void bus.off(userId, fn);
}
