import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

export type BridgeEvent = {
  event?: string;
  callId?: string;
  pcm?: string;
  reason?: string;
  answered?: boolean;
  stats?: Record<string, number>;
  /** Optional WAV path on ended when PHONE_CALLS_RECORD_DIR is set. */
  recording?: string;
  number?: string;
  from?: string;
  untrusted?: boolean;
  /** `ready`: the line's own number (PHONE_SIP_NUMBER) */
  self?: string;
};

export type Line = {
  /** "+44…"; "" until a single line's bridge says it, when PHONE_SIP_NUMBER is unset. */
  number: string;
  /** The number's digits with country code. */
  digits: string;
  /** Per-line settings. A single line inherits the parent environment. */
  env: Record<string, string>;
  /** Setup errors that require operator action. */
  missing: string | null;
  child: ChildProcessWithoutNullStreams | null;
  /** The number is registered: calls can be placed and come in. */
  ready: boolean;
  waiters: ((error?: Error) => void)[];
};

export function tell(line: Line, command: Record<string, unknown>): void {
  if (line.child?.stdin.writable) line.child.stdin.write(`${JSON.stringify(command)}\n`);
}

// A line can already be carrying another call when a voice recovery fails.
// Check here and let the writer check the ID again when it reads the command.
export function hangUp(call: { line: Line; callId: string; over: boolean }): void {
  if (!call.over) tell(call.line, { hangup: true, callId: call.callId });
}

export type PhoneCall = {
  readonly callId: string;
  line: Line;
  direction: "out" | "in";
  /** The line has been told to dial or answer, even if its reply is still pending. */
  submitted?: true;
  over: boolean;
};

// The caller must name the call it saw. Reading the ID from the line on arrival
// would let a delayed action control whoever picked up next.
export function callControls<C extends PhoneCall>(
  active: () => C | null,
  finished: (call: C, reason: string, answered: boolean) => Promise<void>,
  record: (type: string, data: Record<string, unknown>) => unknown,
) {
  function current(callId: string) {
    const call = active();
    return callId && call && !call.over && call.callId === callId ? call : null;
  }
  return {
    dtmf(callId: string, digits: string) {
      const call = current(callId);
      if (!call?.submitted) return { sent: false, reason: "call is not active" };
      const cleaned = String(digits ?? "")
        .toUpperCase()
        .replace(/[^0-9*#A-D,W]/g, "");
      if (!cleaned) throw new Error("dtmf: provide at least one digit (0-9, *, #, A-D, or ,)");
      tell(call.line, { callId, dtmf: cleaned });
      void record("dtmf-sent", { callId, line: call.line.number, digits: cleaned });
      return { sent: true, callId, digits: cleaned };
    },
    hangup(callId: string) {
      const call = current(callId);
      if (!call) return { hungUp: false };
      if (call.submitted) hangUp(call);
      else {
        const incoming = call.direction === "in";
        if (incoming) tell(call.line, { reject: callId });
        void finished(call, incoming ? "declined" : "cancelled before dialing", false);
      }
      return { hungUp: true, callId };
    },
  };
}

export function bridgeConnected(line: Line): Promise<void> {
  if (line.missing) return Promise.reject(new Error(line.missing));
  if (line.ready) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const connected = (error?: Error) => {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => {
      line.waiters = line.waiters.filter((waiter) => waiter !== connected);
      reject(new Error("The phone line is not registered. Try again in a minute."));
    }, 20_000);
    line.waiters.push(connected);
  });
}

function configuredLines(): Line[] {
  const several = (process.env.PHONE_SIP_NUMBERS || "")
    .split(",")
    .map((number) => number.replace(/\D/g, ""))
    .filter(Boolean);
  const single = (process.env.PHONE_SIP_NUMBER || "").replace(/\D/g, "");
  const dir = process.env.PHONE_SIP_PASSWORD_DIR;
  const basePort = Number(process.env.PHONE_SIP_PORT || 5062);
  return [...new Set(several.length ? several : [single])].map((digits, index) => {
    const number = digits ? "+" + digits : "";
    const env: Record<string, string> = {};
    let missing: string | null = null;
    if (several.length) {
      env.PHONE_SIP_NUMBER = number;
      env.PHONE_SIP_PORT = String(basePort + index);
      const file = dir
        ? join(dir, digits)
        : several.length === 1
          ? process.env.PHONE_SIP_PASSWORD_FILE
          : undefined;
      if (!file) missing = "it has no password file (PHONE_SIP_PASSWORD_DIR is not set)";
      else if (!existsSync(file)) missing = "it has no password file";
      else env.PHONE_SIP_PASSWORD_FILE = file;
    }
    return { number, digits, env, missing, child: null, ready: false, waiters: [] };
  });
}

// One set per lend. Reconnecting the mind does not restart the phone lines.
export function phoneLines(
  onEvent: (line: Line, event: BridgeEvent) => void,
  onExit: (line: Line, reason: string) => void,
) {
  const binary = process.env.PHONE_CALLS_BIN || join(import.meta.dirname, "jeeves-phone");
  const lines = configuredLines();
  const named = (line: Line) => (lines.length > 1 ? " " + line.number : "");

  function lineFor(from?: string): Line | undefined {
    if (!from) return lines[0];
    let digits = from.replace(/\D/g, "");
    if (digits.startsWith("00")) digits = digits.slice(2);
    else if (digits.startsWith("0")) digits = "44" + digits.slice(1);
    return lines.find((line) => line.digits === digits);
  }

  function start(line: Line) {
    if (line.missing) {
      console.error(`phone-calls: the line${named(line)} is not started: ${line.missing}`);
      return;
    }
    // The command must be rejected before registration by a writer that
    // cannot bind media, hangup and digits to the original call.
    const child = spawn(binary, ["line"], { env: { ...process.env, ...line.env } });
    line.child = child;
    child.stderr.on("data", (chunk: Buffer) => process.stderr.write(chunk));
    createInterface({ input: child.stdout }).on("line", (text) => {
      let event: BridgeEvent;
      try {
        event = JSON.parse(text) as BridgeEvent;
      } catch {
        return;
      }
      if (event.event !== "ready") return onEvent(line, event);
      if (event.self && !line.number) {
        line.number = event.self;
        line.digits = event.self.replace(/\D/g, "");
      }
      line.ready = true;
      console.error(`phone-calls: the number${named(line)} is registered`);
      for (const connected of line.waiters.splice(0)) connected();
    });

    child.stdin.on("error", () => {
      // A closed pipe belongs to this line. Only close schedules its replacement.
      if (line.child === child && child.exitCode === null) child.kill();
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      if (!child.pid && (error.code === "ENOENT" || error.code === "EACCES"))
        line.missing = "could not start jeeves-phone";
      console.error("phone-calls: jeeves-phone", error.message);
    });
    child.once("close", (code, signal) => {
      if (line.child !== child) return;
      if (!line.ready && code === 2)
        line.missing = "rebuild jeeves-phone from the same checkout as the adapter";
      line.ready = false;
      line.child = null;
      onExit(line, `the call process ended (${String(signal ?? code)})`);
      if (line.missing) {
        console.error(`phone-calls: line${named(line)} unavailable: ${line.missing}`);
        for (const waiting of line.waiters.splice(0)) waiting(new Error(line.missing));
        return;
      }
      console.error(
        `phone-calls: jeeves-phone${named(line)} exited (${String(signal ?? code)}); starting it again in 5 s`,
      );
      setTimeout(() => start(line), 5000);
    });
  }
  return { lines, named, lineFor, startLines: () => lines.forEach(start) };
}

const BUSY_KEY = "calls/busy";
type BusyMind = {
  whatsappCalls?: { status(): Promise<unknown> };
  kv: {
    get(key: string): Promise<string | null>;
    put(key: string, value: string): Promise<unknown>;
    delete(key: string): Promise<unknown>;
  };
};
type BusyCall = { callId: string; who: string; line: Line; direction: string; startedAt: number };

/** Both line adapters advertise a single call. Only its own completion may
 *  remove the record, even when a new call uses this same lend and line. */
export function phoneAvailability(lend: string) {
  let owner: { callId: string; value: string; saved: Promise<unknown> } | undefined;
  /** Whether a call is in progress on another call lend: WhatsApp's own status, or another lend's
   *  `calls/busy`. A lend that does not answer within two seconds counts as free. */
  async function busyElsewhere(mind: BusyMind): Promise<string | null> {
    const whatsapp = mind.whatsappCalls;
    const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 2_000));
    const status = await Promise.race([
      Promise.resolve()
        .then(() => whatsapp?.status())
        .catch(() => null),
      timeout,
    ]);
    if (status && typeof status === "object")
      return `a WhatsApp call is in progress (with ${String((status as { with?: unknown }).with)})`;
    try {
      const stored = await mind.kv.get(BUSY_KEY);
      const busy = stored
        ? (JSON.parse(stored) as { lend?: string; with?: string; until?: string })
        : null;
      if (busy && busy.lend !== lend && busy.until && Date.parse(busy.until) > Date.now())
        return `a call is in progress on ${String(busy.lend)} (with ${String(busy.with)})`;
    } catch {
      // an unreadable flag blocks nothing
    }
    return null;
  }

  function markBusy(mind: BusyMind, call: BusyCall): void {
    const value = JSON.stringify({
      lend,
      callId: call.callId,
      with: call.who,
      line: call.line.number,
      direction: call.direction,
      since: new Date(call.startedAt).toISOString(),
      until: new Date(call.startedAt + 3_600_000).toISOString(),
    });
    const saved = mind.kv.put(BUSY_KEY, value).catch(() => undefined);
    owner = { callId: call.callId, value, saved };
  }

  function clearBusy(mind: BusyMind, call: BusyCall): void {
    const mine = owner;
    if (!mine || mine.callId !== call.callId) return;
    owner = undefined;
    void mine.saved
      .then(() => mind.kv.get(BUSY_KEY))
      .then((stored) => {
        if (!owner && stored === mine.value) return mind.kv.delete(BUSY_KEY);
      })
      .catch(() => undefined);
  }

  return { busyElsewhere, markBusy, clearBusy };
}

/** The mind's note for this caller's next call, kv `phone-calls/answer/<digits>`: its typed
 *  `opening` and `brief`, unless `until` has passed. No other product's note reaches the phone. */
export async function takeNote(
  mind: { kv: { get(key: string): Promise<string | null> } },
  current: { number: string; opening: string | undefined; brief: string | undefined },
): Promise<void> {
  if (!current.number) return;
  const key = `phone-calls/answer/${current.number}`;
  try {
    const stored = await mind.kv.get(key);
    if (!stored) return;
    const note = JSON.parse(stored) as { opening?: unknown; brief?: unknown; until?: unknown };
    if (typeof note.until === "string" && Date.parse(note.until) < Date.now()) return;
    if (typeof note.opening === "string" && note.opening.trim()) current.opening = note.opening;
    if (typeof note.brief === "string" && note.brief.trim()) current.brief = note.brief;
  } catch (error) {
    console.error(`phone-calls: the note ${key} was not read: ${String(error)}`);
  }
}

/** What the voice says when it picks up, by the caller's digits: `test` for the test caller, else
 *  the caller's own entry, else `default`, else "Hello.". PHONE_CALLS_ANSWER_WITH is the only
 *  source: no other product's greeting reaches the phone. */
export function phoneGreetings(setting = process.env.PHONE_CALLS_ANSWER_WITH) {
  let greetings: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(setting || "{}");
    if (parsed && typeof parsed === "object") greetings = parsed as Record<string, unknown>;
  } catch {
    console.error("phone-calls: PHONE_CALLS_ANSWER_WITH is not JSON; answering with Hello");
  }
  const said = (key: string) =>
    Object.hasOwn(greetings, key) && typeof greetings[key] === "string"
      ? greetings[key]
      : undefined;
  return (digits: string, test = false): string =>
    said(test ? "test" : digits) ?? said("default") ?? "Hello.";
}
