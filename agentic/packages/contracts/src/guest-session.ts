import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The guest session token for the turn in flight.
 *
 * The enterprise API has no service identity: every endpoint authenticates a *user* session
 * (JWT plus a live Redis entry keyed by user and device), and `domainAuth` resolves the room
 * from that session rather than from anything the caller sends. So the only honest way for
 * the platform to act on a room is to act as the hub that asked — the hub forwards the token
 * it already holds, and the platform's reach is exactly the hub's reach, never wider.
 *
 * That is a deliberate choice over a shared service account. A service account would be a
 * standing credential with access to every room in the estate, held on a box reachable from
 * the internet. Delegation keeps the blast radius to the turn in flight.
 *
 * AsyncLocalStorage rather than a parameter for the same reason `withVendorLog` uses it: the
 * token has to reach an adapter several layers below, through an interface that must not grow
 * a vendor-specific argument, and turns run concurrently — a module-level variable would hand
 * one guest's token to another guest's turn.
 *
 * Nothing here persists, logs or audits the token. It lives for one turn and is gone.
 */
const guestSession = new AsyncLocalStorage<string>();

/** Run `fn` with `token` as the session for this turn. */
export function withGuestSession<T>(token: string | undefined, fn: () => Promise<T>): Promise<T> {
  if (!token) return fn();
  return guestSession.run(token, fn);
}

/** The current turn's token, or undefined outside a turn or when the hub sent none. */
export function currentGuestSession(): string | undefined {
  return guestSession.getStore();
}
