import type { FetchLike, OrphanContainer } from '../types';
import {
  abortableSleep,
  makeAbortError,
  probeHealthz,
  ProviderError,
  type CreatedInstance,
  type ProviderCallOptions,
  type ProvisionSpec,
  type RunningInstance,
  type SandboxProvider,
} from './provider';

export interface FakeProviderOptions {
  host?: string;
  port?: number;
  healthTimeoutMs?: number;
  fetchImpl?: FetchLike;
  createDelayMs?: number;
  waitDelayMs?: number;
  neverStart?: boolean;
  failCreateTimes?: number;
  failCreateAlways?: boolean;
  healthCheckOverride?: (
    ip: string,
    port: number,
    options?: ProviderCallOptions,
  ) => Promise<boolean>;
}

interface FakeInstance {
  instanceId: string;
  displayName: string;
  jobId: string;
  sandboxId: string;
  status: string;
}

/**
 * Proveedor de desarrollo y tests: no llama a ninguna API externa.
 * Crea instancias en memoria con IP 127.0.0.1 y puerto configurable;
 * healthCheck consulta de verdad http://127.0.0.1:<port>/healthz para
 * poder probar contra un nodo local o un servidor HTTP de test.
 */
export class FakeProvider implements SandboxProvider {
  readonly name = 'fake';
  readonly host: string;
  readonly port: number;
  readonly createdSpecs: ProvisionSpec[] = [];
  readonly destroyedIds: string[] = [];

  createCalls = 0;
  waitCalls = 0;
  healthCheckCalls = 0;
  destroyCalls = 0;

  private readonly healthTimeoutMs: number;
  private readonly fetchImpl?: FetchLike;
  private readonly createDelayMs: number;
  private readonly waitDelayMs: number;
  private readonly neverStart: boolean;
  private readonly failCreateAlways: boolean;
  private remainingCreateFailures: number;
  private readonly healthCheckOverride?: FakeProviderOptions['healthCheckOverride'];
  private readonly instances = new Map<string, FakeInstance>();
  private sequence = 0;

  constructor(options: FakeProviderOptions = {}) {
    this.host = options.host ?? '127.0.0.1';
    this.port = options.port ?? 4500;
    this.healthTimeoutMs = options.healthTimeoutMs ?? 3_000;
    this.fetchImpl = options.fetchImpl;
    this.createDelayMs = options.createDelayMs ?? 0;
    this.waitDelayMs = options.waitDelayMs ?? 0;
    this.neverStart = options.neverStart ?? false;
    this.failCreateAlways = options.failCreateAlways ?? false;
    this.remainingCreateFailures = options.failCreateTimes ?? 0;
    this.healthCheckOverride = options.healthCheckOverride;
  }

  async create(
    spec: ProvisionSpec,
    options?: ProviderCallOptions,
  ): Promise<CreatedInstance> {
    this.createCalls += 1;
    this.createdSpecs.push(spec);

    if (this.createDelayMs > 0) {
      await abortableSleep(this.createDelayMs, options?.signal);
    }

    if (this.failCreateAlways) {
      throw new ProviderError(
        'PROVIDER_ERROR',
        'FakeProvider configurado para fallar al crear la instancia',
        { retryable: true },
      );
    }

    if (this.remainingCreateFailures > 0) {
      this.remainingCreateFailures -= 1;
      throw new ProviderError(
        'PROVIDER_ERROR',
        'Error transitorio simulado al crear la instancia',
        { retryable: true },
      );
    }

    this.sequence += 1;
    const instanceId = `fake-${this.sequence}`;
    this.instances.set(instanceId, {
      instanceId,
      displayName: spec.displayName,
      jobId: spec.jobId,
      sandboxId: spec.sandboxId,
      status: 'running',
    });

    return { instanceId };
  }

  async waitUntilRunning(
    instanceId: string,
    options?: ProviderCallOptions,
  ): Promise<RunningInstance> {
    this.waitCalls += 1;

    if (this.neverStart) {
      await new Promise<void>((_resolve, reject) => {
        const signal = options?.signal;
        if (signal?.aborted) {
          reject(makeAbortError(signal.reason));
          return;
        }
        signal?.addEventListener(
          'abort',
          () => reject(makeAbortError(signal.reason)),
          { once: true },
        );
      });
    }

    if (this.waitDelayMs > 0) {
      await abortableSleep(this.waitDelayMs, options?.signal);
    }

    if (!this.instances.has(instanceId)) {
      throw new ProviderError(
        'PROVIDER_ERROR',
        `Instancia falsa no encontrada: ${instanceId}`,
        { retryable: false },
      );
    }

    return { ip: this.host, port: this.port };
  }

  async healthCheck(
    ip: string,
    port: number,
    options?: ProviderCallOptions,
  ): Promise<boolean> {
    this.healthCheckCalls += 1;

    if (this.healthCheckOverride) {
      return this.healthCheckOverride(ip, port, options);
    }

    return probeHealthz(ip, port, {
      timeoutMs: this.healthTimeoutMs,
      signal: options?.signal,
      fetchImpl: this.fetchImpl,
    });
  }

  async destroy(instanceId: string): Promise<void> {
    this.destroyCalls += 1;
    this.destroyedIds.push(instanceId);
    this.instances.delete(instanceId);
  }

  async listInstances(): Promise<OrphanContainer[]> {
    return [...this.instances.values()].map((item) => ({
      name: item.displayName,
      containerId: item.instanceId,
      labels: {
        'alice.jobId': item.jobId,
        'alice.sandboxId': item.sandboxId,
      },
      status: item.status,
    }));
  }

  async isReady(): Promise<boolean> {
    return true;
  }

  seedOrphan(orphan: {
    instanceId: string;
    displayName: string;
    jobId: string;
    sandboxId: string;
    status?: string;
  }): void {
    this.instances.set(orphan.instanceId, {
      instanceId: orphan.instanceId,
      displayName: orphan.displayName,
      jobId: orphan.jobId,
      sandboxId: orphan.sandboxId,
      status: orphan.status ?? 'running',
    });
  }
}
