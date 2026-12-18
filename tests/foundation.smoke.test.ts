import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { parseConfig } from '../src/config.js';

describe('G0 Foundation Smoke Test', () => {
  it('parses default runtime configuration via Zod and enforces bounds', () => {
    const defaults = parseConfig({});
    expect(defaults).toEqual({
      host: '127.0.0.1',
      port: 3000,
      dataDir: './data',
      logLevel: 'info',
    });

    const custom = parseConfig({
      HOST: '127.0.0.1',
      PORT: '4123',
      DATA_DIR: '/tmp/pentice-test-data',
      LOG_LEVEL: 'silent',
    });
    expect(custom.port).toBe(4123);
    expect(custom.dataDir).toBe('/tmp/pentice-test-data');
    expect(custom.logLevel).toBe('silent');

    expect(parseConfig({ PORT: '0' }).port).toBe(0);
    expect(() => parseConfig({ PORT: '70000' })).toThrow();
    expect(() => parseConfig({ PORT: '-1' })).toThrow();
    expect(() => parseConfig({ DATA_DIR: '   ' })).toThrow();
  });

  it('boots and closes the Fastify instance cleanly without premature business routes', async () => {
    const app = buildApp({ logger: false });
    await app.ready();

    const response = await app.inject({
      method: 'GET',
      url: '/__foundation_probe__',
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({
      statusCode: 404,
      error: 'Not Found',
    });

    await app.close();
  });
});
