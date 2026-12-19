// pretend-room.ts — a pretend mind whose calls are rooms (the mind's @repos/calls/media), for the
// tests of calls-iterate.ts. On top of pretend-mind.ts: `itx.calls.phoneLeg`, `agent/created`,
// appends of several events with their offsets, a voice session that comes live a moment after it
// is asked for and ends with the phone, and the sockets that phones open (a pretend WebSocket in
// place of the global one).
import { pretendMind } from "./pretend-mind.ts";

type Listener = ((event: { data?: string; code?: number }) => void) | null;

/** The socket a phone opens to its room: open a moment after it is made, unless the test says the
 *  room refuses sockets. What the phone sends is kept; `says` is the room speaking. */
export class PretendSocket {
  static readonly OPEN = 1;
  static all: PretendSocket[] = [];
  static refuse = false;
  readyState = 0;
  bufferedAmount = 0;
  onopen: Listener = null;
  onmessage: Listener = null;
  onclose: Listener = null;
  onerror: Listener = null;
  sent: Record<string, any>[] = [];
  readonly url: string;
  constructor(url: string) {
    this.url = url;
    PretendSocket.all.push(this);
    setTimeout(() => {
      if (PretendSocket.refuse) return this.drop(1006);
      this.readyState = 1;
      this.onopen?.({});
    }, 5);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close(code = 1000) {
    this.drop(code);
  }
  /** The room says a message of the socket's protocol. */
  says(message: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  /** The socket closes, as when the room is reset or the network fails. */
  drop(code = 1006) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    setTimeout(() => this.onclose?.({ code }), 0);
  }
}

export function pretendRoomMind(defaultVoice: () => Promise<unknown> = async () => "voice-gemini") {
  const mind = pretendMind();
  (globalThis as { WebSocket: unknown }).WebSocket = PretendSocket;
  PretendSocket.all = [];
  PretendSocket.refuse = false;
  /** The agents that were started, by path. */
  const created: string[] = [];
  /** The voice session on each room, while it is live, and the voice AI that it is of. */
  const sessions = new Map<string, { session: string; facet: unknown }>();
  let asked = 0;
  let heldVoice: Promise<never> | undefined;
  const endSession = (path: string, why: string) => {
    const live = sessions.get(path);
    if (!live) return;
    sessions.delete(path);
    mind.say(path, [{ type: "voice/session-changed", payload: { ...live, phase: "ended", why } }]);
  };
  const itx = {
    ...mind.itx,
    calls: {
      phoneLeg: async ({ leg }: { callPath: string; leg: string; audio?: string }) => ({
        wsUrl: `wss://meet.example/ws/${leg}`,
      }),
    },
    cd: (path: string) => {
      const context = mind.itx.cd(path);
      type Event = Parameters<typeof context.append>[0];
      return {
        ...context,
        facets: { get: () => ({ defaultVoice }) },
        append: async (...events: Event[]) => {
          const appended = [];
          for (const event of events) {
            if (event.type === "events.iterate.com/agent/created") {
              if (!created.includes(path)) created.push(path);
              continue;
            }
            await context.append(event);
            appended.push({ ...event, offset: mind.events.length });
            if (event.type === "voice/session-requested") {
              if (heldVoice) {
                const pending = heldVoice;
                heldVoice = undefined;
                return pending;
              }
              const session = `oai-${String(++asked)}`;
              const facet = event.payload.facet;
              setTimeout(() => {
                sessions.set(path, { session, facet });
                mind.say(path, [
                  {
                    type: "voice/session-changed",
                    payload: { facet, session, phase: "connecting" },
                  },
                  { type: "voice/session-changed", payload: { facet, session, phase: "live" } },
                ]);
              }, 20);
            }
            // the room ends its call, and the voice with it, when its last phone leaves
            if (event.type === "call/phone-changed" && event.payload.state === "ended")
              setTimeout(() => endSession(path, "requested"), 5);
          }
          return appended;
        },
      };
    },
  };
  return {
    mind,
    itx,
    created,
    sockets: () => PretendSocket.all,
    holdNextVoice() {
      const receipt = Promise.withResolvers<never>();
      heldVoice = receipt.promise;
      return receipt;
    },
    /** The voice on `path` asks the call's agent for something. */
    ask: (path: string, id: string, request?: string) =>
      mind.say(path, [
        {
          type: "voice/ask-changed",
          payload: {
            id,
            session: sessions.get(path)?.session,
            status: "open",
            ...(request !== undefined && { request }),
          },
        },
      ]),
    /** The room writes a line of the transcript. `actor`: "phone:<leg>" for the phone's person. */
    said: (path: string, who: { actor: string; name: string }, text: string, ai = false) =>
      mind.say(path, [
        {
          type: "call/said",
          payload: { id: "line", who, text, ...(ai && { ai }), at: Date.now() },
        },
      ]),
    /** The voice session on `path` ends for `why`. */
    endVoice: endSession,
  };
}
