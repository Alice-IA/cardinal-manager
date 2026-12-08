import type { FetchLike, OrphanContainer, ProvisionErrorCode } from '../types';

export interface ProvisionSpec {
  jobId: string;
  sandboxId: string;
  displayName: string;
  imageId: string;
  productId: string;
  region: string;
  sshSecretId?: number;
  userData: string;
}

export interface CreatedInstance {
  instanceId: string;
}

export interface RunningInstance {
  ip: string;
  port?: number;
}

export interface ProviderCallOptions {
  signal?: AbortSignal;
}

export interface SandboxProvider {
  readonly name: string;
  create(
    spec: ProvisionSpec,
    options?: ProviderCallOptions,
  ): Promise<CreatedInstance>;
  waitUntilRunning(
    instanceId: string,
    options?: ProviderCallOptions,
  ): Promise<RunningInstance>;
  healthCheck(
    ip: string,
    port: number,
    options?: ProviderCallOptions,
  ): Promise<boolean>;
  destroy(instanceId: string): Promise<void>;
  listInstances?(): Promise<OrphanContainer[]>;
  isReady?(): Promise<boolean>;
}

export class ProviderError extends Error {
  readonly code: ProvisionErrorCode;
  readonly retryable: boolean;
  readonly statusCode?: number;

  constructor(
    code: ProvisionErrorCode,
    message: string,
    options: { retryable?: boolean; statusCode?: number; cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = 'ProviderError';
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.statusCode = options.statusCode;
  }
}

export function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { name?: unknown; code?: unknown };
  return err.name === 'AbortError' || err.code === 'ABORT_ERR';
}

export function abortableSleep(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(makeAbortError(signal.reason));
  }
  if (ms <= 0) return Promise.resolve();

  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(makeAbortError(signal?.reason));
    };

    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function makeAbortError(reason?: unknown): Error {
  if (reason instanceof Error) {
    if (reason.name === 'AbortError') return reason;
  }
  const error = new Error(
    typeof reason === 'string' && reason.length > 0
      ? reason
      : 'Operacion cancelada por timeout',
  );
  error.name = 'AbortError';
  return error;
}

export interface HealthProbeOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
}

/**
 * Consulta real a http://<ip>:<port>/healthz.
 * Devuelve true solo si responde 2xx (200 esperado por el App Server).
 */
export async function probeHealthz(
  ip: string,
  port: number,
  options: HealthProbeOptions = {},
): Promise<boolean> {
  if (options.signal?.aborted) {
    throw makeAbortError(options.signal.reason);
  }

  const doFetch = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 5_000;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;

  try {
    const response = await doFetch(`http://${ip}:${port}/healthz`, {
      method: 'GET',
      signal: combinedSignal,
    });
    // Consumir/cancelar body para liberar el socket cuanto antes.
    await response.body?.cancel?.().catch(() => {});
    return response.ok;
  } catch (error) {
    if (options.signal?.aborted) {
      throw makeAbortError(options.signal.reason);
    }
    return false;
  }
}
