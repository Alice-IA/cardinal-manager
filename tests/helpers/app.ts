import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { Writable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import pino, { type Logger } from 'pino';
import { buildApp, type AppDeps } from '../../src/app';
import { BootstrapTokenStore } from '../../src/bootstrap/tokens';
import {
  DEFAULT_IMAGE_ID,
  DEFAULT_LETTA_CODE_VERSION,
  DEFAULT_PRODUCT_ID,
  DEFAULT_REGION,
  type Env,
} from '../../src/config/env';
import { JobStore } from '../../src/jobs/store';
import { createLogger } from '../../src/observability/logger';
import { FakeProvider, type FakeProviderOptions } from '../../src/providers';

export const TEST_TOKEN = 'test-internal-token-0123456789abcdef';
export const TEST_HASH = '0123456789abcdef'.repeat(4);
export const TEST_JOB_ID = '11111111-1111-4111-8111-111111111111';
export const TEST_USER_ID = '22222222-2222-4222-8222-222222222222';
export const TEST_SANDBOX_ID = 'sbx-1';
export const TEST_MODEL_KEY = 'sk-test-litellm-virtual-key-abc123456';
export const TEST_WS_SECRET = 'ws-secret-value-0123456789abcdef0123456789abcdef';
export const TEST_ATTACH_SECRET =
  'attach-secret-value-abcdef0123456789abcdef012345';

export const authHeaders = { 'x-internal-token': TEST_TOKEN };

export function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    MANAGER_PORT: 0,
    MANAGER_PUBLIC_URL: 'http://127.0.0.1:8090',
    INTERNAL_TOKEN: TEST_TOKEN,
    BACKEND_URL: 'http://127.0.0.1:1',
    PROVIDER: 'fake',
    PRODUCT_ID: DEFAULT_PRODUCT_ID,
    REGION: DEFAULT_REGION,
    IMAGE_ID: DEFAULT_IMAGE_ID,
    SSH_SECRET_ID: undefined,
    CONTABO_CLIENT_ID: undefined,
    CONTABO_CLIENT_SECRET: undefined,
    CONTABO_API_USER: undefined,
    CONTABO_API_PASSWORD: undefined,
    PROVISION_TIMEOUT_MS: 5_000,
    PROVISION_MAX_ATTEMPTS: 3,
    PROVISION_PORT: 4500,
    FAKE_NODE_PORT: 4500,
    LITELLM_BASE_URL: 'http://litellm:4000/v1',
    LITELLM_API_KEY: undefined,
    LETTA_CODE_VERSION: DEFAULT_LETTA_CODE_VERSION,
    ALICE_AGENT_NODE_DIR: path.resolve(process.cwd(), '..', 'alice-agent-node'),
    ALICE_AGENT_ATTACH_DIR: path.resolve(
      process.cwd(),
      '..',
      'alice-agent-attach',
    ),
    LOG_LEVEL: 'silent',
    NODE_ENV: 'test',
    ...overrides,
  };
}

export interface FakeHealthNode {
  port: number;
  requests: number;
  setStatus: (code: number) => void;
  close: () => Promise<void>;
}

export async function startFakeHealthNode(
  initialStatus = 200,
): Promise<FakeHealthNode> {
  let statusCode = initialStatus;
  let requests = 0;

  const server = http.createServer((req, res) => {
    requests += 1;
    if (req.url === '/healthz') {
      res.statusCode = statusCode;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: statusCode === 200 }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address() as AddressInfo;

  return {
    port: address.port,
    get requests() {
      return requests;
    },
    setStatus(code: number) {
      statusCode = code;
    },
    close: async () => {
      server.closeIdleConnections();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    },
  };
}

export interface TestApp {
  app: FastifyInstance;
  store: JobStore;
  bootstrapTokens: BootstrapTokenStore;
  provider: FakeProvider;
  env: Env;
  baseUrl: string;
  close: () => Promise<void>;
}

export interface TestAppOptions {
  env?: Partial<Env>;
  providerOptions?: FakeProviderOptions;
  provider?: FakeProvider;
  deps?: Partial<AppDeps>;
  listen?: boolean;
}

export async function createTestApp(
  options: TestAppOptions = {},
): Promise<TestApp> {
  const env = makeEnv(options.env);
  const store = new JobStore();
  const bootstrapTokens = new BootstrapTokenStore({
    signingKey: env.INTERNAL_TOKEN,
  });
  const provider =
    options.provider ??
    new FakeProvider({
      port: env.FAKE_NODE_PORT,
      ...options.providerOptions,
    });

  const app = buildApp({
    env,
    deps: {
      provider,
      store,
      bootstrapTokens,
      logger: pino({ level: 'silent' }),
      callbackBackoffMs: [0, 0, 0],
      retryBackoffMs: [0, 0, 0],
      healthCheckMaxAttempts: 2,
      healthCheckBackoffMs: [0, 0],
      ...options.deps,
    },
  });

  await app.ready();
  if (options.listen !== false) {
    await app.listen({ port: 0, host: '127.0.0.1' });
  }

  const address = app.server.address();
  const baseUrl =
    address && typeof address === 'object'
      ? `http://127.0.0.1:${address.port}`
      : '';

  return {
    app,
    store,
    bootstrapTokens,
    provider,
    env,
    baseUrl,
    close: async () => {
      await app.close();
    },
  };
}

export interface CapturingLogger {
  logger: Logger;
  lines: string[];
}

export function createCapturingLogger(): CapturingLogger {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      lines.push(chunk.toString('utf8'));
      callback();
    },
  });
  // Usa createLogger real para verificar las reglas reales de redact de Pino.
  const logger = createLogger(
    { LOG_LEVEL: 'info', NODE_ENV: 'test' },
    stream,
  );
  return { logger, lines };
}

export async function waitFor<T>(
  fn: () => T | undefined | Promise<T | undefined>,
  options: { timeoutMs?: number; intervalMs?: number; label?: string } = {},
): Promise<T> {
  const deadline = Date.now() + (options.timeoutMs ?? 3_000);
  let lastError: unknown;

  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value !== undefined) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise<void>((resolve) =>
      setTimeout(resolve, options.intervalMs ?? 5),
    );
  }

  throw new Error(
    `waitFor: timeout${options.label ? ` (${options.label})` : ''}${
      lastError ? `: ${String(lastError)}` : ''
    }`,
  );
}

export async function waitForJob(
  store: JobStore,
  jobId: string,
  predicate: (job: NonNullable<ReturnType<JobStore['get']>>) => boolean,
) {
  return waitFor(
    () => {
      const job = store.get(jobId);
      return job && predicate(job) ? job : undefined;
    },
    { label: `job ${jobId}` },
  );
}
