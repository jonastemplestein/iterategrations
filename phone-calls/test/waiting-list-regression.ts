import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "./pretend-mind.ts";
import { pretendRoomMind } from "./pretend-room.ts";
import { VOICE_ANSWER, VOICE_FACET } from "../room.ts";
import { emailIn, readBack, WAITING_LIST_CHANGES } from "../waiting-list.ts";

// emailIn: the one address in free text, or why there is none
assert.deepEqual(emailIn("Put me down as ada@example.com, thanks."), {
  ok: true,
  email: "ada@example.com",
});
assert.deepEqual(emailIn("It is Ada.Lovelace+List@Example.COM"), {
  ok: true,
  email: "ada.lovelace+list@example.com",
});
assert.deepEqual(emailIn("I will tell you my address later."), { ok: false, status: "no-address" });
// an address as it is said aloud, which is all that a live voice hands over
assert.deepEqual(emailIn("My address is ada at example dot com."), {
  ok: true,
  email: "ada@example.com",
});
assert.deepEqual(emailIn("I spell it: g r a c e dot hopper at mail dot example dot co dot uk"), {
  ok: true,
  email: "grace.hopper@mail.example.co.uk",
});
// said aloud, an address is sure only where its beginning is plain: this may be `hopper@`
assert.deepEqual(emailIn("It's grace hopper at example dot com."), {
  ok: false,
  status: "no-address",
  heardAs: "gracehopper@example.com",
});
assert.deepEqual(emailIn("We looked at the house, and I saw it at example dot com."), {
  ok: false,
  status: "no-address",
});
assert.deepEqual(emailIn("ada@example.com or grace@example.org"), {
  ok: false,
  status: "several-addresses",
});
assert.deepEqual(emailIn("ada@example.com, I repeat, ADA@example.com"), {
  ok: true,
  email: "ada@example.com",
});
const long = `${"a".repeat(300 - "@example.com".length)}@example.com`;
assert.equal(long.length, 300);
assert.deepEqual(emailIn(`My address is ${long}`), { ok: false, status: "no-address" });
assert.equal(WAITING_LIST_CHANGES, 3);
// a read-back that goes on after the caller spoke over its spelling is only heard
assert.equal(
  readBack(["Let me read that back. S, A,", "Sorry, M, at example dot org."])?.sure,
  false,
);
assert.deepEqual(
  readBack(["Let me read that back. S, A,", "Sorry: s, a, m, at example dot org."]),
  {
    address: "sam@example.org",
    sure: true,
  },
);

const dir = mkdtempSync(join(tmpdir(), "waiting-list-"));
const sales = "447700900011",
  other = "447700900010",
  member = "447700900001";
const passwords = join(dir, "passwords");
mkdirSync(passwords);
for (const number of [sales, other]) writeFileSync(join(passwords, number), "fake");
Object.assign(process.env, {
  PHONE_CALLS_BIN: join(import.meta.dirname, "fake-bridge.mjs"),
  FAKE_BRIDGE_CONTROL: join(dir, "control-{line}.jsonl"),
  FAKE_BRIDGE_LOG: join(dir, "log-{line}.jsonl"),
  PHONE_SIP_NUMBERS: `+${other},+${sales}`,
  PHONE_SIP_PASSWORD_DIR: passwords,
  PHONE_CALLS_SALES_LINE: `+${sales}`,
  PHONE_CALLS_MEMBERS: JSON.stringify({ [member]: "Sam" }),
  PHONE_CALLS_ANSWER_STRANGERS: "1",
  PHONE_CALLS_STRANGER_MAIL_TO: "grace@example.org",
});
const lineSays = (event: Record<string, unknown>) =>
  appendFileSync(join(dir, `control-${sales}.jsonl`), JSON.stringify(event) + "\n");
const heard = (): Record<string, any>[] =>
  existsSync(join(dir, `log-${sales}.jsonl`))
    ? readFileSync(join(dir, `log-${sales}.jsonl`), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
try {
  const rooms = pretendRoomMind();
  const mind = rooms.mind;
  const smsSent: unknown[] = [];
  const emailsSent: unknown[] = [];
  const api = {
    ...rooms.itx,
    config: {
      sendSms: async (input: unknown) => void smsSent.push(input),
    },
    email: { send: async (input: unknown) => void emailsSent.push(input) },
    repos: {
      get: () => ({
        tip: async () => "test",
        readFile: async () => "## Opening\n\n> Hello.\n\nAsk for an email address.",
      }),
    },
  };
  const { default: provide } = await import("../calls-iterate.ts");
  const bridge = await provide({ itx: api as never });
  await until("registered", () => bridge.lines().every((line) => line.ready));
  const policy = await bridge.salesPolicy();
  assert.equal(policy?.waitingList.action, "note-waiting-list-email");
  assert.equal(policy?.waitingList.changesPerCall, WAITING_LIST_CHANGES);

  const begin = async (callId: string, number: string) => {
    lineSays({ event: "incoming", callId, number, from: number });
    await until("answered", () => heard().some((event) => event.answer === callId));
    await until("active", () => bridge.status()?.answered);
    const room = bridge.status()!.streamPath!;
    return { room, client: room.split("/").at(-1)! };
  };
  const ended = () => mind.events.filter((e) => e.type === "phone-calls/call-ended");
  const end = async () => {
    const count = ended().length;
    bridge.hangup();
    await until("ended", () => ended().length > count);
    return ended().at(-1)!.payload;
  };
  const answers = (room: string) =>
    mind.events.filter((e) => e.path === room && e.type === VOICE_ANSWER);
  const outcomeFacts = () =>
    mind.events.filter((e) => e.type === "phone-calls/waiting-list-email-outcome");
  /** The call's voice asks with `words`: the outcome that was recorded, and what it is answered. */
  const note = async (live: { room: string; client: string }, words: string) => {
    const count = answers(live.room).length;
    rooms.ask(live.room, `ask-${String(count + 1)}`, words);
    const answer = await until(
      "handoff answer",
      () => answers(live.room).length > count && answers(live.room).at(-1),
    );
    return {
      status: outcomeFacts().at(-1)!.payload.status as string,
      message: answer.payload.text as string,
    };
  };
  const spoken = () => mind.events.filter((e) => e.type === "voice/say").length;

  // one address is noted, a later one replaces it, the fourth change is refused
  const first = await begin("noted", member);
  const spokenBefore = spoken();
  const once = await note(first, "Her address is Ada@Example.com, please add her.");
  assert.equal(once.status, "noted");
  assert.match(once.message, /ada@example\.com is noted/);
  assert.match(once.message, /do not say that an email was sent/);
  assert.match(once.message, /\(2 changes left\)/);
  assert.equal((await note(first, "Actually grace@example.org")).status, "noted");
  assert.equal(
    (await note(first, "ada@example.com and grace@example.org")).status,
    "several-addresses",
  );
  assert.equal((await note(first, "Make it sam@example.org")).status, "noted");
  const refused = await note(first, "No, ada@example.com after all");
  assert.equal(refused.status, "too-many-changes");
  assert.match(refused.message, /no changes left/);
  assert.equal(spoken(), spokenBefore, "the bridge speaks nothing for this action");
  const firstEnded = await end();
  assert.equal(firstEnded.mode, "sales");
  assert.equal(firstEnded.promptCommit, "test");
  assert.deepEqual(firstEnded.waitingList, { email: "sam@example.org" });
  await assert.rejects(
    bridge.salesMessage(first.client, "ada@example.com"),
    /no active sales call/,
  );

  // words with no address note nothing, and the fact has no waitingList
  const second = await begin("no-address", "447700900002");
  const none = await note(second, "Send me the link by text instead.");
  assert.equal(none.status, "no-address");
  assert.match(none.message, /spelled out letter by letter/);
  await assert.rejects(
    bridge.salesMessage(first.client, "ada@example.com"),
    /no active sales call/,
  );
  await assert.rejects(
    bridge.salesMessage("phone-sales-another", "ada@example.com"),
    /no active sales call/,
  );
  const secondEnded = await end();
  assert.equal(secondEnded.mode, "sales");
  assert.ok(!("waitingList" in secondEnded));

  // A live voice hands over the caller's words as it heard them. An address as it is said aloud
  // is noted. A yes is to the address that the voice read back last, whatever was heard in the
  // caller's own words. A read-back that the caller spoke over, or a name of two words, is only
  // heard: the voice is given it to read back one character at a time, and a yes to that notes it.
  const third = await begin("said-aloud", "447700900003");
  const voice = { actor: `agent:${VOICE_FACET}`, name: VOICE_FACET };
  const aloud = await note(
    third,
    "It is for my family. My email address is ada at example dot com.",
  );
  assert.equal(aloud.status, "noted");
  assert.match(aloud.message, /ada@example\.com is noted/);
  rooms.said(third.room, voice, "Let me read that back. S, A,", true);
  rooms.said(third.room, { actor: "member:1", name: "Sam" }, "Sam is one word.");
  rooms.said(third.room, voice, ", M, at example dot org. Is that right?", true);
  const spokenOver = await note(third, "Yes.");
  assert.equal(spokenOver.status, "unsure", "never `m@example.org`");
  assert.ok(spokenOver.message.includes('"That is s, a, m, at example dot org. Is that right?"'));
  rooms.said(third.room, voice, "Thanks. So that's grace hopper at example dot org?", true);
  const unsure = await note(third, "Yes, that's right.");
  assert.equal(unsure.status, "unsure");
  const dictated = "That is g, r, a, c, e, h, o, p, p, e, r, at example dot org. Is that right?";
  assert.ok(unsure.message.includes(`"${dictated}"`), unsure.message);
  rooms.said(third.room, voice, dictated, true);
  const yes = await note(third, "Yes, that's right, race hopper at example dot org. Thank you.");
  assert.equal(yes.status, "noted");
  assert.match(yes.message, /gracehopper@example\.org is noted/);
  assert.equal((await note(third, "No, that is not right.")).status, "no-address");
  assert.deepEqual((await end()).waitingList, { email: "gracehopper@example.org" });

  // the outcome facts hold no address; nothing was texted or mailed
  const outcomes = mind.events.filter((e) => e.type === "phone-calls/waiting-list-email-outcome");
  assert.deepEqual(
    outcomes.map((e) => e.payload.status),
    [
      "noted",
      "noted",
      "several-addresses",
      "noted",
      "too-many-changes",
      "no-address",
      "noted",
      "unsure",
      "unsure",
      "noted",
      "no-address",
    ],
  );
  assert.deepEqual(
    outcomes.filter((e) => e.payload.status === "noted").map((e) => e.payload.source),
    [
      "the caller's words",
      "the caller's words",
      "the caller's words",
      "the caller's words",
      "the voice's read-back",
    ],
  );
  for (const outcome of outcomes) {
    const { source: _source, ...rest } = outcome.payload;
    assert.deepEqual(Object.keys(rest).sort(), ["callId", "client", "line", "status"]);
    assert.doesNotMatch(JSON.stringify(outcome.payload), /@/);
  }
  assert.equal(smsSent.length, 0);
  assert.equal(emailsSent.length, 0);
  assert.equal(mind.messages.length, 0);
  assert.ok(!rooms.created.some((path) => path.includes("phone-sales-")));
  console.log(
    "PASS: waiting list: emailIn, noted address on call-ended, replacement, change limit, no address, closed or other client, no SMS or email, outcome facts without addresses",
  );
  process.exit(0);
} catch (error) {
  console.error(error);
  process.exit(1);
}
