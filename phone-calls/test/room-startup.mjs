import assert from "node:assert/strict";
import { openRoom } from "../room.ts";

const defer = Promise.withResolvers.bind(Promise);
const options = (signal) => ({
  direction: "out",
  path: "/test",
  number: "",
  ringing: false,
  choice: { voice: "voice-openai", voiceSource: "room" },
  hooks: {},
  setup: {},
  signal,
});
const first = defer();
const callback = defer();
const events = [];
const legs = [];
let handlesClosed = 0;
const ctx = {
  subscribe: () => callback.promise,
  append: async ({ type, payload }) => {
    const event = { type, payload, offset: events.length + 1 };
    events.push(event);
    if (type === "voice/session-requested") {
      events.push({
        offset: events.length + 1,
        type: "voice/session-changed",
        payload: { facet: payload.facet, phase: "live", session: "new" },
      });
    }
    return [event];
  },
  readEvents: async (after) => {
    assert.ok(after > 0);
    return { atHead: true, events: events.slice(after), scannedThroughOffset: events.length };
  },
};
const mind = {
  cd: () => ctx,
  stdlib: {
    phoneLeg: ({ leg }) => {
      legs.push(leg);
      return legs.length === 1 ? first.promise : Promise.resolve({ wsUrl: "unused" });
    },
  },
};
const request = options();
const room = await openRoom(mind, request);
assert.equal(legs.length, 2);
assert.equal(legs[0], legs[1]);
assert.ok(request.setup.pollMs >= request.setup.retryMs);
await room.voice("test", 1000);
assert.deepEqual(room.sessions, ["new"]);
await room.end("done");
assert.deepEqual(
  events.filter((e) => e.type === "call/phone-changed").map((e) => e.payload.state),
  ["dialing", "ended"],
);
first.resolve({ wsUrl: "too late" });
callback.resolve({
  [Symbol.dispose]() {
    handlesClosed++;
  },
});
await new Promise((r) => setImmediate(r));
assert.equal(handlesClosed, 1);
assert.equal(events.filter((e) => e.type === "voice/session-requested").length, 1);

// A caller cancels before the room was prepared. A late result cannot ring.
const stop = new AbortController();
const pending = defer();
const opening = openRoom(
  { ...mind, stdlib: { phoneLeg: () => pending.promise } },
  options(stop.signal),
);
stop.abort();
pending.resolve({ wsUrl: "unused" });
await assert.rejects(opening, { name: "AbortError" });
assert.equal(events.filter((e) => e.type === "call/phone-changed").length, 2);
