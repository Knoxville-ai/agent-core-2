/**
 * Open items: what a task hands back besides its answer.
 *
 * A task runs with nobody on the other end of its turn, so it cannot stop and
 * ask. Before this existed the prompt simply said "do not ask clarifying
 * questions", while email routines told the same agent to ask the requester and
 * wait. Caught between the two, agents guessed, or asked through a channel that
 * reached nobody, then undid finished work while they waited for an answer that
 * could not arrive inside the run. S26130 (2026-11-30) lost every decoration
 * that way.
 *
 * The contract now: do everything that is safe, record each call made on the
 * user's behalf as an ASSUMPTION, record each thing only the requester can
 * answer as a QUESTION, and end the run with both in one structured block after
 * the answer. The platform delivers that block to whoever can answer it and
 * hands it back to the next run on the same work, so nothing depends on the
 * model choosing the right channel mid-run.
 *
 * The block is fenced the same loose way as the final-answer marker (see
 * FINAL_ANSWER_FENCE): any run of `=` on either side, any spacing or case, and
 * it must end its line.
 */

export const OPEN_ITEMS_MARKER = "===OPEN ITEMS===";

const OPEN_ITEMS_FENCE = /={2,}[ \t]*OPEN[ \t]+ITEMS[ \t]*={2,}[ \t]*(?=\r?\n|$)/gi;

/** Caps keep one runaway block from flooding an email or a prompt. */
const MAX_ITEMS = 20;
const MAX_TEXT = 1000;
const MAX_OPTIONS = 6;

export interface OpenQuestion {
  question: string;
  /** Answer choices, when the question has a short list of them. */
  options?: string[];
  /** The model's recommended answer, when it has one. */
  recommendation?: string;
  /** What stays undone until the question is answered. */
  blocks?: string;
}

export interface OpenItems {
  /** Calls made on the requester's behalf that they may want to change. */
  assumptions: string[];
  /** Things only the requester can answer. */
  questions: OpenQuestion[];
}

export interface SplitOpenItems {
  /** The answer with the open-items block removed. */
  answer: string;
  /** The parsed block, or null when there was none or it did not parse. */
  openItems: OpenItems | null;
  /** Why a block that was present could not be used. */
  error?: string;
}

function text(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t ? t.slice(0, MAX_TEXT) : null;
}

/** Coerce whatever the model wrote into the OpenItems shape, or explain why not. */
export function normalizeOpenItems(raw: unknown): OpenItems | string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return "the block is not a JSON object";
  }
  const obj = raw as Record<string, unknown>;
  const assumptions: string[] = [];
  if (Array.isArray(obj.assumptions)) {
    for (const a of obj.assumptions) {
      const t = text(a);
      if (t) assumptions.push(t);
      if (assumptions.length >= MAX_ITEMS) break;
    }
  }
  const questions: OpenQuestion[] = [];
  if (Array.isArray(obj.questions)) {
    for (const q of obj.questions) {
      // A bare string is a question with nothing else said about it.
      const entry = typeof q === "string" ? { question: q } : q;
      if (!entry || typeof entry !== "object") continue;
      const e = entry as Record<string, unknown>;
      const question = text(e.question);
      if (!question) continue;
      const out: OpenQuestion = { question };
      if (Array.isArray(e.options)) {
        const options = e.options.map(text).filter((o): o is string => !!o).slice(0, MAX_OPTIONS);
        if (options.length) out.options = options;
      }
      const recommendation = text(e.recommendation);
      if (recommendation) out.recommendation = recommendation;
      const blocks = text(e.blocks);
      if (blocks) out.blocks = blocks;
      questions.push(out);
      if (questions.length >= MAX_ITEMS) break;
    }
  }
  return { assumptions, questions };
}

/** True when there is anything to deliver. */
export function hasOpenItems(items: OpenItems | null | undefined): items is OpenItems {
  return !!items && (items.assumptions.length > 0 || items.questions.length > 0);
}

/**
 * Split the open-items block off a task's final answer.
 *
 * The block is everything after the LAST open-items marker. A block that does
 * not parse leaves the answer untouched, so a human reading the summary still
 * sees what the model wrote.
 */
export function splitOpenItems(answer: string): SplitOpenItems {
  OPEN_ITEMS_FENCE.lastIndex = 0;
  let last: RegExpExecArray | null = null;
  for (let m = OPEN_ITEMS_FENCE.exec(answer); m; m = OPEN_ITEMS_FENCE.exec(answer)) {
    last = m;
    if (m.index === OPEN_ITEMS_FENCE.lastIndex) OPEN_ITEMS_FENCE.lastIndex++;
  }
  if (!last) return { answer, openItems: null };

  const before = answer.slice(0, last.index).trim();
  let body = answer.slice(last.index + last[0].length).trim();
  // Models like to wrap JSON in a code fence; accept it with or without.
  const fenced = /^```[a-zA-Z]*\s*\n?([\s\S]*?)\n?```/.exec(body);
  if (fenced) body = fenced[1]!.trim();
  if (!body) return { answer: before, openItems: { assumptions: [], questions: [] } };

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (err) {
    return {
      answer,
      openItems: null,
      error: `the open-items block is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const items = normalizeOpenItems(parsed);
  if (typeof items === "string") return { answer, openItems: null, error: items };
  return { answer: before, openItems: items };
}
