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

// Either the voice or the receipt for requesting it can arrive first.
for (const status of ["pending", "live", "ended", "accepted"]) {
  const receipt = defer();
  let deliver;
  const test = await openRoom(
    {
      calls: { phoneLeg: async () => ({ wsUrl: "unused" }) },
      cd: () => ({
        subscribe: async ({ target }) => {
          deliver = target;
          return { [Symbol.dispose]() {} };
        },
        append: async ({ type }) => (type === "voice/session-requested" ? receipt.promise : []),
      }),
    },
    { ...options(), hooks: { voiceEnded() {} } },
  );
  const requested = test.voice("test", 30);
  const phase = (phase) => ({
    type: "voice/session-changed",
    payload: { facet: "voice-openai", session: "next", phase },
  });
  if (status !== "pending") deliver([phase("live")]);
  if (status === "accepted") {
    receipt.resolve([]);
    await requested;
  } else {
    if (status === "ended") deliver([phase("ended")]);
    await assert.rejects(requested, status === "ended" ? /voice ended/ : /did not come/);
    receipt.reject(new Error("late write failure"));
  }
  if (status === "live" || status === "accepted") deliver([phase("ended")]);
  await test.end("done");
}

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
  calls: {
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
  { ...mind, calls: { phoneLeg: () => pending.promise } },
  options(stop.signal),
);
stop.abort();
pending.resolve({ wsUrl: "unused" });
await assert.rejects(opening, { name: "AbortError" });
assert.equal(events.filter((e) => e.type === "call/phone-changed").length, 2);
