// Run standalone with node test/media-metrics.mjs. No sockets or devices.
import assert from "node:assert/strict";
import { mock } from "node:test";
import { openRoom } from "../room.ts";

let socket;
const original = globalThis.WebSocket;
class FakeSocket {
  static OPEN = 1;
  readyState = 0;
  bufferedAmount = 0;
  constructor() {
    socket = this;
  }
  sent = [];
  send(data) {
    this.sent.push(JSON.parse(data));
  }
  close() {}
}
const tick = () => new Promise((resolve) => setImmediate(resolve));
const mind = {
  cd: () => ({
    append: async () => {},
    subscribe: async () => ({ [Symbol.dispose]() {} }),
  }),
  calls: {
    async phoneLeg({ audio, leg }) {
      assert.equal(audio, "L16/16000");
      assert.match(leg, /^line-/);
      return { wsUrl: "unused" };
    },
  },
};
async function open(direction = "in", hooks = { audio() {} }) {
  const room = await openRoom(mind, {
    path: "/test",
    number: "",
    direction,
    ringing: direction === "in",
    choice: { voice: "voice-gemini", voiceSource: "room" },
    hooks,
  });
  await tick();
  return room;
}
async function connect() {
  socket.readyState = 1;
  socket.onopen();
  await tick();
}
const blank = Buffer.alloc(1920).toString("base64");
try {
  globalThis.WebSocket = FakeSocket;
  // An inbound line carries little-endian PCM to the adapter and L16 to the room.
  // Equal bytes within a sample would conceal a missing or double byte swap.
  const played = [];
  const incoming = await open("in", {
    audio: (pcm, ms, playsUntil) => played.push([pcm, ms, playsUntil]),
    clear() {},
  });
  const pcm = Buffer.alloc(640);
  const l16 = Buffer.alloc(640);
  for (let i = 0; i < 320; i++) {
    pcm.writeInt16LE(i - 160, 2 * i);
    l16.writeInt16BE(i - 160, 2 * i);
  }
  await connect();
  assert.equal(socket.sent.length, 0);
  incoming.answered();
  incoming.mic(pcm.toString("base64"));
  assert.deepEqual(socket.sent[0].start.media_format, {
    encoding: "L16",
    sample_rate: 16000,
    channels: 1,
  });
  const payload = l16.toString("base64");
  assert.equal(socket.sent[1].media.payload, payload);
  const receive = (event) => socket.onmessage({ data: JSON.stringify(event) });
  const audio = { event: "media", media: { payload } };
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
  try {
    receive(audio);
    receive(audio);
    assert.deepEqual(played, [
      [pcm.toString("base64"), 20, 1_020],
      [pcm.toString("base64"), 20, 1_040],
    ]);
    receive({ event: "mark", mark: "tail" });
    mock.timers.tick(39);
    assert.equal(socket.sent.length, 2);
    mock.timers.tick(1);
    assert.equal(socket.sent[2].mark, "tail");
    receive(audio);
    receive({ event: "mark", mark: "discarded" });
    receive({ event: "clear" });
    mock.timers.tick(100);
    assert.equal(socket.sent.length, 3);
  } finally {
    mock.timers.reset();
  }
  await incoming.end("test");
  receive(audio);
  assert.equal(played.length, 3);

  // An ordinary departure must leave other contributors and greetings alone.
  const live = [],
    retired = [];
  const active = await open("in", {
    audio: (_pcm, _ms, _until, source) => live.push(source?.liveSource),
    retireLive: (id) => retired.push(id),
    clear: () => assert.fail("a departure must not clear the line"),
    rejoined() {},
  });
  await connect();
  active.answered();
  assert.equal(socket.sent[0].start.liveSources, true);
  const a = "a".repeat(36),
    b = "b".repeat(36);
  const stream = (liveSource) => receive({ event: "media", media: { payload, liveSource } });
  stream(a);
  stream(b);
  receive(audio);
  stream(a);
  assert(live[0] && live[1] && live[0] !== live[1]);
  assert.deepEqual(live.slice(2), [undefined, live[0]]);
  receive({ event: "retire", liveSource: a });
  receive({ event: "retire", liveSource: a });
  assert.deepEqual(retired, [live[0]]);
  const old = socket;
  old.onclose({ code: 1006 });
  assert.deepEqual(retired, [live[0], live[1]]);
  await tick();
  await connect();
  stream(b);
  assert(live[4] && live[4] !== live[1]);
  old.onmessage({ data: JSON.stringify({ event: "retire", liveSource: b }) });
  assert.equal(retired.length, 2);
  await active.end("test");
  assert.deepEqual(retired, [live[0], live[1], live[4]]);

  const clock = globalThis.performance;
  let now = 0;
  try {
    globalThis.performance = { now: () => now };
    // Immediate pickup, before the room takes the line. The voice must hear
    // the first words once, in order, after the start event.
    const quick = await open("out");
    await quick.ringing();
    await tick();
    quick.mic(blank);
    quick.answered();
    const frame = (i) => Buffer.alloc(1920, i).toString("base64");
    for (let i = 1; i <= 33; i++) {
      now += 60;
      quick.mic(frame(i));
    }
    assert.equal(socket.sent.length, 0);
    await connect();
    quick.mic(frame(34));
    assert.equal(socket.sent[0].event, "start");
    assert.deepEqual(
      socket.sent.slice(1).map(({ media }) => [media.chunk, media.payload]),
      Array.from({ length: 34 }, (_, i) => [String(i + 1), frame(i + 1)]),
    );
    assert.equal(quick.stats.media.startupBuffered, 33);
    assert.equal(quick.stats.media.startupSent, 33);
    assert.equal(quick.stats.micFramesDropped, 1);
    assert.equal(quick.stats.media.beforeAnswer, 1);
    await quick.end("test");

    const late = await open();
    late.answered();
    late.mic(blank);
    now += 2500;
    late.mic(frame(1));
    await connect();
    assert.equal(late.stats.media.beforeOpen, 1);
    assert.equal(late.stats.media.startupSent, 1);
    assert.equal(socket.sent[1].media.payload, frame(1));
    await late.end("test");

    const abandoned = await open();
    abandoned.answered();
    abandoned.mic(blank);
    await abandoned.end("test");
    await connect();
    assert.equal(abandoned.stats.media.beforeOpen, 1);
    assert.equal(abandoned.stats.micFramesDropped, 1);
    assert.equal(socket.sent.length, 0);

    const early = await open("out");
    await early.ringing();
    await connect();
    assert.equal(socket.sent.length, 0);
    early.answered();
    assert.deepEqual(
      socket.sent.map((m) => m.event),
      ["start"],
    );
    await early.end("test");
  } finally {
    globalThis.performance = clock;
  }

  for (const startup of [true, false]) {
    const room = await open();
    if (!startup) await connect();
    room.answered();
    for (let i = 1; i <= 390; i++) {
      if (startup && i === 64) await connect();
      socket.bufferedAmount = !startup && i >= 149 && i <= 171 ? 128001 : 0;
      room.mic(blank);
    }
    const { micFramesSent, micFramesDropped, media } = room.stats;
    assert.deepEqual([micFramesSent, micFramesDropped, media.maxDropRun], [367, 23, 23]);
    assert.deepEqual([media.beforeOpen, media.backlog], startup ? [23, 0] : [0, 23]);
    assert.equal(media.attempts, 1);
    assert.equal(media.peakBufferedBytes, startup ? 0 : 128001);
    assert.ok(media.firstDropMs !== null && media.lastDropMs >= media.firstDropMs);
    assert.ok(media.startMs !== null && media.firstSentMs >= media.startMs);
    assert.equal(media.firstSpeakerMs, null);
    socket.onmessage({ data: JSON.stringify({ event: "media", media: { payload: blank } }) });
    assert.ok(media.firstSpeakerMs !== null);
    await room.end("test");
  }
  const room = await open();
  room.mic(blank);
  await connect();
  room.answered();
  socket.bufferedAmount = 128000;
  room.mic(blank);
  socket.readyState = 2;
  room.mic(blank);
  socket.readyState = 1;
  socket.send = () => {
    throw new Error("test");
  };
  room.mic(blank);
  socket.send = () => {};
  room.mic(blank);
  const { beforeAnswer, disconnected, sendErrors, maxDropRun } = room.stats.media;
  assert.deepEqual(
    [beforeAnswer, disconnected, sendErrors, maxDropRun, room.stats.micFramesSent],
    [1, 1, 1, 1, 2],
  );
  await room.end("test");
} finally {
  globalThis.WebSocket = original;
}
