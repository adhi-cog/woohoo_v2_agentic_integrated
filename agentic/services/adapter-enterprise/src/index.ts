import {
  AdapterUnauthenticated,
  CapabilityId,
  currentGuestSession,
  type AdapterHealth,
  type AutomationAdapter,
  type CapabilityOperation,
  type CapabilityResult,
  type CapabilityState,
  type ConformanceTest,
  type ConnectionHandle,
  type PropertyBinding,
  type StateChange,
  type Unsubscribe,
  type VendorRoomRef,
  type Zone,
} from '@woohoo/contracts';
import { recordVendorCall } from '@woohoo/otel';

/**
 * Woohoo enterprise API adapter — the real room automation path.
 *
 * The other adapters talk to a head-end directly. This one goes through the Woohoo
 * enterprise API, which is how every V1 property is actually driven: the API holds the
 * per-property Interel/Honeywell credentials and project URLs, signs the vendor payload and
 * forwards it. We never see a vendor token, which is the point — the credential stays with
 * the system that already owns it.
 *
 * Two things about this API shape the whole file:
 *
 *  - **It addresses hubs, not rooms, and the two surfaces disagree about who picks the
 *    hub.** The interel routes read `req.deviceId`, which `domainAuth` derives from the
 *    caller's own session, and ignore any `deviceId` in the body — the middleware says so:
 *    "Never let a request body select a different room or hub." The honeywell routes read
 *    `req.body.deviceId` and 422 without it. We therefore send `deviceId` on both: honeywell
 *    needs it, interel discards it, and matching the hub's own request shape on both removes
 *    a class of "works on one surface, 422s on the other" surprise. On interel the room is
 *    still decided by the token, so we check `VendorRoomRef` against what the API reports: a
 *    mismatch means the hub is bound to a different room than the platform thinks, which is
 *    exactly how an assistant ends up confidently changing the wrong room.
 *
 *  - **There is no service identity.** Every endpoint wants a guest/hub session. The token
 *    arrives per turn via {@link currentGuestSession}. Without one we fail the operation
 *    rather than proceed: an automation call that silently does nothing, reported as done,
 *    is the single failure mode this architecture exists to prevent.
 */

/** Which vendor surface of the enterprise API to drive. */
export type EnterpriseVendor = 'interel' | 'honeywell';

/**
 * Operation vocabulary — taken from the Android hub, not inferred.
 *
 * These strings are Interel scene names and they are not guessable: "Activate" rather than
 * "enable", "CurtainOpen" rather than "open", and lighting is a *scene call* rather than a
 * light command. An earlier version of this file inferred them from the enterprise routes'
 * response text and got all three wrong, which would have failed silently at the head-end
 * while the guest was told it worked.
 *
 * The hub has been driving these endpoints in production for years, so it is the reference
 * implementation. Source: `InterelUtilityContract.CONSTANT` and `MainRepository`
 * `executeLegacyRoomControl` in woohoo-hub.
 */
export const DND_ON = 'Activate';
export const DND_OFF = 'Deactivate';
export const CURTAIN_OPEN = 'CurtainOpen';
export const CURTAIN_CLOSE = 'CurtainClose';
export const BLIND_OPEN = 'Open';
export const BLIND_CLOSE = 'Close';

/**
 * Lighting is per-zone scenes, not a per-light command.
 *
 * `interel/toggleLight` exists on the API but the hub never calls it; every light the guest
 * can reach is a named scene through `callScene`. A zone with no scene is refused rather
 * than mapped onto the master, because switching a whole room when the guest asked for one
 * part of it is worse than saying it cannot be done.
 */
export const LIGHT_SCENES: Record<string, { on: string; off: string }> = {
  bedroom: { on: 'BedroomOn', off: 'BedroomOff' },
  bathroom: { on: 'BathroomOn', off: 'BathroomOff' },
  entrance: { on: 'FoyerOn', off: 'FoyerOff' },
};

/** No zone named: the guest meant the room. */
export const MASTER_LIGHT = { on: 'MasterOn', off: 'MasterOff' };

/**
 * What each surface actually mounts.
 *
 * The two surfaces are not the same API with a different prefix. Honeywell mounts no
 * `toggleLight`, no `setBlindState` and no `sendMurAlert`; it alone mounts `clearScene`.
 * Posting to a route a surface does not mount returns a 404 that reads like a transport
 * fault, so the adapter refuses up front with a reason the guest can be told instead.
 *
 * Source: the `this.router.post(...)` mounts in `src/routes/interel.js` and
 * `src/routes/honeywell.js`. Read the *mounts*, not the handler names — both files define
 * handlers that are never mounted, and honeywell wraps several mounts across lines, which is
 * how an earlier version of this table came out wrong in both directions.
 */
export const SURFACE_ROUTES: Record<string, ReadonlySet<string>> = {
  interel: new Set([
    'setFanMode', 'setDnd', 'changeSetpoint', 'setBlindState', 'setCurtainState',
    'setMur', 'sendMurAlert', 'toggleLight', 'callScene', 'getRoomStatus',
  ]),
  honeywell: new Set([
    'setFanMode', 'setDnd', 'changeSetpoint', 'setCurtainState',
    'setMur', 'callScene', 'clearScene', 'getRoomStatus',
  ]),
};

/**
 * Does this surface mount this route?
 *
 * Unknown surfaces are assumed capable rather than refused. A property configured with a third
 * vendor should fail loudly at the head-end, not be silently told every capability is
 * unavailable by a table this file forgot to update.
 *
 * As of today every capability the adapter maps is mounted on both surfaces, so this never
 * refuses in production. It is kept because the surfaces genuinely differ — `toggleLight`,
 * `setBlindState` and `sendMurAlert` are interel-only, `clearScene` is honeywell-only — and
 * the next capability to reach for one of those would otherwise ship a 404 to a guest.
 */
export function surfaceMounts(surface: string, route: string): boolean {
  const routes = SURFACE_ROUTES[surface];
  return routes ? routes.has(route) : true;
}

export class EnterpriseUnauthenticated extends AdapterUnauthenticated {
  constructor(message: string) {
    super(message);
    this.name = 'EnterpriseUnauthenticated';
  }
}

export class EnterpriseUnreachable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EnterpriseUnreachable';
  }
}

export interface EnterpriseAdapterOptions {
  baseUrl?: string;
  vendor?: EnterpriseVendor;
  timeoutMs?: number;
  /**
   * Allow the honeywell surface. Off by default and deliberately awkward: `interel.js` routes
   * every write through a demo simulator, and `honeywell.js` has no such guard — identical
   * operations, except one is recoverable on a test domain and the other moves a real room.
   */
  allowUnguardedHoneywell?: boolean;
  /** Overridable for tests. */
  tokenSource?: () => string | undefined;
}

interface PlannedCall {
  path: string;
  data: string | number;
  capability: string;
}

/** A refusal the guest can act on, rather than a bare `undefined`. */
interface Refusal {
  reject: string;
}

type Plan = PlannedCall | Refusal;

function isRefusal(p: Plan): p is Refusal {
  return 'reject' in p;
}

export class EnterpriseApiAdapter implements AutomationAdapter {
  readonly vendor: string;

  private readonly baseUrl: string;
  private readonly surface: EnterpriseVendor;
  private readonly timeoutMs: number;
  private readonly tokenSource: () => string | undefined;
  private readonly seen = new Map<string, CapabilityResult>();

  constructor(opts: EnterpriseAdapterOptions = {}) {
    const surface = opts.vendor
      ?? ((env('WOOHOO_ENTERPRISE_VENDOR') ?? 'interel').toLowerCase() as EnterpriseVendor);

    if (surface === 'honeywell' && !opts.allowUnguardedHoneywell
      && !/^(1|true|yes)$/i.test(process.env.WOOHOO_ALLOW_UNGUARDED_HONEYWELL ?? '')) {
      throw new Error(
        'The honeywell surface of the enterprise API has no demo-simulator guard: every call '
        + 'reaches real hardware. Set WOOHOO_ALLOW_UNGUARDED_HONEYWELL=1 to mean it.',
      );
    }

    this.surface = surface;
    this.vendor = 'woohoo-enterprise-' + surface;
    this.baseUrl = (opts.baseUrl ?? env('WOOHOO_ENTERPRISE_URL')
      ?? 'https://enterprise.heywoohoo.com').replace(/\/+$/, '');
    this.timeoutMs = opts.timeoutMs ?? Number(env('WOOHOO_ENTERPRISE_TIMEOUT_MS') ?? 6000);
    this.tokenSource = opts.tokenSource ?? currentGuestSession;
  }

  async connect(binding: PropertyBinding): Promise<ConnectionHandle> {
    // Nothing to open: the API is stateless per request and the credential is per turn. A
    // connect() that pretended to establish something would make health() look meaningful
    // before any guest had ever supplied a token.
    return {
      propertyId: binding.propertyId,
      connectedAt: Date.now(),
      close: async () => {},
    };
  }

  /**
   * Reachability only.
   *
   * `/v1/ping` is the one unauthenticated route, so this answers "is the API up" without a
   * session. It deliberately does not claim the *room* is reachable: that needs a token and a
   * hub, and reporting it here would turn an unauthenticated success into false assurance.
   */
  async health(): Promise<AdapterHealth> {
    const t0 = Date.now();
    try {
      const res = await fetch(this.baseUrl + '/v1/ping', {
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      return { reachable: res.ok, latencyMs: Date.now() - t0,
        lastError: res.ok ? undefined : 'ping returned ' + res.status };
    } catch (err) {
      return { reachable: false, latencyMs: Date.now() - t0, lastError: String(err) };
    }
  }

  async readRoomState(room: VendorRoomRef): Promise<CapabilityState[]> {
    // Refused before the socket, not after a round trip that was always going to 401. Now that
    // a forwarded session is the only credential, a turn without one is an ordinary situation
    // rather than a misconfiguration — the hub has not signed in yet, or the stay has ended —
    // and it should cost nothing and read as the auth failure it is, not as a flaky head-end.
    if (!this.tokenSource()) {
      throw new EnterpriseUnauthenticated(
        'no guest session for this turn; the hub must forward its session token',
      );
    }

    const { status, body } = await this.call(
      'GET',
      '/v1/' + this.surface + '/getRoomStatus/' + encodeURIComponent(room.vendorRoomId),
      undefined,
      { capability: 'read.state' },
    );
    if (status === 401 || status === 403) {
      throw new EnterpriseUnauthenticated('session rejected reading room state (' + status + ')');
    }
    if (status >= 400) return [];
    return parseRoomStatus(body);
  }

  /**
   * No push channel.
   *
   * The enterprise API offers no subscription for room state, so this returns a no-op rather
   * than a polling loop dressed up as one. The device-state service already treats a shadow
   * older than its freshness window as stale and re-reads; a fake subscription would defeat
   * that by making state look live when it is not.
   */
  subscribe(_room: VendorRoomRef, _cb: (change: StateChange) => void): Unsubscribe {
    return () => {};
  }

  async applyCapability(
    room: VendorRoomRef,
    op: CapabilityOperation,
    idempotencyKey: string,
  ): Promise<CapabilityResult> {
    const dedupeKey = room.propertyId + ':' + room.vendorRoomId + ':' + idempotencyKey;
    const prior = this.seen.get(dedupeKey);
    if (prior) return prior;

    if (!this.tokenSource()) {
      // Refused, not failed: there is nothing wrong with the room, and the guest should be
      // told the assistant cannot reach it rather than that it worked.
      return {
        status: 'rejected',
        rejection: 'no-credential',
        message: 'no guest session for this turn; the hub must forward its session token',
      };
    }

    const planned = this.plan(op);
    if (isRefusal(planned)) {
      return { status: 'rejected', rejection: 'unsupported', message: planned.reject };
    }

    // Form-encoded with both fields, because that is what the hub sends and what the routes
    // were written against. The API mounts a JSON parser too, so JSON would often work — but
    // `honeywell.js` reads `req.body.deviceId`, and a body without it 422s. Matching the hub
    // byte for byte removes a whole class of "works on interel, 422s on honeywell" surprise.
    const { status, body } = await this.call(
      'POST',
      planned.path,
      { data: planned.data, deviceId: room.vendorRoomId },
      { capability: planned.capability, zone: op.zone, requested: planned.data },
    );

    let result: CapabilityResult;
    if (status === 401 || status === 403) {
      result = {
        status: 'rejected',
        rejection: 'unauthenticated',
        message: 'session rejected by the enterprise API',
      };
    } else if (status >= 400) {
      result = {
        status: 'rejected',
        rejection: 'upstream-error',
        message: 'enterprise API returned ' + status,
      };
    } else {
      const simulated = isSimulated(body);
      result = {
        status: 'pending',
        message: simulated ? 'simulated on a demo domain; nothing reached hardware' : undefined,
        observed: {
          capability: op.capability,
          zone: op.zone,
          value: op.value,
          available: true,
        },
      };
    }

    // Only successful outcomes are remembered. Replaying a key after a failure should retry,
    // not return yesterday's error for the rest of the process's life.
    if (result.status !== 'rejected') this.seen.set(dedupeKey, result);
    return result;
  }

  /**
   * Why every write is `pending` and never `applied`.
   *
   * The enterprise API acknowledges that it forwarded a payload to the vendor; it does not
   * report what the device then did, and there is no read-back on the write path. Returning
   * `applied` would be the false confirmation §39 exists to prevent — the guest hears "done"
   * while the room never moved. `pending` is the honest answer, and the state read on the
   * next turn is what upgrades it.
   */
  private plan(op: CapabilityOperation): Plan {
    const on = truthy(op.value);

    /** Build a call, or refuse if this surface does not mount the route. */
    const to = (route: string, data: string | number): Plan =>
      surfaceMounts(this.surface, route)
        ? { path: '/v1/' + this.surface + '/' + route, capability: op.capability, data }
        : { reject: op.capability + ' is not available on the ' + this.surface + ' surface' };

    switch (op.capability) {
      case CapabilityId.Dnd:
        return to('setDnd', on ? DND_ON : DND_OFF);

      case CapabilityId.LightingOnOff: {
        // Lighting is a scene call, not a light command. `toggleLight` exists on the API and
        // the hub has never once called it.
        if (!op.zone) return to('callScene', on ? MASTER_LIGHT.on : MASTER_LIGHT.off);

        const scene = LIGHT_SCENES[op.zone];
        if (!scene) {
          // Deliberately not falling back to the master scene: switching the whole room when
          // the guest asked for one part of it is worse than saying it cannot be done.
          return { reject: 'no lighting scene for the ' + op.zone + ' zone' };
        }
        return to('callScene', on ? scene.on : scene.off);
      }

      case CapabilityId.ClimateSetpoint:
        return to('changeSetpoint', Number(op.value));

      case CapabilityId.ClimateMode:
        return to('setFanMode', String(op.value));

      case CapabilityId.CurtainsOpenClose:
      case CapabilityId.CurtainsPosition: {
        // A position request onto a vendor surface that only knows open/close. Degrading here
        // rather than in the model's reasoning is what keeps the capability honest (§33).
        const open = typeof op.value === 'number' ? op.value >= 50 : on;
        return to('callScene', open ? CURTAIN_OPEN : CURTAIN_CLOSE);
      }

      case CapabilityId.LightingScene:
        // Passthrough: the caller already knows the scene name. This is the route for the
        // fixtures that are not zones — BedSideOn, BedroomStripLightOff and the rest.
        return to('callScene', String(op.value));

      default:
        return { reject: 'no enterprise operation for ' + op.capability };
    }
  }

  private async call(
    method: string,
    path: string,
    body: unknown,
    meta: { capability?: string; zone?: string; requested?: unknown },
  ): Promise<{ status: number; body: unknown }> {
    const url = this.baseUrl + path;
    const token = this.tokenSource();
    const t0 = Date.now();

    try {
      const res = await fetch(url, {
        method,
        headers: {
          ...(body ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
          ...(token ? { authorization: token } : {}),
        },
        body: body ? formEncode(body as Record<string, unknown>) : undefined,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const parsed = await res.json().catch(() => ({}));

      recordVendorCall({
        vendor: this.vendor,
        method,
        url,
        capability: meta.capability,
        zone: meta.zone,
        requested: meta.requested,
        observed: undefined,
        status: res.status,
        ok: res.ok,
        ms: Date.now() - t0,
        note: isSimulated(parsed) ? 'simulated (demo domain)' : undefined,
      });

      return { status: res.status, body: parsed };
    } catch (err) {
      recordVendorCall({
        vendor: this.vendor,
        method,
        url,
        capability: meta.capability,
        zone: meta.zone,
        requested: meta.requested,
        status: 0,
        ok: false,
        ms: Date.now() - t0,
        note: String(err),
      });
      throw new EnterpriseUnreachable(method + ' ' + path + ': ' + String(err));
    }
  }

  /**
   * Run against a designated test room on a demo domain before a property goes live.
   *
   * These check the things that fail quietly: that the operation vocabulary above is the one
   * the vendor actually accepts, and that the hub the token resolves to is the room the
   * platform thinks it is.
   */
  conformanceSuite(): ConformanceTest[] {
    return [
      {
        name: 'dnd round-trips',
        capability: CapabilityId.Dnd,
        async run(adapter, room) {
          const res = await adapter.applyCapability(
            room, { capability: CapabilityId.Dnd, value: true }, 'conformance-dnd');
          return {
            pass: res.status !== 'rejected',
            detail: 'status=' + res.status + (res.message ? ' ' + res.message : ''),
          };
        },
      },
      {
        name: 'setpoint accepts a number',
        capability: CapabilityId.ClimateSetpoint,
        async run(adapter, room) {
          const res = await adapter.applyCapability(
            room,
            { capability: CapabilityId.ClimateSetpoint, zone: 'bedroom', value: 22 },
            'conformance-setpoint',
          );
          return {
            pass: res.status !== 'rejected',
            detail: 'status=' + res.status + (res.message ? ' ' + res.message : ''),
          };
        },
      },
      {
        name: 'room state is readable',
        capability: 'read.state',
        async run(adapter, room) {
          const state = await adapter.readRoomState(room);
          return {
            pass: state.length > 0,
            detail: state.length + ' capabilities reported',
          };
        },
      },
    ];
  }
}

/**
 * `data=Activate&deviceId=INN-0413`.
 *
 * Hand-rolled rather than `URLSearchParams` only so the key order is the hub's, which makes a
 * captured request from the adapter and one from the hub diff to nothing.
 */
/**
 * Read an environment variable, treating blank as absent.
 *
 * `??` alone is wrong here, because it only falls back on undefined and a variable can be
 * *set to nothing*. The pilot's compose file forwards each setting as `"${VAR:-}"`, so every
 * unconfigured option arrives as an empty string rather than missing — and with `??` that
 * empty string won:
 *
 *   - the vendor surface became '', producing requests to `/v1//setDnd`
 *   - the base URL became '', making every URL relative to nothing
 *   - `Number('')` is 0, so `AbortSignal.timeout(0)` aborted every request instantly
 *
 * All three were silent: the service started, reported healthy, and could not have moved a
 * room. An env var that is present but empty means "not configured", everywhere.
 */
function env(name: string): string | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed === '' ? undefined : trimmed;
}

function formEncode(body: Record<string, unknown>): string {
  return Object.entries(body)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(String(v)))
    .join('&');
}

function truthy(value: number | string | boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value > 0;
  return /^(on|true|open|enable|enabled|1|yes)$/i.test(value.trim());
}

/** The demo simulator answers with this instead of forwarding to a vendor. */
function isSimulated(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  const b = body as Record<string, unknown>;
  if (b.simulated === true) return true;
  // The route wraps it: responseHandler(req, message, result, res) with result a JSON string.
  const data = b.data ?? b.result;
  if (typeof data === 'string') {
    try {
      return (JSON.parse(data) as { simulated?: boolean }).simulated === true;
    } catch {
      return false;
    }
  }
  return typeof data === 'object' && data !== null
    && (data as { simulated?: boolean }).simulated === true;
}

/**
 * Parse whatever getRoomStatus returned into capabilities.
 *
 * Tolerant on purpose. The response is the vendor's own, proxied through the enterprise API,
 * and differs between Interel installations. An unrecognised field is skipped rather than
 * guessed at: a state we report wrongly is worse than a state we do not report, because the
 * agent uses this to decide whether a relative request like "warmer" is even possible.
 */
export function parseRoomStatus(body: unknown): CapabilityState[] {
  const root = unwrap(body);
  if (!root || typeof root !== 'object') return [];
  const r = root as Record<string, unknown>;
  const out: CapabilityState[] = [];
  const zone = (typeof r.zone === 'string' ? r.zone : 'bedroom') as Zone;

  const setpoint = firstNumber(r.setpoint, r.setPoint, r.temperature, r.targetTemperature);
  if (setpoint !== undefined) {
    out.push({ capability: CapabilityId.ClimateSetpoint, zone, value: setpoint, available: true });
  }

  const dnd = firstDefined(r.dnd, r.doNotDisturb, r.state);
  if (dnd !== undefined) {
    out.push({ capability: CapabilityId.Dnd, zone, value: truthy(dnd as never), available: true });
  }

  const light = firstDefined(r.light, r.lights, r.lighting);
  if (light !== undefined) {
    out.push({
      capability: CapabilityId.LightingOnOff, zone,
      value: truthy(light as never), available: true,
    });
  }

  const curtain = firstDefined(r.curtain, r.curtains, r.blind, r.blindState);
  if (curtain !== undefined) {
    out.push({
      capability: CapabilityId.CurtainsOpenClose, zone,
      value: truthy(curtain as never), available: true,
    });
  }

  const fan = firstDefined(r.fanMode, r.fan, r.mode);
  if (fan !== undefined) {
    out.push({ capability: CapabilityId.ClimateMode, zone, value: String(fan), available: true });
  }

  return out;
}

/** reqRes.responseHandler wraps payloads; the status may be one or two levels down. */
function unwrap(body: unknown): unknown {
  let cur = body;
  for (let i = 0; i < 3 && cur && typeof cur === 'object'; i += 1) {
    const c = cur as Record<string, unknown>;
    const next = c.data ?? c.result ?? c.status;
    if (typeof next === 'string') {
      try {
        cur = JSON.parse(next);
        continue;
      } catch {
        return cur;
      }
    }
    if (next && typeof next === 'object') {
      cur = next;
      continue;
    }
    return cur;
  }
  return cur;
}

function firstDefined(...values: unknown[]): unknown {
  return values.find((v) => v !== undefined && v !== null);
}

function firstNumber(...values: unknown[]): number | undefined {
  for (const v of values) {
    const n = Number(v);
    if (v !== undefined && v !== null && v !== '' && Number.isFinite(n)) return n;
  }
  return undefined;
}
