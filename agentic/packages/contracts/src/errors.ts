/**
 * The standard tool-error envelope — architecture doc §32.1, "errors must be instructions".
 *
 * A bare vendor code ("INNCOM: ERR_0x8004") produces either a hallucinated explanation or a
 * dead-end apology. Every error the model sees is normalised into this small vocabulary plus
 * a suggestion it can act on.
 */
export const ToolErrorCode = {
  /** The room does not have this capability, or the item is off the menu. */
  NotAvailable: 'NOT_AVAILABLE',
  /** Policy refused it. The model must not retry or rephrase to get around this. */
  NotPermitted: 'NOT_PERMITTED',
  /** The head-end or upstream is unreachable right now. Offer the staff path. */
  TemporarilyUnreachable: 'TEMPORARILY_UNREACHABLE',
  /** T3 action needs a separate confirmed turn (§44.1). */
  NeedsConfirmation: 'NEEDS_CONFIRMATION',
  /** Schema or bounds violation. The detail says what a valid value looks like. */
  InvalidArgument: 'INVALID_ARGUMENT',
  /** Per-device, per-stay or per-property limit hit. */
  RateLimited: 'RATE_LIMITED',
  /** A request of this kind is already open — do not create a duplicate. */
  Duplicate: 'DUPLICATE',
} as const;
export type ToolErrorCode = (typeof ToolErrorCode)[keyof typeof ToolErrorCode];

export interface ToolError {
  error: ToolErrorCode;
  /** Plain statement of what went wrong, safe to paraphrase to a guest. */
  detail: string;
  /** What the agent should do next. This is the field that makes self-correction work. */
  suggestion: string;
  retryable: boolean;
}

export function toolError(
  code: ToolErrorCode,
  detail: string,
  suggestion: string,
  retryable = false,
): ToolError {
  return { error: code, detail, suggestion, retryable };
}

export function isToolError(v: unknown): v is ToolError {
  return typeof v === 'object' && v !== null && 'error' in v && 'suggestion' in v;
}

/** Thrown inside the platform; never surfaced to the model directly. */
export class PlatformError extends Error {
  constructor(
    message: string,
    readonly code: ToolErrorCode = ToolErrorCode.TemporarilyUnreachable,
    readonly retryable = true,
  ) {
    super(message);
    this.name = 'PlatformError';
  }
}

/**
 * The credential this turn is acting under was refused by the head-end.
 *
 * This is deliberately not a transport failure, and the distinction is the whole reason the
 * class exists. A refused credential looks identical to an unreachable room at the socket —
 * both are "the call didn't work" — but they need opposite handling:
 *
 *  - An unreachable room should trip the circuit breaker. Hammering a dead head-end helps
 *    nobody, and the breaker is what stops a whole property's turns from hanging.
 *  - A refused credential must NOT. The room is fine; the token is stale. Tripping the breaker
 *    means the room stays degraded for the cooldown *after* the hub has already refreshed and
 *    fixed the problem — a self-inflicted outage on top of a recoverable error.
 *
 * It is also the signal the hub acts on: an expired session is the one failure the device can
 * repair by itself, by refreshing and retrying, but only if it can tell this case apart from
 * a head-end that is genuinely down.
 *
 * Vendor-neutral on purpose. Adapters subclass it rather than core importing their error types,
 * so nothing above the adapter boundary learns which vendor refused.
 */
export class AdapterUnauthenticated extends PlatformError {
  constructor(message: string) {
    // From the model's point of view this is "I can't reach the room", and not retryable within
    // the turn: no amount of rephrasing fixes a stale token, and the repair happens a layer
    // below. The hub's retry is a new turn, not a tool retry.
    super(message, ToolErrorCode.TemporarilyUnreachable, false);
    this.name = 'AdapterUnauthenticated';
  }
}

/** True for an auth refusal from any adapter, without naming one. */
export function isUnauthenticated(err: unknown): err is AdapterUnauthenticated {
  return err instanceof AdapterUnauthenticated;
}
