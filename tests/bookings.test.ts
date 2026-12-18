import { mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';

interface PersistedState {
  bookings: Array<{ reservationId: string; guest: string; confirmationCode: string; createdAt: string }>;
  outbox: Array<{
    messageId: string;
    reservationId: string;
    guest: string;
    confirmationCode: string;
    status: string;
    attempts: number;
    nextAttemptAt: string;
  }>;
}

describe('G1 booking management', () => {
  let rootDir: string;
  let dataDir: string;
  let file: string;
  let app: FastifyInstance | undefined;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'pentice-bookings-'));
    dataDir = join(rootDir, 'data');
    await mkdir(dataDir);
    file = join(dataDir, 'bookings.json');
  });

  afterEach(async () => {
    try {
      await app?.close();
    } finally {
      app = undefined;
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  function start(generateCode?: () => string) {
    app = buildApp({ logger: false, dataDir, ...(generateCode && { generateCode }) });
    return app;
  }

  function post(server: FastifyInstance, reservationId = 'R123', guest = 'guest-1') {
    return server.inject({ method: 'POST', url: '/bookings', payload: { reservationId, guest } });
  }

  async function readState(): Promise<PersistedState> {
    return JSON.parse(await readFile(file, 'utf8')) as PersistedState;
  }

  it('creates and persists a booking and PENDING task, and retrieves it with an uppercase code', async () => {
    const server = start();
    const created = await post(server);
    expect(created.statusCode).toBe(202);
    const { bookings, outbox } = await readState();
    expect(bookings).toHaveLength(1);
    const [booking] = bookings;
    if (!booking) throw new Error('Expected a persisted booking');
    expect(booking).toEqual({
      reservationId: 'R123', guest: 'guest-1',
      confirmationCode: expect.stringMatching(/^[a-z0-9]{5}$/),
      createdAt: expect.any(String),
    });
    expect(created.json()).toEqual({
      reservationId: booking.reservationId, deliveryStatus: 'PENDING', createdAt: booking.createdAt,
    });
    expect(outbox).toEqual([{
      messageId: booking.confirmationCode, reservationId: booking.reservationId, guest: booking.guest,
      confirmationCode: booking.confirmationCode, status: 'PENDING', attempts: 0,
      nextAttemptAt: booking.createdAt,
    }]);
    const found = await server.inject({ url: `/${booking.confirmationCode.toUpperCase()}` });
    expect(found.statusCode).toBe(200);
    expect(found.json()).toEqual({ ...booking, deliveryStatus: 'PENDING' });
  });

  it('keeps the generated code out of create, repeat, conflict and invalid POST replies', async () => {
    const server = start(() => 'x9z8q');
    const responses = [
      await post(server),
      await post(server),
      await post(server, 'R123', 'guest-2'),
      await post(server, ''),
    ];
    expect(responses.map((response) => response.statusCode)).toEqual([202, 200, 409, 400]);
    for (const response of responses) {
      expect(response.body).not.toContain('x9z8q');
      expect(response.body).not.toContain('confirmationCode');
      expect(JSON.stringify(response.headers)).not.toContain('x9z8q');
    }
  });

  it('rejects invalid booking fields and malformed JSON without generating a code', async () => {
    const generate = vi.fn(() => 'x9z8q');
    const server = start(generate);
    const payloads = [
      {}, { reservationId: 'r' }, { reservationId: 1, guest: 'guest-1' },
      { reservationId: '   ', guest: 'guest-1' }, { reservationId: 'r', guest: '   ' },
      { reservationId: 'r'.repeat(300), guest: 'guest-1' },
      { reservationId: 'r', guest: 'g'.repeat(300) },
      { reservationId: 'r', guest: 'guest-1', confirmationCode: 'x9z8q' },
      '{"reservationId":"x9z8q"',
    ];
    for (const payload of payloads) {
      const response = await server.inject({
        method: 'POST', url: '/bookings', headers: { 'content-type': 'application/json' }, payload,
      });
      expect(response.statusCode).toBe(400);
      expect(response.body).not.toContain('x9z8q');
    }
    expect(generate).not.toHaveBeenCalled();
  });

  it('distinguishes unknown codes from malformed codes, including non-ASCII input', async () => {
    const server = start();
    const unknown = await server.inject({ url: '/Z9Z9Z' });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toEqual({ error: 'Booking not found' });
    for (const url of ['/a123', '/abc123', '/a_123', '/%E2%84%AA1234', '/1234%0A', '/%FF', `/${'x'.repeat(101)}`]) {
      const response = await server.inject({ url });
      expect(response.statusCode, url).toBe(400);
    }
  });

  it('deduplicates concurrent normalized submissions and rejects a different guest', async () => {
    const generate = vi.fn(() => 'a1b2c');
    const server = start(generate);
    const replies = await Promise.all([post(server, ' R123 ', ' guest-1 '), post(server)]);
    expect(replies.map((reply) => reply.statusCode).sort()).toEqual([200, 202]);
    const [first, second] = replies;
    expect(first?.json()).toEqual(second?.json());
    const committed = await readFile(file, 'utf8');
    const conflict = await post(server, 'R123', 'Guest-1');
    expect(conflict.statusCode).toBe(409);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(await readFile(file, 'utf8')).toBe(committed);
    const { bookings, outbox } = await readState();
    expect(bookings).toHaveLength(1);
    expect(outbox).toHaveLength(1);
    expect(bookings[0]).toMatchObject({ reservationId: 'R123', guest: 'guest-1' });
  });

  it('retries a forced collision during concurrent creates', async () => {
    const generate = vi.fn<() => string>()
      .mockReturnValueOnce('a1b2c').mockReturnValueOnce('a1b2c').mockReturnValue('d3e4f');
    const server = start(generate);
    const replies = await Promise.all([post(server, 'R1'), post(server, 'R2')]);
    expect(replies.map((reply) => reply.statusCode)).toEqual([202, 202]);
    expect(generate).toHaveBeenCalledTimes(3);
    const { bookings, outbox } = await readState();
    expect(bookings.map((booking) => booking.confirmationCode)).toEqual(['a1b2c', 'd3e4f']);
    expect(outbox.map((task) => task.messageId)).toEqual(['a1b2c', 'd3e4f']);
  });

  it('bounds code-generation exhaustion and keeps the committed state intact', async () => {
    const generate = vi.fn(() => 'x9z8q').mockImplementation(() => {
      if (generate.mock.calls.length > 101) throw new Error('Generator exceeded budget for x9z8q');
      return 'x9z8q';
    });
    const server = start(generate);
    expect((await post(server, 'R1')).statusCode).toBe(202);
    const committed = await readFile(file, 'utf8');
    const failed = await post(server, 'R2');
    expect(failed.statusCode).toBe(503);
    expect(failed.body).not.toContain('x9z8q');
    expect(JSON.stringify(failed.headers)).not.toContain('x9z8q');
    expect(generate).toHaveBeenCalledTimes(101);
    expect(await readFile(file, 'utf8')).toBe(committed);
  });

  it('commits all 50 concurrent bookings and their matching outbox tasks, and reloads them', async () => {
    const server = start();
    const ids = Array.from({ length: 50 }, (_, index) => `R${index}`);
    const replies = await Promise.all(ids.map((id) => post(server, id)));
    expect(replies.map((reply) => reply.statusCode)).toEqual(ids.map(() => 202));
    const { bookings, outbox } = await readState();
    expect(bookings.map(({ reservationId }) => reservationId).sort()).toEqual(ids.sort());
    expect(new Set(bookings.map(({ confirmationCode }) => confirmationCode)).size).toBe(50);
    expect(outbox).toHaveLength(50);
    const tasks = new Map(outbox.map((task) => [task.messageId, task]));
    for (const booking of bookings) {
      expect(tasks.get(booking.confirmationCode)).toMatchObject({
        reservationId: booking.reservationId, guest: booking.guest,
        confirmationCode: booking.confirmationCode, status: 'PENDING',
      });
    }
    await server.close();
    const reopened = start();
    const loaded = await Promise.all(bookings.map((booking) => reopened.inject({ url: `/${booking.confirmationCode}` })));
    expect(loaded.map((reply) => reply.statusCode)).toEqual(ids.map(() => 200));
    expect(loaded.map((reply) => reply.json())).toEqual(bookings.map((booking) => ({ ...booking, deliveryStatus: 'PENDING' })));
    expect((await post(reopened, 'R0')).statusCode).toBe(200);
    expect(await readState()).toEqual({ bookings, outbox });
  });

  it('does not publish a booking when writing its temporary file fails', async () => {
    const server = start(vi.fn<() => string>().mockReturnValueOnce('first').mockReturnValue('lost1'));
    expect((await post(server, 'R1')).statusCode).toBe(202);
    const committed = await readFile(file, 'utf8');
    const moved = join(rootDir, 'saved');
    // With the data directory temporarily absent, temp-file creation fails without an fs mock.
    await rename(dataDir, moved);
    try {
      const failed = await post(server, 'R2');
      expect(failed.statusCode).toBe(503);
      expect(failed.json()).toEqual({ error: 'Booking unavailable' });
      expect(failed.body).not.toContain('lost1');
      expect((await server.inject({ url: '/lost1' })).statusCode).toBe(404);
      expect((await server.inject({ url: '/first' })).statusCode).toBe(200);
    } finally {
      await rename(moved, dataDir);
    }
    expect(await readFile(file, 'utf8')).toBe(committed);
  });

  it('recovers the mutation queue and cleans up its temp file after a failed rename', async () => {
    const server = start(vi.fn<() => string>().mockReturnValueOnce('lost1').mockReturnValue('next2'));
    await server.ready();
    await mkdir(file);
    const failed = await post(server);
    expect(failed.statusCode).toBe(503);
    expect(failed.json()).toEqual({ error: 'Booking unavailable' });
    expect(JSON.stringify(failed.headers)).not.toContain('lost1');
    expect((await server.inject({ url: '/lost1' })).statusCode).toBe(404);
    expect(await readdir(dataDir)).toEqual(['bookings.json']);
    await rmdir(file);
    expect((await post(server)).statusCode).toBe(202);
    expect((await server.inject({ url: '/next2' })).statusCode).toBe(200);
    const { bookings, outbox } = await readState();
    expect(bookings.map(({ confirmationCode }) => confirmationCode)).toEqual(['next2']);
    expect(outbox.map(({ messageId }) => messageId)).toEqual(['next2']);
  });

  it.each([
    ['invalid JSON', '{'],
    ['invalid schema', '{"bookings":[],"outbox":null}'],
    ['missing matching outbox task', JSON.stringify({
      bookings: [{ reservationId: 'R1', guest: 'guest-1', confirmationCode: 'a1b2c', createdAt: '2026-12-18T00:00:00.000Z' }],
      outbox: [],
    })],
  ])('rejects persisted %s without overwriting the file', async (_description, payload) => {
    await writeFile(file, payload);
    await expect(start().ready().then(() => undefined)).rejects.toThrow('Invalid booking persistence file');
    expect(await readFile(file, 'utf8')).toBe(payload);
  });
});
