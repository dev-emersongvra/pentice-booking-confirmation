import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { buildApp } from '../app.js';
import type { GuestMode } from '../simulator/guest-device.js';
import type { DeliveryInspection } from '../storage/booking-repository.js';

interface CreateBookingResponse {
  readonly reservationId: string;
  readonly deliveryStatus: 'PENDING' | 'IN_FLIGHT' | 'ACKNOWLEDGED';
  readonly createdAt: string;
}

interface BookingLookupResponse extends CreateBookingResponse {
  readonly guest: string;
  readonly confirmationCode: string;
}

interface GuestInboxResponse {
  readonly guest: string;
  readonly messages: ReadonlyArray<{
    readonly messageId: string;
    readonly confirmationCode: string;
    readonly reservationId: string;
    readonly guest: string;
    readonly receivedAt: string;
  }>;
}

interface HealthResponse {
  readonly status: 'ok' | 'unhealthy';
  readonly checks: { readonly storage: 'ok' | 'error' };
  readonly deliveryWorker: 'running' | 'stopped' | 'disabled';
  readonly pendingDeliveries: number;
}

export interface DemoSummary {
  readonly dataDirCleaned: boolean;
  readonly scenarios: {
    readonly happyPath: { reservationId: string; confirmationCode: string; attempts: number };
    readonly offlineRecovery: {
      reservationId: string;
      confirmationCode: string;
      offlineAttemptsObserved: number;
      finalAttempts: number;
    };
    readonly lostAck: {
      reservationId: string;
      confirmationCode: string;
      attempts: number;
      inboxMessages: number;
    };
  };
  readonly metrics: Record<string, number>;
}

function assertCondition(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Demo assertion failed: ${message}`);
  }
}

async function pollUntil<T>(
  description: string,
  probe: () => Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs = 10_000,
  intervalMs = 40,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastValue: T | undefined;
  while (Date.now() <= deadline) {
    lastValue = await probe();
    if (predicate(lastValue)) {
      return lastValue;
    }
    await delay(intervalMs);
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${description} (last observed: ${JSON.stringify(lastValue)})`,
  );
}

function parsePrometheusMetrics(text: string): Map<string, number> {
  const metrics = new Map<string, number>();
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)\s+(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)$/i.exec(line);
    if (match?.[1] !== undefined && match[2] !== undefined) {
      metrics.set(match[1], Number(match[2]));
    }
  }
  return metrics;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

export async function runDemo(
  options: { readonly write?: (line: string) => void } = {},
): Promise<DemoSummary> {
  const print = options.write ?? ((line: string) => { process.stdout.write(`${line}\n`); });
  const tempDataDir = await mkdtemp(join(tmpdir(), 'pentice-demo-'));
  const capturedLogs: string[] = [];

  const app = buildApp({
    dataDir: tempDataDir,
    delivery: {},
    logger: {
      level: 'info',
      stream: {
        write(chunk: string) {
          capturedLogs.push(chunk);
        },
      },
    },
  });

  let happyCode = '';
  let offlineCode = '';
  let lostAckCode = '';
  let happyAttempts = 0;
  let offlineObservedAttempts = 0;
  let offlineFinalAttempts = 0;
  let lostAckAttempts = 0;
  let lostAckInboxCount = 0;
  const observedMetrics: Record<string, number> = {};

  try {
    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    print('=== Booking Confirmation Delivery — Automated Reproducible Demo ===');
    print(`Server listening at ${baseUrl} (isolated DATA_DIR)`);

    const setGuestMode = async (guest: string, mode: GuestMode): Promise<void> => {
      const response = await fetch(`${baseUrl}/sim/guests/${encodeURIComponent(guest)}/mode`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode }),
      });
      assertCondition(response.status === 200, `Expected 200 setting mode ${mode}, got ${response.status}`);
      const payload = (await response.json()) as { guest: string; mode: GuestMode };
      assertCondition(payload.guest === guest && payload.mode === mode, 'Mode response mismatch');
    };

    const createBooking = async (reservationId: string, guest: string): Promise<string> => {
      const response = await fetch(`${baseUrl}/bookings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reservationId, guest }),
      });
      const rawBody = await response.text();
      assertCondition(response.status === 202, `Expected 202 creating ${reservationId}, got ${response.status}`);
      assertCondition(!rawBody.includes('confirmationCode'), 'POST /bookings leaked confirmationCode field');
      const parsed = JSON.parse(rawBody) as CreateBookingResponse;
      assertCondition(parsed.reservationId === reservationId, 'Created reservationId mismatch');
      assertCondition(parsed.deliveryStatus === 'PENDING', 'Expected initial PENDING deliveryStatus');
      return rawBody;
    };

    const getDelivery = async (reservationId: string): Promise<DeliveryInspection> => {
      const response = await fetch(`${baseUrl}/bookings/${encodeURIComponent(reservationId)}/delivery`);
      assertCondition(response.status === 200, `Expected 200 inspecting ${reservationId}, got ${response.status}`);
      const raw = await response.text();
      assertCondition(!raw.includes('confirmationCode') && !raw.includes('messageId'), 'Delivery inspection leaked code');
      return JSON.parse(raw) as DeliveryInspection;
    };

    const getInbox = async (guest: string): Promise<GuestInboxResponse> => {
      const response = await fetch(`${baseUrl}/sim/guests/${encodeURIComponent(guest)}/inbox`);
      assertCondition(response.status === 200, `Expected 200 reading inbox, got ${response.status}`);
      return (await response.json()) as GuestInboxResponse;
    };

    const getBookingByCode = async (code: string): Promise<BookingLookupResponse> => {
      const response = await fetch(`${baseUrl}/${encodeURIComponent(code.toUpperCase())}`);
      assertCondition(response.status === 200, `Expected 200 on GET /${code}, got ${response.status}`);
      return (await response.json()) as BookingLookupResponse;
    };

    // -----------------------------------------------------------------------
    // SCENARIO 1 — Happy Path
    // -----------------------------------------------------------------------
    const s1Reservation = 'DEMO-S1-HAPPY';
    const s1Guest = 'alice.demo@example.test';
    const s1PostBody = await createBooking(s1Reservation, s1Guest);
    const s1Delivery = await pollUntil(
      `${s1Reservation} ACKNOWLEDGED`,
      () => getDelivery(s1Reservation),
      (state) => state.status === 'ACKNOWLEDGED',
    );
    assertCondition(s1Delivery.attempts === 1, `Expected 1 attempt in happy path, got ${s1Delivery.attempts}`);
    assertCondition(s1Delivery.acknowledgedAt !== null, 'Expected acknowledgedAt timestamp');
    assertCondition(s1Delivery.lastError === null, 'Expected null lastError on acknowledged delivery');

    const s1Inbox = await getInbox(s1Guest);
    assertCondition(s1Inbox.messages.length === 1, `Expected 1 inbox message, got ${s1Inbox.messages.length}`);
    const s1Message = s1Inbox.messages[0];
    assertCondition(s1Message !== undefined, 'Missing inbox entry in Scenario 1');
    happyCode = s1Message.confirmationCode;
    happyAttempts = s1Delivery.attempts;
    assertCondition(/^[a-z0-9]{5}$/.test(happyCode), `Invalid 5-char confirmation code: ${happyCode}`);
    assertCondition(!s1PostBody.includes(happyCode), 'POST /bookings body leaked generated confirmation code');

    const s1Lookup = await getBookingByCode(happyCode);
    assertCondition(
      s1Lookup.reservationId === s1Reservation
        && s1Lookup.guest === s1Guest
        && s1Lookup.confirmationCode === happyCode
        && s1Lookup.deliveryStatus === 'ACKNOWLEDGED',
      'GET /:code lookup mismatch in Scenario 1',
    );

    print('');
    print('[SCENARIO 1 — Happy Path] PASS');
    print(`  Reservation: ${s1Reservation} | POST status: 202 (code withheld)`);
    print(`  Delivery:    status=${s1Delivery.status}, attempts=${s1Delivery.attempts}`);
    print(`  Inbox code:  ${happyCode} (1 message) -> GET /${happyCode.toUpperCase()} verified 200 OK`);

    // -----------------------------------------------------------------------
    // SCENARIO 2 — Offline Recovery
    // -----------------------------------------------------------------------
    const s2Reservation = 'DEMO-S2-OFFLINE';
    const s2Guest = 'bob+offline@example.test';
    await setGuestMode(s2Guest, 'OFFLINE');
    const s2PostBody = await createBooking(s2Reservation, s2Guest);

    const s2OfflineState = await pollUntil(
      `${s2Reservation} >= 2 failed offline attempts`,
      () => getDelivery(s2Reservation),
      (state) => state.attempts >= 2 && state.status === 'PENDING' && state.lastError === 'offline',
    );
    offlineObservedAttempts = s2OfflineState.attempts;

    const s2OfflineInbox = await getInbox(s2Guest);
    assertCondition(s2OfflineInbox.messages.length === 0, 'Offline guest should not have inbox messages');

    await setGuestMode(s2Guest, 'ONLINE');
    const s2Recovered = await pollUntil(
      `${s2Reservation} ACKNOWLEDGED after coming ONLINE`,
      () => getDelivery(s2Reservation),
      (state) => state.status === 'ACKNOWLEDGED',
    );
    offlineFinalAttempts = s2Recovered.attempts;
    assertCondition(
      s2Recovered.attempts > offlineObservedAttempts,
      'Expected additional attempt after switching guest ONLINE',
    );

    const s2Inbox = await getInbox(s2Guest);
    assertCondition(s2Inbox.messages.length === 1, `Expected 1 inbox message after recovery, got ${s2Inbox.messages.length}`);
    const s2Message = s2Inbox.messages[0];
    assertCondition(s2Message !== undefined, 'Missing inbox entry in Scenario 2');
    offlineCode = s2Message.confirmationCode;
    assertCondition(!s2PostBody.includes(offlineCode), 'POST /bookings leaked confirmation code in Scenario 2');

    const s2Lookup = await getBookingByCode(offlineCode);
    assertCondition(
      s2Lookup.reservationId === s2Reservation && s2Lookup.deliveryStatus === 'ACKNOWLEDGED',
      'GET /:code lookup mismatch in Scenario 2',
    );

    print('');
    print('[SCENARIO 2 — Offline Recovery] PASS');
    print(`  Reservation: ${s2Reservation} | Mode: OFFLINE -> observed ${offlineObservedAttempts} failed attempts (lastError=${s2OfflineState.lastError})`);
    print(`  Recovery:    Mode -> ONLINE | Final status=${s2Recovered.status}, attempts=${offlineFinalAttempts}`);
    print(`  Inbox code:  ${offlineCode} (1 message) -> GET /${offlineCode.toUpperCase()} verified 200 OK`);

    // -----------------------------------------------------------------------
    // SCENARIO 3 — Lost ACK (Deduplicated Retransmission)
    // -----------------------------------------------------------------------
    const s3Reservation = 'DEMO-S3-LOSTACK';
    const s3Guest = 'carol/lost-ack@example.test';
    await setGuestMode(s3Guest, 'DROP_NEXT_ACK');
    const s3PostBody = await createBooking(s3Reservation, s3Guest);

    const s3Settled = await pollUntil(
      `${s3Reservation} ACKNOWLEDGED after dropped ACK retransmission`,
      () => getDelivery(s3Reservation),
      (state) => state.status === 'ACKNOWLEDGED',
    );
    lostAckAttempts = s3Settled.attempts;
    assertCondition(lostAckAttempts >= 2, `Expected >= 2 attempts after lost ACK, got ${lostAckAttempts}`);
    assertCondition(s3Settled.lastError === null && s3Settled.acknowledgedAt !== null, 'Expected clean terminal state');

    const s3Inbox = await getInbox(s3Guest);
    lostAckInboxCount = s3Inbox.messages.length;
    assertCondition(
      lostAckInboxCount === 1,
      `Expected exactly 1 guest-visible inbox confirmation despite ${lostAckAttempts} attempts, got ${lostAckInboxCount}`,
    );
    const s3Message = s3Inbox.messages[0];
    assertCondition(s3Message !== undefined, 'Missing inbox entry in Scenario 3');
    lostAckCode = s3Message.confirmationCode;
    assertCondition(!s3PostBody.includes(lostAckCode), 'POST /bookings leaked confirmation code in Scenario 3');

    const s3Lookup = await getBookingByCode(lostAckCode);
    assertCondition(
      s3Lookup.reservationId === s3Reservation && s3Lookup.deliveryStatus === 'ACKNOWLEDGED',
      'GET /:code lookup mismatch in Scenario 3',
    );

    print('');
    print('[SCENARIO 3 — Lost ACK & Deduplication] PASS');
    print(`  Reservation: ${s3Reservation} | Mode: DROP_NEXT_ACK -> retransmitted (${lostAckAttempts} attempts)`);
    print(`  Dedup check: ${lostAckInboxCount} guest-visible inbox message, terminal status=${s3Settled.status}`);
    print(`  Inbox code:  ${lostAckCode} -> GET /${lostAckCode.toUpperCase()} verified 200 OK`);

    // -----------------------------------------------------------------------
    // SCENARIO 4 — Observability (Inspection, Health, Metrics, Log Hygiene)
    // -----------------------------------------------------------------------
    const [d1, d2, d3] = await Promise.all([
      getDelivery(s1Reservation),
      getDelivery(s2Reservation),
      getDelivery(s3Reservation),
    ]);

    const healthRes = await fetch(`${baseUrl}/health`);
    assertCondition(healthRes.status === 200, `Expected 200 from GET /health, got ${healthRes.status}`);
    const health = (await healthRes.json()) as HealthResponse;
    assertCondition(
      health.status === 'ok'
        && health.checks.storage === 'ok'
        && health.deliveryWorker === 'running'
        && health.pendingDeliveries === 0,
      `Unexpected health payload: ${JSON.stringify(health)}`,
    );

    const metricsRes = await fetch(`${baseUrl}/metrics`);
    assertCondition(metricsRes.status === 200, `Expected 200 from GET /metrics, got ${metricsRes.status}`);
    const metricsText = await metricsRes.text();
    const parsedMetrics = parsePrometheusMetrics(metricsText);

    const requiredMetricKeys = [
      'bookings_created_total',
      'delivery_attempts_total',
      'delivery_retries_total',
      'confirmations_acknowledged_total',
      'duplicate_confirmations_prevented_total',
      'pending_deliveries',
      'delivery_duration_seconds_count',
    ] as const;

    for (const key of requiredMetricKeys) {
      const value = parsedMetrics.get(key);
      assertCondition(value !== undefined, `Missing metric ${key}`);
      observedMetrics[key] = value;
    }

    const totalExpectedAttempts = d1.attempts + d2.attempts + d3.attempts;
    assertCondition(observedMetrics['bookings_created_total'] === 3, 'Expected bookings_created_total === 3');
    assertCondition(
      observedMetrics['confirmations_acknowledged_total'] === 3,
      'Expected confirmations_acknowledged_total === 3',
    );
    assertCondition(
      observedMetrics['delivery_attempts_total'] === totalExpectedAttempts,
      `Expected delivery_attempts_total === ${totalExpectedAttempts}, got ${observedMetrics['delivery_attempts_total']}`,
    );
    assertCondition(
      (observedMetrics['duplicate_confirmations_prevented_total'] ?? 0) >= 1,
      'Expected duplicate_confirmations_prevented_total >= 1',
    );
    assertCondition(
      (observedMetrics['delivery_retries_total'] ?? 0) >= 3,
      'Expected delivery_retries_total >= 3',
    );
    assertCondition(observedMetrics['pending_deliveries'] === 0, 'Expected pending_deliveries === 0');
    assertCondition(
      observedMetrics['delivery_duration_seconds_count'] === 3,
      'Expected delivery_duration_seconds_count === 3',
    );

    const joinedLogs = capturedLogs.join('');
    for (const secretValue of [s1Guest, s2Guest, s3Guest, happyCode, offlineCode, lostAckCode]) {
      assertCondition(!joinedLogs.includes(secretValue), `Structured logs leaked sensitive value: ${secretValue}`);
      assertCondition(!metricsText.includes(secretValue), `Metrics output leaked high-cardinality value: ${secretValue}`);
    }
    const observedEvents = new Set(
      capturedLogs
        .map((line) => JSON.parse(line) as { event?: string })
        .map((entry) => entry.event)
        .filter((event): event is string => Boolean(event)),
    );
    for (const requiredEvent of [
      'booking_created',
      'delivery_attempt',
      'delivery_retry_scheduled',
      'confirmation_acknowledged',
      'duplicate_suppressed',
    ]) {
      assertCondition(observedEvents.has(requiredEvent), `Missing structured log event: ${requiredEvent}`);
    }

    print('');
    print('[SCENARIO 4 — Observability] PASS');
    print(`  Health:      status=${health.status}, storage=${health.checks.storage}, worker=${health.deliveryWorker}, pending=${health.pendingDeliveries}`);
    print('  Deliveries:');
    for (const item of [d1, d2, d3]) {
      print(`    - ${item.reservationId}: status=${item.status}, attempts=${item.attempts}, acknowledgedAt=${item.acknowledgedAt}`);
    }
    print('  Metrics:');
    for (const key of requiredMetricKeys) {
      print(`    - ${key}: ${observedMetrics[key]}`);
    }
    print(`  Log hygiene: verified events=[${[...observedEvents].sort().join(', ')}] with 0 guest/code leaks`);
  } finally {
    await app.close().catch(() => undefined);
    await rm(tempDataDir, { recursive: true, force: true });
  }

  const dataDirCleaned = !(await exists(tempDataDir));
  assertCondition(dataDirCleaned, 'Temporary demo data directory was not cleaned up');
  print('');
  print('=== All 4 demo scenarios passed; server stopped and temporary DATA_DIR cleaned ===');

  return {
    dataDirCleaned,
    scenarios: {
      happyPath: { reservationId: 'DEMO-S1-HAPPY', confirmationCode: happyCode, attempts: happyAttempts },
      offlineRecovery: {
        reservationId: 'DEMO-S2-OFFLINE',
        confirmationCode: offlineCode,
        offlineAttemptsObserved: offlineObservedAttempts,
        finalAttempts: offlineFinalAttempts,
      },
      lostAck: {
        reservationId: 'DEMO-S3-LOSTACK',
        confirmationCode: lostAckCode,
        attempts: lostAckAttempts,
        inboxMessages: lostAckInboxCount,
      },
    },
    metrics: observedMetrics,
  };
}

const isDirectExecution = process.argv[1] !== undefined
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  runDemo().catch((error: unknown) => {
    const message = error instanceof Error ? error.stack ?? error.message : String(error);
    process.stderr.write(`Demo failed: ${message}\n`);
    process.exitCode = 1;
  });
}
