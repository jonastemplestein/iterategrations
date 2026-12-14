// Run standalone with node test/media-metrics.mjs. No sockets or devices.
import assert from "node:assert/strict";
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
  send() {}
  close() {}
}
const tick = () => new Promise((resolve) => setImmediate(resolve));
const mind = {
  cd: () => ({
    append: async () => {},
    subscribe: async () => ({ [Symbol.dispose]() {} }),
  }),
  stdlib: { phoneLeg: async () => ({ wsUrl: "unused" }) },
};
async function open() {
  const room = await openRoom(mind, {
    path: "/test",
    number: "",
    direction: "in",
    ringing: true,
    choice: { voice: "voice-gemini", voiceSource: "room" },
    hooks: { audio() {} },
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
  for (const startup of [true, false]) {
    const room = await open();
    if (!startup) await connect();
    room.answered();
    for (let i = 1; i <= 390; i++) {
      if (startup && i === 24) await connect();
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
