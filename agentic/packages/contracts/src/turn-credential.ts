import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Whether the credential this turn acted under was refused.
 *
 * Set deep — in the device-state layer, when an adapter reports that the head-end rejected our
 * token — and read at the very top, by the transport that answers the hub. Nothing in between
 * needs to know about it, and nothing in between should have to carry it: the tool-result path
 * is written for the model, which cannot fix a stale token, and `settle()` deliberately flattens
 * a failed outcome down to its ToolError on the way out. A flag threaded through that path
 * would be dropped there, which is exactly what happened before this existed.
 *
 * Why it matters enough to be cross-cutting: an expired session is the *only* failure in this
 * system the device can repair by itself. It refreshes and retries, and the guest never knows.
 * But it can only do that if the answer it gets says "your credential was refused" rather than
 * "the room is unreachable" — and those two were indistinguishable.
 *
 * A mutable box rather than a value, because the signal originates below the frame that needs
 * to read it. `run` only establishes the box; the write happens later, inside the turn.
 */
interface CredentialState {
  authFailed: boolean;
}

const credentialState = new AsyncLocalStorage<CredentialState>();

/** Establish a credential-state box for one turn. */
export function withTurnCredential<T>(fn: () => Promise<T>): Promise<T> {
  return credentialState.run({ authFailed: false }, fn);
}

/**
 * Record that the head-end refused this turn's credential.
 *
 * A no-op outside a turn, on purpose. This is diagnostics plumbing, and a missing box means a
 * caller that did not opt in — not a bug worth failing a guest's request over.
 */
export function markAuthFailed(): void {
  const store = credentialState.getStore();
  if (store) store.authFailed = true;
}

/** True when something in this turn reported a refused credential. */
export function turnAuthFailed(): boolean {
  return credentialState.getStore()?.authFailed ?? false;
}
