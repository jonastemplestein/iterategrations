// room.ts — A PHONE LINE AS A PHONE IN A CALL OF THE MIND'S.
//
// A call of an iterate mind is a ROOM (@repos/calls/media): a context whose call processors mix whoever
// is on it (people on a page, a voice AI, phones), write what each person says on the context's
// log, and show it all to a page that opens there. A phone provider in the cloud is a phone in
// such a room: it says the phone on the log and streams the line's audio over a socket that the
// room gives it. This file is that for a line whose bridge runs beside this process
// (`jeeves-phone line`), so a call on it is a call like any other the mind has:
//
//   itx.calls.phoneLeg({ callPath, leg, audio })     the room's call processors, and the address
//                                                      of the socket for this phone's audio
//   call/phone-changed { leg, state, … }              the phone as the room shows it: dialing,
//                                                      ringing, live, ended. `opening`: what the
//                                                      voice says first. The room says it at once
//                                                      to a caller, and to a person the mind rang
//                                                      once they have said their hello
//   voice/session-requested { facet, instructions }   the voice AI on the call
//   voice/say { text }                                 words for the voice to say exactly
//   the socket                                         `start` when the call is up, `media` both
//                                                      ways (16 kHz linear PCM), `clear`, `mark`
//
// What the room says back is on its log: `call/said` (each line of the transcript),
// `voice/session-changed`, `voice/ask-changed` (the voice asks the call's agent for something) and
// `call/phone-changed` again when someone in the room hangs this phone up.
//
// THE ROOM PACES WHAT THE LINE PLAYS: it holds back a voice's first audio just long enough that
// the line does not run dry, and takes back what is still queued when the person speaks over it
// (`clear`). So what comes from the socket is played as it comes.
import { randomUUID } from "node:crypto";

/** The voice AIs that a phone call can have (@repos/calls/media/voices), each with the fact that answers
 *  what it asks. */
export const VOICES = {
  "voice-gemini": { answer: "voice-gemini/answered" },
  "voice-gemini-duplex": { answer: "voice-gemini-duplex/answered" },
  "voice-openai": { answer: "voice-openai/commented" },
  "voice-grok": { answer: "voice-grok/answered" },
  "voice-muse": { answer: "voice-muse/answered" },
} as const;
export const isVoice = (value: unknown): value is Voice =>
  typeof value === "string" && Object.hasOwn(VOICES, value);
export type Voice = keyof typeof VOICES;

const PHONE_CHANGED = "call/phone-changed";
const SAID = "call/said";
const SESSION_REQUESTED = "voice/session-requested";
const SESSION_CHANGED = "voice/session-changed";
const ASK_CHANGED = "voice/ask-changed";
const SAY = "voice/say";

/** What the socket carries both ways: 16-bit linear PCM at 16 kHz, big-endian as RFC 3551 has it. */
const AUDIO = "L16/16000";
const BYTES_PER_MS = 32;
/** A socket address is good for five minutes (@repos/calls/media/routes.ts); one kept longer than this
 *  is asked for again. */
const ADDRESS_FRESH_MS = 120_000;
/** How often, and how far apart at first, the socket is tried: the room takes it once its own
 *  state has the phone, a moment after the fact is on the log. */
const SOCKET_TRIES = 6;
const SOCKET_RETRY_MS = 250;
/** The most of the person's audio that waits for a slow socket (bytes of JSON): past it a frame is
 *  dropped, so a stall is a gap and not a growing delay. */
const SOCKET_BACKLOG_BYTES = 128_000;
// Only between pickup and the very first socket. Bound both the amount of
// audio (60 ms frames) and its age in case RTP itself stalls.
const STARTUP_FRAMES = 40;
const STARTUP_MS = STARTUP_FRAMES * 60;
/** A move reads at most this many pages of 200 events from the gap. */
const MOVE_GAP_PAGES = 10;
/** How long the end of a call waits for the room's last lines of the transcript. */
const LAST_WORDS_MS = 1_500;

type RoomEvent = { type: string; payload: Record<string, unknown>; idempotencyKey?: string };
type Subscription = { [Symbol.dispose](): void };

/** A context of the mind's, as much of it as a room's phone uses. */
export type RoomContext = {
  facets: { get(name: "call"): { defaultVoice(): Promise<unknown> } };
  append(...events: RoomEvent[]): Promise<unknown>;
  subscribe(input: {
    name: string;
    consumes: string[];
    target: (events: unknown[]) => void;
  }): Promise<Subscription>;
  readEvents(
    afterOffset: number,
    limit: number,
  ): Promise<{ events: unknown[]; atHead: boolean; scannedThroughOffset: number }>;
};

/** The mind, as much of it as a room's phone uses. */
export type RoomMind = {
  cd(path: string): RoomContext;
  calls: {
    phoneLeg(input: { callPath: string; leg: string; audio?: string }): Promise<{ wsUrl: string }>;
  };
};

export type VoiceChoice = { voice: Voice; voiceSource: "line" | "room" | "sales" | "fallback" };

/** A phone asks for the same provider as the room's Add voice agent control.
 *  Limit how long a preference lookup can delay answering the phone. */
export async function roomVoice(mind: RoomMind, path: string): Promise<VoiceChoice> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const choice = await Promise.race([
      mind.cd(path).facets.get("call").defaultVoice(),
      new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), 1000))),
    ]);
    if (isVoice(choice)) return { voice: choice, voiceSource: "room" };
  } catch {
    // A voice preference lookup must not prevent the phone from being answered.
  } finally {
    clearTimeout(timer);
  }
  return { voice: "voice-openai", voiceSource: "fallback" };
}

/** What the room says to the line. */
export type RoomHooks = {
  /** 16 kHz mono PCM16 LE, duration, and the estimated end of playout in Unix milliseconds. */
  audio(
    pcm: string,
    ms: number,
    playsUntil: number,
    live?: { liveSource: string; withoutLive?: string },
  ): void;
  /** Retire only audio queued for this contributor on the current socket. */
  retireLive(source: string): void;
  /** Drop what the line has queued: the person spoke over it. */
  clear(): void;
  /** A line of the transcript. `by`: "person" (whoever is on this phone), "voice" (the AI), or the
   *  name of someone else on the call. */
  said(by: string, text: string): void;
  /** The voice asks the call's agent for something. */
  ask(id: string, request: string | undefined): void;
  /** A voice session that was on the call ended. "requested": someone on the call ended it, or
   *  the call itself ended; anything else is a failure. */
  voiceEnded(why: string): void;
  /** The room was reset under the call (its code was replaced) and has this phone's socket again:
   *  for `ms`, the person heard nothing and was not heard. */
  rejoined(ms: number): void;
  /** The room ended this phone: "hangup" (someone on the call hung it up), "ring-timeout", or what
   *  closed its socket when the room could not be reached again. The line's side decides what
   *  follows. */
  ended(why: string): void;
};

// Per room attachment. All times are monotonic offsets from openRoom entry.
function legMetrics() {
  return {
    attempts: 0,
    openMs: null as number | null,
    answerMs: null as number | null,
    startMs: null as number | null,
    firstMicMs: null as number | null,
    firstSentMs: null as number | null,
    firstSpeakerMs: null as number | null,
    firstDropMs: null as number | null,
    lastDropMs: null as number | null,
    maxDropRun: 0,
    peakBufferedBytes: 0,
    beforeAnswer: 0,
    beforeOpen: 0,
    startupBuffered: 0,
    startupSent: 0,
    disconnected: 0,
    backlog: 0,
    sendErrors: 0,
  };
}

/** Setup times survive even a call cancelled before the phone attaches. */
export type RoomSetup = Partial<
  Record<
    "addressMs" | "subscriptionMs" | "announcedMs" | "retryMs" | "pollMs" | "voiceRequestedMs",
    number
  >
>;

export type RoomPhone = {
  readonly choice: VoiceChoice;
  /** The phone's id in the room. */
  readonly leg: string;
  /** Every voice session this phone's call asked for and got, in order. */
  readonly sessions: string[];
  readonly stats: {
    micFramesSent: number;
    micFramesDropped: number;
    speakerChunks: number;
    speakerMs: number;
    socketDrops: number;
    media: ReturnType<typeof legMetrics>;
  };
  /** Asks for the voice AI and answers once it is on the call. `instructions`: what this call is. */
  voice(instructions: string | undefined, timeoutMs: number): Promise<void>;
  /** A call that the mind placed is ringing: the room shows it, and takes the phone's socket
   *  while it rings. */
  ringing(): Promise<void>;
  /** The call is up: the room hears the line and the line hears the room. */
  answered(): void;
  /** What the person says: 16 kHz mono PCM16 little-endian, base64. */
  mic(pcm: string): void;
  /** Words for the voice to say exactly. */
  say(text: string): Promise<void>;
  /** Answers what the voice asked. */
  answer(askId: string, text: string): Promise<void>;
  /** The line's side of the call is over: the phone leaves the room, with the reason. */
  end(why: string): Promise<void>;
  /** The lend's link to the mind was replaced: the room is read over the new one, from where the
   *  old one stopped. The socket is its own connection and stays. */
  moveTo(mind: RoomMind): Promise<void>;
};

/** Between the line's byte order (little-endian) and the socket's (big-endian), base64 both ways. */
function swapped(pcm: string): Buffer {
  const bytes = Buffer.from(pcm, "base64");
  const whole = bytes.subarray(0, bytes.length & ~1);
  whole.swap16();
  return whole;
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Puts a phone of this line into the call at `path`. `ringing`: the room shows it ringing and
 *  takes its socket (a call that came in); else it is "dialing" until `ringing()`. */
export async function openRoom(
  mind: RoomMind,
  options: {
    path: string;
    /** Who is on the line, as the room shows them: "+44…". */
    number: string;
    direction: "in" | "out";
    ringing: boolean;
    /** A sales policy or a selection kept across a reconnect. */
    choice?: VoiceChoice;
    opening?: string;
    hooks: RoomHooks;
    signal?: AbortSignal;
    setup?: RoomSetup;
  },
): Promise<RoomPhone> {
  const { path, number, direction, hooks } = options;
  let voiceAi: Voice;
  const leg = `line-${randomUUID().slice(0, 12)}`;
  const streamId = `stream-${leg}`;
  const sessions: string[] = [];
  const origin = performance.now();
  const elapsed = () => Math.round(performance.now() - origin);
  const media = legMetrics();
  let dropRun = 0;
  const stats = {
    media,
    micFramesSent: 0,
    micFramesDropped: 0,
    speakerChunks: 0,
    speakerMs: 0,
    socketDrops: 0,
  };
  let link = mind;
  let over = false;
  let started = false;
  let chunk = 0;
  let socket: WebSocket | null = null;
  /** Until when the line has audio of the room's to play, and the marks that wait for that. */
  let playsUntil = 0;
  const marks = new Set<ReturnType<typeof setTimeout>>();
  /** The wait for a voice session that was asked for, with the sessions that began since; and
   *  every session that has ended. */
  let waiting: { began: Set<string>; ready(): void; failed(error: Error): void } | null = null;
  const ended = new Set<string>();
  let lastWords: (() => void) | null = null;

  const send = (message: Record<string, unknown>) => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  };
  const startup: { pcm: string; at: number }[] = [];
  const drop = (why: "beforeAnswer" | "beforeOpen" | "disconnected" | "backlog", at: number) => {
    media[why]++;
    media.firstDropMs ??= at;
    media.lastDropMs = at;
    media.maxDropRun = Math.max(media.maxDropRun, ++dropRun);
    stats.micFramesDropped++;
  };
  const discardStartup = () => {
    for (const frame of startup) drop("beforeOpen", frame.at);
    startup.length = 0;
  };
  const sendMic = (pcm: string, bufferedAt?: number) => {
    const buffered = socket?.bufferedAmount ?? 0;
    media.peakBufferedBytes = Math.max(media.peakBufferedBytes, buffered);
    if (!started) return drop("beforeAnswer", elapsed());
    if (socket?.readyState !== WebSocket.OPEN) return drop("disconnected", bufferedAt ?? elapsed());
    if (buffered > SOCKET_BACKLOG_BYTES) return drop("backlog", bufferedAt ?? elapsed());
    dropRun = 0;
    chunk += 1;
    const payload = swapped(pcm).toString("base64");
    try {
      send({
        event: "media",
        stream_id: streamId,
        media: { track: "inbound", chunk: String(chunk), payload },
      });
    } catch {
      // A failed frame is counted separately. Throwing here would terminate
      // the shared bridge reader before it could record call-ended.
      media.sendErrors++;
      return;
    }
    media.firstSentMs ??= elapsed();
    stats.micFramesSent++;
    if (bufferedAt !== undefined) media.startupSent++;
  };
  const sendStart = () => {
    if (socket?.readyState !== WebSocket.OPEN) return;
    send({
      event: "start",
      stream_id: streamId,
      start: {
        liveSources: true,
        media_format: { encoding: "L16", sample_rate: 16000, channels: 1 },
      },
    });
    media.startMs ??= elapsed();
    // The mixer accepts a burst from a single speaker. Drain once in order,
    // after start and before fresh mic input, without adding a playout delay.
    const now = elapsed();
    for (const frame of startup) {
      if (now - frame.at > STARTUP_MS) drop("beforeOpen", frame.at);
      else sendMic(frame.pcm, frame.at);
    }
    startup.length = 0;
  };
  /** The phone, said on the room's log. */
  const say = (state: "dialing" | "ringing" | "ended", more: Record<string, unknown> = {}) =>
    link.cd(path).append({
      type: PHONE_CHANGED,
      payload: { leg, state, direction, number, ...more, at: Date.now() },
    });
  // Keep source IDs local to one socket. A reconnect may carry the same speaker.
  const sources = new Map<string, string>();
  const retireSource = (key: string) => {
    const id = sources.get(key);
    if (id && sources.delete(key)) hooks.retireLive(id);
  };
  const retireSources = () => {
    for (const key of sources.keys()) retireSource(key);
    forgetMarks();
  };
  const forgetMarks = () => {
    for (const mark of marks) clearTimeout(mark);
    marks.clear();
  };

  /** The phone is out of the call, and the line's side is told, once. `byRoom`: the room said so
   *  itself. Else the room is told, so that it does not keep a phone that nobody carries. */
  const lost = (why: string, byRoom: boolean) => {
    if (over) return;
    over = true;
    discardStartup();
    retireSources();
    waiting?.failed(new Error(`the phone left the call (${why})`));
    try {
      socket?.close(1000, "over");
    } catch {
      // already closed
    }
    socket = null;
    if (!byRoom) void say("ended", { why }).catch(() => undefined);
    hooks.ended(why);
  };

  const fromSocket = (raw: unknown) => {
    let message: {
      event?: string;
      media?: { payload?: string; liveSource?: string; withoutLive?: string };
      liveSource?: string;
      mark?: unknown;
    };
    try {
      message = JSON.parse(String(raw)) as typeof message;
    } catch {
      return;
    }
    if (message.event === "media" && typeof message.media?.payload === "string") {
      const pcm = swapped(message.media.payload);
      const ms = pcm.length / BYTES_PER_MS;
      media.firstSpeakerMs ??= elapsed();
      stats.speakerChunks += 1;
      stats.speakerMs += ms;
      // Share the same playout estimate for marks and the quiet time before hanging up.
      playsUntil = Math.max(Date.now(), playsUntil) + ms;
      const key = message.media.liveSource;
      let live;
      if (typeof key === "string" && key.length === 36) {
        const liveSource = sources.get(key) ?? randomUUID();
        sources.set(key, liveSource);
        const keep = message.media.withoutLive;
        live = {
          liveSource,
          withoutLive: keep === undefined ? undefined : swapped(keep).toString("base64"),
        };
      }
      hooks.audio(pcm.toString("base64"), ms, playsUntil, live);
    } else if (message.event === "retire" && typeof message.liveSource === "string") {
      retireSource(message.liveSource);
    } else if (message.event === "clear") {
      // what was queued is gone, and the marks behind it with it
      playsUntil = Date.now();
      forgetMarks();
      sources.clear();
      hooks.clear();
    } else if (message.event === "mark") {
      // the room's own mark comes back when what was sent before it has played
      const mark = message.mark;
      const timer = setTimeout(
        () => {
          marks.delete(timer);
          send({ event: "mark", stream_id: streamId, mark });
        },
        Math.max(0, playsUntil - Date.now()),
      );
      marks.add(timer);
    }
  };

  let address: { wsUrl: string; at: number } | null = null;
  // Read the current link on every attempt. Only the address for the same leg
  // can be requested again. The announcement, dial and voice request happen once.
  const mint = async () => (await link.calls.phoneLeg({ callPath: path, leg, audio: AUDIO })).wsUrl;
  const addressNow = async () => {
    const kept = address;
    address = null;
    if (kept && Date.now() - kept.at < ADDRESS_FRESH_MS) return kept.wsUrl;
    return mint();
  };

  /** The phone's socket, open. The room refuses it until its own state has the phone, so the
   *  first tries can fail. */
  const connect = async (): Promise<void> => {
    let failure: unknown;
    for (let attempt = 0; attempt < SOCKET_TRIES && !over; attempt++) {
      if (attempt > 0) await pause(SOCKET_RETRY_MS * attempt);
      try {
        media.attempts += 1;
        const url = await addressNow();
        if (over) return;
        const opened = new WebSocket(url);
        await new Promise<void>((resolve, reject) => {
          opened.onopen = () => resolve();
          opened.onerror = () => reject(new Error("the socket was refused"));
          opened.onclose = () => reject(new Error("the socket closed before it opened"));
        });
        if (over) return opened.close(1000, "over");
        opened.onmessage = (message) => {
          if (!over && socket === opened) fromSocket(message.data);
        };
        opened.onerror = () => undefined;
        opened.onclose = (closed) => {
          if (socket !== opened || over) return;
          socket = null;
          retireSources();
          stats.socketDrops += 1;
          const closedAt = Date.now();
          // A room that was reset (a deploy) still has the phone and takes a new socket. One that
          // saw the socket close has ended the phone, and says so on its log.
          connect().then(
            () => {
              if (!over) hooks.rejoined(Date.now() - closedAt);
            },
            () => lost(`the call's socket closed (${String(closed.code)})`, false),
          );
        };
        socket = opened;
        media.openMs ??= elapsed();
        if (started) sendStart();
        return;
      } catch (error) {
        failure = error;
      }
    }
    if (!over) throw new Error(`the call did not take the line's socket: ${String(failure)}`);
  };

  /** One event of the room's log. */
  const take = (event: unknown) => {
    const { type, payload } = event as { type?: string; payload?: Record<string, unknown> };
    if (!payload) return;
    if (type === SAID) {
      const text = typeof payload.text === "string" ? payload.text.trim() : "";
      if (!text) return;
      const who = (payload.who ?? {}) as { actor?: string; name?: string };
      hooks.said(
        payload.ai === true
          ? "voice"
          : who.actor === `phone:${leg}`
            ? "person"
            : (who.name ?? who.actor ?? "someone"),
        text,
      );
      return;
    }
    if (type === SESSION_CHANGED && payload.facet === voiceAi) {
      const session = typeof payload.session === "string" ? payload.session : "";
      if (!session || ended.has(session)) return;
      if (payload.phase === "connecting" || payload.phase === "live") waiting?.began.add(session);
      if (payload.phase === "live") {
        if (!sessions.includes(session)) sessions.push(session);
        waiting?.ready();
      } else if (payload.phase === "ended") {
        ended.add(session);
        const why = typeof payload.why === "string" ? payload.why : "ended";
        lastWords?.();
        // While a session is waited for, only its own end matters: the end of the one before it
        // is why it was asked for. Otherwise a session that was on the call has ended.
        if (waiting) {
          if (waiting.began.has(session)) waiting.failed(new Error(`the voice ended (${why})`));
        } else if (sessions.includes(session) && !over) hooks.voiceEnded(why);
      }
      return;
    }
    if (type === ASK_CHANGED && payload.status === "open" && typeof payload.id === "string") {
      if (!over)
        hooks.ask(payload.id, typeof payload.request === "string" ? payload.request : undefined);
      return;
    }
    if (type === PHONE_CHANGED && payload.leg === leg && payload.state === "ended")
      lost(typeof payload.why === "string" ? payload.why : "ended", true);
  };

  // THE ROOM'S LOG, each durable event once, in order, over whichever link the lend has.
  let generation = 0;
  let lastOffset: number | undefined;
  let held: unknown[] | null = null;
  const deliver = (events: unknown[]) => {
    for (const event of events) {
      const { offset, ephemeral } = event as { offset?: unknown; ephemeral?: unknown };
      if (typeof offset === "number" && !ephemeral) {
        if (lastOffset !== undefined && offset <= lastOffset) continue;
        lastOffset = offset;
      }
      take(event);
    }
  };
  const subscribe = (owner = generation) =>
    link.cd(path).subscribe({
      name: `phone-${leg}-${randomUUID().slice(0, 8)}`,
      consumes: [PHONE_CHANGED, SAID, SESSION_CHANGED, ASK_CHANGED],
      target: (events) => {
        if (owner !== generation) return;
        if (held) held.push(...events);
        else deliver(events);
      },
    });

  const setup = options.setup ?? {};
  const signal = options.signal;
  signal?.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const first = mint();
  try {
    const retry = new Promise<string>((resolve, reject) => {
      timer = setTimeout(() => {
        if (signal?.aborted) return reject(signal.reason);
        setup.retryMs = elapsed();
        void mint().then(resolve, reject);
      }, 1500);
    });
    const wsUrl = await Promise.race([first, retry]);
    signal?.throwIfAborted();
    address = { wsUrl, at: Date.now() };
    setup.addressMs = elapsed();
  } finally {
    clearTimeout(timer);
  }
  let subscription: Subscription | undefined;
  const release = () => {
    try {
      subscription?.[Symbol.dispose]();
    } catch {
      // The old link may have gone away.
    }
    subscription = undefined;
  };
  const retire = () => {
    generation++;
    release();
  };
  const subscribed = subscribe()
    .then((handle) => {
      if (generation || over || signal?.aborted) {
        handle[Symbol.dispose]();
        return;
      }
      subscription = handle;
      setup.subscriptionMs = elapsed();
    })
    .catch(() => {
      /* read the log while the callback is unavailable */
    });
  // A slow callback registration must not keep a real phone ringing.
  // Its durable cursor starts at THIS phone, never at an old conversation.
  const follow = async (after: number) => {
    while (!generation && !over) {
      const ready = !!subscription;
      const read = await link.cd(path).readEvents(after, 200);
      if (generation || over) return;
      deliver(read.events);
      after = read.scannedThroughOffset;
      if (!read.atHead) continue;
      if (ready) {
        const buffered = held;
        held = null;
        if (buffered) deliver(buffered);
        return;
      }
      await pause(120);
    }
  };
  let choice: VoiceChoice;
  try {
    [choice] = await Promise.all([
      options.choice ?? roomVoice(link, path),
      Promise.race([subscribed, pause(350)]),
    ]);
    signal?.throwIfAborted();
    voiceAi = choice.voice;
    if (!subscription) held = [];
    const written = await say(options.ringing ? "ringing" : "dialing", {
      ...(options.opening && { opening: options.opening }),
    });
    setup.announcedMs = elapsed();
    if (signal?.aborted) {
      await say("ended", { why: "cancelled during setup" });
      signal.throwIfAborted();
    }
    // A reconnect can precede the first callback. Resume from our announcement
    // unless a callback has already advanced the room cursor.
    const offset = Array.isArray(written) ? written[0]?.offset : undefined;
    if (Number.isSafeInteger(offset)) lastOffset ??= offset;
    if (held) {
      if (lastOffset === undefined) {
        await say("ended", { why: "no phone log cursor" });
        throw new Error("the room returned no phone log cursor");
      }
      setup.pollMs = elapsed();
      void follow(lastOffset).catch(() => {
        if (!generation && !over) lost("the room log could not be read", false);
      });
    }
  } catch (error) {
    retire();
    throw error;
  }
  /** The socket, without waiting for it: the voice comes on the call meanwhile. A socket that the
   *  room never takes is the phone lost. */
  const takeSocket = () =>
    void connect().catch((error: unknown) =>
      lost(error instanceof Error ? error.message : String(error), false),
    );
  if (options.ringing) takeSocket();

  return {
    leg,
    choice,
    sessions,
    stats,
    async voice(instructions, timeoutMs) {
      if (over) throw new Error("the phone has left the call");
      // Readiness may arrive before the write receipt. Either can still fail until both arrive.
      const came = Promise.withResolvers<void>();
      const failure = Promise.withResolvers<never>();
      const mine = {
        began: new Set<string>(),
        ready: came.resolve,
        failed: failure.reject,
      };
      waiting = mine;
      const timer = setTimeout(
        () =>
          failure.reject(
            new Error(`the voice did not come on the call within ${String(timeoutMs / 1000)} s`),
          ),
        timeoutMs,
      );
      try {
        setup.voiceRequestedMs = elapsed();
        const receipt = link.cd(path).append({
          type: SESSION_REQUESTED,
          // a phone call is one person: a goodbye both sides have said ends it (GPT-Live hangs
          // up only in this mode; the others hang up with their own tool either way)
          payload: { facet: voiceAi, endOnGoodbye: true, ...(instructions && { instructions }) },
        });
        await Promise.race([failure.promise, Promise.all([receipt, came.promise])]);
      } finally {
        clearTimeout(timer);
        if (waiting === mine) waiting = null;
      }
    },
    async ringing() {
      if (over) return;
      await say("ringing");
      takeSocket();
    },
    answered() {
      if (over || started) return;
      media.answerMs = elapsed();
      started = true;
      sendStart();
    },
    mic(pcm) {
      if (over) return;
      const at = elapsed();
      media.firstMicMs ??= at;
      if (started && media.openMs === null) {
        if (startup.length === STARTUP_FRAMES) drop("beforeOpen", startup.shift()!.at);
        startup.push({ pcm, at });
        media.startupBuffered++;
        return;
      }
      sendMic(pcm);
    },
    async say(text) {
      await link.cd(path).append({ type: SAY, payload: { text } });
    },
    async answer(askId, text) {
      await link
        .cd(path)
        .append({ type: VOICES[voiceAi].answer, payload: { id: askId, text, done: true } });
    },
    async end(why) {
      if (!over) {
        over = true;
        discardStartup();
        retireSources();
        // the room ends the voice with the call, and the voice's last line comes before its end
        const last = sessions.some((session) => !ended.has(session))
          ? Promise.withResolvers<void>()
          : null;
        lastWords = last?.resolve ?? null;
        await say("ended", { why: why.slice(0, 300) }).catch(() => last?.resolve());
        try {
          socket?.close(1000, "the call ended");
        } catch {
          // already closed
        }
        socket = null;
        if (last) await Promise.race([last.promise, pause(LAST_WORDS_MS)]);
      }
      retire();
    },
    async moveTo(next) {
      retire();
      link = next;
      const owner = generation;
      const current = () => !over && owner === generation;
      const buffered: unknown[] = [];
      held = buffered;
      try {
        const moved = await subscribe(owner);
        if (!current()) return moved[Symbol.dispose]();
        subscription = moved;
        // what was written while the link was down is in the log, after the last event read
        if (lastOffset === undefined) return;
        let after = lastOffset;
        for (let page = 0; page < MOVE_GAP_PAGES; page++) {
          const read = await next.cd(path).readEvents(after, 200);
          if (!current()) return;
          deliver(read.events);
          if (read.atHead) return;
          after = read.scannedThroughOffset;
        }
      } catch (error) {
        if (current()) throw error;
      } finally {
        if (current()) {
          held = null;
          deliver(buffered);
        }
      }
    },
  };
}
