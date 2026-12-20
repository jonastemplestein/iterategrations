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
// An unavailable Calls service cannot transfer a phone to another worker.
let transferred = false;
await assert.rejects(
  openRoom(
    {
      ...mind,
      calls: {
        phoneLeg: async () => {
          throw new Error("Calls unavailable");
        },
      },
      stdlib: {
        phoneLeg: async () => {
          transferred = true;
        },
      },
    },
    options(),
  ),
  /Calls unavailable/,
);
assert.equal(transferred, false);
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

// A second mind connection replaces a stalled first move on the same phone.
// Old callbacks, history and errors must all leave the current subscription alone.
const said = (offset, text) => ({ type: "call/said", offset, payload: { text } });
for (const blocked of ["subscribe", "read"]) {
  for (const fail of [false, true]) {
    const transcript = [];
    const disposed = [];
    const gate = defer();
    const started = defer();
    const connection = (name) => {
      const hold = (at) => {
        if (name === "old" && blocked === at) {
          started.resolve();
          return gate.promise;
        }
      };
      const context = {
        append: async () => [],
        async subscribe({ target }) {
          context.emit = target;
          await hold("subscribe");
          return { [Symbol.dispose]: () => disposed.push(name) };
        },
        async readEvents() {
          await hold("read");
          const offset = name === "old" ? 3 : 2;
          return { events: [said(offset, name)], atHead: true, scannedThroughOffset: offset };
        },
      };
      return { ...mind, cd: () => context };
    };
    const initial = connection("initial");
    const old = connection("old");
    const live = connection("live");
    const call = await openRoom(initial, {
      ...options(),
      hooks: { said: (_, text) => transcript.push(text) },
    });
    initial.cd().emit([said(1, "first")]);
    const delayed = call.moveTo(old);
    await started.promise;
    await call.moveTo(live);
    if (fail) gate.reject(new Error("retired connection"));
    else gate.resolve();
    await delayed;
    old.cd().emit([said(3, "stale")]);
    live.cd().emit([said(3, "next")]);
    assert.deepEqual(transcript, ["first", "live", "next"]);
    const retired = fail && blocked === "subscribe" ? ["initial"] : ["initial", "old"];
    assert.deepEqual(disposed, retired);
    await call.end("done");
    assert.deepEqual(disposed, [...retired, "live"]);
  }
}

// A link can disappear after the announcement but before the first callback.
// A faster callback may already have advanced the cursor past the announcement.
for (const heard of [false, true]) {
  const ends = [];
  const reads = [];
  let end;
  let emit;
  const connection = () => ({
    ...mind,
    cd: () => ({
      async subscribe({ target }) {
        emit = target;
        return { [Symbol.dispose]() {} };
      },
      async append({ type, payload }) {
        if (heard) emit([said(42, "already heard")]);
        end = { type, offset: 43, payload: { leg: payload.leg, state: "ended", why: "hangup" } };
        return [{ type, payload, offset: 41 }];
      },
      async readEvents(after) {
        reads.push(after);
        return { events: [end], atHead: true, scannedThroughOffset: 43 };
      },
    }),
  });
  const call = await openRoom(connection(), {
    ...options(),
    hooks: { ended: (why) => ends.push(why), said() {} },
  });
  await call.moveTo(connection());
  assert.deepEqual(ends, ["hangup"]);
  assert.deepEqual(reads, [heard ? 42 : 41]);
  await call.end("done");
}
