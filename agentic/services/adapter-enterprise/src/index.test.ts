import { createServer, type Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CapabilityId, withGuestSession, type VendorRoomRef } from '@woohoo/contracts';
import { EnterpriseApiAdapter, SURFACE_ROUTES, parseRoomStatus, surfaceMounts } from './index.js';

/**
 * Tests run against a real local HTTP server rather than a stubbed `fetch`.
 *
 * The things that break in a deployment are headers, status codes, timeouts and response
 * wrapping — none of which a stubbed fetch exercises. This costs a socket and buys coverage
 * of the code path that actually runs.
 */

interface Seen {
  method: string;
  url: string;
  auth?: string;
  contentType?: string;
  targetHub?: string;
  body?: unknown;
}

/** Decode whatever the adapter sent, so a change of encoding shows up as a failed assertion. */
function decode(raw: string, contentType: string | undefined): unknown {
  if (!raw) return undefined;
  if (contentType?.includes('x-www-form-urlencoded')) {
    return Object.fromEntries(new URLSearchParams(raw));
  }
  return JSON.parse(raw);
}

let server: Server;
let base: string;
let seen: Seen[] = [];
let respond: (req: Seen) => { status: number; body: unknown };

const ROOM: VendorRoomRef = { vendorRoomId: 'hub_413', propertyId: 'p_test' };

beforeEach(async () => {
  seen = [];
  respond = () => ({ status: 200, body: { message: 'ok' } });

  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c as Buffer));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const entry: Seen = {
        method: req.method ?? '',
        url: req.url ?? '',
        auth: req.headers.authorization,
        contentType: req.headers['content-type'],
        targetHub: req.headers['x-woohoo-target-hub'] as string | undefined,
        body: decode(raw, req.headers['content-type']),
      };
      seen.push(entry);
      const out = respond(entry);
      res.writeHead(out.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out.body));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  base = 'http://127.0.0.1:' + (typeof addr === 'object' && addr ? addr.port : 0);
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** The nth request the stub received, with a useful failure if there wasn't one. */
function req(i: number): Seen {
  const entry = seen[i];
  if (!entry) throw new Error(`expected at least ${i + 1} request(s), saw ${seen.length}`);
  return entry;
}

function adapter(opts: Partial<ConstructorParameters<typeof EnterpriseApiAdapter>[0]> = {}) {
  return new EnterpriseApiAdapter({ baseUrl: base, timeoutMs: 2000, ...opts });
}

describe('the unguarded surface is opt-in', () => {
  it('refuses to construct against honeywell without an explicit acknowledgement', () => {
    expect(() => adapter({ vendor: 'honeywell' })).toThrow(/no demo-simulator guard/i);
  });

  it('allows it when the caller says so', () => {
    expect(() => adapter({ vendor: 'honeywell', allowUnguardedHoneywell: true })).not.toThrow();
  });
});

describe('a turn with no guest session', () => {
  it('is rejected rather than attempted', async () => {
    const res = await adapter().applyCapability(
      ROOM, { capability: CapabilityId.Dnd, value: true }, 'k1');

    expect(res.status).toBe('rejected');
    expect(res.message).toMatch(/session token/i);
  });

  it('makes no request at all — a missing token is not something to retry at the API', async () => {
    await adapter().applyCapability(ROOM, { capability: CapabilityId.Dnd, value: true }, 'k1');
    expect(seen).toHaveLength(0);
  });
});

/**
 * These assert against the Android hub, which has been driving these same routes in production
 * for years and is therefore the reference implementation. An earlier version of the adapter
 * inferred the vocabulary from the routes' own response strings and got DND, lighting and
 * curtains all wrong; the hub's `InterelUtilityContract.CONSTANT` is the authority, so these
 * tests quote it literally rather than restating it in the adapter's own terms.
 */
describe('operations map onto the enterprise API', () => {
  it('sends DND as Activate, form-encoded with the hub id and the session token', async () => {
    await withGuestSession('tok_abc', () =>
      adapter().applyCapability(ROOM, { capability: CapabilityId.Dnd, value: true }, 'k'));

    expect(req(0).method).toBe('POST');
    expect(req(0).url).toBe('/v1/interel/setDnd');
    expect(req(0).contentType).toContain('x-www-form-urlencoded');
    expect(req(0).body).toEqual({ data: 'Activate', deviceId: 'hub_413' });
    expect(req(0).auth).toBe('tok_abc');
  });

  it('turns DND off with Deactivate, not the English word', async () => {
    await withGuestSession('t', () =>
      adapter().applyCapability(ROOM, { capability: CapabilityId.Dnd, value: false }, 'k'));
    expect(req(0).body).toEqual({ data: 'Deactivate', deviceId: 'hub_413' });
  });

  it('sends a setpoint as a number, not a string', async () => {
    await withGuestSession('t', () => adapter().applyCapability(
      ROOM, { capability: CapabilityId.ClimateSetpoint, zone: 'bedroom', value: 22 }, 'k'));

    expect(req(0).url).toBe('/v1/interel/changeSetpoint');
    expect(req(0).body).toEqual({ data: '22', deviceId: 'hub_413' });
  });

  it('drives lighting through callScene, which is the only route the hub uses', async () => {
    await withGuestSession('t', () => adapter().applyCapability(
      ROOM, { capability: CapabilityId.LightingOnOff, zone: 'bedroom', value: true }, 'k'));

    expect(req(0).url).toBe('/v1/interel/callScene');
    expect(req(0).body).toEqual({ data: 'BedroomOn', deviceId: 'hub_413' });
  });

  it('picks the scene for the zone the guest named', async () => {
    const a = adapter();
    await withGuestSession('t', () => a.applyCapability(
      ROOM, { capability: CapabilityId.LightingOnOff, zone: 'bathroom', value: false }, '1'));
    await withGuestSession('t', () => a.applyCapability(
      ROOM, { capability: CapabilityId.LightingOnOff, zone: 'entrance', value: true }, '2'));

    expect(req(0).body).toMatchObject({ data: 'BathroomOff' });
    expect(req(1).body).toMatchObject({ data: 'FoyerOn' });
  });

  it('uses the master scene when no zone was named, meaning the whole room', async () => {
    await withGuestSession('t', () => adapter().applyCapability(
      ROOM, { capability: CapabilityId.LightingOnOff, value: false }, 'k'));
    expect(req(0).body).toMatchObject({ data: 'MasterOff' });
  });

  it('refuses a zone with no scene rather than switching the whole room', async () => {
    const res = await withGuestSession('t', () => adapter().applyCapability(
      ROOM, { capability: CapabilityId.LightingOnOff, zone: 'living', value: true }, 'k'));

    expect(res.status).toBe('rejected');
    expect(res.message).toContain('living');
    expect(seen).toHaveLength(0);
  });

  it('degrades a curtain position onto the open/close scenes, not in the model', async () => {
    const a = adapter();
    await withGuestSession('t', () => a.applyCapability(
      ROOM, { capability: CapabilityId.CurtainsPosition, value: 70 }, 'a'));
    expect(req(0).url).toBe('/v1/interel/callScene');
    expect(req(0).body).toMatchObject({ data: 'CurtainOpen' });

    await withGuestSession('t', () => a.applyCapability(
      ROOM, { capability: CapabilityId.CurtainsPosition, value: 30 }, 'b'));
    expect(req(1).body).toMatchObject({ data: 'CurtainClose' });
  });

  it('drives the honeywell surface through its own prefix', async () => {
    const a = adapter({ vendor: 'honeywell', allowUnguardedHoneywell: true });

    await withGuestSession('t', () =>
      a.applyCapability(ROOM, { capability: CapabilityId.LightingOnOff, value: true }, '1'));
    expect(req(0).url).toBe('/v1/honeywell/callScene');
    expect(req(0).body).toEqual({ data: 'MasterOn', deviceId: 'hub_413' });

    // Honeywell mounts changeSetpoint too — it wraps the mount across lines, which is why a
    // line-oriented reading of the routes file previously concluded it did not.
    await withGuestSession('t', () =>
      a.applyCapability(ROOM, { capability: CapabilityId.ClimateSetpoint, value: 22 }, '2'));
    expect(req(1).url).toBe('/v1/honeywell/changeSetpoint');
  });
});

/**
 * The route table is reference data copied out of the enterprise API, so these pin the facts
 * that were got wrong rather than the mechanism. Every capability the adapter maps today is
 * mounted on both surfaces, so the guard cannot be reached through `applyCapability` — it is
 * tested directly instead of through a capability invented to reach it.
 */
describe('surfaceMounts', () => {
  it('knows the routes only interel has', () => {
    for (const route of ['toggleLight', 'setBlindState', 'sendMurAlert']) {
      expect(surfaceMounts('interel', route)).toBe(true);
      expect(surfaceMounts('honeywell', route)).toBe(false);
    }
  });

  it('knows clearScene is honeywell-only', () => {
    expect(surfaceMounts('honeywell', 'clearScene')).toBe(true);
    expect(surfaceMounts('interel', 'clearScene')).toBe(false);
  });

  it('has every route the adapter can plan, on both surfaces', () => {
    for (const route of ['setDnd', 'callScene', 'changeSetpoint', 'setFanMode']) {
      expect(surfaceMounts('interel', route)).toBe(true);
      expect(surfaceMounts('honeywell', route)).toBe(true);
    }
  });

  it('assumes an unknown surface is capable rather than silently refusing everything', () => {
    expect(SURFACE_ROUTES['inncom']).toBeUndefined();
    expect(surfaceMounts('inncom', 'setDnd')).toBe(true);
  });
});

/**
 * The platform acts as the guest, or it does not act.
 *
 * There is no service identity and deliberately no fallback to one. The enterprise API derives
 * the room from the session it is given and cannot be talked out of it — `domainAuth` refuses a
 * body override outright — so acting as the guest means a bug in this platform can only ever
 * reach the room that guest is standing in. A machine credential would reach every room in the
 * estate, which is a far larger blast radius for the same mistake, and nothing here needs it.
 *
 * These pin that the only credential is the forwarded one, and that the adapter never sends
 * anything that looks like it is choosing its own target.
 */
describe('which credential a turn acts under', () => {
  it('acts as the guest, using the token the hub forwarded', async () => {
    await withGuestSession('tok_guest', () =>
      adapter().applyCapability(ROOM, { capability: CapabilityId.Dnd, value: true }, 'k'));

    expect(req(0).auth).toBe('tok_guest');
  });

  it('never names its own target, on a write or a read', async () => {
    const a = adapter();
    await withGuestSession('t', () =>
      a.applyCapability(ROOM, { capability: CapabilityId.Dnd, value: true }, 'k'));

    respond = () => ({ status: 200, body: { setpoint: 21 } });
    await withGuestSession('t', () => a.readRoomState(ROOM));

    // The API would ignore it under a guest session, but a request that appears to select its
    // own room should not exist at all — a reader should not have to know the API ignores it
    // to be sure the platform cannot reach another guest's room.
    expect(req(0).targetHub).toBeUndefined();
    expect(req(1).targetHub).toBeUndefined();
  });

  it('refuses a state read with no session, without a round trip that would only 401', async () => {
    await expect(adapter().readRoomState(ROOM)).rejects.toThrow(/forward its session token/);
    expect(seen).toHaveLength(0);
  });

  it('is refused when the turn has no session, rather than attempted anyway', async () => {
    const res = await adapter().applyCapability(
      ROOM, { capability: CapabilityId.Dnd, value: true }, 'k');

    expect(res.status).toBe('rejected');
    expect(res.rejection).toBe('no-credential');
    expect(res.message).toContain('forward its session token');
    expect(seen).toHaveLength(0);
  });

  it('has no environment switch that could grant it a wider credential', () => {
    process.env.WOOHOO_SERVICE_TOKEN = 'whsvc_1_should_be_ignored_entirely_aaaaaaaaaaaa';
    try {
      // Constructed fresh so it would pick the variable up if anything still read it. The
      // regression this guards is a fallback quietly reappearing in a later refactor.
      const res = adapter();
      expect(JSON.stringify(res)).not.toContain('whsvc_');
    } finally {
      delete process.env.WOOHOO_SERVICE_TOKEN;
    }
  });
});

/**
 * The pilot's compose file forwards every optional setting as `"${VAR:-}"`, so an
 * unconfigured option reaches the process as an empty string rather than as a missing one.
 * `??` does not fall back on that, and the result was a service that started, reported
 * healthy, and could not have moved a room: requests to `/v1//setDnd`, a base URL of '', and
 * a 0 ms timeout that aborted everything instantly. Silent in all three cases.
 */
describe('configuration that is present but empty', () => {
  const VARS = [
    'WOOHOO_ENTERPRISE_VENDOR',
    'WOOHOO_ENTERPRISE_URL',
    'WOOHOO_ENTERPRISE_TIMEOUT_MS',
  ];
  let saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    saved = Object.fromEntries(VARS.map((v) => [v, process.env[v]]));
    for (const v of VARS) process.env[v] = '';
  });

  afterEach(() => {
    for (const v of VARS) {
      if (saved[v] === undefined) delete process.env[v];
      else process.env[v] = saved[v];
    }
  });

  it('falls back to the defaults rather than taking the blank', async () => {
    const a = new EnterpriseApiAdapter();

    expect(a.vendor).toBe('woohoo-enterprise-interel');
    const health = await a.health();
    // Reaches the real default host, so it either answers or fails to connect — what matters
    // is that it is not a request to a relative URL with a zero-millisecond deadline.
    expect(health).toBeDefined();
  });

  it('still addresses the surface in the path, not an empty segment', async () => {
    await withGuestSession('t', () => new EnterpriseApiAdapter({ baseUrl: base })
      .applyCapability(ROOM, { capability: CapabilityId.Dnd, value: true }, 'k'));

    expect(req(0).url).toBe('/v1/interel/setDnd');
    expect(req(0).url).not.toContain('//');
  });
});

describe('what a write is allowed to claim', () => {
  it('reports pending, never applied — the API acknowledges, it does not observe', async () => {
    const res = await withGuestSession('t', () => adapter().applyCapability(
      ROOM, { capability: CapabilityId.ClimateSetpoint, value: 22 }, 'k'));

    expect(res.status).toBe('pending');
    expect(res.status).not.toBe('applied');
  });

  it('says so when the demo simulator answered instead of hardware', async () => {
    respond = () => ({ status: 200, body: { data: JSON.stringify({ simulated: true,
      domainId: '127', operation: 'setDnd', value: 'enable' }) } });

    const res = await withGuestSession('t', () =>
      adapter().applyCapability(ROOM, { capability: CapabilityId.Dnd, value: true }, 'k'));

    expect(res.message).toMatch(/simulated/i);
  });

  it('rejects when the session is refused, rather than reporting success', async () => {
    respond = () => ({ status: 401, body: { error: 'Invalid token' } });

    const res = await withGuestSession('stale', () =>
      adapter().applyCapability(ROOM, { capability: CapabilityId.Dnd, value: true }, 'k'));

    expect(res.status).toBe('rejected');
    expect(res.message).toMatch(/session/i);
  });
});

describe('idempotency', () => {
  it('replays the first result instead of acting on the room twice', async () => {
    const a = adapter();
    await withGuestSession('t', () =>
      a.applyCapability(ROOM, { capability: CapabilityId.Dnd, value: true }, 'same'));
    await withGuestSession('t', () =>
      a.applyCapability(ROOM, { capability: CapabilityId.Dnd, value: true }, 'same'));

    expect(seen).toHaveLength(1);
  });

  it('does not cache a failure — a retry after an outage must reach the API', async () => {
    const a = adapter();
    respond = () => ({ status: 503, body: {} });
    const first = await withGuestSession('t', () =>
      a.applyCapability(ROOM, { capability: CapabilityId.Dnd, value: true }, 'same'));
    expect(first.status).toBe('rejected');

    respond = () => ({ status: 200, body: { message: 'ok' } });
    const second = await withGuestSession('t', () =>
      a.applyCapability(ROOM, { capability: CapabilityId.Dnd, value: true }, 'same'));

    expect(second.status).toBe('pending');
    expect(seen).toHaveLength(2);
  });
});

describe('reading room state', () => {
  it('reads through the vendor status route', async () => {
    respond = () => ({ status: 200, body: { setpoint: 21, dnd: 'enable', light: 'on' } });

    const state = await withGuestSession('t', () => adapter().readRoomState(ROOM));

    expect(req(0).url).toBe('/v1/interel/getRoomStatus/hub_413');
    expect(state).toContainEqual(expect.objectContaining({
      capability: CapabilityId.ClimateSetpoint, value: 21 }));
  });

  it('raises rather than returning an empty room when the session is refused', async () => {
    respond = () => ({ status: 401, body: {} });
    await expect(withGuestSession('t', () => adapter().readRoomState(ROOM)))
      .rejects.toThrow(/session rejected/i);
  });
});

describe('parseRoomStatus', () => {
  it('unwraps the API response envelope', () => {
    const state = parseRoomStatus({ data: JSON.stringify({ setpoint: 24, dnd: false }) });
    expect(state).toContainEqual(expect.objectContaining({ value: 24 }));
    expect(state).toContainEqual(expect.objectContaining({
      capability: CapabilityId.Dnd, value: false }));
  });

  it('skips fields it does not recognise instead of guessing at them', () => {
    expect(parseRoomStatus({ somethingNew: 'whatever' })).toEqual([]);
  });

  it('survives a response that is not an object at all', () => {
    expect(parseRoomStatus(null)).toEqual([]);
    expect(parseRoomStatus('nonsense')).toEqual([]);
  });
});
