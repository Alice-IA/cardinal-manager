import { randomBytes } from 'node:crypto';
import type { Logger } from 'pino';
import { buildBootstrapBundle } from '../bootstrap/bundle';
import { renderCloudInit } from '../bootstrap/cloud-init';
import type { BootstrapTokenStore } from '../bootstrap/tokens';
import type { Env } from '../config/env';
import {
  abortableSleep,
  isAbortError,
  makeAbortError,
  ProviderError,
  type ProvisionSpec,
  type SandboxProvider,
} from '../providers/provider';
import type {
  GeneratedSecrets,
  ManagerProvisionRequest,
  ProvisionErrorCode,
  SleepFn,
} from '../types';
import type { Job, JobOutcome, JobStore } from './store';

export interface CallbackDeliverer {
  deliver(job: Job, outcome: JobOutcome): Promise<boolean>;
}

export interface RunnerDeps {
  provider: SandboxProvider;
  logger: Logger;
  env: Env;
  store: JobStore;
  callback: CallbackDeliverer;
  bootstrapTokens: BootstrapTokenStore;
  bundleBuilder?: () => Buffer;
  sleep?: SleepFn;
  retryBackoffMs?: readonly number[];
  healthCheckMaxAttempts?: number;
  healthCheckBackoffMs?: readonly number[];
}

export interface Runner {
  run(job: Job, request: ManagerProvisionRequest): Promise<void>;
}

const DEFAULT_RETRY_BACKOFF_MS = [2_000, 5_000, 10_000];
const DEFAULT_HEALTH_MAX_ATTEMPTS = 60;
const DEFAULT_HEALTH_BACKOFF_MS = [1_000, 2_000, 3_000, 5_000];

export function buildDisplayName(sandboxId: string): string {
  const cleaned = sandboxId
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned.length > 0 ? `alice-${cleaned}` : 'alice-sandbox';
}

export function createRunner(deps: RunnerDeps): Runner {
  const sleep = deps.sleep ?? abortableSleep;
  const retryBackoffMs = deps.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS;
  const healthCheckMaxAttempts =
    deps.healthCheckMaxAttempts ?? DEFAULT_HEALTH_MAX_ATTEMPTS;
  const healthCheckBackoffMs =
    deps.healthCheckBackoffMs ?? DEFAULT_HEALTH_BACKOFF_MS;
  const buildBundle =
    deps.bundleBuilder ??
    (() =>
      buildBootstrapBundle(
        {
          nodeDir: deps.env.ALICE_AGENT_NODE_DIR,
          attachDir: deps.env.ALICE_AGENT_ATTACH_DIR,
        },
        {
          port: deps.env.PROVISION_PORT,
          lettaCodeVersion: deps.env.LETTA_CODE_VERSION,
        },
      ));

  return {
    async run(job: Job, request: ManagerProvisionRequest): Promise<void> {
      const startedAt = Date.now();
      const running = deps.store.markRunning(job.jobId);
      if (!running) return;

      const wsSecret = request.wsSecret ?? randomBytes(32).toString('hex');
      const attachSecret =
        request.attachSecret ?? randomBytes(32).toString('hex');
      const generatedSecrets: GeneratedSecrets | undefined =
        !request.wsSecret || !request.attachSecret
          ? { ws: wsSecret, attach: attachSecret }
          : undefined;
      const modelKey = request.modelKey ?? deps.env.LITELLM_API_KEY ?? '';
      const modelBaseUrl = request.modelBaseUrl ?? deps.env.LITELLM_BASE_URL;

      const sensitiveValues = collectSensitiveValues(deps.env, [
        wsSecret,
        attachSecret,
        modelKey,
      ]);

      const abortController = new AbortController();
      const timeoutTimer = setTimeout(() => {
        abortController.abort(new Error('Timeout global de provision excedido'));
      }, deps.env.PROVISION_TIMEOUT_MS);
      timeoutTimer.unref?.();

      let outcome: JobOutcome;
      let bootstrapToken = '';

      try {
        const bundle = buildBundle();
        const issued = deps.bootstrapTokens.issue(job.jobId, bundle);
        bootstrapToken = issued.token;
        sensitiveValues.push(bootstrapToken);

        const userData = renderCloudInit({
          jobId: job.jobId,
          managerPublicUrl: deps.env.MANAGER_PUBLIC_URL,
          bootstrapToken,
          wsSecret,
          attachSecret,
          modelBaseUrl,
          modelKey,
        });

        const spec: ProvisionSpec = {
          jobId: job.jobId,
          sandboxId: job.sandboxId,
          displayName: buildDisplayName(job.sandboxId),
          imageId: request.imageId ?? deps.env.IMAGE_ID,
          productId: request.productId ?? deps.env.PRODUCT_ID,
          region: request.region ?? deps.env.REGION,
          sshSecretId: deps.env.SSH_SECRET_ID,
          userData,
        };

        outcome = await provisionWithRetries({
          spec,
          job,
          deps,
          sleep,
          retryBackoffMs,
          healthCheckMaxAttempts,
          healthCheckBackoffMs,
          signal: abortController.signal,
          generatedSecrets,
          sensitiveValues,
        });
      } catch (error) {
        outcome = buildFailureOutcome(
          error,
          abortController.signal,
          job.tokenSha256,
          sensitiveValues,
        );
      } finally {
        clearTimeout(timeoutTimer);
        if (!deps.store.get(job.jobId) || abortController.signal.aborted) {
          deps.bootstrapTokens.revoke(job.jobId);
        }
      }

      if (!outcome.ok) {
        deps.bootstrapTokens.revoke(job.jobId);
      }

      deps.store.complete(job.jobId, outcome);

      deps.logger.info(
        {
          jobId: job.jobId,
          sandboxId: job.sandboxId,
          provider: deps.provider.name,
          status: outcome.ok ? 'ready' : 'failed',
          code: outcome.code,
          attempts: deps.store.get(job.jobId)?.attempts ?? job.attempts,
          durationMs: Date.now() - startedAt,
        },
        'provision_finished',
      );

      let delivered = false;
      try {
        delivered = await deps.callback.deliver(job, outcome);
      } catch (error) {
        deps.logger.error(
          {
            jobId: job.jobId,
            err: sanitizeMessage(
              errorMessage(error),
              job.tokenSha256,
              sensitiveValues,
            ),
          },
          'CALLBACK_FAILED',
        );
        delivered = false;
      }

      deps.store.setCallbackDelivered(job.jobId, delivered);
    },
  };
}

interface ProvisionLoopArgs {
  spec: ProvisionSpec;
  job: Job;
  deps: RunnerDeps;
  sleep: SleepFn;
  retryBackoffMs: readonly number[];
  healthCheckMaxAttempts: number;
  healthCheckBackoffMs: readonly number[];
  signal: AbortSignal;
  generatedSecrets?: GeneratedSecrets;
  sensitiveValues: string[];
}

async function provisionWithRetries(args: ProvisionLoopArgs): Promise<JobOutcome> {
  const {
    spec,
    job,
    deps,
    sleep,
    retryBackoffMs,
    healthCheckMaxAttempts,
    healthCheckBackoffMs,
    signal,
    generatedSecrets,
    sensitiveValues,
  } = args;

  const maxAttempts = deps.env.PROVISION_MAX_ATTEMPTS;
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (signal.aborted) {
      return timeoutOutcome();
    }

    deps.store.recordAttempt(job.jobId);
    let createdInstanceId: string | null = null;

    try {
      const created = await deps.provider.create(spec, { signal });
      createdInstanceId = created.instanceId;

      const running = await deps.provider.waitUntilRunning(createdInstanceId, {
        signal,
      });

      const targetPort = running.port ?? deps.env.PROVISION_PORT;
      const healthy = await waitForHealth({
        provider: deps.provider,
        ip: running.ip,
        port: targetPort,
        maxAttempts: healthCheckMaxAttempts,
        backoffMs: healthCheckBackoffMs,
        sleep,
        signal,
      });

      if (!healthy) {
        await bestEffortDestroy(deps.provider, createdInstanceId, deps.logger, job.jobId);
        return {
          ok: false,
          code: 'HEALTHCHECK_FAILED',
          message: `El nodo no respondio HTTP 200 en /healthz tras ${healthCheckMaxAttempts} intentos`,
        };
      }

      return {
        ok: true,
        containerName: spec.displayName,
        containerId: String(createdInstanceId),
        internalHost: running.ip,
        port: targetPort,
        transport: 'ws',
        ...(generatedSecrets ? { secrets: generatedSecrets } : {}),
      };
    } catch (error) {
      lastError = error;

      if (createdInstanceId) {
        await bestEffortDestroy(deps.provider, createdInstanceId, deps.logger, job.jobId);
      }

      if (signal.aborted || isAbortError(error)) {
        return timeoutOutcome();
      }

      if (error instanceof ProviderError && !error.retryable) {
        break;
      }

      if (attempt < maxAttempts) {
        const delay = boundedBackoff(retryBackoffMs, attempt - 1);
        deps.logger.warn(
          {
            jobId: job.jobId,
            attempt,
            maxAttempts,
            nextDelayMs: delay,
            err: sanitizeMessage(errorMessage(error), job.tokenSha256, sensitiveValues),
          },
          'provision_attempt_failed',
        );
        try {
          await sleep(delay, signal);
        } catch {
          return timeoutOutcome();
        }
      }
    }
  }

  return buildFailureOutcome(lastError, signal, job.tokenSha256, sensitiveValues);
}

async function waitForHealth(options: {
  provider: SandboxProvider;
  ip: string;
  port: number;
  maxAttempts: number;
  backoffMs: readonly number[];
  sleep: SleepFn;
  signal: AbortSignal;
}): Promise<boolean> {
  const totalAttempts = Math.max(1, options.maxAttempts);

  for (let attempt = 0; attempt < totalAttempts; attempt += 1) {
    if (options.signal.aborted) {
      throw makeAbortError(options.signal.reason);
    }

    const ok = await options.provider.healthCheck(options.ip, options.port, {
      signal: options.signal,
    });
    if (ok) return true;

    if (attempt + 1 < totalAttempts) {
      const delay = boundedBackoff(options.backoffMs, attempt);
      await options.sleep(delay, options.signal);
    }
  }

  return false;
}

async function bestEffortDestroy(
  provider: SandboxProvider,
  instanceId: string,
  logger: Logger,
  jobId: string,
): Promise<void> {
  try {
    await provider.destroy(instanceId);
  } catch (error) {
    logger.warn(
      {
        jobId,
        instanceId,
        err: errorMessage(error),
      },
      'cleanup_destroy_failed',
    );
  }
}

function boundedBackoff(schedule: readonly number[], index: number): number {
  if (schedule.length === 0) return 0;
  const clamped = Math.min(index, schedule.length - 1);
  return Math.max(0, schedule[clamped] ?? 0);
}

function timeoutOutcome(): JobOutcome {
  return {
    ok: false,
    code: 'TIMEOUT',
    message: 'Se excedio el tiempo limite global de aprovisionamiento',
  };
}

function buildFailureOutcome(
  error: unknown,
  signal: AbortSignal,
  allowedHash: string,
  sensitiveValues: readonly string[],
): JobOutcome {
  if (signal.aborted || isAbortError(error)) {
    return timeoutOutcome();
  }

  let code: ProvisionErrorCode = 'PROVIDER_ERROR';
  if (error instanceof ProviderError) {
    code = error.code;
  }

  const rawMessage = errorMessage(error) || 'Error al aprovisionar la instancia';
  return {
    ok: false,
    code,
    message: sanitizeMessage(rawMessage, allowedHash, sensitiveValues),
  };
}

function collectSensitiveValues(
  env: Env,
  extras: readonly string[],
): string[] {
  const values: string[] = [
    env.INTERNAL_TOKEN,
    env.LITELLM_API_KEY ?? '',
    env.CONTABO_CLIENT_SECRET ?? '',
    env.CONTABO_API_PASSWORD ?? '',
    ...extras,
  ];
  return values.filter((v) => v.length > 0);
}

const LONG_ALNUM = /[A-Za-z0-9]{32,}/g;
const SK_TOKEN = /sk-[A-Za-z0-9_-]{8,}/g;

export function sanitizeMessage(
  input: string,
  allowedHash: string,
  secrets: readonly string[],
): string {
  let output = input.slice(0, 4000);

  for (const secret of secrets) {
    if (secret.length > 0) {
      output = output.split(secret).join('[REDACTED]');
    }
  }

  output = output.replace(SK_TOKEN, '[REDACTED]');
  output = output.replace(LONG_ALNUM, (match) =>
    match.toLowerCase() === allowedHash.toLowerCase() ? match : '[REDACTED]',
  );

  return output.slice(0, 500);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error === null || error === undefined) return '';
  return String(error);
}
