// room-regression.ts — a call on a default line is a phone in the caller's room (room.ts): what
// the line and the room say to each other, someone on the call hanging the phone up, a voice or a
// phone that is lost mid-call coming back, and the facts of a call whose link to the mind was
// lost. Over the pretend bridge and a pretend room.
import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { mock } from "node:test";
import { setImmediate } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "./pretend-mind.ts";
import { pretendRoomMind } from "./pretend-room.ts";

const dir = mkdtempSync(join(tmpdir(), "phone-room-"));
const passwords = join(dir, "passwords");
mkdirSync(passwords);
const line = "447700900010";
const member = "447700900001";
const stranger = "447700900002";
const testLine = "447700900003";
writeFileSync(join(passwords, line), "fake\n");
Object.assign(process.env, {
  PHONE_CALLS_BIN: join(import.meta.dirname, "fake-bridge.mjs"),
  FAKE_BRIDGE_MANUAL_DIAL: "1",
  FAKE_BRIDGE_CONTROL: join(dir, "control-{line}.jsonl"),
  FAKE_BRIDGE_LOG: join(dir, "log-{line}.jsonl"),
  PHONE_SIP_NUMBERS: `+${line}`,
  PHONE_SIP_PASSWORD_DIR: passwords,
  PHONE_CALLS_MEMBERS: JSON.stringify({ [member]: "Sam" }),
  PHONE_CALLS_ANSWER_WITH: JSON.stringify({ [member]: "Hello Sam." }),
  PHONE_CALLS_ANSWER_STRANGERS: "1",
  PHONE_CALLS_STRANGER_MAIL_TO: "grace@example.org",
  PHONE_CALLS_STRANGER_MAIL_FROM: "phone@example.com",
  PHONE_CALLS_TEST_LINES: `+${testLine}`,
});
const lineSays = (event: Record<string, unknown>) =>
  appendFileSync(join(dir, `control-${line}.jsonl`), `${JSON.stringify(event)}\n`);
const heard = (): Record<string, any>[] => {
  const path = join(dir, `log-${line}.jsonl`);
  return existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((said) => JSON.parse(said))
    : [];
};
const samples = (...bytes: number[]) => Buffer.from(bytes).toString("base64");
const moment = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

try {
  let preferred = "voice-openai";
  const rooms = pretendRoomMind(async () => preferred);
  const mind = rooms.mind;
  const mails: Record<string, string>[] = [];
  const kept: string[] = [];
  const api = {
    ...rooms.itx,
    files: {
      get: (path: string) => ({
        put: async () => void kept.push(path),
        url: async () => ({ url: "https://example.org/recording", expiresAt: "later" }),
      }),
    },
    email: { send: async (mail: Record<string, string>) => void mails.push(mail) },
  };
  const { default: provide } = await import("../calls-iterate.ts");
  const bridge = await provide({ itx: api as never });
  await until("registered", () => bridge.lines().every((each) => each.ready));
  const connections = mind.events.filter((e) => e.type === "phone-calls/room-bridge-connected");
  assert.equal(connections.length, 1);
  assert.equal(connections[0]?.path, "/integrations/phone-calls");
  assert.deepEqual(connections[0]?.payload, {});
  const room = `/agents/voice/phone-${member}`;
  const preview = (await bridge.routing({ from: "+" + member }))[0]!;
  assert.ok(
    "voice" in preview && preview.voice === "voice-openai" && preview.voiceSource === "room",
  );
  assert.equal(rooms.sockets().length, 0);
  const on = (type: string) => mind.events.filter((e) => e.path === room && e.type === type);
  const phones = (state: string) =>
    on("call/phone-changed").filter((e) => e.payload.state === state);
  const ended = () => mind.events.filter((e) => e.type === "phone-calls/call-ended");
  const end = async () => {
    const count = ended().length;
    bridge.hangup(bridge.status()!.callId);
    await until("call ended", () => ended().length > count);
    for (const wait of mind.waits) wait.answer();
  };

  // A CALL COMES IN. The phone rings in the caller's room with its opening, the voice is asked
  // for with the call's brief, and the line is picked up once the voice is on the call.
  lineSays({ event: "incoming", callId: "in-1", number: member });
  await until("picked up", () => heard().some((e) => e.answer === "in-1"));
  const phone = phones("ringing")[0]!.payload;
  assert.deepEqual(
    [phone.direction, phone.number, phone.opening],
    ["in", `+${member}`, "Hello Sam."],
  );
  const asked = on("voice/session-requested")[0]!.payload;
  assert.equal(asked.endOnGoodbye, true, "a phone call ends on an exchanged goodbye");
  assert.equal(asked.facet, "voice-openai");
  assert.equal(bridge.status()?.voiceSource, "room");
  assert.equal(bridge.status()?.voice, "voice-openai");
  assert.match(asked.instructions, /rang this mind's phone number/);
  assert.deepEqual(rooms.created, [room], "the caller's agent is started once");
  await until("the call is up", () => bridge.status()?.answered);
  const answered = () => mind.events.filter((e) => e.type === "phone-calls/call-answered");
  const first = await until("the first answer fact", () => answered()[0]);
  assert.equal(first.payload.phoneLeg, phone.leg);
  assert.equal(bridge.status()?.phoneLeg, phone.leg);
  const socket = rooms.sockets().at(-1)!;
  const start = await until("the stream starts", () =>
    socket.sent.find((m) => m.event === "start"),
  );
  assert.equal(start.start.liveSources, true);

  const reconnect = async () => {
    const pending = Promise.withResolvers<Disposable>();
    await provide({
      itx: {
        ...api,
        cd: (path: string) => ({ ...api.cd(path), subscribe: () => pending.promise }),
      } as never,
    });
    return pending;
  };
  const pendingMove = await reconnect();
  await provide({ itx: api as never });
  await setImmediate();
  pendingMove.reject(new Error("superseded move"));
  await setImmediate();
  assert.deepEqual(start.start.media_format, { encoding: "L16", sample_rate: 16000, channels: 1 });
  assert.equal(on("voice/say").length, 0, "the opening is the room's to say");

  // The person's audio goes to the room and the room's to the line, each 16-bit sample in the
  // other's byte order; the line plays it as it comes, and drops it when the room takes it back.
  lineSays({ event: "mic", callId: "in-1", pcm: samples(1, 2, 3, 4) });
  const up = await until("the room hears the line", () =>
    socket.sent.find((m) => m.event === "media"),
  );
  assert.equal(up.media.payload, samples(2, 1, 4, 3));
  socket.says({ event: "media", media: { payload: samples(5, 6, 7, 8) } });
  const key = "94f52315-32d4-4b95-a3ab-962ae4acbb47";
  socket.says({
    event: "media",
    media: { payload: samples(1, 2), liveSource: key, withoutLive: samples(3, 4) },
  });
  socket.says({ event: "retire", liveSource: key });
  socket.says({ event: "clear" });
  await until("the line clears", () => heard().some((e) => e.clear));
  assert.deepEqual(
    heard().find((e) => e.pcm),
    { callId: "in-1", pcm: samples(6, 5, 8, 7), last: true },
  );
  const tagged = heard().find((e) => e.liveSource);
  assert(tagged && tagged.callId === "in-1" && tagged.liveSource !== key);
  assert.equal(tagged.withoutLive, samples(4, 3));
  assert.deepEqual(
    heard().find((e) => e.retireLive),
    { callId: "in-1", retireLive: tagged.liveSource },
  );
  assert.deepEqual(
    heard().find((e) => e.clear),
    { callId: "in-1", clear: true },
  );

  assert.equal(bridge.status()?.phoneLeg, phone.leg);
  assert.ok(!heard().some((cmd) => cmd.hangup), "retired move hung up a live call");

  // SOMEONE ON THE CALL HANGS THE PHONE UP (a member on the call's page, or the voice agent after
  // the goodbyes, which ends the call): the line hangs up, and what was said is the call's record.
  rooms.said(room, { actor: `phone:${String(phone.leg)}`, name: `+${member}` }, "Is anyone there?");
  rooms.said(room, { actor: "agent:voice-openai", name: "voice-openai" }, "Yes, hello.", true);
  mind.say(room, [
    { type: "call/phone-changed", payload: { leg: phone.leg, state: "ended", why: "hangup" } },
  ]);
  await until("the line hangs up", () => ended().length === 1);
  for (const wait of mind.waits) wait.answer();
  assert.equal(ended()[0]!.payload.transcript, "Person: Is anyone there?\nVoice: Yes, hello.");
  assert.equal(ended()[0]!.payload.streamPath, room);
  assert.equal(ended()[0]!.payload.voice, "voice-openai");
  assert.equal(ended()[0]!.payload.voiceSource, "room");

  // A VOICE THAT FAILS MID-CALL is brought back and apologises. Nobody had said anything, so it
  // says the opening again. A voice that someone on the call ended stays ended, and the call up.
  preferred = "voice-gemini";
  lineSays({ event: "incoming", callId: "in-2", number: member });
  await until("the second call is up", () => {
    const status = bridge.status();
    return status?.callId === "in-2" && status.answered;
  });
  // Both calls used this line. Only the second caller can contribute to its new socket.
  const againSocket = rooms.sockets().at(-1)!;
  assert.notEqual(againSocket, socket);
  lineSays({ event: "mic", callId: "in-1", pcm: samples(9, 8) });
  lineSays({ event: "mic", pcm: samples(7, 6) });
  lineSays({ event: "mic", callId: "", pcm: samples(5, 4) });
  lineSays({ event: "mic", callId: "in-2", pcm: samples(1, 0) });
  const incomingAudio = () =>
    againSocket.sent.filter((m) => m.event === "media").map((m) => m.media.payload);
  await until("the new caller's own samples", () => incomingAudio().includes(samples(0, 1)));
  assert.deepEqual(incomingAudio(), [samples(0, 1)]);
  rooms.endVoice(room, "the provider closed the session");
  await until("the voice is asked for again", () => on("voice/session-requested").length === 3);
  const apology = await until("it apologises", () => on("voice/say")[0]);
  assert.equal(apology.payload.text, "I do apologise, the line dropped for a moment. Hello Sam.");
  rooms.endVoice(room, "requested");
  await moment(150);
  assert.equal(on("voice/session-requested").length, 3);
  assert.equal(bridge.status()?.callId, "in-2");

  // THE ROOM LOSES THE PHONE (its socket closed and the room ended it): the phone joins again
  // with no opening, its stream starts at once, and the voice comes back with it.
  // A change during the call should only affect the NEXT call.
  preferred = "voice-openai";
  const lost = phones("ringing").at(-1)!.payload.leg;
  assert.notEqual(lost, phone.leg);
  assert.equal(answered().at(-1)?.payload.phoneLeg, lost);
  assert.equal(bridge.status()?.phoneLeg, lost);
  mind.say(room, [
    { type: "call/phone-changed", payload: { leg: lost, state: "ended", why: "closed (1006)" } },
  ]);
  const again = await until("the phone joins again", () => {
    const last = phones("ringing").at(-1)!.payload;
    return last.leg !== lost && last;
  });
  assert.equal(again.opening, undefined);
  await until("its stream starts", () =>
    rooms
      .sockets()
      .at(-1)!
      .sent.some((m) => m.event === "start"),
  );
  assert.ok(rooms.sockets().at(-1) !== rooms.sockets().at(-2));
  assert.equal(bridge.status()?.phoneLeg, again.leg);
  assert.equal(answered().at(-1)?.payload.phoneLeg, lost);
  await until("the voice apologises again", () => on("voice/say").length === 2);
  assert.deepEqual(
    on("voice/session-requested")
      .slice(1)
      .map((e) => e.payload.facet),
    ["voice-gemini", "voice-gemini", "voice-gemini"],
  );
  // the agent has each call's brief once, and a short note each time something came back
  const notes = on("events.iterate.com/agent/context-added").map((e) => String(e.payload.content));
  assert.equal(notes.filter((note) => note.startsWith("[call brief")).length, 2);
  assert.equal(notes.filter((note) => note.startsWith("[the same call")).length, 2);
  await end();
  assert.deepEqual(ended()[1]!.payload.activations, ["oai-2", "oai-3", "oai-4"]);

  // A CALL THE MIND PLACES. The phone is dialing in the room, with its opening, until the line
  // rings; the room says the opening once the person has said their hello.
  const dialing = bridge.call({ to: `+${member}`, opening: "Hello Sam, a word." });
  const dial = await until("dial", () => heard().find((cmd) => cmd.call));
  assert.ok(dial.callId, "dial must already carry the call ID");
  assert.equal(bridge.status()?.callId, dial.callId);
  for (const callId of [undefined, "in-2"]) {
    lineSays({ event: "failed", callId });
    lineSays({ event: "ringing", callId });
  }
  lineSays({ event: "ringing", callId: dial.callId });
  lineSays({ event: "answered", callId: dial.callId });
  const placed = await dialing;
  assert.equal(placed.callId, dial.callId);
  assert.equal(placed.streamPath, room);
  await until("it rings in the room", () =>
    phones("ringing").some((e) => e.payload.direction === "out"),
  );
  assert.equal(phones("dialing")[0]!.payload.opening, "Hello Sam, a word.");
  assert.equal(bridge.status()?.voice, "voice-openai");
  await until("its stream starts", () =>
    rooms
      .sockets()
      .at(-1)!
      .sent.some((m) => m.event === "start"),
  );
  assert.equal(on("voice/say").length, 2);

  bridge.dtmf(placed.callId, "2");
  const digit = await until("scoped digits", () => heard().find((cmd) => cmd.dtmf));
  assert.deepEqual(digit, { callId: placed.callId, dtmf: "2" });

  // A short call can have both goodbye captions before the first audio.
  // Neither an interrupted goodbye nor one followed by a desk question can end it.
  const live = rooms.sockets().at(-1)!;
  const leg = phones("dialing")[0]!.payload.leg;
  const farewell = () => {
    rooms.said(room, { actor: `phone:${String(leg)}`, name: "Sam" }, "Goodbye");
    rooms.said(room, { actor: "agent:voice-openai", name: "Voice" }, "Bye", true);
  };
  const play = () =>
    live.says({ event: "media", media: { payload: Buffer.alloc(640).toString("base64") } });
  const startAt = heard().length;
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  try {
    farewell();
    mock.timers.tick(100);
    play();
    live.says({ event: "clear" });
    mock.timers.tick(8_100);
    farewell();
    rooms.said(room, { actor: "desk", name: "Desk" }, "Wait, one more question");
    mock.timers.tick(8_100);
    rooms.said(room, { actor: "agent:voice-openai", name: "Voice" }, "Bye", true);
    mock.timers.tick(7_999);
    rooms.said(room, { actor: `phone:${String(leg)}`, name: "Sam" }, "Please wait");
    mock.timers.tick(8_100);
    farewell();
    mock.timers.tick(100);
    play();
    mock.timers.tick(2_519);
    play(); // the final frame extends the quiet deadline
    mock.timers.tick(2_520);
  } finally {
    mock.timers.reset();
  }
  await until("one final goodbye hangs up", () => ended().length === 3);
  for (const wait of mind.waits) wait.answer();
  assert.deepEqual(
    heard()
      .slice(startAt)
      .map((e) => (e.pcm ? "audio" : e.clear ? "clear" : Object.keys(e)[0])),
    ["audio", "clear", "audio", "audio", "hangup"],
  );
  assert.equal(ended()[2]!.payload.endedAfterGoodbyes, true);

  // A STRANGER'S MESSAGE is one fact and one mail for the call. A call from one of our own test
  // lines is carried the same way, and its facts and its mail say that it was a test.
  const facts = (type: string, from: string) =>
    mind.events.filter((e) => e.type === `phone-calls/${type}` && e.payload.from === `+${from}`);
  for (const caller of [stranger, testLine]) {
    preferred = "unsupported-voice";
    lineSays({ event: "incoming", callId: `in-${caller}`, number: caller });
    await until("the stranger's call is up", () => bridge.status()?.answered);
    assert.equal(bridge.status()?.voice, "voice-openai");
    assert.equal(bridge.status()?.voiceSource, "fallback");
    const recording = join(dir, "synthetic.wav");
    writeFileSync(recording, "fixture");
    lineSays({ event: "ended", callId: `in-${caller}`, answered: true, recording });
    await until("the message is mailed", () => mails.some((mail) => mail.subject.includes(caller)));
    assert.equal(existsSync(recording), false);
    assert.equal(kept.length, caller === stranger ? 0 : 1);
    assert.equal(Boolean(facts("call-ended", caller)[0]!.payload.recording), caller === testLine);
    for (const wait of mind.waits) wait.answer();
  }
  assert.deepEqual(
    mails.map((mail) => mail.subject),
    [
      `Phone message from +${stranger} on +${line}`,
      `[test] Phone message from +${testLine} on +${line}`,
    ],
  );
  assert.match(mails[1]!.text, /^THIS WAS A TEST: /);
  assert.doesNotMatch(mails[0]!.text, /TEST/);
  for (const type of ["call-received", "call-answered", "call-ended", "stranger-message"]) {
    assert.deepEqual(
      [
        facts(type, stranger).map((e) => e.payload.test),
        facts(type, testLine).map((e) => e.payload.test),
      ],
      [[undefined], [true]],
      type,
    );
  }

  // THE LINK TO THE MIND IS LOST AS A CALL COMES IN (a deploy of the mind closes it for a moment).
  // The call's receipt lands and its answer is lost; nothing after it can be written, and the
  // call is turned away. The next connection writes what the log has not: the call's receipt and
  // its end are each on it once.
  const ending = Promise.withResolvers<void>();
  const lostReceipt = Promise.withResolvers<never>();
  let gone = false;
  const away = () =>
    Promise.reject(new Error("Attempted to use RPC stub after it has been disposed."));
  const dropping = {
    ...api,
    cd: (path: string) => {
      const context = api.cd(path);
      return {
        ...context,
        append: async (...events: Parameters<typeof context.append>) => {
          if (events.some((event) => event.type === "phone-calls/call-ended")) {
            ending.resolve();
            return lostReceipt.promise;
          }
          if (gone) return away();
          gone = events.some((event) => event.type === "phone-calls/call-received");
          const written = await context.append(...events);
          return gone ? away() : written;
        },
      };
    },
  };
  await provide({ itx: dropping as never });
  lineSays({ event: "incoming", callId: "in-lost", number: member });
  await until("the call is turned away", () => heard().some((e) => e.reject === "in-lost"));
  const ofLost = (type: string) =>
    mind.events.filter((e) => e.type === `phone-calls/${type}` && e.payload.callId === "in-lost");
  await ending.promise;
  assert.deepEqual([ofLost("call-received").length, ofLost("call-ended").length], [1, 0]);
  await provide({ itx: api as never });
  // The old append fails only after the replacement has already replayed its queue.
  lostReceipt.reject(new Error("old link closed"));
  await until("the call's end is on the log", () => ofLost("call-ended").length === 1);
  assert.equal(ofLost("call-ended")[0]!.payload.answered, false);
  assert.equal(ofLost("call-received").length, 1);

  // A's voice fails to recover only after B has answered on the same line and in the same room.
  const recovery = Promise.withResolvers<never>();
  let requests = 0;
  let blockSetup: Promise<never> | undefined;
  const slow = {
    ...api,
    cd(path: string) {
      const context = api.cd(path);
      return {
        ...context,
        append: async (...events: Parameters<typeof context.append>) => {
          if (events[0]?.type === "voice/session-requested") {
            if (++requests === 2) return recovery.promise;
            if (blockSetup) return blockSetup;
          }
          return context.append(...events);
        },
      };
    },
  };
  await provide({ itx: slow as never });
  for (const callId of ["a", "b"]) {
    lineSays({ event: "incoming", callId, number: member });
    await until("answered " + callId, () => {
      const call = bridge.status();
      return call?.callId === callId && call.answered;
    });
    if (callId === "a") {
      rooms.endVoice(room, "interrupted");
      await until("waiting for A's replacement voice", () => requests === 2);
      await end();
    }
  }
  const next = rooms.sockets().at(-1)!;
  await until("B streaming", () => next.sent.some((m) => m.event === "start"));
  const before = heard().length;
  recovery.reject(new Error("A's delayed replacement failed"));
  await setImmediate();
  next.says({ event: "clear" });
  await until("B still controls the line", () => heard().some((e) => e.clear && e.callId === "b"));
  assert.ok(
    !heard()
      .slice(before)
      .some((e) => e.hangup),
    "stale recovery sent a hangup",
  );
  const hungUp = () =>
    heard()
      .slice(before)
      .some((e) => e.hangup);
  // Lose the replacement phone while its voice receipt is pending. The next attempt owns the line.
  const losePhone = () => {
    const leg = phones("ringing").at(-1)!.payload.leg;
    mind.say(room, [
      { type: "call/phone-changed", payload: { leg, state: "ended", why: "closed" } },
    ]);
  };
  const asks = on("voice/session-requested").length;
  const apologies = on("voice/say").length;
  const rejoin = rooms.holdNextVoice();
  losePhone();
  await until("first rejoin", () => on("voice/session-requested").length > asks);
  losePhone();
  await until("second rejoin", () => on("voice/say").length > apologies || hungUp());
  assert.equal(hungUp(), false, "lost replacement ended the next attempt");
  rejoin.reject(new Error("late receipt"));
  const currentMove = await reconnect();
  currentMove.reject(new Error("current connection failed"));
  await until("the active failure ends B", () => ended().some((e) => e.payload.callId === "b"));
  assert.deepEqual(
    heard()
      .slice(before)
      .filter((cmd) => cmd.hangup),
    [{ hangup: true, callId: "b" }],
  );
  await provide({ itx: slow as never });

  // A hang-up during incoming setup must decline the ring before the room can answer.
  const incoming = Promise.withResolvers<never>();
  blockSetup = incoming.promise;
  const beforeRing = requests;
  lineSays({ event: "incoming", callId: "waiting", number: member });
  await until("incoming voice setup", () => requests > beforeRing);
  assert.equal(bridge.hangup("waiting").hungUp, true);
  assert.equal(bridge.status(), null);
  incoming.reject(new Error("setup stopped"));
  await until("declined", () => heard().some((cmd) => cmd.reject === "waiting"));

  // While the voice is being prepared, cancel locally without dialing at all.
  const setup = Promise.withResolvers<never>();
  blockSetup = setup.promise;
  const prior = requests;
  const preparingCall = bridge.call({ to: `+${member}` });
  await until("voice setup", () => requests > prior);
  const preparingID = bridge.status()?.callId;
  assert.ok(preparingID);
  assert.deepEqual(bridge.hangup(preparingID), { hungUp: true, callId: preparingID });
  assert.equal(bridge.status(), null);
  setup.reject(new Error("setup stopped"));
  await assert.rejects(preparingCall, /setup stopped/);
  assert.ok(!heard().some((cmd) => cmd.callId === preparingID));
  blockSetup = undefined;

  // The line accepts cancellation before it reports ringing.
  const nextDial = bridge.call({ to: `+${member}` });
  const pending = await until("next dial", () => heard().filter((cmd) => cmd.call)[1]);
  assert.ok(pending.callId && pending.callId !== dial.callId);
  // Delayed actions for the previous call must not acquire the new dial's ID.
  for (const old of [placed.callId, preparingID, ""]) {
    assert.equal(bridge.dtmf(old, "9").sent, false);
    assert.equal(bridge.hangup(old).hungUp, false);
  }
  assert.equal(bridge.status()?.callId, pending.callId);
  assert.deepEqual(bridge.hangup(pending.callId), { hungUp: true, callId: pending.callId });
  await assert.rejects(nextDial, /could not be placed/);
  assert.deepEqual(heard().at(-1), { hangup: true, callId: pending.callId });
  assert.equal(heard().filter((cmd) => cmd.reject === "waiting").length, 1);
  assert.ok(!heard().some((cmd) => cmd.answer === "waiting" || cmd.callId === "waiting"));

  console.log(
    "PASS: a call in a room: ringing with its opening, the voice with the brief, audio both ways, hung up from the call, a failed voice and a lost phone come back, a placed call dials then rings, a stranger's message is one mail and a test line's says so, a call whose link was lost has its end on the log",
  );
  process.exit(0);
} catch (error) {
  console.error(error);
  process.exit(1);
}
