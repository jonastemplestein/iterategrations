# Phone calls

Real phone calls between a person and an iterate mind's voice agent, both ways, on the
mind's own phone number: an [Andrews & Arnold](https://www.aa.net.uk) VoIP number, registered as
a SIP phone from your computer.

- **Out**: an agent calls `itx.phoneCalls.call({ to, opening, brief, reportTo })` and the person's
  phone rings, from the mind's number.
- **In**: a person the lend answers rings the number, and the call is picked up. Anyone else is
  turned away, to the number's own fallback (voicemail, if the number has it).

Both adapters use the same `jeeves-phone line` process. Each command names the call it
belongs to. With `calls-iterate.ts`, the phone joins the caller's room using `itx.calls.phoneLeg`.
With `calls.ts`, each call is a press on the
person's own voice gadget, `phone-<the other person's digits>`, provisioned once and kept (for a
person the lend answers, when it starts, so their first call does not wait for it): its agent at
`/agents/voice/phone-<digits>` keeps every call with that person. The voice is on the line before
the phone rings or the call is picked up.

`jeeves-phone` is Go, on [sipgo](https://github.com/emiago/sipgo) and
[diago](https://github.com/emiago/diago): it registers the number with `voiceless.aa.net.uk`
(digest auth, again every 225 seconds, always at the one of its two servers it registered with: a
nonce from one is refused by the other), and carries G.711 A-law at 8 kHz, 20 ms a packet, to and
from 16 kHz PCM16 (`codec.go`: a 63-tap low-pass, then every other sample, and back).

**A caller ID is a claim.** On the phone network a caller's number can be faked. The lend still
answers only the numbers it was given, but the call's agent is told that it cannot be sure who is
on the line, so a mind should never take a phone yes for money, deleting or writing to others.
A caller the line itself marks untrusted (a free call from the internet, see below) never counts
as any number.

## Run it

You need Go 1.25.7 or later, Node 22.18 or later and an `iterate` CLI with `provide`.
Use `calls-iterate.ts` on a mind with the Calls app. For the standalone voice app and
`itx.voice.ensureVoiceDevice`, use `calls.ts` in the command below.

Build the Go writer and run the TypeScript adapter from the same checkout. Keep
`bridge.ts` and the adapter's local imports together. If you set `PHONE_CALLS_BIN`, point
it to this build. Change the running provider only once all its lines are idle. A mind
reconnect reuses the running writer. Restart the provider to load a new build.

```sh
pnpm install
pnpm --dir phone-calls bridge
export PHONE_SIP_NUMBER=+447700900000              # the number, in E.164: the SIP username
export PHONE_SIP_PASSWORD_FILE=~/.config/aa-sip-password   # a 0600 file with the number's password
export PHONE_CALLS_ALLOWED=447700900001,447700900002       # who may be rung, and whose calls are picked up
export PHONE_CALLS_ANSWER_WITH='{"447700900001":"At your service, sir.","default":"Hello."}'
iterate provide phone-calls/calls-iterate.ts --name phoneCalls --mind example.com
```

**Several numbers.** One lend can serve several numbers, each its own `jeeves-phone line` on a
SIP port of its own (`PHONE_SIP_PORT`, 5062, plus the number's place in the list):

```sh
export PHONE_SIP_NUMBERS=+447700900000,+447700900001   # the first is the default line
export PHONE_SIP_PASSWORD_DIR=~/.config/aa-sip-passwords  # one 0600 file per number: 447700900000, …
```

A number with no password file is not started (the log says so once), and the others are. One
line failing (a wrong password, a port in use) never stops another. Still one call at a time,
across all the lines. Unset, `PHONE_SIP_NUMBER` and `PHONE_SIP_PASSWORD_FILE` are the one line.

**A call ends by itself** when nobody has spoken for `PHONE_CALLS_SILENCE_SECONDS` (45), after
`PHONE_CALLS_MAX_SECONDS` (1800) in any case, and a few seconds after the voice's goodbye when the
person says nothing more: a live model is paid by the minute, and two voices once said goodbye in
other words and stayed on the line.

`PHONE_CALLS_ANSWER_WITH` is the phone's only greeting setting: a caller's digits, `test` for the
test caller, then `default`, then "Hello.". No other integration's greeting is read. Keep the
provider running with a restart loop. `line`'s other settings (`PHONE_SIP_PORT`, 5062;
`PHONE_SIP_DOMAIN`; `PHONE_SIP_TRACE`, which logs every SIP message's first line by default) are
in `main.go`.

On the number's page at control.aa.net.uk: the target is **SIP phone**, no other target or
voicemail that answers before the lend does (it picks up five or six seconds in, once the voice is
on the line), and a low price cap on outgoing calls.

**Behind a NAT.** The line sends a call's ACK to the Contact of the answer and its audio to the
address in the SDP, so both must be the public address: `line` asks `stun.aa.net.uk` for it when
it starts and checks it every five minutes (it exits when it changed, and the lend starts it
again). This needs a NAT that keeps a socket's port (most home routers do); `PHONE_SIP_EXTERNAL_HOST`
sets the address by hand.

A home router also forgets a quiet UDP mapping, often within a minute: then the line's calls stop
at "183 Session progress" and never arrive. So while it is registered, `line` sends a keepalive
(CRLF CRLF, RFC 5626) from its SIP port to every IPv4 address of the registrar every 15 seconds,
between the REGISTERs. `PHONE_SIP_KEEPALIVE_SECONDS` sets the interval; `0` turns the keepalives
off.

### On the Integrations page

A bridge registers no card on the Integrations page: when it stops, nothing would take the card
away. While it is connected, the mind lists the lend itself under the heading "Lent by a
computer": the card's title is `itx.phoneCalls`, and its description is the lend's own, cut to its first
sentence and to 200 characters. The rule leaves the list when the program stops. The description
begins "Phone calls both ways on the agents' own number, lent from a computer."

Last, before you tell the person it is done, check that it is lent:

```js
async (itx) => (await itx.rewriteRules.list()).find((rule) => rule.match === "itx.phoneCalls");
```

A rule whose target is `itx.builtins.rpcStubs.get('phoneCalls')` is the live lend, with its
`description`. No rule: the bridge is not connected, so read its output.

## What the mind gets

```js
const { callId, streamPath } = await itx.phoneCalls.call({
  to: "+44 7700 900001",
  opening: "Good evening, sir. The school has moved tomorrow's trip to nine o'clock.",
  brief:
    "Why you are calling and the facts the call's agent needs: it cannot see your conversation.",
  reportTo: "/agents/chief-of-staff", // messaged what was said once the call ends
}); // answers once the phone rings; the ring gives up after 45 s
await itx.phoneCalls.status(); // { callId, line, direction, with, answered, streamPath } or null
await itx.phoneCalls.dtmf(callId, "1");
await itx.phoneCalls.hangup(callId);
await itx.phoneCalls.lines(); // [{ number: "+447700900000", ready: true }, …], the default first
```

Use the ID of the call you intend to control. A late command for a finished call returns
`sent: false` or `hungUp: false` and leaves the next call alone.

With several numbers, `call({ from: "07700 900001", … })` rings from that one (any usual spelling;
the default line without it). A `from` that is not one of the lend's numbers, or a line that is not
registered, is an error. A call to any of the numbers is picked up the same way, and its agent's
brief says which number it is on.

A note for a caller's next call is kv `phone-calls/answer/<digits>`, `{ opening, brief, until }`; a
note saved for WhatsApp is not read. Every call leaves its facts on
`/integrations/phone-calls`: `phone-calls/call-placed`, `call-received` (with `untrusted` and
`reason` when the call was turned away), `call-answered` and `call-ended`, the WhatsApp lend's
payloads (`metrics.bridge` counts 20 ms frames), each with `line`: the lend's number the call is on.

Ordinary calls use the room's default voice, the same as adding a voice agent in that room.
The choice stays with the call through reconnects. For rooms without a supported default or
where the lookup takes over a second, the fallback is `voice-openai`. Use `routing({ from })`
to preview an existing caller's room. The chosen `voice` and `voiceSource` appear on the live
status and the answered and ended events.

**A sales line** (`calls-iterate.ts`, a line named in `PHONE_CALLS_SALES_LINE`; its instructions are `sales-calls.md` of the mind's config repo) has no
general agent. That file names the line's voice AI as its `## Voice` (a blockquote line, as its
`## Opening` is: `> voice-openai`); with none named it keeps `voice-gemini`.
Its voice can only delegate what the caller said, which the lend treats as data. Words with an
address in them, and a yes to an address that the voice has just read back, are about the waiting
list: the lend notes one email address for the call (at most 3 changes, the last one stands) and
puts it on the call's `call-ended` fact as `waitingList.email`. When the caller says yes, it is
the address that the voice read back; otherwise it is the address in the caller's own words. An
address is read as it is written, or as it is said aloud where its beginning is plain ("my email
is sam at example dot com", `waiting-list.ts`). Each such delegation also leaves a
`phone-calls/waiting-list-email-outcome` fact, without the address. Any other words are for the
caller's page: the lend notes nothing, answers the voice that it was passed on, and leaves a
`phone-calls/build-asked` fact (`{ callId, streamPath, id, request }`), which the mind's own code
reads. The lend sends no SMS and no email; the mind's own code reads `call-ended` and decides
whether to send one waiting-list email. `itx.phoneCalls.salesPolicy()` describes it.

**`calls-iterate.ts` carries a call in a room.** Enable the Calls app (`@repos/calls`) on
the mind for this integration. The room is the context of the caller's agent (`streamPath`).
In `room.ts`, `itx.calls.phoneLeg` supplies a socket for the audio and `call/phone-changed`
announces the line in the room. The mind's voice AI talks on it. Members in the room can listen,
speak and hang up. The voice is told the call's brief and answers by itself. What it cannot answer it asks the caller's agent, which is told everything that was said
once the call is over. The room says the opening: at once to a caller, and to a person the lend
rang once they have said their hello. A voice that fails mid-call and a phone that the room loses
(its socket closed) come back, twice at most, with an apology. When the room's code is replaced
under a call (a deploy of the Calls app), the same phone joins it again, and the voice
apologises if that took two seconds or more: `call-ended` counts these as `metrics.roomResets`.
For a named provider, set `PHONE_CALLS_LEND` to the same value as `--name` in that process.
The CLI does not pass the name to the adapter. Without it, the adapter announces itself as
the primary `phoneCalls` desk bridge. The sales room rule and `calls/busy` also use this name.

One call at a time, WhatsApp's included: a call is not placed or picked up while
`itx.whatsappCalls.status()` has one, and this lend keeps its own in kv `calls/busy`.

## Test it without ringing anyone

Andrews & Arnold put a call to `sip:<number>@aa.org.uk` through to the number like any incoming
call, free, with the caller ID marked untrusted (`?` in front). `jeeves-phone dial` is such a
caller, with no account, so it can never place a call that costs anything:

```sh
say -o hello.wav --data-format=LEI16@8000 "Hello Jeeves, this is a test call, please just say hello back."
# start the lend with the test caller admitted (never leave it set): PHONE_CALLS_TEST_FROM='?phonetest'
./jeeves-phone dial sip:+447700900000@aa.org.uk hello.wav back.wav 30   # PHONE_DIAL_PLAY_AFTER=5
```

`back.wav` is what the voice said. The test call is recorded with `test: true`, its context is
`/agents/voice/phone-test/…`, and it reports to nobody.

**A test of the real thing rings from one of your own lines** (`calls-iterate.ts`): another mind's
number, or any line of yours that no person answers. Name them in `PHONE_CALLS_TEST_LINES` (digits
with country code, comma-separated, as in `+447700900003`). A call with one of them is carried as
any call with that number is: a stranger's brief, the stranger's message and its mail. Its facts
say `test: true`, the mail's subject starts with `[test]`, and the mail and the note for the
caller's agent say first that no person was on the call.

```sh
pnpm test        # calls.ts over a pretend jeeves-phone and a pretend mind
pnpm test:go     # the codec, the playout queue, and the bridge against a SIP peer on loopback
```

## Things to know

- **The phone does not ring when the lend is down.** A registration lasts ten minutes at the line;
  a process that stops unregisters itself, and a call then goes to the number's fallback.
- A call that is up and carries nothing from the line for six seconds is ended ("answered, but no
  audio flowed"), as is one whose line goes silent for twenty. It is not rung again, unlike WhatsApp.
- **A call survives a lost link.** When `iterate provide` reconnects mid-call, the call carries
  over: its microphone frames go over the new link, and its subscription resumes after the last
  fact it saw. The voice's audio from the gap (about a second) is lost. `call-ended` counts the
  moves as `metrics.linkMoves`.
- **So does a fact** (`calls-iterate.ts`). A fact that happens while the link is away, such as the
  end of a call that a deploy of the mind cut, is written over the next connection, in order and
  once (each fact has an idempotency key). Facts that still wait when the process stops are lost.
- **Goodbyes end the call.** The voice is told to hang up once goodbyes are said, and sometimes
  does not. When the latest thing each side said is a goodbye, the lend hangs up 2.5 s after the
  voice's goodbye has played, unless the person makes a sound; `call-ended` then has
  `endedAfterGoodbyes: true`.
- **A recorded line says so.** With `PHONE_CALLS_RECORDING_NOTICE` set (for example "Please note
  that this call is recorded."), a placed call to a number the lend does not answer opens with it,
  and the call's agent is told. Household numbers (`PHONE_CALLS_ALLOWED`) hear no notice.
- **The agent is kept ready for the whole call.** The voice hands the person's words over at once,
  and the first hand-over can come a minute or two after the press. From the moment the voice is on
  the line, before the phone rings, one `waitForEvent` stays open on the agent, which holds its
  context awake. The agent is asked for a warm-up then, at the pick-up, and whenever 50 s pass with
  no answer from its model, which keeps its socket open. A failure here never touches the call:
  a hand-over only takes a second or two longer.
- DTMF (keys pressed) arrives and is logged, nothing more.
