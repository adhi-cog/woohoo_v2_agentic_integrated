import { describe, expect, it } from 'vitest';
import {
  AdapterUnauthenticated,
  CapabilityId,
  ToolErrorCode,
  turnAuthFailed,
  withTurnCredential,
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
} from '@woohoo/contracts';

import { DeviceStateService } from './device-state.js';

/**
 * A refused credential is not a broken room — architecture doc §37, §69.
 *
 * Both arrive as "the call failed", and the platform used to treat them identically: the read
 * path caught everything and recorded a circuit-breaker failure. That produced the worst
 * possible shape of bug. The hub refreshes a stale token within seconds, but the breaker it
 * tripped on the way stays open for a sixty-second cooldown, so the room keeps reporting
 * `unknown` long after the problem fixed itself. A self-healing error became an outage.
 *
 * The write path was worse. A rejected operation became `NOT_AVAILABLE` with "Tell the guest
 * this is not available in their room" — so a guest whose session had expired was told their
 * room does not have a light it does have. That is a lie a guest acts on: they stop asking.
 *
 * These tests pin both, and pin that the breaker still works for the case it exists for.
 */

const ROOM: VendorRoomRef = { vendorRoomId: 'hub_413', propertyId: 'p_test' };

type Mode = 'ok' | 'unauthenticated' | 'down';

class ModedAdapter implements AutomationAdapter {
  readonly vendor = 'moded';
  reads = 0;
  writes = 0;

  constructor(
    public readMode: Mode = 'ok',
    public writeMode: Mode | 'reject-unsupported' = 'ok',
  ) {}

  async connect(binding: PropertyBinding): Promise<ConnectionHandle> {
    return { propertyId: binding.propertyId, connectedAt: Date.now(), close: async () => {} };
  }
  async health(): Promise<AdapterHealth> {
    return { reachable: true, latencyMs: 1 };
  }
  async readRoomState(): Promise<CapabilityState[]> {
    this.reads += 1;
    if (this.readMode === 'unauthenticated') {
      throw new AdapterUnauthenticated('session rejected reading room state (401)');
    }
    if (this.readMode === 'down') throw new Error('ECONNREFUSED');
    return [
      { capability: CapabilityId.ClimateSetpoint, zone: 'bedroom', value: 21, available: true },
    ];
  }
  subscribe(_room: VendorRoomRef, _cb: (c: StateChange) => void): Unsubscribe {
    return () => {};
  }
  async applyCapability(
    _room: VendorRoomRef,
    _op: CapabilityOperation,
    _key: string,
  ): Promise<CapabilityResult> {
    this.writes += 1;
    if (this.writeMode === 'unauthenticated') {
      return {
        status: 'rejected',
        rejection: 'unauthenticated',
        message: 'session rejected by the enterprise API',
      };
    }
    if (this.writeMode === 'reject-unsupported') {
      return { status: 'rejected', rejection: 'unsupported', message: 'no such operation' };
    }
    if (this.writeMode === 'down') {
      throw new AdapterUnauthenticated('session rejected (403)');
    }
    return { status: 'applied', observed: {
      capability: CapabilityId.ClimateSetpoint, zone: 'bedroom', value: 22, available: true } };
  }
  conformanceSuite(): ConformanceTest[] {
    return [];
  }
}

const OPTS = { minC: 18, maxC: 26, supportsCurtainPosition: true };

describe('a refused credential on the read path', () => {
  it('reports the state as unknown, and says why', async () => {
    const svc = new DeviceStateService(new ModedAdapter('unauthenticated'));
    const snap = await svc.readState(ROOM, OPTS);

    expect(snap.freshness).toBe('unknown');
    expect(snap.authFailed).toBe(true);
  });

  it('does not open the breaker, so the room recovers the moment the token does', async () => {
    const adapter = new ModedAdapter('unauthenticated');
    const svc = new DeviceStateService(adapter);

    // Twice the breaker's threshold of 5. Under the old behaviour this left it wide open.
    for (let i = 0; i < 10; i += 1) await svc.readState(ROOM, OPTS);
    expect(adapter.reads).toBe(10);

    adapter.readMode = 'ok';
    const snap = await svc.readState(ROOM, OPTS);

    // The assertion that matters: a read was actually attempted, rather than short-circuited
    // by an open breaker, and it came back fresh.
    expect(adapter.reads).toBe(11);
    expect(snap.freshness).toBe('fresh');
    expect(snap.authFailed).toBeUndefined();
  });

  it('still opens the breaker when the head-end is genuinely down', async () => {
    const adapter = new ModedAdapter('down');
    const svc = new DeviceStateService(adapter);

    for (let i = 0; i < 5; i += 1) await svc.readState(ROOM, OPTS);
    expect(adapter.reads).toBe(5);

    // Sixth call must not reach the adapter: this is the control the fix must not have broken.
    await svc.readState(ROOM, OPTS);
    expect(adapter.reads).toBe(5);
  });
});

describe('a refused credential on the write path', () => {
  it('is not reported to the guest as a missing feature', async () => {
    const svc = new DeviceStateService(new ModedAdapter('ok', 'unauthenticated'));
    const out = await svc.apply(
      ROOM, { capability: CapabilityId.ClimateSetpoint, zone: 'bedroom', value: 22 }, 'k');

    expect(out.status).toBe('failed');
    expect(out.authFailed).toBe(true);
    expect(out.error?.error).toBe(ToolErrorCode.TemporarilyUnreachable);
    expect(out.error?.retryable).toBe(true);
    // The specific regression: the guest must not be told their room lacks the capability.
    expect(out.error?.error).not.toBe(ToolErrorCode.NotAvailable);
    expect(out.error?.suggestion).toContain('Do not tell them the room lacks this feature');
  });

  it('still reports a genuinely unsupported operation as unavailable', async () => {
    const svc = new DeviceStateService(new ModedAdapter('ok', 'reject-unsupported'));
    const out = await svc.apply(
      ROOM, { capability: CapabilityId.ClimateSetpoint, zone: 'bedroom', value: 22 }, 'k');

    expect(out.status).toBe('failed');
    expect(out.error?.error).toBe(ToolErrorCode.NotAvailable);
    expect(out.authFailed).toBeUndefined();
  });

  it('handles a thrown refusal the same as a reported one', async () => {
    const adapter = new ModedAdapter('ok', 'down');
    const svc = new DeviceStateService(adapter);

    for (let i = 0; i < 6; i += 1) {
      const out = await svc.apply(
        ROOM, { capability: CapabilityId.ClimateSetpoint, zone: 'bedroom', value: 22 }, 'k' + i);
      expect(out.authFailed).toBe(true);
    }
    // Every attempt reached the adapter: no breaker opened behind our backs.
    expect(adapter.writes).toBe(6);
  });
});

describe('the turn-level signal the hub reads', () => {
  it('is raised by a refused write, so the transport can tell the device to refresh', async () => {
    const svc = new DeviceStateService(new ModedAdapter('ok', 'unauthenticated'));

    const flagged = await withTurnCredential(async () => {
      await svc.apply(
        ROOM, { capability: CapabilityId.ClimateSetpoint, zone: 'bedroom', value: 22 }, 'k');
      return turnAuthFailed();
    });

    expect(flagged).toBe(true);
  });

  it('is raised by a refused read as well', async () => {
    const svc = new DeviceStateService(new ModedAdapter('unauthenticated'));

    const flagged = await withTurnCredential(async () => {
      await svc.readState(ROOM, OPTS);
      return turnAuthFailed();
    });

    expect(flagged).toBe(true);
  });

  it('stays down for a turn that worked', async () => {
    const svc = new DeviceStateService(new ModedAdapter('ok', 'ok'));

    const flagged = await withTurnCredential(async () => {
      await svc.apply(
        ROOM, { capability: CapabilityId.ClimateSetpoint, zone: 'bedroom', value: 22 }, 'k');
      return turnAuthFailed();
    });

    expect(flagged).toBe(false);
  });

  it('does not throw outside a turn — it is diagnostics, not control flow', async () => {
    const svc = new DeviceStateService(new ModedAdapter('ok', 'unauthenticated'));
    const out = await svc.apply(
      ROOM, { capability: CapabilityId.ClimateSetpoint, zone: 'bedroom', value: 22 }, 'k');

    expect(out.authFailed).toBe(true);
    expect(turnAuthFailed()).toBe(false);
  });
});
