import { mkdir, mkdtemp, readFile, readlink, rename, rm, rmdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp, type DeliveryOptions } from '../src/app.js';
import type { DeliveryTask } from '../src/domain/booking.js';
import type { DeliveryAck } from '../src/domain/delivery.js';
import type { GuestDevice } from '../src/simulator/guest-device.js';
import { SimulatedTransport } from '../src/simulator/transport.js';
import * as jsonFile from '../src/storage/json-file.js';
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
    // Deadline is only a test failure guard. All delivery time is advanced manually.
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

  pending(): number {
    return this.timers.size;
  }
}

describe('reliable confirmation delivery', () => {
  let dataDir: string;
  let app: FastifyInstance | undefined;
  let clock: ManualClock;
  const code = 'x9z8q';

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'pentice-delivery-'));
    clock = new ManualClock();
  });

  afterEach(async () => {
    try {
      await app?.close();
    } finally {
      app = undefined;
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  async function start(options: DeliveryOptions = {}, logLines?: string[]) {
    let device: GuestDevice | undefined;
    let generated = 0;
    app = buildApp({
      logger: logLines ? { stream: { write: (line: string) => { logLines.push(line); } } } : false,
      dataDir,
      generateCode: () => [code, 'y8w7e', 'b5k8s'][generated++] ?? 'b5k8s',
      delivery: {
        clock,
        random: () => 0,
        ...options,
        onSimulatorReady: (simulator) => { device = simulator; },
      },
    });
    await app.ready();
    if (!device) throw new Error('Delivery simulator was not initialized');
    return { server: app, device };
  }

  async function post(server: FastifyInstance, reservationId = 'R1', guest = 'synthetic-guest') {
    const response = await server.inject({ method: 'POST', url: '/bookings', payload: { reservationId, guest } });
    expect(response.statusCode).toBe(202);
    expect(response.json()).toMatchObject({ reservationId, deliveryStatus: 'PENDING' });
    expect(response.body).not.toContain('confirmationCode');
    expect(JSON.stringify(response.headers)).not.toContain(code);
  }

  async function tasks(): Promise<DeliveryTask[]> {
    return (JSON.parse(await readFile(join(dataDir, 'bookings.json'), 'utf8')) as { outbox: DeliveryTask[] }).outbox;
  }

  const directTransport: DeliveryOptions['createTransport'] = (device) => ({
    send: (message) => device.receive(message),
  });

  const guest = 'synthetic-guest';
  const email = { channel: 'EMAIL', address: 'guest@example.test' } as const;
  const otherEmail = { channel: 'EMAIL', address: 'updated@example.test' } as const;
  const sms = { channel: 'SMS', address: '+12025550101' } as const;
  const message = { guest, reservationId: 'R1', confirmationCode: code, messageId: code };

  function putContact(server: FastifyInstance, contact: unknown) {
    return server.inject({ method: 'PUT', url: '/sim/guests/synthetic-guest/contact', payload: contact as object });
  }

  it('routes pending and future bookings to one current guest contact', async () => {
    const logLines: string[] = [];
    const { server, device } = await start({}, logLines);
    expect((await putContact(server, email)).statusCode).toBe(204);
    await post(server);
    const updated = await putContact(server, otherEmail);
    expect(updated.statusCode).toBe(204);
    expect(updated.body).toBe('');
    await post(server, 'R2');
    await post(server, 'R3', 'other-guest');
    await clock.fire(0);
    await clock.fire(0);
    await clock.fire(0);
    await clock.waitFor(0);
    expect(await device.readInbox('other-guest')).toEqual([
      expect.objectContaining({ reservationId: 'R3' }),
    ]);
    expect((await device.readInbox('other-guest'))[0]).not.toHaveProperty('deliveredTo');
    expect(await device.readInbox(guest)).toMatchObject([
      { reservationId: 'R1', deliveredTo: otherEmail },
      { reservationId: 'R2', deliveredTo: otherEmail },
    ]);
    const logs = logLines.join('\n');
    expect(logs).not.toContain(email.address);
    expect(logs).not.toContain(otherEmail.address);
    expect(logs).not.toContain(code);
  });

  it('rejects an in-flight destination after durable contact changes, even when the address changes back', async () => {
    const entered = deferred<void>();
    const release = deferred<void>();
    const { server, device } = await start({
      createTransport: (simulator) => new SimulatedTransport(simulator, async () => {
        entered.resolve();
        await release.promise;
      }),
    });
    try {
      expect((await putContact(server, email)).statusCode).toBe(204);
      await post(server);
      await clock.fire(0);
      await entered.promise;
      expect((await putContact(server, sms)).statusCode).toBe(204);
      expect((await putContact(server, email)).statusCode).toBe(204);
      release.resolve();
      await clock.waitFor(0);
      expect(await device.readInbox(guest)).toEqual([]);
      expect((await tasks())[0]).toMatchObject({ status: 'PENDING', lastError: 'stale_contact' });
      expect((await putContact(server, sms)).statusCode).toBe(204);
      clock.advance(1_000);
      await clock.fire(0);
      await clock.waitFor(0);
      expect(await device.readInbox(guest)).toMatchObject([{ deliveredTo: sms, messageId: code }]);
      expect((await tasks())[0]).toMatchObject({ status: 'ACKNOWLEDGED', attempts: 2 });
    } finally {
      release.resolve();
    }
  });

  it('commits an admitted receipt before a queued contact update and replays its lost ACK', async () => {
    const { server, device } = await start();
    expect((await putContact(server, email)).statusCode).toBe(204);
    device.setMode(guest, 'DROP_NEXT_ACK');
    await post(server);

    const inboxFile = join(dataDir, 'guest-inbox.json');
    const admitted = deferred<void>();
    const release = deferred<void>();
    const updateQueued = deferred<void>();
    const commitJson = jsonFile.commitJson;
    let inboxWrites = 0;
    vi.spyOn(jsonFile, 'commitJson').mockImplementation(async (file, state) => {
      if (file === inboxFile && ++inboxWrites === 1) {
        admitted.resolve();
        await release.promise;
      }
      await commitJson(file, state);
    });

    const setContact = device.setContact.bind(device);
    vi.spyOn(device, 'setContact').mockImplementation((guestId, contact) => {
      const pending = setContact(guestId, contact);
      updateQueued.resolve();
      return pending;
    });

    try {
      await clock.fire(0);
      await admitted.promise;
      const update = putContact(server, sms);
      await updateQueued.promise;
      expect(inboxWrites).toBe(1);
      expect(device.contactRevision(guest)).toBe(1);
      expect(await device.readInbox(guest)).toEqual([]);

      release.resolve();
      expect((await update).statusCode).toBe(204);
      await clock.waitFor(0);
      expect((await tasks())[0]).toMatchObject({ status: 'PENDING', lastError: 'ack_lost', attempts: 1 });
      const receipt = await device.readInbox(guest);
      expect(receipt).toMatchObject([{ deliveredTo: email, messageId: code }]);
      const persisted = await readFile(inboxFile, 'utf8');
      expect(JSON.parse(persisted)).toMatchObject({
        contacts: [{ guest, revision: 2, contact: sms }],
        messages: receipt,
      });

      clock.advance(1_000);
      await clock.fire(0);
      await clock.waitFor(0);
      expect((await tasks())[0]).toMatchObject({ status: 'ACKNOWLEDGED', attempts: 2 });
      expect(await device.readInbox(guest)).toEqual(receipt);
      expect(await readFile(inboxFile, 'utf8')).toBe(persisted);
      expect(inboxWrites).toBe(2);
    } finally {
      release.resolve();
    }
  });

  it('replays a lost ACK across a contact change and restart without another visible receipt', async () => {
    const { server, device } = await start({ createTransport: directTransport });
    expect((await putContact(server, email)).statusCode).toBe(204);
    device.setMode(guest, 'DROP_NEXT_ACK');
    await post(server);
    await clock.fire(0);
    await clock.waitFor(0);
    expect((await tasks())[0]).toMatchObject({ lastError: 'ack_lost' });
    expect((await putContact(server, sms)).statusCode).toBe(204);
    await server.close();

    const reopened = await start();
    expect(await Promise.all([reopened.device.receive(message), reopened.device.receive(message)]))
      .toEqual([{ messageId: code }, { messageId: code }]);
    clock.advance(1_000);
    await clock.fire(0);
    await clock.waitFor(0);
    expect(await reopened.device.readInbox(guest)).toMatchObject([{ deliveredTo: email, messageId: code }]);
    expect((await tasks())[0]).toMatchObject({ status: 'ACKNOWLEDGED', attempts: 2 });
  });

  it('uses the last committed contact after restart and preserves it when an update fails', async () => {
    const entered = deferred<void>();
    const { server, device } = await start({
      createTransport: () => ({
        async send(_message, signal) {
          entered.resolve();
          return new Promise<DeliveryAck>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        },
      }),
    });
    expect((await putContact(server, email)).statusCode).toBe(204);
    await post(server);
    await clock.fire(0);
    await entered.promise;
    expect((await putContact(server, sms)).statusCode).toBe(204);
    const revision = device.contactRevision(guest);
    expect((await putContact(server, sms)).statusCode).toBe(204);
    expect(device.contactRevision(guest)).toBe(revision);
    expect((await putContact(server, { ...sms, address: 'invalid' })).statusCode).toBe(400);
    const inboxFile = join(dataDir, 'guest-inbox.json');
    const saved = inboxFile + '.saved';
    await rename(inboxFile, saved);
    await mkdir(inboxFile);
    try {
      const failed = await putContact(server, email);
      expect(failed.statusCode).toBe(503);
      expect(failed.body).not.toContain(email.address);
      expect(device.contactRevision(guest)).toBe(revision);
    } finally {
      await rmdir(inboxFile);
      await rename(saved, inboxFile);
    }
    expect((await tasks())[0]).toMatchObject({ status: 'IN_FLIGHT', attempts: 1 });
    await server.close();
    const reopened = await start();
    await clock.fire(0);
    await clock.waitFor(0);
    expect(await reopened.device.readInbox(guest)).toMatchObject([{ deliveredTo: sms }]);
    expect((await tasks())[0]).toMatchObject({ status: 'ACKNOWLEDGED', attempts: 2 });
    expect((await putContact(reopened.server, email)).statusCode).toBe(204);
  });

  it('completes T01/T04 through the inbox without waiting for delivery or logging guest data', async () => {
    const logs: string[] = [];
    const { server, device } = await start({}, logs);
    await post(server);
    expect((await tasks())[0]).toMatchObject({ status: 'PENDING', attempts: 0 });
    expect(await device.readInbox('synthetic-guest')).toEqual([]);
    await clock.fire(0);
    await clock.fire(0);
    await clock.waitFor(100);
    const inbox = await device.readInbox('synthetic-guest');
    expect(inbox).toEqual([expect.objectContaining({ messageId: code, confirmationCode: code, reservationId: 'R1' })]);
    const file = JSON.parse(await readFile(join(dataDir, 'guest-inbox.json'), 'utf8'));
    expect(file).toEqual({ messages: inbox });
    const found = await server.inject({ url: `/${inbox[0]?.confirmationCode.toUpperCase()}` });
    expect(found.statusCode).toBe(200);
    expect(found.json()).toMatchObject({ deliveryStatus: 'ACKNOWLEDGED' });
    await clock.fire(100);
    await clock.waitFor(100);
    expect((await tasks())[0]).toMatchObject({ status: 'ACKNOWLEDGED', attempts: 1 });
    const output = logs.join('');
    for (const event of ['booking_created', 'delivery_attempt', 'confirmation_acknowledged']) expect(output).toContain(event);
    expect(output).not.toContain(code);
    expect(output).not.toContain(code.toUpperCase());
    expect(output).not.toContain('synthetic-guest');
  });

  it('retries an offline guest with persisted backoff while delivering to an online guest (T05)', async () => {
    const { server, device } = await start({ createTransport: directTransport });
    device.setMode('offline-guest', 'OFFLINE');
    await post(server, 'R1', 'offline-guest');
    await post(server, 'R2', 'online-guest');
    await clock.fire(0);
    await clock.fire(0);
    await clock.fire(0);
    await clock.waitFor(100);
    const firstRetry = clock.now() + 200;
    expect(await tasks()).toEqual([
      expect.objectContaining({ status: 'PENDING', attempts: 1, lastError: 'offline', nextAttemptAt: new Date(firstRetry).toISOString() }),
      expect.objectContaining({ status: 'ACKNOWLEDGED', attempts: 1 }),
    ]);
    expect(await device.readInbox('online-guest')).toHaveLength(1);
    expect(await device.readInbox('offline-guest')).toEqual([]);
    clock.advance(200);
    await clock.fire(100);
    await clock.fire(0);
    await clock.waitFor(100);
    expect((await tasks())[0]).toMatchObject({ status: 'PENDING', attempts: 2, nextAttemptAt: new Date(clock.now() + 400).toISOString() });
    device.setMode('offline-guest', 'ONLINE');
    clock.advance(400);
    await clock.fire(100);
    await clock.fire(0);
    await clock.waitFor(100);
    expect((await tasks())[0]).toMatchObject({ status: 'ACKNOWLEDGED', attempts: 3 });
    expect(await device.readInbox('offline-guest')).toHaveLength(1);
  });

  it('drops one ACK after acceptance, then suppresses a duplicate and acknowledges (T06)', async () => {
    const logs: string[] = [];
    const { server, device } = await start({ createTransport: directTransport }, logs);
    device.setMode('synthetic-guest', 'DROP_NEXT_ACK');
    await post(server);
    await clock.fire(0);
    await clock.fire(0);
    await clock.waitFor(100);
    expect((await tasks())[0]).toMatchObject({ status: 'PENDING', attempts: 1, lastError: 'ack_lost' });
    const before = await readFile(join(dataDir, 'guest-inbox.json'), 'utf8');
    expect(await device.readInbox('synthetic-guest')).toHaveLength(1);
    clock.advance(200);
    await clock.fire(100);
    await clock.fire(0);
    await clock.waitFor(100);
    expect((await tasks())[0]).toMatchObject({ status: 'ACKNOWLEDGED', attempts: 2 });
    expect(await readFile(join(dataDir, 'guest-inbox.json'), 'utf8')).toBe(before);
    const output = logs.join('');
    expect(output).toContain('delivery_retry_scheduled');
    expect(output).toContain('duplicate_suppressed');
    expect(output).not.toContain(code);
    expect(output).not.toContain('synthetic-guest');
  });

  it('rejects mismatched and late ACKs; a timeout releases the worker for other bookings (T07)', async () => {
    const delayed = deferred<DeliveryAck>();
    let firstAttempts = 0;
    const { server, device } = await start({
      createTransport: (simulator) => ({
        async send(message) {
          if (message.reservationId !== 'R1') return simulator.receive(message);
          firstAttempts += 1;
          if (firstAttempts === 1) return { messageId: 'wrong' };
          if (firstAttempts === 2) return delayed.promise;
          return simulator.receive(message);
        },
      }),
    });
    await post(server);
    await clock.fire(0);
    await clock.fire(0);
    await clock.waitFor(100);
    expect((await tasks())[0]).toMatchObject({ status: 'PENDING', attempts: 1, lastError: 'ack_mismatch' });
    clock.advance(200);
    await clock.fire(100);
    await clock.waitFor(1_000);
    expect((await tasks())[0]).toMatchObject({ status: 'IN_FLIGHT', attempts: 2 });
    // This request completes while the other task's transport promise is unresolved.
    await post(server, 'R2', 'online-guest');
    await clock.fire(1_000);
    await clock.fire(0);
    await clock.fire(0);
    await clock.waitFor(100);
    delayed.resolve({ messageId: code });
    expect(await tasks()).toEqual([
      expect.objectContaining({ status: 'PENDING', attempts: 2, lastError: 'timeout' }),
      expect.objectContaining({ status: 'ACKNOWLEDGED', attempts: 1 }),
    ]);
    expect(await device.readInbox('online-guest')).toHaveLength(1);
    clock.advance(400);
    await clock.fire(100);
    await clock.fire(0);
    await clock.waitFor(100);
    expect((await tasks())[0]).toMatchObject({ status: 'ACKNOWLEDGED', attempts: 3 });
  });

  it('stops scheduling, aborts active delivery, and reclaims an interrupted claim on startup', async () => {
    const signalReceived = deferred<AbortSignal>();
    const { server } = await start({
      createTransport: () => ({
        async send(_message, signal) {
          signalReceived.resolve(signal);
          return new Promise<DeliveryAck>(() => undefined);
        },
      }),
    });
    await post(server);
    await clock.fire(0);
    await clock.waitFor(1_000);
    const signal = await signalReceived.promise;
    await server.close();
    expect(signal.aborted).toBe(true);
    expect(clock.pending()).toBe(0);
    expect((await tasks())[0]).toMatchObject({ status: 'IN_FLIGHT', attempts: 1 });
    const { device } = await start({ createTransport: directTransport });
    expect((await tasks())[0]).toMatchObject({ status: 'PENDING', attempts: 1 });
    await clock.fire(0);
    await clock.fire(0);
    await clock.waitFor(100);
    expect((await tasks())[0]).toMatchObject({ status: 'ACKNOWLEDGED', attempts: 2 });
    expect(await device.readInbox('synthetic-guest')).toHaveLength(1);
  });

  it('caps backoff and continues retrying a guest after reaching the ceiling', async () => {
    const { server, device } = await start({ createTransport: directTransport, random: () => 0.5 });
    device.setMode('synthetic-guest', 'OFFLINE');
    await post(server);
    const delays = [225, 450, 900, 1_800, 3_600, 4_500, 4_500, 4_500];
    for (const [index, delay] of delays.entries()) {
      await clock.fire(index === 0 ? 0 : 100);
      await clock.fire(0);
      await clock.waitFor(100);
      expect((await tasks())[0]).toMatchObject({
        status: 'PENDING', attempts: index + 1, nextAttemptAt: new Date(clock.now() + delay).toISOString(),
      });
      clock.advance(delay);
    }
    device.setMode('synthetic-guest', 'ONLINE');
    await clock.fire(100);
    await clock.fire(0);
    await clock.waitFor(100);
    expect((await tasks())[0]).toMatchObject({ status: 'ACKNOWLEDGED', attempts: 9 });
  });

  it('retries a failed ACK commit without resending an accepted confirmation', async () => {
    const bookingFile = join(dataDir, 'bookings.json');
    const savedFile = join(dataDir, 'bookings-saved.json');
    const logs: string[] = [];
    let sends = 0;
    const { server, device } = await start({
      createTransport: (simulator) => ({
        async send(message) {
          sends += 1;
          const ack = await simulator.receive(message);
          await rename(bookingFile, savedFile);
          await mkdir(bookingFile);
          return ack;
        },
      }),
    }, logs);
    await post(server);
    await clock.fire(0);
    await clock.waitFor(250);
    const inFlight = await server.inject({ url: `/${code}` });
    expect(inFlight.json()).toMatchObject({ deliveryStatus: 'IN_FLIGHT' });
    expect(await device.readInbox('synthetic-guest')).toHaveLength(1);
    await rmdir(bookingFile);
    await rename(savedFile, bookingFile);
    await clock.fire(250);
    await clock.fire(0);
    await clock.waitFor(100);
    expect((await tasks())[0]).toMatchObject({ status: 'ACKNOWLEDGED', attempts: 1 });
    expect(sends).toBe(1);
    expect(logs.join('')).toContain('commit_delivery_outcome');
    expect(logs.join('')).not.toContain(code);
  });

  it('withholds an ACK on inbox write failure and serializes concurrent duplicate acceptance', async () => {
    const { device } = await start();
    const file = join(dataDir, 'guest-inbox.json');
    const message = { reservationId: 'R1', guest: 'synthetic-guest', messageId: code, confirmationCode: code };
    await mkdir(file);
    await expect(device.receive(message)).rejects.toMatchObject({ reason: 'inbox_storage' });
    expect(await device.readInbox(message.guest)).toEqual([]);
    await rmdir(file);
    device.setMode(message.guest, 'DROP_NEXT_ACK');
    const results = await Promise.allSettled([device.receive(message), device.receive(message)]);
    expect(results).toEqual([
      { status: 'rejected', reason: expect.objectContaining({ reason: 'ack_lost' }) },
      { status: 'fulfilled', value: { messageId: code } },
    ]);
    expect(await device.readInbox(message.guest)).toHaveLength(1);
    await expect(device.receive({ ...message, guest: 'different-guest' })).rejects.toMatchObject({ reason: 'message_conflict' });
    expect(await device.readInbox('different-guest')).toEqual([]);
  });

  it('blocks a repeat admission during a late inbox write and drains that write on transport close', async () => {
    const { device } = await start();
    const transport = new SimulatedTransport(device);
    const message = { reservationId: 'R1', guest: 'synthetic-guest', messageId: code, confirmationCode: code };
    const admitted = deferred<void>();
    const release = deferred<void>();
    const receive = device.receive.bind(device);
    const receiveSpy = vi.spyOn(device, 'receive').mockImplementation(async (incoming) => {
      admitted.resolve();
      await release.promise;
      return receive(incoming);
    });
    const controller = new AbortController();
    const first = transport.send(message, controller.signal);
    try {
      await admitted.promise;
      controller.abort();
      await expect(transport.send(message, new AbortController().signal)).rejects.toMatchObject({ reason: 'transport_error' });
      expect(receiveSpy).toHaveBeenCalledTimes(1);
      expect(await device.readInbox(message.guest)).toHaveLength(0);

      let closed = false;
      const closing = transport.close().then(() => { closed = true; });
      await Promise.resolve();
      expect(closed).toBe(false);
      release.resolve();
      await expect(first).resolves.toEqual({ messageId: code });
      await closing;
      expect(await device.readInbox(message.guest)).toHaveLength(1);
    } finally {
      release.resolve();
      await transport.close();
    }
  });

  it('honors persisted retry time and never resends an acknowledged task after restart (T08)', async () => {
    const sends: string[] = [];
    const createTransport: DeliveryOptions['createTransport'] = (device) => ({
      async send(message) {
        sends.push(message.messageId);
        return device.receive(message);
      },
    });
    const { server, device } = await start({ createTransport });
    device.setMode('offline-guest', 'OFFLINE');
    await post(server, 'R1', 'offline-guest');
    await post(server, 'R2', 'online-guest');
    await clock.fire(0);
    await clock.fire(0);
    await clock.fire(0);
    await clock.waitFor(100);
    const snapshot = await tasks();
    const deadline = clock.now() + 200;
    expect(snapshot).toEqual([
      expect.objectContaining({ messageId: code, status: 'PENDING', attempts: 1, nextAttemptAt: new Date(deadline).toISOString() }),
      expect.objectContaining({ messageId: 'y8w7e', status: 'ACKNOWLEDGED', attempts: 1 }),
    ]);
    await server.close();
    const reopened = await start({ createTransport });
    await clock.fire(0);
    await clock.fire(100);
    await clock.waitFor(100);
    expect(clock.now()).toBeLessThan(deadline);
    expect(await tasks()).toEqual(snapshot);
    expect(sends).toEqual([code, 'y8w7e']);
    expect(await reopened.device.readInbox('online-guest')).toHaveLength(1);

    await clock.fire(100);
    await clock.fire(0);
    await clock.waitFor(100);
    expect((await tasks())[0]).toMatchObject({ status: 'ACKNOWLEDGED', attempts: 2 });
    expect((await tasks())[1]).toEqual(snapshot[1]);
    expect(sends).toEqual([code, 'y8w7e', code]);
    expect(await reopened.device.readInbox('offline-guest')).toHaveLength(1);
  });

  it('deduplicates a lost ACK after restarting both stores before the outcome was saved (T08)', async () => {
    const lost = deferred<unknown>();
    const late = deferred<DeliveryAck>();
    const sends: string[] = [];
    const { server, device } = await start({
      createTransport: (simulator) => ({
        async send(message) {
          sends.push(message.messageId);
          try {
            return await simulator.receive(message);
          } catch (error: unknown) {
            lost.resolve(error);
            return late.promise;
          }
        },
      }),
    });
    device.setMode('synthetic-guest', 'DROP_NEXT_ACK');
    await post(server);
    await clock.fire(0);
    expect(await lost.promise).toMatchObject({ reason: 'ack_lost' });
    const inboxFile = join(dataDir, 'guest-inbox.json');
    const originalInbox = await readFile(inboxFile, 'utf8');
    expect(await device.readInbox('synthetic-guest')).toHaveLength(1);
    expect((await tasks())[0]).toMatchObject({ status: 'IN_FLIGHT', attempts: 1 });
    await post(server, 'R2', 'second-guest');
    await server.close();
    expect(clock.pending()).toBe(0);
    expect(sends).toEqual([code]);

    const reopened = await start({
      createTransport: (simulator) => ({
        async send(message) {
          sends.push(message.messageId);
          return simulator.receive(message);
        },
      }),
    });
    expect(await reopened.device.readInbox('synthetic-guest')).toHaveLength(1);
    expect(await tasks()).toEqual([
      expect.objectContaining({ status: 'PENDING', attempts: 1 }),
      expect.objectContaining({ status: 'PENDING', attempts: 0 }),
    ]);
    // Finish the stale attempt after reboot. It must not affect the reopened app.
    late.reject(new Error('Late completion of the stopped attempt'));
    await clock.fire(0);
    await clock.fire(0);
    await clock.fire(0);
    await clock.waitFor(100);
    expect(sends).toEqual([code, 'y8w7e', code]);
    expect((await tasks())[0]).toMatchObject({ status: 'ACKNOWLEDGED', attempts: 2 });
    expect((await tasks())[1]).toMatchObject({ status: 'ACKNOWLEDGED', attempts: 1 });
    expect(await reopened.device.readInbox('synthetic-guest')).toEqual(JSON.parse(originalInbox).messages);
    const duplicate = await reopened.device.receive({
      messageId: code, confirmationCode: code, reservationId: 'R1', guest: 'synthetic-guest',
    });
    expect(duplicate).toEqual({ messageId: code });
    expect((await tasks())[0]).toMatchObject({ status: 'ACKNOWLEDGED', attempts: 2 });
    expect(await reopened.device.readInbox('synthetic-guest')).toHaveLength(1);
  });

  it('recovers across restart when the durable ACK commit could not be written (T08/T09)', async () => {
    const bookingFile = join(dataDir, 'bookings.json');
    const savedFile = join(dataDir, 'bookings-saved.json');
    const inboxFile = join(dataDir, 'guest-inbox.json');
    const sends: string[] = [];
    const { server } = await start({
      createTransport: (device) => ({
        async send(message) {
          sends.push(message.messageId);
          const ack = await device.receive(message);
          await rename(bookingFile, savedFile);
          await mkdir(bookingFile);
          return ack;
        },
      }),
    });
    await post(server);
    await clock.fire(0);
    await clock.waitFor(250);
    const acceptedInbox = await readFile(inboxFile, 'utf8');
    await server.close();
    expect(clock.pending()).toBe(0);
    await rmdir(bookingFile);
    await rename(savedFile, bookingFile);
    expect((await tasks())[0]).toMatchObject({ status: 'IN_FLIGHT', attempts: 1 });

    const reopened = await start({
      createTransport: (device) => ({
        async send(message) {
          sends.push(message.messageId);
          return device.receive(message);
        },
      }),
    });
    await clock.fire(0);
    await clock.fire(0);
    await clock.waitFor(100);
    expect(sends).toEqual([code, code]);
    expect((await tasks())[0]).toMatchObject({ status: 'ACKNOWLEDGED', attempts: 2 });
    expect(await readFile(inboxFile, 'utf8')).toBe(acceptedInbox);
    expect(await reopened.device.readInbox('synthetic-guest')).toHaveLength(1);
  });

  it.each([
    ['bookings.json', 'booking'],
    ['guest-inbox.json', 'guest inbox'],
  ])('fails startup on a non-ENOENT read error in %s', async (filename, label) => {
    await mkdir(join(dataDir, filename));
    await expect(start().then(() => undefined)).rejects.toMatchObject({
      message: expect.stringContaining(`Unable to read ${label} persistence file`),
      cause: expect.objectContaining({ code: 'EISDIR' }),
    });
    expect(clock.pending()).toBe(0);
  });

  it('rejects corrupt inbox data and preserves the existing booking and inbox bytes (T09)', async () => {
    const { server } = await start();
    await post(server);
    await server.close();
    const bookingsFile = join(dataDir, 'bookings.json');
    const bookingsBefore = await readFile(bookingsFile, 'utf8');
    const inboxFile = join(dataDir, 'guest-inbox.json');
    const corruptInbox = '{"messages":[{"messageId":"x9z8q"}]}';
    await writeFile(inboxFile, corruptInbox);

    await expect(start().then(() => undefined)).rejects.toThrow('Invalid guest inbox persistence file');
    expect(await readFile(bookingsFile, 'utf8')).toBe(bookingsBefore);
    expect(await readFile(inboxFile, 'utf8')).toBe(corruptInbox);
    expect(clock.pending()).toBe(0);
  });

  it.each([
    ['bookings.json', 'booking'],
    ['guest-inbox.json', 'guest inbox'],
  ])('fails startup instead of treating a dangling %s link as empty storage', async (filename, label) => {
    const path = join(dataDir, filename);
    const missingTarget = 'missing-state.json';
    await symlink(missingTarget, path);

    await expect(start().then(() => undefined)).rejects.toThrow(`Unable to read ${label} persistence file`);
    expect(await readlink(path)).toBe(missingTarget);
    expect(clock.pending()).toBe(0);
  });
});
