import Fastify, {
  type FastifyBaseLogger,
  type FastifyError,
  type FastifyInstance,
} from 'fastify';
import type { Logger } from 'pino';
import { createInternalAuth } from './auth/internal-token';
import { BootstrapTokenStore } from './bootstrap/tokens';
import type { Env } from './config/env';
import { createCallback } from './jobs/callback';
import { createRunner } from './jobs/runner';
import { JobStore } from './jobs/store';
import { createLogger } from './observability/logger';
import {
  abortableSleep,
  createProviderFromEnv,
  type SandboxProvider,
} from './providers';
import { registerBootstrapRoutes } from './routes/bootstrap';
import { registerHealthRoutes } from './routes/health';
import { registerProvisionRoutes } from './routes/provision';
import type { FetchLike, SleepFn } from './types';

export interface AppDeps {
  provider?: SandboxProvider;
  fetchImpl?: FetchLike;
  logger?: Logger;
  store?: JobStore;
  bootstrapTokens?: BootstrapTokenStore;
  bundleBuilder?: () => Buffer;
  callbackBackoffMs?: readonly number[];
  callbackTimeoutMs?: number;
  retryBackoffMs?: readonly number[];
  healthCheckMaxAttempts?: number;
  healthCheckBackoffMs?: readonly number[];
  sleep?: SleepFn;
}

export interface BuildAppOptions {
  env: Env;
  deps?: AppDeps;
}

export function buildApp({ env, deps = {} }: BuildAppOptions): FastifyInstance {
  const logger = deps.logger ?? createLogger(env);
  const store = deps.store ?? new JobStore();
  const bootstrapTokens =
    deps.bootstrapTokens ??
    new BootstrapTokenStore({ signingKey: env.INTERNAL_TOKEN });
  const fetchImpl: FetchLike = deps.fetchImpl ?? globalThis.fetch;
  const provider =
    deps.provider ?? createProviderFromEnv(env, { fetchImpl });
  const callbackBackoffMs = deps.callbackBackoffMs ?? [1000, 4000, 16000];
  const callbackTimeoutMs = deps.callbackTimeoutMs ?? 10_000;
  const sleep = deps.sleep ?? abortableSleep;

  const app = Fastify({
    loggerInstance: logger as FastifyBaseLogger,
  });

  const auth = createInternalAuth(env.INTERNAL_TOKEN);
  const callback = createCallback({
    fetchImpl,
    logger,
    backendUrl: env.BACKEND_URL,
    internalToken: env.INTERNAL_TOKEN,
    backoffMs: callbackBackoffMs,
    sleep: (ms) => sleep(ms),
    timeoutMs: callbackTimeoutMs,
  });

  const runner = createRunner({
    provider,
    logger,
    env,
    store,
    callback,
    bootstrapTokens,
    bundleBuilder: deps.bundleBuilder,
    sleep,
    retryBackoffMs: deps.retryBackoffMs,
    healthCheckMaxAttempts: deps.healthCheckMaxAttempts,
    healthCheckBackoffMs: deps.healthCheckBackoffMs,
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error.statusCode === 400 || error.statusCode === 415) {
      return reply.code(400).send({ error: { code: 'VALIDATION_ERROR' } });
    }
    request.log.error({ err: error }, 'unhandled_error');
    return reply.code(500).send({ error: { code: 'INTERNAL_ERROR' } });
  });

  registerHealthRoutes(app, { provider });
  registerProvisionRoutes(app, {
    store,
    runner,
    provider,
    logger,
    auth,
  });
  registerBootstrapRoutes(app, {
    bootstrapTokens,
    logger,
  });

  store.startSweeper();
  bootstrapTokens.startSweeper();

  app.addHook('onClose', async () => {
    store.stop();
    bootstrapTokens.stop();
  });

  return app;
}
