/**
 * General-knowledge answers, grounded in a live web search rather than the model's training.
 *
 * The identity prompt refuses to answer anything outside the hotel, and the reason it gives is
 * sound: "your training is frozen and the world has moved on since". That objection is to
 * answering from MEMORY, not to answering at all. This module removes the memory and keeps the
 * answer — Gemini runs a Google search for the question and replies from what it finds, with
 * the sources recorded. A guest asking who the president is gets today's answer, not the one
 * that was true when the weights were baked.
 *
 * It is deliberately a tool rather than a loosening of the prompt. Keeping it on the tool side
 * means the same rule still holds everywhere else ("facts come from tool results"), the call is
 * visible in the audit trail with its sources, the policy engine sees it like any other call,
 * and a property that does not want it can simply not have the tool.
 */

function env(name: string): string | undefined {
  const v = process.env[name];
  return v && v.trim() !== '' ? v.trim() : undefined;
}

export interface GeneralAnswer {
  /** Spoken answer, already trimmed to something sayable. */
  answer: string;
  /** Illustration for the room screen, when one was found. */
  imageUrl?: string;
  /** What the picture is of. */
  caption?: string;
  /** Where the picture came from, so the screen can credit it. */
  source?: string;
  /** Sites the answer was grounded in, for the audit record. */
  groundedIn?: string[];
}

/**
 * The model is asked for the answer and, on a final line, the title of the Wikipedia article
 * that best illustrates it. Structured output (responseSchema) cannot be combined with search
 * grounding, so this is the available way to get a second field out of one call — and one call
 * matters: this runs inside a turn a guest is waiting through.
 */
const PROMPT = [
  'Answer the question for a hotel guest who asked it out loud. Rules:',
  '- Answer in one or two sentences, under 35 words, plain spoken English. No markdown, no lists.',
  '- Use the search results. If they disagree with what you remember, the search results win.',
  '- If you cannot find an answer, say so in one sentence.',
  'Then, on the FINAL line and nothing after it, write:',
  'SUBJECT: <the English Wikipedia article title that best illustrates the answer, or NONE>',
].join('\n');

const SUBJECT_LINE = /^SUBJECT:\s*(.+)$/im;

export class GeneralKnowledgeService {
  constructor(
    private readonly model = env('WOOHOO_LLM_MODEL') ?? env('GEMINI_MODEL') ?? 'gemini-flash-latest',
    private readonly apiKey = env('GOOGLE_API_KEY') ?? env('GEMINI_API_KEY') ?? '',
    private readonly endpoint = env('WOOHOO_LLM_ENDPOINT')
      ?? 'https://generativelanguage.googleapis.com/v1beta/models',
    /**
     * Seconds. Shorter than the turn budget on purpose: a search-grounded call is slower than
     * a plain one, and a guest who asked a passing question should not be left listening to
     * silence for the full turn timeout.
     */
    private readonly timeoutMs = Math.max(1, Number(env('WOOHOO_GENERAL_TIMEOUT') ?? 12)) * 1000,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  static isConfigured(): boolean {
    return Boolean(env('GOOGLE_API_KEY') ?? env('GEMINI_API_KEY'));
  }

  async answer(question: string): Promise<GeneralAnswer> {
    if (!this.apiKey) {
      // Not an error the guest should hear about as a failure: the orchestrator turns an
      // unavailable tool into "I cannot help with that", which is the honest outcome.
      throw new Error('general knowledge is not configured: no Gemini API key');
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let payload: unknown;
    try {
      const res = await this.fetchImpl(
        `${this.endpoint}/${this.model}:generateContent`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': this.apiKey },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: `${PROMPT}\n\nQUESTION: ${question}` }] }],
            tools: [{ google_search: {} }],
            generationConfig: {
              temperature: 0.2,
              maxOutputTokens: 600,
              // Thinking off, and this is not a tuning preference. Reasoning tokens are drawn
              // from the SAME budget as the reply: measured here, a "tallest mountain" answer
              // spent 380 tokens thinking and 16 speaking, and the guest heard a sentence that
              // stopped at a comma. The question is a lookup, the searching is done by the
              // search tool, and there is nothing left for the model to reason about. Turning
              // it off also took the call from 6.6s to 2.7s, which the guest is waiting through.
              thinkingConfig: { thinkingBudget: 0 },
            },
          }),
          signal: controller.signal,
        },
      );
      if (!res.ok) {
        throw new Error(`gemini ${res.status}`);
      }
      payload = await res.json();
    } finally {
      clearTimeout(timer);
    }

    const { text, groundedIn } = readCandidate(payload);
    const subject = SUBJECT_LINE.exec(text)?.[1]?.trim();
    const answer = text.replace(SUBJECT_LINE, '').trim();
    if (!answer) {
      throw new Error('gemini returned no answer');
    }

    const result: GeneralAnswer = { answer, groundedIn };
    // Best effort, and bounded: an answer with no picture is a good turn, an answer delayed
    // by a picture is not. Any failure here leaves the spoken answer untouched.
    if (subject && subject.toUpperCase() !== 'NONE') {
      const picture = await this.illustrate(subject).catch(() => undefined);
      if (picture) Object.assign(result, picture);
    }
    return result;
  }

  /**
   * Wikipedia's REST summary endpoint: no key, no quota to manage, and a licensed thumbnail
   * for most people, places and things a guest would ask about. A miss returns nothing rather
   * than an error, because "no picture" is an ordinary outcome, not a fault.
   */
  private async illustrate(
    subject: string,
  ): Promise<{ imageUrl: string; caption: string; source: string } | undefined> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const res = await this.fetchImpl(
        'https://en.wikipedia.org/api/rest_v1/page/summary/'
          + encodeURIComponent(subject.replace(/\s+/g, '_')),
        { headers: { accept: 'application/json' }, signal: controller.signal },
      );
      if (!res.ok) return undefined;
      const body = (await res.json()) as {
        title?: string;
        thumbnail?: { source?: string };
        originalimage?: { source?: string };
        content_urls?: { desktop?: { page?: string } };
      };
      // Prefer the thumbnail: the original can be several megabytes, which a hub on hotel
      // wifi would still be fetching long after the guest stopped caring.
      const imageUrl = body.thumbnail?.source ?? body.originalimage?.source;
      if (!imageUrl) return undefined;
      return {
        imageUrl,
        caption: body.title ?? subject,
        source: body.content_urls?.desktop?.page ?? 'https://en.wikipedia.org',
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Pull the text and the grounding sources out of a Gemini response. */
function readCandidate(payload: unknown): { text: string; groundedIn?: string[] } {
  const candidate = (payload as {
    candidates?: Array<{
      content?: { parts?: Array<{ text?: string }> };
      groundingMetadata?: { groundingChunks?: Array<{ web?: { title?: string } }> };
    }>;
  }).candidates?.[0];

  const text = (candidate?.content?.parts ?? [])
    .map((p) => p.text ?? '')
    .join('')
    .trim();

  const sites = (candidate?.groundingMetadata?.groundingChunks ?? [])
    .map((c) => c.web?.title)
    .filter((t): t is string => Boolean(t));

  return { text, groundedIn: sites.length ? [...new Set(sites)] : undefined };
}
