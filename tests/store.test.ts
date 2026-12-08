import { describe, expect, it } from 'vitest';
import { JobStore, toPublicJob, type JobInput } from '../src/jobs/store';
import {
  TEST_HASH,
  TEST_JOB_ID,
  TEST_SANDBOX_ID,
  TEST_USER_ID,
} from './helpers/app';

function input(overrides: Partial<JobInput> = {}): JobInput {
  return {
    jobId: TEST_JOB_ID,
    sandboxId: TEST_SANDBOX_ID,
    userId: TEST_USER_ID,
    tokenSha256: TEST_HASH,
    ...overrides,
  };
}

describe('JobStore', () => {
  it('crea un job pending con timestamps e intentos=0 y detecta duplicados', () => {
    let now = 10_000;
    const store = new JobStore({ now: () => now });
    const job = store.create(input());

    expect(job?.status).toBe('pending');
    expect(job?.attempts).toBe(0);
    expect(job?.createdAt).toBe(10_000);
    expect(store.create(input())).toBeNull();
  });

  it('transiciona pending -> running -> ready registrando intentos y sin exponer secretos', () => {
    let now = 20_000;
    const store = new JobStore({ now: () => now });
    store.create(input());

    now = 21_000;
    expect(store.markRunning(TEST_JOB_ID)?.status).toBe('running');
    expect(store.recordAttempt(TEST_JOB_ID)?.attempts).toBe(1);

    now = 25_000;
    const done = store.complete(TEST_JOB_ID, {
      ok: true,
      containerName: 'alice-sbx-1',
      internalHost: '127.0.0.1',
      port: 4500,
      transport: 'ws',
      containerId: 'fake-1',
      secrets: { ws: 'ws-secret-private', attach: 'attach-secret-private' },
    });

    expect(done?.status).toBe('ready');
    expect(done?.startedAt).toBe(21_000);
    expect(done?.finishedAt).toBe(25_000);
    expect(
      store.setCallbackDelivered(TEST_JOB_ID, true)?.result.callbackDelivered,
    ).toBe(true);

    const pub = toPublicJob(done!);
    expect(pub).toEqual({
      jobId: TEST_JOB_ID,
      status: 'ready',
      containerName: 'alice-sbx-1',
      internalHost: '127.0.0.1',
      port: 4500,
      transport: 'ws',
      containerId: 'fake-1',
    });
    expect(JSON.stringify(pub)).not.toContain('ws-secret-private');
    expect(JSON.stringify(pub)).not.toContain(TEST_HASH);
  });

  it('TTL de 1h: get devuelve null al expirar y sweep limpia', () => {
    let now = 1_000_000;
    const store = new JobStore({ now: () => now });
    store.create(input());

    now += 3_600_000;
    expect(store.get(TEST_JOB_ID)?.status).toBe('pending');

    now += 1;
    expect(store.get(TEST_JOB_ID)).toBeNull();

    store.create(input());
    now += 3_600_001;
    expect(store.sweep()).toBe(1);
    expect(store.all()).toHaveLength(0);
  });
});
