import { afterEach, describe, expect, it } from 'vitest';
import {
  authHeaders,
  createCapturingLogger,
  createTestApp,
  startFakeHealthNode,
  TEST_ATTACH_SECRET,
  TEST_HASH,
  TEST_JOB_ID,
  TEST_MODEL_KEY,
  TEST_SANDBOX_ID,
  TEST_TOKEN,
  TEST_USER_ID,
  TEST_WS_SECRET,
  waitFor,
  waitForJob,
  type FakeHealthNode,
  type TestApp,
  type TestAppOptions,
} from './helpers/app';
import {
  startFakeBackend,
  type FakeBackend,
  type FakeBackendOptions,
} from './helpers/fake-backend';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function startApp(options: TestAppOptions = {}): Promise<TestApp> {
  const ctx = await createTestApp(options);
  cleanups.push(ctx.close);
  return ctx;
}

async function startBackend(
  options: FakeBackendOptions = {},
): Promise<FakeBackend> {
  const backend = await startFakeBackend(options);
  cleanups.push(backend.close);
  return backend;
}

async function startHealthNode(status = 200): Promise<FakeHealthNode> {
  const node = await startFakeHealthNode(status);
  cleanups.push(node.close);
  return node;
}

function legacyPayload(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    jobId: TEST_JOB_ID,
    sandboxId: TEST_SANDBOX_ID,
    userId: TEST_USER_ID,
    tokenSha256: TEST_HASH,
    ...overrides,
  };
}

function postProvision(
  ctx: TestApp,
  body: Record<string, unknown> = legacyPayload(),
  headers: Record<string, string> = authHeaders,
) {
  return ctx.app.inject({
    method: 'POST',
    url: '/provision',
    headers,
    payload: body,
  });
}

function getJob(ctx: TestApp, jobId: string = TEST_JOB_ID) {
  return ctx.app.inject({
    method: 'GET',
    url: `/provision/${jobId}`,
    headers: authHeaders,
  });
}

function getOrphans(ctx: TestApp) {
  return ctx.app.inject({
    method: 'GET',
    url: '/provision/orphans',
    headers: authHeaders,
  });
}

describe('cardinal-manager: flujo de aprovisionamiento', () => {
  it('1. POST /provision sin token -> 401; con token -> 202 y jobId en el store (<100ms)', async () => {
    const healthNode = await startHealthNode(200);
    const ctx = await startApp({
      env: { FAKE_NODE_PORT: healthNode.port },
      providerOptions: { createDelayMs: 60 },
    });

    const missing = await ctx.app.inject({
      method: 'POST',
      url: '/provision',
      payload: legacyPayload(),
    });
    expect(missing.statusCode).toBe(401);
    expect(missing.json()).toEqual({
      error: { code: 'INTERNAL_UNAUTHORIZED' },
    });

    const wrong = await postProvision(ctx, legacyPayload(), {
      'x-internal-token': 'z'.repeat(TEST_TOKEN.length),
    });
    expect(wrong.statusCode).toBe(401);

    const getNoAuth = await ctx.app.inject({
      method: 'GET',
      url: `/provision/${TEST_JOB_ID}`,
    });
    expect(getNoAuth.statusCode).toBe(401);

    const orphansNoAuth = await ctx.app.inject({
      method: 'GET',
      url: '/provision/orphans',
    });
    expect(orphansNoAuth.statusCode).toBe(401);

    const startedAt = performance.now();
    const accepted = await postProvision(ctx);
    const elapsedMs = performance.now() - startedAt;

    expect(accepted.statusCode).toBe(202);
    expect(accepted.json()).toEqual({ jobId: TEST_JOB_ID });
    expect(elapsedMs).toBeLessThan(100);
    expect(ctx.store.get(TEST_JOB_ID)?.jobId).toBe(TEST_JOB_ID);

    await waitForJob(ctx.store, TEST_JOB_ID, (job) => job.status === 'ready');
  });

  it('2. POST duplicado con el mismo jobId -> 202 y NO se crea segunda instancia', async () => {
    const healthNode = await startHealthNode(200);
    const ctx = await startApp({
      env: { FAKE_NODE_PORT: healthNode.port },
      providerOptions: { createDelayMs: 50 },
    });

    const first = await postProvision(ctx);
    expect(first.statusCode).toBe(202);
    expect(first.json()).toEqual({ jobId: TEST_JOB_ID });

    const second = await postProvision(ctx);
    expect(second.statusCode).toBe(202);
    expect(second.json()).toEqual({ jobId: TEST_JOB_ID });

    await waitForJob(ctx.store, TEST_JOB_ID, (job) => job.status === 'ready');

    const thirdAfterReady = await postProvision(ctx);
    expect(thirdAfterReady.statusCode).toBe(202);
    expect(thirdAfterReady.json()).toEqual({ jobId: TEST_JOB_ID });

    expect(ctx.provider.createCalls).toBe(1);
  });

  it('3. FakeProvider feliz -> callback ok:true con internalHost/port/transport y secretos generados si faltan', async () => {
    const backend = await startBackend();
    const healthNode = await startHealthNode(200);
    const ctx = await startApp({
      env: {
        BACKEND_URL: backend.url,
        FAKE_NODE_PORT: healthNode.port,
      },
    });

    // Contrato legacy: el backend actual no envia wsSecret ni attachSecret.
    const res = await postProvision(ctx, legacyPayload());
    expect(res.statusCode).toBe(202);

    await waitForJob(
      ctx.store,
      TEST_JOB_ID,
      (job) => job.status === 'ready' && job.result.callbackDelivered === true,
    );

    expect(healthNode.requests).toBeGreaterThanOrEqual(1);

    await waitFor(() => (backend.requests.length >= 1 ? true : undefined), {
      label: 'callback ok:true',
    });

    const cb = backend.requests[0]!;
    expect(cb.method).toBe('POST');
    expect(cb.url).toBe('/internal/provision/ready');
    expect(cb.headers['x-internal-token']).toBe(TEST_TOKEN);

    const body = cb.body as Record<string, unknown>;
    expect(body.jobId).toBe(TEST_JOB_ID);
    expect(body.ok).toBe(true);
    expect(body.containerName).toBe('alice-sbx-1');
    expect(body.containerId).toBe('fake-1');
    expect(body.internalHost).toBe('127.0.0.1');
    expect(body.port).toBe(healthNode.port);
    expect(body.transport).toBe('ws');

    const secrets = body.secrets as { ws?: string; attach?: string };
    expect(secrets).toBeDefined();
    expect(secrets.ws).toMatch(/^[0-9a-f]{64}$/);
    expect(secrets.attach).toMatch(/^[0-9a-f]{64}$/);

    // GET /provision/:jobId nunca expone secretos ni tokenSha256.
    const statusRes = await getJob(ctx);
    expect(statusRes.statusCode).toBe(200);
    const publicBody = statusRes.json();
    expect(publicBody).toEqual({
      jobId: TEST_JOB_ID,
      status: 'ready',
      containerName: 'alice-sbx-1',
      containerId: 'fake-1',
      internalHost: '127.0.0.1',
      port: healthNode.port,
      transport: 'ws',
    });
    expect(JSON.stringify(publicBody)).not.toContain(secrets.ws!);
    expect(JSON.stringify(publicBody)).not.toContain(secrets.attach!);
  });

  it('3b. Si el request trae wsSecret y attachSecret, los inyecta en cloud-init y no reenvia secrets en callback', async () => {
    const backend = await startBackend();
    const healthNode = await startHealthNode(200);
    const ctx = await startApp({
      env: {
        BACKEND_URL: backend.url,
        FAKE_NODE_PORT: healthNode.port,
      },
    });

    const res = await postProvision(
      ctx,
      legacyPayload({
        wsSecret: TEST_WS_SECRET,
        attachSecret: TEST_ATTACH_SECRET,
        modelKey: TEST_MODEL_KEY,
        modelBaseUrl: 'https://litellm.example.test/v1',
        productId: 'V153',
        region: 'EU',
      }),
    );
    expect(res.statusCode).toBe(202);

    await waitForJob(
      ctx.store,
      TEST_JOB_ID,
      (job) => job.status === 'ready' && job.result.callbackDelivered === true,
    );

    const spec = ctx.provider.createdSpecs[0]!;
    expect(spec.userData).toContain(TEST_WS_SECRET);
    expect(spec.userData).toContain(TEST_ATTACH_SECRET);
    expect(spec.userData).toContain(TEST_MODEL_KEY);
    expect(spec.userData).toContain('https://litellm.example.test/v1');

    const cbBody = backend.requests[0]!.body as Record<string, unknown>;
    expect(cbBody.ok).toBe(true);
    expect(cbBody.secrets).toBeUndefined();
  });

  it('4. FakeProvider que falla el healthcheck -> status failed y callback ok:false con HEALTHCHECK_FAILED', async () => {
    const backend = await startBackend();
    const unhealthyNode = await startHealthNode(503);
    const ctx = await startApp({
      env: {
        BACKEND_URL: backend.url,
        FAKE_NODE_PORT: unhealthyNode.port,
      },
      deps: {
        healthCheckMaxAttempts: 2,
        healthCheckBackoffMs: [0],
      },
    });

    expect((await postProvision(ctx)).statusCode).toBe(202);

    const job = await waitForJob(
      ctx.store,
      TEST_JOB_ID,
      (candidate) =>
        candidate.status === 'failed' &&
        candidate.result.callbackDelivered === true,
    );

    expect(job.result.code).toBe('HEALTHCHECK_FAILED');
    expect(job.result.message).toContain('/healthz');
    expect(ctx.provider.destroyCalls).toBe(1);

    const cbBody = backend.requests[0]!.body as Record<string, unknown>;
    expect(cbBody.jobId).toBe(TEST_JOB_ID);
    expect(cbBody.ok).toBe(false);
    expect(cbBody.code).toBe('HEALTHCHECK_FAILED');
    expect(typeof cbBody.message).toBe('string');
  });

  it('5. Timeout (provider que nunca arranca) -> status failed y callback ok:false con TIMEOUT', async () => {
    const backend = await startBackend();
    const ctx = await startApp({
      env: {
        BACKEND_URL: backend.url,
        PROVISION_TIMEOUT_MS: 80,
      },
      providerOptions: {
        neverStart: true,
      },
    });

    expect((await postProvision(ctx)).statusCode).toBe(202);

    const job = await waitForJob(
      ctx.store,
      TEST_JOB_ID,
      (candidate) =>
        candidate.status === 'failed' &&
        candidate.result.callbackDelivered === true,
    );

    expect(job.result.code).toBe('TIMEOUT');
    expect(ctx.provider.destroyCalls).toBe(1);

    const cbBody = backend.requests[0]!.body as Record<string, unknown>;
    expect(cbBody.ok).toBe(false);
    expect(cbBody.code).toBe('TIMEOUT');
  });

  it('6. GET /provision/:jobId inexistente -> 404 JOB_NOT_FOUND', async () => {
    const ctx = await startApp();
    const res = await getJob(ctx, '99999999-9999-4999-8999-999999999999');

    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'JOB_NOT_FOUND' } });
  });

  it('7. El token interno y los secretos no aparecen en ningun log', async () => {
    const backend = await startBackend();
    const healthNode = await startHealthNode(200);
    const capture = createCapturingLogger();

    const ctx = await startApp({
      env: {
        BACKEND_URL: backend.url,
        FAKE_NODE_PORT: healthNode.port,
      },
      deps: {
        logger: capture.logger,
      },
    });

    const res = await postProvision(
      ctx,
      legacyPayload({
        wsSecret: TEST_WS_SECRET,
        attachSecret: TEST_ATTACH_SECRET,
        modelKey: TEST_MODEL_KEY,
      }),
    );
    expect(res.statusCode).toBe(202);

    await waitForJob(
      ctx.store,
      TEST_JOB_ID,
      (job) => job.status === 'ready' && job.result.callbackDelivered === true,
    );

    // Logueamos ademas un objeto sintetico con campos sensibles para verificar
    // que el redact de Pino censura cualquier fuga accidental.
    capture.logger.info(
      {
        internalToken: TEST_TOKEN,
        wsSecret: TEST_WS_SECRET,
        attachSecret: TEST_ATTACH_SECRET,
        modelKey: TEST_MODEL_KEY,
        secrets: { ws: TEST_WS_SECRET, attach: TEST_ATTACH_SECRET },
      },
      'redaction_probe',
    );

    const allLogs = capture.lines.join('\n');
    expect(allLogs.length).toBeGreaterThan(0);
    expect(allLogs).not.toContain(TEST_TOKEN);
    expect(allLogs).not.toContain(TEST_WS_SECRET);
    expect(allLogs).not.toContain(TEST_ATTACH_SECRET);
    expect(allLogs).not.toContain(TEST_MODEL_KEY);
    expect(allLogs).not.toContain(TEST_HASH);
  });

  it('reintentos con backoff acotado en PROVIDER_ERROR: recupera o falla tras agotar intentos', async () => {
    const backend = await startBackend();
    const healthNode = await startHealthNode(200);

    // Caso 1: falla 1 vez y se recupera en el segundo intento.
    const ctxRecover = await startApp({
      env: {
        BACKEND_URL: backend.url,
        FAKE_NODE_PORT: healthNode.port,
        PROVISION_MAX_ATTEMPTS: 3,
      },
      providerOptions: {
        failCreateTimes: 1,
      },
    });

    expect((await postProvision(ctxRecover)).statusCode).toBe(202);
    const recovered = await waitForJob(
      ctxRecover.store,
      TEST_JOB_ID,
      (job) => job.status === 'ready' && job.result.callbackDelivered === true,
    );
    expect(recovered.attempts).toBe(2);
    expect(ctxRecover.provider.createCalls).toBe(2);

    // Caso 2: falla todos los intentos -> status failed y callback ok:false PROVIDER_ERROR.
    const failJobId = '33333333-3333-4333-8333-333333333333';
    const ctxFail = await startApp({
      env: {
        BACKEND_URL: backend.url,
        FAKE_NODE_PORT: healthNode.port,
        PROVISION_MAX_ATTEMPTS: 2,
      },
      providerOptions: {
        failCreateAlways: true,
      },
    });

    expect(
      (await postProvision(ctxFail, legacyPayload({ jobId: failJobId })))
        .statusCode,
    ).toBe(202);

    const failed = await waitForJob(
      ctxFail.store,
      failJobId,
      (job) => job.status === 'failed' && job.result.callbackDelivered === true,
    );
    expect(failed.attempts).toBe(2);
    expect(failed.result.code).toBe('PROVIDER_ERROR');
  });

  it('GET /provision/orphans lista solo instancias fuera del JobStore', async () => {
    const healthNode = await startHealthNode(200);
    const ctx = await startApp({
      env: { FAKE_NODE_PORT: healthNode.port },
    });

    ctx.provider.seedOrphan({
      instanceId: 'fake-orphan-99',
      displayName: 'alice-orphan',
      jobId: '88888888-8888-4888-8888-888888888888',
      sandboxId: 'orphan-sbx',
      status: 'running',
    });

    expect((await postProvision(ctx)).statusCode).toBe(202);
    await waitForJob(ctx.store, TEST_JOB_ID, (job) => job.status === 'ready');

    const res = await getOrphans(ctx);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      containers: [
        {
          name: 'alice-orphan',
          containerId: 'fake-orphan-99',
          labels: {
            'alice.jobId': '88888888-8888-4888-8888-888888888888',
            'alice.sandboxId': 'orphan-sbx',
          },
          status: 'running',
        },
      ],
    });
  });
});
