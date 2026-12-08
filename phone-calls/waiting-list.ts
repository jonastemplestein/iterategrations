// waiting-list.ts — the one thing a sales call can do: note an email address for the mind's
// waiting list. Pure: the bridge keeps the address on the call and puts it on `call-ended`; the
// mind's own code decides whether to send one email after the call.

/** How many times one call may note an address. The last one stands. */
export const WAITING_LIST_CHANGES = 3;

/** The longest address a mail system accepts (RFC 5321). */
const MAX_ADDRESS = 254;
const WRITTEN = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/;
const SAID_WHOLE = /^[a-z0-9._+-]+@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/;

/** What `salesMessage` answers for one delegation. `unsure`: an address was heard, but not plainly
 *  enough to note it: the voice is given it to read back one character at a time. */
export type WaitingListOutcome =
  | { ok: true; status: "noted" }
  | { ok: false; status: "no-address" | "unsure" | "several-addresses" | "too-many-changes" };

// AN ADDRESS AS IT IS SAID ALOUD. A live voice hands over the caller's words as it heard them, and
// reads an address back the same way ("sam at example dot com", "s, a, m, at example dot com"), so
// neither holds a written address. Said aloud, an address has no beginning: "it's sam jones at
// example dot com" may be `jones@` or `samjones@`, and words that start mid-sentence may hold only
// its end. So one is SURE only where its beginning is plain: one word, or letters said one by
// one, after a mark (a quote, a comma, a colon) or after a word that leads in to it ("my email is
// …", "that's …"). Anything else is only HEARD: the voice is given it to read to the caller one
// character at a time (`spelledOut`), and what the voice then reads back is sure.

/** What joins the parts of an address when it is said aloud. */
const JOINS = new Map([
  ["dot", "."],
  ["point", "."],
  ["underscore", "_"],
  ["dash", "-"],
  ["hyphen", "-"],
  ["minus", "-"],
  ["plus", "+"],
]);
/** The words after which an address begins: "my email is …", "that's …", "I heard …". */
const LEADS_IN = new Set("is it's that's heard noted address email e-mail mail confirm".split(" "));
/** Words that are no name, nor a part of one: "I have sam jones at …", "find me at …". */
const NO_NAME = new Set(
  "i i've i'll have got it its me us up so ok okay yes yeah thanks thank you your my the a an and or that this here there as to be was right great perfect sure".split(
    " ",
  ),
);
/** How many words a name that is only heard may have: "sam jones" is two. */
const HEARD_WORDS = 4;
const PART = /^[a-z0-9]+(?:[._+-][a-z0-9]+)*$/;
/** Letters said one by one as a transcript may write them: "s-a-m". */
const SPELLED = /^[a-z0-9](?:-[a-z0-9])+$/;

type Word = { text: string; begins: boolean; spelled: boolean; written: boolean };

/** The words of what was said, in lower case and without the marks around them. Letters and
 *  digits said one by one are one word, and so is an address that is written. `begins`: a mark
 *  stands between the word and the one before it. The first word begins nothing: what was said
 *  may start in the middle, as a line does that someone spoke over (", m, at example dot com"). */
function wordsOf(said: string): Word[] {
  const words: Word[] = [];
  let begins = false;
  const raws = said
    .toLowerCase()
    .replaceAll("’", "'")
    .replace(/[—–]/g, " — ")
    .split(/\s+/)
    .flatMap((raw) => (WRITTEN.test(bare(raw)) ? [raw] : raw.replaceAll("@", " at ").split(/\s+/)))
    .filter(Boolean);
  for (const raw of raws) {
    const text = bare(raw);
    if (text) {
      const written = WRITTEN.test(text);
      const spelled = !written && (text.length === 1 || SPELLED.test(text));
      const last = words.at(-1);
      if (spelled && last?.spelled) last.text += text.replaceAll("-", "");
      else
        words.push({
          text: spelled ? text.replaceAll("-", "") : text,
          begins: words.length > 0 && (begins || /^[^a-z0-9]/.test(raw)),
          spelled,
          written,
        });
    }
    begins = !text || /[^a-z0-9]$/.test(raw);
  }
  return words;
}
const bare = (raw: string) => raw.replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "");

/** The addresses in what was said, in the order they were said. `sure`: it is written, or it is
 *  said aloud and its beginning is plain. */
function addressesIn(said: string): { address: string; sure: boolean }[] {
  const words = wordsOf(said);
  const part = (index: number) => {
    const word = words[index];
    return word &&
      !word.written &&
      PART.test(word.text) &&
      !JOINS.has(word.text) &&
      word.text !== "at"
      ? word.text
      : null;
  };
  const plain = (index: number) =>
    words[index]!.begins || LEADS_IN.has(words[index - 1]?.text ?? "");
  const found: { address: string; sure: boolean }[] = [];
  for (let at = 0; at < words.length; at++) {
    if (words[at]!.written) found.push({ address: words[at]!.text, sure: true });
    if (words[at]!.text !== "at") continue;
    // the domain: a name, then "dot" and a name, as often as it is said
    let domain = part(at + 1);
    for (let next = at + 2; domain && JOINS.get(words[next]?.text ?? "") === "."; next += 2) {
      const label = part(next + 1);
      if (!label) break;
      domain += `.${label}`;
    }
    // the name, read backwards from the "at": a word, and each word that a joiner joins to it
    let first = at - 1;
    let name = part(first);
    while (name && JOINS.has(words[first - 1]?.text ?? "") && part(first - 2)) {
      name = `${part(first - 2)!}${JOINS.get(words[first - 1]!.text)!}${name}`;
      first -= 2;
    }
    if (!name || !domain || NO_NAME.has(name)) continue;
    const sure = plain(first);
    // only heard: the words before it may be the name's too, back to where it plainly begins
    for (let more = 1; !sure && more < HEARD_WORDS && !plain(first); more++) {
      const before = part(first - 1);
      if (!before || NO_NAME.has(before)) break;
      name = before + name;
      first -= 1;
    }
    const address = `${name}@${domain}`;
    if (SAID_WHOLE.test(address)) found.push({ address, sure });
  }
  return found.filter(({ address }) => address.length <= MAX_ADDRESS);
}

/** The one email address in what was said, as it is written or as it is said aloud, in lower
 *  case. None, or more than one distinct, is refused. `heardAs`: no address is sure, and this one
 *  was heard. */
export function emailIn(
  words: string,
):
  | { ok: true; email: string }
  | { ok: false; status: "no-address" | "several-addresses"; heardAs?: string } {
  const found = addressesIn(words);
  const sure = new Set(found.filter((each) => each.sure).map((each) => each.address));
  if (sure.size === 1) return { ok: true, email: [...sure][0]! };
  if (sure.size > 1) return { ok: false, status: "several-addresses" };
  const heard = new Set(found.map((each) => each.address));
  return { ok: false, status: "no-address", ...(heard.size === 1 && { heardAs: [...heard][0]! }) };
}

/** The address that a voice read back last, from what it said in stretches that nobody spoke over
 *  (oldest first). It is sure only when one stretch holds it whole, from a plain beginning. A
 *  read-back that the caller spoke over is only heard, as it reads with the stretches before it:
 *  the voice may have gone on where it was. So is one that follows letters at the end of the
 *  stretch before, unless it starts with them: then the voice started the spelling again. */
export function readBack(stretches: string[]): { address: string; sure: boolean } | null {
  for (let last = stretches.length - 1; last >= 0; last--) {
    const own = addressesIn(stretches[last]!).at(-1);
    if (!own) continue;
    const left = wordsOf(stretches[last - 1] ?? "").at(-1);
    if (own.sure && (!left?.spelled || own.address.startsWith(left.text))) return own;
    const whole = addressesIn(stretches.slice(0, last + 1).join(" ")).at(-1);
    return { address: (whole ?? own).address, sure: false };
  }
  return null;
}

/** An address as a voice says it one character at a time, which is sure when it is read back:
 *  "s, a, m, dot, j, at example dot com". */
export function spelledOut(address: string): string {
  const [name, domain] = address.split("@") as [string, string];
  // the first word of each mark: "dot", not "point"
  const says = new Map([...JOINS].toReversed().map(([word, mark]) => [mark, word]));
  const letters = name
    .split("")
    .map((letter) => says.get(letter) ?? letter)
    .join(", ");
  return `${letters}, at ${domain.replaceAll(".", " dot ")}`;
}

/** Whether what the caller said is a yes to what they were just asked, and not a correction. */
export function confirms(words: string): boolean {
  return (
    /\b(yes|yeah|yep|yup|correct|right|exactly|perfect)\b/i.test(words) &&
    !/\b(no|nope|not|wrong|incorrect|isn't|wasn't)\b/i.test(words)
  );
}
