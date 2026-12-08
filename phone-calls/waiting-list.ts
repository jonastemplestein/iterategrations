// waiting-list.ts — the one thing a sales call can do: note an email address for the mind's
// waiting list. Pure: the bridge keeps the address on the call and puts it on `call-ended`; the
// mind's own code decides whether to send one email after the call.

/** How many times one call may note an address. The last one stands. */
export const WAITING_LIST_CHANGES = 3;

/** The longest address a mail system accepts (RFC 5321). */
const MAX_ADDRESS = 254;
const WRITTEN = /[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}/gi;
const WHOLE_ADDRESS = /^[a-z0-9._+-]+@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/;

/** What `salesMessage` answers for one delegation. */
export type WaitingListOutcome =
  | { ok: true; status: "noted" }
  | { ok: false; status: "no-address" | "several-addresses" | "too-many-changes" };

// AN ADDRESS AS IT IS SAID ALOUD. A live voice hands over the caller's words as it heard them, and
// reads an address back the same way ("sam at example dot com", "s a m at example dot com"), so
// neither holds a written address. Said aloud, an address has no beginning: "it's sam jones at
// example dot com" may be `jones@` or `samjones@`. So one is read only where its beginning is
// plain: after a mark (a quote, a comma, a colon) or after a word that leads in to it ("my email
// is …", "that's …"). Letters and digits said one by one are one word, so a name that is spelled
// out is plain wherever it is whole.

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
const LEADS_IN = new Set(
  "is it it's that's was be as to heard have got noted note address email e-mail mail confirm use try".split(
    " ",
  ),
);
const PART = /^[a-z0-9]+(?:[._+-][a-z0-9]+)*$/;
/** Letters said one by one as a transcript may write them: "s-a-m". */
const SPELLED = /^[a-z0-9](?:-[a-z0-9])+$/;

/** The words of what was said, in lower case and without the marks around them. Letters and
 *  digits said one by one are one word. `begins`: a mark, or the start, stands before the word. */
function wordsOf(said: string): { text: string; begins: boolean }[] {
  const words: { text: string; begins: boolean; spelled: boolean }[] = [];
  let begins = true;
  for (const raw of said.toLowerCase().replaceAll("’", "'").replaceAll("@", " at ").split(/\s+/)) {
    const text = raw.replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "");
    if (text) {
      const spelled = text.length === 1 || SPELLED.test(text);
      const last = words.at(-1);
      if (spelled && last?.spelled) last.text += text.replaceAll("-", "");
      else
        words.push({
          text: spelled ? text.replaceAll("-", "") : text,
          begins: begins || /^[^a-z0-9]/.test(raw),
          spelled,
        });
    }
    begins = !text || /[^a-z0-9]$/.test(raw);
  }
  return words;
}

/** The addresses that are said aloud in `said`, where their beginning is plain. */
function saidAloud(said: string): string[] {
  const words = wordsOf(said);
  const part = (index: number) => {
    const text = words[index]?.text ?? "";
    return PART.test(text) && !JOINS.has(text) && text !== "at" ? text : null;
  };
  const found: string[] = [];
  for (let at = 1; at < words.length - 1; at++) {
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
    if (!name || !domain) continue;
    const plain = words[first]!.begins || first === 0 || LEADS_IN.has(words[first - 1]!.text);
    const address = `${name}@${domain}`;
    if (plain && WHOLE_ADDRESS.test(address)) found.push(address);
  }
  return found;
}

/** The one email address in what was said, as it is written or as it is said aloud, in lower
 *  case. None, or more than one distinct, is refused. */
export function emailIn(
  words: string,
): { ok: true; email: string } | { ok: false; status: "no-address" | "several-addresses" } {
  const written = [...words.matchAll(WRITTEN)].map(([address]) => address.toLowerCase());
  const found = new Set(
    [...written, ...saidAloud(words.replace(WRITTEN, " , "))].filter(
      (address) => address.length <= MAX_ADDRESS,
    ),
  );
  if (found.size === 0) return { ok: false, status: "no-address" };
  if (found.size > 1) return { ok: false, status: "several-addresses" };
  return { ok: true, email: [...found][0]! };
}

/** Whether what the caller said is a yes to what they were just asked, and not a correction. */
export function confirms(words: string): boolean {
  return (
    /\b(yes|yeah|yep|yup|correct|right|exactly|perfect)\b/i.test(words) &&
    !/\b(no|nope|not|wrong|incorrect|isn't|wasn't)\b/i.test(words)
  );
}
