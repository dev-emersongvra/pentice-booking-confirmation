import { Counter, Gauge, Histogram, Registry } from 'prom-client';

const deliveryDurationBuckets = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];

export interface AppMetrics {
  readonly contentType: string;
  render(): Promise<string>;
  recordBookingCreated(): void;
  recordDeliveryAttempt(): void;
  recordDeliveryRetry(): void;
  recordConfirmationAcknowledged(durationSeconds: number): void;
  recordDuplicatePrevented(): void;
}

export function createAppMetrics(getPendingDeliveries: () => number): AppMetrics {
  const registry = new Registry();

  const bookingsCreatedTotal = new Counter({
    name: 'bookings_created_total',
    help: 'Total number of newly persisted bookings (process-local since startup)',
    registers: [registry],
  });

  const deliveryAttemptsTotal = new Counter({
    name: 'delivery_attempts_total',
    help: 'Total number of confirmation delivery attempts initiated by the worker (process-local since startup)',
    registers: [registry],
  });

  const deliveryRetriesTotal = new Counter({
    name: 'delivery_retries_total',
    help: 'Total number of failed delivery attempts scheduled for retry (process-local since startup)',
    registers: [registry],
  });

  const confirmationsAcknowledgedTotal = new Counter({
    name: 'confirmations_acknowledged_total',
    help: 'Total number of unique booking confirmations durably acknowledged (process-local since startup)',
    registers: [registry],
  });

  const duplicateConfirmationsPreventedTotal = new Counter({
    name: 'duplicate_confirmations_prevented_total',
    help: 'Total number of duplicate confirmation deliveries suppressed by the guest inbox (process-local since startup)',
    registers: [registry],
  });

  new Gauge({
    name: 'pending_deliveries',
    help: 'Current number of persisted bookings not yet durably acknowledged',
    registers: [registry],
    collect() {
      this.set(getPendingDeliveries());
    },
  });

  const deliveryDurationSeconds = new Histogram({
    name: 'delivery_duration_seconds',
    help: 'Elapsed time in seconds from booking creation until durable confirmation acknowledgement',
    buckets: deliveryDurationBuckets,
    registers: [registry],
  });

  return {
    get contentType() {
      return registry.contentType;
    },
    render() {
      return registry.metrics();
    },
    recordBookingCreated() {
      bookingsCreatedTotal.inc();
    },
    recordDeliveryAttempt() {
      deliveryAttemptsTotal.inc();
    },
    recordDeliveryRetry() {
      deliveryRetriesTotal.inc();
    },
    recordConfirmationAcknowledged(durationSeconds: number) {
      confirmationsAcknowledgedTotal.inc();
      deliveryDurationSeconds.observe(Math.max(0, durationSeconds));
    },
    recordDuplicatePrevented() {
      duplicateConfirmationsPreventedTotal.inc();
    },
  };
}
