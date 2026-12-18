import { mkdir, mkdtemp, rename, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type DeliveryOptions } from '../src/app.js';
import { runDemo } from '../src/demo/run-demo.js';
import type { GuestDevice } from '../src/simulator/guest-device.js';
import type { DeliveryClock } from '../src/worker/delivery-worker.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

class ManualClock implements DeliveryClock {
  private time = Date.now() + 60_000;
  private readonly timers = new Set<{ delay: number; at: number; callback: () => void }>();
  private readonly listeners = new Set<() => void>();

  now = () => this.time;

  schedule = (callback: () => void, delay: number) => {
    const timer = { delay, at: this.time + delay, callback };
    this.timers.add(timer);
    for (const listener of this.listeners) listener();
    return () => { this.timers.delete(timer); };
  };

  advance(ms: number): void {
    this.time += ms;
  }

  async waitFor(delay: number): Promise<void> {
    if ([...this.timers].some((timer) => timer.delay === delay)) return;
    const { promise, resolve, reject } = deferred<void>();
    const notify = () => {
      if ([...this.timers].some((timer) => timer.delay === delay)) resolve();
    };
    this.listeners.add(notify);
    const timeout = setTimeout(() => reject(new Error(`No ${delay}ms timer scheduled`)), 1_000);
    try {
      await promise;
    } finally {
      clearTimeout(timeout);
      this.listeners.delete(notify);
    }
  }

  async fire(delay: number): Promise<void> {
    await this.waitFor(delay);
    const timer = [...this.timers].find((entry) => entry.delay === delay);
    if (!timer) throw new Error('Expected a scheduled timer');
    this.timers.delete(timer);
    this.time = Math.max(this.time, timer.at);
    timer.callback();
  }
}

function parseMetricValues(metricsText: string): Map<string, number> {
  const map = new Map<string, number>();
  for (const rawLine of metricsText.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)\s+(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)$/i.exec(line);
    if (match?.[1] !== undefined && match[2] !== undefined) {
      map.set(match[1], Number(match[2]));
    }
  }
  return map;
}

describe('G4 observability, simulation, health, and metrics', () => {
  let rootDir: string;
  let dataDir: string;
  let app: FastifyInstance | undefined;
  let clock: ManualClock;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'pentice-g4-'));
    dataDir = join(rootDir, 'data');
    await mkdir(dataDir);
    clock = new ManualClock();
  });

  afterEach(async () => {
    try {
      await app?.close();
    } finally {
      app = undefined;
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  const directTransport: NonNullable<DeliveryOptions['createTransport']> = (device) => ({
    send: (message) => device.receive(message),
  });

  async function start(options: DeliveryOptions = {}, logLines?: string[], codes: string[] = ['c0de1', 'c0de2', 'c0de3']) {
    let device: GuestDevice | undefined;
    let index = 0;
    app = buildApp({
      logger: logLines ? { level: 'info', stream: { write: (line: string) => { logLines.push(line); } } } : false,
      dataDir,
      generateCode: () => codes[index++] ?? `c000${index}`,
      delivery: {
        clock,
        random: () => 0,
        createTransport: directTransport,
        ...options,
        onSimulatorReady: (simulator) => { device = simulator; },
      },
    });
    await app.ready();
    if (!device) throw new Error('Expected simulator device');
    return { server: app, device };
  }

  it('validates guest simulation modes and rejects invalid payloads or guest identifiers', async () => {
    const { server } = await start();

    for (const mode of ['OFFLINE', 'DROP_NEXT_ACK', 'ONLINE'] as const) {
      const res = await server.inject({
        method: 'POST',
        url: '/sim/guests/ana%40example.test/mode',
        payload: { mode },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ guest: 'ana@example.test', mode });
    }

    const invalidPayloads: unknown[] = [
      {},
      { mode: 'UNKNOWN' },
      { mode: 'online' },
      { mode: 123 },
      { mode: 'ONLINE', extra: true },
      '{"mode":"ONLINE"',
    ];

    for (const payload of invalidPayloads) {
      const res = await server.inject({
        method: 'POST',
        url: '/sim/guests/ana%40example.test/mode',
        headers: { 'content-type': 'application/json' },
        payload: payload as Record<string, unknown> | string,
      });
      expect(res.statusCode).toBe(400);
    }

    for (const badGuestUrl of [
      '/sim/guests/%20%20%20/mode',
      `/sim/guests/${'g'.repeat(255)}/mode`,
      '/sim/guests/%FF/mode',
    ]) {
      const res = await server.inject({
        method: 'POST',
        url: badGuestUrl,
        payload: { mode: 'OFFLINE' },
      });
      expect(res.statusCode, badGuestUrl).toBe(400);
    }

    for (const badInboxUrl of [
      '/sim/guests/%20%20/inbox',
      `/sim/guests/${'g'.repeat(255)}/inbox`,
      '/sim/guests/%FF/inbox',
    ]) {
      const res = await server.inject({ method: 'GET', url: badInboxUrl });
      expect(res.statusCode, badInboxUrl).toBe(400);
    }
  });

  it('supports URL-encoded maximum-length guest and reservation identifiers and isolates guest inboxes', async () => {
    const { server } = await start();

    // 254-char guest with characters requiring percent-encoding (encoded length > 350 > default 100)
    const maxGuestA = `${'a+b/c@'.repeat(42)}xy`;
    expect(maxGuestA).toHaveLength(254);
    const guestB = 'guest/b+2@example.test';
    // 128-char reservationId with characters requiring percent-encoding (encoded length > 250 > default 100)
    const maxReservationA = 'R/'.repeat(64);
    expect(maxReservationA).toHaveLength(128);

    const encodedGuestA = encodeURIComponent(maxGuestA);
    const encodedGuestB = encodeURIComponent(guestB);
    const encodedResA = encodeURIComponent(maxReservationA);
    expect(encodedGuestA.length).toBeGreaterThan(300);
    expect(encodedResA.length).toBeGreaterThan(180);

    const modeRes = await server.inject({
      method: 'POST',
      url: `/sim/guests/${encodedGuestA}/mode`,
      payload: { mode: 'ONLINE' },
    });
    expect(modeRes.statusCode).toBe(200);
    expect(modeRes.json()).toEqual({ guest: maxGuestA, mode: 'ONLINE' });

    expect((await server.inject({
      method: 'POST',
      url: '/bookings',
      payload: { reservationId: maxReservationA, guest: maxGuestA },
    })).statusCode).toBe(202);

    expect((await server.inject({
      method: 'POST',
      url: '/bookings',
      payload: { reservationId: 'RES-B', guest: guestB },
    })).statusCode).toBe(202);

    await clock.fire(0);
    await clock.fire(0);
    await clock.fire(0);
    await clock.waitFor(100);

    const inboxA = await server.inject({ method: 'GET', url: `/sim/guests/${encodedGuestA}/inbox` });
    expect(inboxA.statusCode).toBe(200);
    expect(inboxA.json()).toEqual({
      guest: maxGuestA,
      messages: [
        expect.objectContaining({
          reservationId: maxReservationA,
          guest: maxGuestA,
          confirmationCode: 'c0de1',
          messageId: 'c0de1',
        }),
      ],
    });

    const inboxB = await server.inject({ method: 'GET', url: `/sim/guests/${encodedGuestB}/inbox` });
    expect(inboxB.statusCode).toBe(200);
    expect(inboxB.json()).toEqual({
      guest: guestB,
      messages: [
        expect.objectContaining({
          reservationId: 'RES-B',
          guest: guestB,
          confirmationCode: 'c0de2',
          messageId: 'c0de2',
        }),
      ],
    });

    const inboxUnknown = await server.inject({ method: 'GET', url: '/sim/guests/nobody%40example.test/inbox' });
    expect(inboxUnknown.statusCode).toBe(200);
    expect(inboxUnknown.json()).toEqual({ guest: 'nobody@example.test', messages: [] });

    const deliveryA = await server.inject({ method: 'GET', url: `/bookings/${encodedResA}/delivery` });
    expect(deliveryA.statusCode).toBe(200);
    expect(deliveryA.json()).toEqual({
      reservationId: maxReservationA,
      status: 'ACKNOWLEDGED',
      attempts: 1,
      lastError: null,
      nextAttemptAt: null,
      acknowledgedAt: expect.any(String),
    });
  });

  it('exposes delivery inspection transitions without leaking confirmation codes and handles unknown reservations', async () => {
    const { server } = await start();

    const missing = await server.inject({ method: 'GET', url: '/bookings/R-UNKNOWN/delivery' });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: 'Reservation not found' });

    for (const invalidUrl of [
      '/bookings/%20%20/delivery',
      `/bookings/${'R'.repeat(129)}/delivery`,
      '/bookings/%FF/delivery',
    ]) {
      const bad = await server.inject({ method: 'GET', url: invalidUrl });
      expect(bad.statusCode, invalidUrl).toBe(400);
    }

    await server.inject({
      method: 'POST',
      url: '/sim/guests/offline%40example.test/mode',
      payload: { mode: 'OFFLINE' },
    });

    const created = await server.inject({
      method: 'POST',
      url: '/bookings',
      payload: { reservationId: 'R-INSPECT', guest: 'offline@example.test' },
    });
    expect(created.statusCode).toBe(202);

    const initial = await server.inject({ method: 'GET', url: '/bookings/R-INSPECT/delivery' });
    expect(initial.statusCode).toBe(200);
    expect(initial.body).not.toContain('c0de1');
    expect(initial.body).not.toContain('confirmationCode');
    expect(initial.body).not.toContain('messageId');
    expect(initial.json()).toEqual({
      reservationId: 'R-INSPECT',
      status: 'PENDING',
      attempts: 0,
      lastError: null,
      nextAttemptAt: expect.any(String),
      acknowledgedAt: null,
    });

    // Trigger first attempt while OFFLINE
    await clock.fire(0);
    await clock.fire(0);
    await clock.waitFor(100);

    const retrying = await server.inject({ method: 'GET', url: '/bookings/R-INSPECT/delivery' });
    expect(retrying.statusCode).toBe(200);
    expect(retrying.body).not.toContain('c0de1');
    expect(retrying.json()).toEqual({
      reservationId: 'R-INSPECT',
      status: 'PENDING',
      attempts: 1,
      lastError: 'offline',
      nextAttemptAt: new Date(clock.now() + 200).toISOString(),
      acknowledgedAt: null,
    });

    // Switch guest ONLINE and advance past retry backoff
    await server.inject({
      method: 'POST',
      url: '/sim/guests/offline%40example.test/mode',
      payload: { mode: 'ONLINE' },
    });
    clock.advance(200);
    await clock.fire(100);
    await clock.fire(0);
    await clock.waitFor(100);

    const settled = await server.inject({ method: 'GET', url: '/bookings/R-INSPECT/delivery' });
    expect(settled.statusCode).toBe(200);
    expect(settled.body).not.toContain('c0de1');
    expect(settled.json()).toEqual({
      reservationId: 'R-INSPECT',
      status: 'ACKNOWLEDGED',
      attempts: 2,
      lastError: null,
      nextAttemptAt: null,
      acknowledgedAt: expect.any(String),
    });
  });

  it('verifies actual storage readiness in GET /health rather than returning an unchecked status', async () => {
    const { server } = await start();

    const healthy = await server.inject({ method: 'GET', url: '/health' });
    expect(healthy.statusCode).toBe(200);
    expect(healthy.json()).toEqual({
      status: 'ok',
      checks: { storage: 'ok' },
      deliveryWorker: 'running',
      pendingDeliveries: 0,
    });

    // Move dataDir away so storage is genuinely unavailable
    const displaced = join(rootDir, 'displaced-data');
    await rename(dataDir, displaced);
    try {
      const unhealthy = await server.inject({ method: 'GET', url: '/health' });
      expect(unhealthy.statusCode).toBe(503);
      expect(unhealthy.body).not.toContain(dataDir);
      expect(unhealthy.json()).toEqual({
        status: 'unhealthy',
        checks: { storage: 'error' },
        deliveryWorker: 'running',
        pendingDeliveries: 0,
      });
    } finally {
      await rename(displaced, dataDir);
    }

    // Corrupt guest-inbox.json path into a directory
    const inboxPath = join(dataDir, 'guest-inbox.json');
    await mkdir(inboxPath);
    try {
      const corrupted = await server.inject({ method: 'GET', url: '/health' });
      expect(corrupted.statusCode).toBe(503);
      expect(corrupted.json()).toMatchObject({
        status: 'unhealthy',
        checks: { storage: 'error' },
      });
    } finally {
      await rmdir(inboxPath);
    }

    const recovered = await server.inject({ method: 'GET', url: '/health' });
    expect(recovered.statusCode).toBe(200);
    expect(recovered.json()).toMatchObject({ status: 'ok', checks: { storage: 'ok' } });

    await server.close();
    app = buildApp({ logger: false, dataDir });
    await app.ready();
    const disabledWorkerHealth = await app.inject({ method: 'GET', url: '/health' });
    expect(disabledWorkerHealth.statusCode).toBe(200);
    expect(disabledWorkerHealth.json()).toEqual({
      status: 'ok',
      checks: { storage: 'ok' },
      deliveryWorker: 'disabled',
      pendingDeliveries: 0,
    });
  });

  it('records accurate low-cardinality Prometheus metrics, prevents double-counting duplicates, and resets cumulative counters on restart', async () => {
    const logs: string[] = [];
    const guest = 'secret.guest+metrics@example.test';
    const { server, device } = await start({}, logs, ['secr1', 'secr2']);

    await server.inject({
      method: 'POST',
      url: `/sim/guests/${encodeURIComponent(guest)}/mode`,
      payload: { mode: 'DROP_NEXT_ACK' },
    });

    // 1. Create booking (202) + idempotent repeat (200) + conflict (409) + invalid (400)
    expect((await server.inject({
      method: 'POST', url: '/bookings', payload: { reservationId: 'R-METRIC-1', guest },
    })).statusCode).toBe(202);
    expect((await server.inject({
      method: 'POST', url: '/bookings', payload: { reservationId: 'R-METRIC-1', guest },
    })).statusCode).toBe(200);
    expect((await server.inject({
      method: 'POST', url: '/bookings', payload: { reservationId: 'R-METRIC-1', guest: 'other@example.test' },
    })).statusCode).toBe(409);
    expect((await server.inject({
      method: 'POST', url: '/bookings', payload: { reservationId: '', guest },
    })).statusCode).toBe(400);

    // Before worker fires: 1 created, 1 pending
    const beforeAttempt = await server.inject({ method: 'GET', url: '/metrics' });
    expect(beforeAttempt.statusCode).toBe(200);
    expect(beforeAttempt.headers['content-type']).toContain('text/plain');
    const initialMetrics = parseMetricValues(beforeAttempt.body);
    expect(initialMetrics.get('bookings_created_total')).toBe(1);
    expect(initialMetrics.get('pending_deliveries')).toBe(1);
    expect(initialMetrics.get('confirmations_acknowledged_total')).toBe(0);

    // First attempt under DROP_NEXT_ACK: inbox persists message, ACK dropped -> retry scheduled
    await clock.fire(0);
    await clock.fire(0);
    await clock.waitFor(100);

    const afterDrop = parseMetricValues((await server.inject({ method: 'GET', url: '/metrics' })).body);
    expect(afterDrop.get('delivery_attempts_total')).toBe(1);
    expect(afterDrop.get('delivery_retries_total')).toBe(1);
    expect(afterDrop.get('confirmations_acknowledged_total')).toBe(0);
    expect(afterDrop.get('duplicate_confirmations_prevented_total')).toBe(0);
    expect(afterDrop.get('pending_deliveries')).toBe(1);

    // Second attempt: duplicate suppressed in inbox, ACK returned -> ACKNOWLEDGED once
    clock.advance(200);
    await clock.fire(100);
    await clock.fire(0);
    await clock.waitFor(100);

    const metricsRes = await server.inject({ method: 'GET', url: '/metrics' });
    expect(metricsRes.body).not.toContain(guest);
    expect(metricsRes.body).not.toContain('secr1');
    expect(metricsRes.body).not.toContain('R-METRIC-1');
    const afterAck = parseMetricValues(metricsRes.body);
    expect(afterAck.get('bookings_created_total')).toBe(1);
    expect(afterAck.get('delivery_attempts_total')).toBe(2);
    expect(afterAck.get('delivery_retries_total')).toBe(1);
    expect(afterAck.get('duplicate_confirmations_prevented_total')).toBe(1);
    expect(afterAck.get('confirmations_acknowledged_total')).toBe(1);
    expect(afterAck.get('pending_deliveries')).toBe(0);
    expect(afterAck.get('delivery_duration_seconds_count')).toBe(1);

    // Direct duplicate arrival after acknowledgement returns ACK without counting a second acknowledged delivery
    const extraAck = await device.receive({
      reservationId: 'R-METRIC-1',
      guest,
      confirmationCode: 'secr1',
      messageId: 'secr1',
    });
    expect(extraAck).toEqual({ messageId: 'secr1' });
    const afterDuplicateAck = parseMetricValues((await server.inject({ method: 'GET', url: '/metrics' })).body);
    expect(afterDuplicateAck.get('duplicate_confirmations_prevented_total')).toBe(2);
    expect(afterDuplicateAck.get('confirmations_acknowledged_total')).toBe(1);

    // Force a storage_error on booking creation to verify all 6 structured log events and zero sensitive leaks
    const bookingsFile = join(dataDir, 'bookings.json');
    const backupFile = join(dataDir, 'bookings.bak.json');
    await rename(bookingsFile, backupFile);
    await mkdir(bookingsFile);
    try {
      const storageFail = await server.inject({
        method: 'POST', url: '/bookings', payload: { reservationId: 'R-FAIL', guest },
      });
      expect(storageFail.statusCode).toBe(503);
    } finally {
      await rmdir(bookingsFile);
      await rename(backupFile, bookingsFile);
    }

    // Add one offline pending booking before restart to prove process-local counter reset + durable pending gauge
    await server.inject({
      method: 'POST',
      url: `/sim/guests/${encodeURIComponent(guest)}/mode`,
      payload: { mode: 'OFFLINE' },
    });
    expect((await server.inject({
      method: 'POST', url: '/bookings', payload: { reservationId: 'R-METRIC-2', guest },
    })).statusCode).toBe(202);

    const parsedLogs = logs.map((line) => JSON.parse(line) as { event?: string });
    const observedEvents = new Set(parsedLogs.map((entry) => entry.event).filter(Boolean));
    for (const expectedEvent of [
      'booking_created',
      'storage_error',
      'delivery_attempt',
      'delivery_retry_scheduled',
      'confirmation_acknowledged',
      'duplicate_suppressed',
    ]) {
      expect(observedEvents).toContain(expectedEvent);
    }
    const rawLogs = logs.join('');
    expect(rawLogs).not.toContain(guest);
    expect(rawLogs).not.toContain('secr1');
    expect(rawLogs).not.toContain('secr2');

    // Restart application over same dataDir: cumulative counters reset to 0, pending_deliveries reflects persisted state (1)
    await server.close();
    const reopened = await start({}, undefined, ['secr3']);
    const afterRestart = parseMetricValues((await reopened.server.inject({ method: 'GET', url: '/metrics' })).body);
    expect(afterRestart.get('bookings_created_total')).toBe(0);
    expect(afterRestart.get('confirmations_acknowledged_total')).toBe(0);
    expect(afterRestart.get('pending_deliveries')).toBe(1);
  });

  it('executes the full end-to-end automated demo over real HTTP and cleans up temporary resources', async () => {
    const output: string[] = [];
    const summary = await runDemo({ write: (line) => { output.push(line); } });

    expect(summary.dataDirCleaned).toBe(true);
    expect(summary.scenarios.happyPath.attempts).toBe(1);
    expect(summary.scenarios.offlineRecovery.offlineAttemptsObserved).toBeGreaterThanOrEqual(2);
    expect(summary.scenarios.offlineRecovery.finalAttempts).toBeGreaterThan(
      summary.scenarios.offlineRecovery.offlineAttemptsObserved,
    );
    expect(summary.scenarios.lostAck.attempts).toBeGreaterThanOrEqual(2);
    expect(summary.scenarios.lostAck.inboxMessages).toBe(1);
    expect(summary.metrics['bookings_created_total']).toBe(3);
    expect(summary.metrics['confirmations_acknowledged_total']).toBe(3);
    expect(summary.metrics['pending_deliveries']).toBe(0);
    expect(output.join('\n')).toContain('[SCENARIO 4 — Observability] PASS');
  });
});
