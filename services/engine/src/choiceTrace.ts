/**
 * Chosen-slot trace (2026-12-15).
 *
 * One line per event on stderr, greppable with `grep '\[choice\]'`:
 *
 *   [choice] turn-start  {"turn":12,"phone":"…","state":"choosing_slot","record":null,"held":"…","offered":[…]}
 *   [choice] write-refused {"turn":12,"caller":"…","slot":"…","askedSource":"named","message":"…","reason":"…"}
 *   [choice] write       {"turn":12,"phone":"…","caller":"…","message":"…","slot":"…","source":"named","from":"…","recordBefore":null}
 *   [choice] commit-ok   {"turn":12,"phone":"…","caller":"…","slot":"…","record":"…","message":"…"}
 *   [choice] commit-refused {"turn":12,"phone":"…","caller":"…","slot":"…","record":null,"message":"…"}
 *
 * Why: the guard sits at commit time and passes when the record already says "chosen". A record
 * poisoned on an earlier turn makes every later commit honest and still wrong, so both the writes to
 * the record and the commits have to be visible, with the patient's message and the caller.
 *
 * On by default so a build sent for a live run carries the evidence. Turn it off with
 * HAGZ_CHOICE_TRACE=0.
 */
const ENABLED = (): boolean => String(process.env.HAGZ_CHOICE_TRACE ?? "1") !== "0";

let turnCounter = 0;

/** Start a turn: the number is used by every line this turn writes. */
export function choiceTraceTurnStart(data: Record<string, unknown>): number {
  turnCounter += 1;
  if (ENABLED()) emit("turn-start", { turn: turnCounter, ...data });
  return turnCounter;
}

/** The current turn number, for lines written outside a turn (a resume, a background write). */
export function choiceTraceTurn(): number {
  return turnCounter;
}

/** A write to the recorded choice, or a commit, with the caller that made it. */
export function choiceTrace(
  event:
    | "write"
    | "write-refused"
    | "commit-ok"
    | "commit-refused"
    | "clear"
    | "clear-refused"
    | "offer-day-kept"
    | "state-entered"
    | "offer-list",
  data: Record<string, unknown>,
): void {
  if (!ENABLED()) return;
  emit(event, { turn: turnCounter, caller: callerOf(), ...data });
}

/** The first frame outside this file: the function that made the call. */
function callerOf(): string {
  const stack = String(new Error().stack ?? "").split("\n").slice(2);
  for (const line of stack) {
    if (line.includes("choiceTrace")) continue;
    const m = /at\s+(?:async\s+)?([^\s(]+)\s*\(?/.exec(line.trim());
    if (m) {
      const name = m[1].replace(/^.*\//, "");
      return name.replace(/\.(ts|js):\d+:\d+$/, "");
    }
  }
  return "?";
}

function emit(event: string, data: Record<string, unknown>): void {
  try {
    // The patient's own words are kept verbatim: the point of the trace is to see what they typed.
    console.error(`[choice] ${event} ${JSON.stringify(data)}`);
  } catch {
    /* a trace never breaks a turn */
  }
}
