import { randomUUID } from 'node:crypto';
import https from 'node:https';
import type { FetchLike, OrphanContainer, SleepFn } from '../types';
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

export const CONTABO_AUTH_URL =
  'https://auth.contabo.com/auth/realms/contabo/protocol/openid-connect/token';
export const CONTABO_API_BASE_URL = 'https://api.contabo.com';

const DEFAULT_TOKEN_REFRESH_BUFFER_MS = 60_000;
const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_HTTP_TIMEOUT_MS = 30_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 5_000;

export interface HttpsRequestInput {
  url: string;
  method: 'GET' | 'POST' | 'DELETE';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface HttpsResponse {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export type HttpsTransport = (
  input: HttpsRequestInput,
) => Promise<HttpsResponse>;

export interface ContaboProviderConfig {
  clientId: string;
  clientSecret: string;
  apiUser: string;
  apiPassword: string;
  sshSecretId: number;
  authUrl?: string;
  apiBaseUrl?: string;
  pollIntervalMs?: number;
  httpTimeoutMs?: number;
  healthTimeoutMs?: number;
  tokenRefreshBufferMs?: number;
  transport?: HttpsTransport;
  fetchImpl?: FetchLike;
  sleep?: SleepFn;
  now?: () => number;
  uuid?: () => string;
}

interface TokenCache {
  accessToken: string;
  expiresAt: number;
}

/**
 * Transporte HTTPS nativo de Node (node:https) sin dependencias externas.
 */
export function nodeHttpsTransport(
  input: HttpsRequestInput,
): Promise<HttpsResponse> {
  return new Promise<HttpsResponse>((resolve, reject) => {
    if (input.signal?.aborted) {
      reject(makeAbortError(input.signal.reason));
      return;
    }

    const parsedUrl = new URL(input.url);
    const headers: Record<string, string> = { ...(input.headers ?? {}) };
    if (input.body !== undefined) {
      headers['content-length'] = String(Buffer.byteLength(input.body, 'utf8'));
    }

    const req = https.request(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname,
        port: parsedUrl.port ? Number(parsedUrl.port) : undefined,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: input.method,
        headers,
        timeout: input.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          cleanup();
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', (error) => {
          cleanup();
          reject(error);
        });
      },
    );

    const onAbort = (): void => {
      req.destroy(makeAbortError(input.signal?.reason));
    };

    const cleanup = (): void => {
      input.signal?.removeEventListener('abort', onAbort);
    };

    input.signal?.addEventListener('abort', onAbort, { once: true });

    req.on('timeout', () => {
      req.destroy(new Error('Contabo HTTPS request timed out'));
    });

    req.on('error', (error) => {
      cleanup();
      reject(error);
    });

    if (input.body !== undefined) {
      req.write(input.body);
    }
    req.end();
  });
}

export class ContaboProvider implements SandboxProvider {
  readonly name = 'contabo';

  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly apiUser: string;
  private readonly apiPassword: string;
  private readonly sshSecretId: number;
  private readonly authUrl: string;
  private readonly apiBaseUrl: string;
  private readonly pollIntervalMs: number;
  private readonly httpTimeoutMs: number;
  private readonly healthTimeoutMs: number;
  private readonly tokenRefreshBufferMs: number;
  private readonly transport: HttpsTransport;
  private readonly fetchImpl?: FetchLike;
  private readonly sleep: SleepFn;
  private readonly now: () => number;
  private readonly uuid: () => string;

  private tokenCache: TokenCache | null = null;
  private inflightToken: Promise<string> | null = null;

  constructor(config: ContaboProviderConfig) {
    this.clientId = config.clientId;
    this.clientSecret = config.clientSecret;
    this.apiUser = config.apiUser;
    this.apiPassword = config.apiPassword;
    this.sshSecretId = config.sshSecretId;
    this.authUrl = config.authUrl ?? CONTABO_AUTH_URL;
    this.apiBaseUrl = (config.apiBaseUrl ?? CONTABO_API_BASE_URL).replace(
      /\/+$/,
      '',
    );
    this.pollIntervalMs = config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.httpTimeoutMs = config.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    this.healthTimeoutMs = config.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
    this.tokenRefreshBufferMs =
      config.tokenRefreshBufferMs ?? DEFAULT_TOKEN_REFRESH_BUFFER_MS;
    this.transport = config.transport ?? nodeHttpsTransport;
    this.fetchImpl = config.fetchImpl;
    this.sleep = config.sleep ?? abortableSleep;
    this.now = config.now ?? (() => Date.now());
    this.uuid = config.uuid ?? randomUUID;
  }

  async getAccessToken(signal?: AbortSignal): Promise<string> {
    if (this.tokenCache && this.now() < this.tokenCache.expiresAt) {
      return this.tokenCache.accessToken;
    }

    if (this.inflightToken) {
      return this.inflightToken;
    }

    const fetchPromise = this.requestAccessToken(signal).finally(() => {
      this.inflightToken = null;
    });
    this.inflightToken = fetchPromise;
    return fetchPromise;
  }

  async create(
    spec: ProvisionSpec,
    options?: ProviderCallOptions,
  ): Promise<CreatedInstance> {
    const sshSecretId = spec.sshSecretId ?? this.sshSecretId;
    if (!Number.isInteger(sshSecretId) || sshSecretId <= 0) {
      throw new ProviderError(
        'PROVIDER_ERROR',
        'SSH_SECRET_ID invalido o ausente para crear instancia en Contabo',
        { retryable: false },
      );
    }

    const token = await this.getAccessToken(options?.signal);
    const payload = {
      imageId: spec.imageId,
      productId: spec.productId,
      region: spec.region,
      sshKeys: [sshSecretId],
      userData: spec.userData,
      displayName: spec.displayName,
      defaultUser: 'root',
      period: 1,
    };

    const response = await this.transport({
      url: `${this.apiBaseUrl}/v1/compute/instances`,
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'x-request-id': this.uuid(),
      },
      body: JSON.stringify(payload),
      timeoutMs: this.httpTimeoutMs,
      signal: options?.signal,
    });

    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw new ProviderError(
        'PROVIDER_ERROR',
        `Contabo POST /v1/compute/instances respondio HTTP ${response.statusCode}`,
        {
          retryable: response.statusCode >= 500 || response.statusCode === 429,
          statusCode: response.statusCode,
        },
      );
    }

    const parsed = parseJsonObject(response.body);
    const data = Array.isArray(parsed?.data) ? parsed.data : [];
    const first = isRecord(data[0]) ? data[0] : null;
    const rawId = first?.instanceId;

    if (
      (typeof rawId !== 'number' && typeof rawId !== 'string') ||
      String(rawId).trim().length === 0
    ) {
      throw new ProviderError(
        'PROVIDER_ERROR',
        'Contabo no devolvio instanceId al crear la instancia',
        { retryable: false },
      );
    }

    return { instanceId: String(rawId) };
  }

  async waitUntilRunning(
    instanceId: string,
    options?: ProviderCallOptions,
  ): Promise<RunningInstance> {
    const encodedId = encodeURIComponent(instanceId);

    while (true) {
      if (options?.signal?.aborted) {
        throw makeAbortError(options.signal.reason);
      }

      const token = await this.getAccessToken(options?.signal);
      const response = await this.transport({
        url: `${this.apiBaseUrl}/v1/compute/instances/${encodedId}`,
        method: 'GET',
        headers: {
          authorization: `Bearer ${token}`,
          'x-request-id': this.uuid(),
        },
        timeoutMs: this.httpTimeoutMs,
        signal: options?.signal,
      });

      if (response.statusCode >= 400) {
        const retryable =
          response.statusCode >= 500 || response.statusCode === 429;
        if (!retryable) {
          throw new ProviderError(
            'PROVIDER_ERROR',
            `Contabo GET /v1/compute/instances/${instanceId} respondio HTTP ${response.statusCode}`,
            { retryable: false, statusCode: response.statusCode },
          );
        }
      } else {
        const parsed = parseJsonObject(response.body);
        const data = Array.isArray(parsed?.data) ? parsed.data : [];
        const instance = isRecord(data[0]) ? data[0] : null;

        if (instance) {
          const status =
            typeof instance.status === 'string'
              ? instance.status.toLowerCase()
              : '';

          if (status === 'running') {
            const ip = extractPublicIpv4(instance);
            if (ip) return { ip };
          } else if (
            status === 'error' ||
            status === 'failed' ||
            status === 'cancelled' ||
            status === 'stopped'
          ) {
            throw new ProviderError(
              'PROVIDER_ERROR',
              `Instancia Contabo ${instanceId} entro en estado terminal: ${status}`,
              { retryable: false },
            );
          }
        }
      }

      await this.sleep(this.pollIntervalMs, options?.signal);
    }
  }

  async healthCheck(
    ip: string,
    port: number,
    options?: ProviderCallOptions,
  ): Promise<boolean> {
    return probeHealthz(ip, port, {
      timeoutMs: this.healthTimeoutMs,
      signal: options?.signal,
      fetchImpl: this.fetchImpl,
    });
  }

  async destroy(instanceId: string): Promise<void> {
    const token = await this.getAccessToken();
    const response = await this.transport({
      url: `${this.apiBaseUrl}/v1/compute/instances/${encodeURIComponent(instanceId)}`,
      method: 'DELETE',
      headers: {
        authorization: `Bearer ${token}`,
        'x-request-id': this.uuid(),
      },
      timeoutMs: this.httpTimeoutMs,
    });

    if (
      response.statusCode !== 404 &&
      (response.statusCode < 200 || response.statusCode >= 300)
    ) {
      throw new ProviderError(
        'PROVIDER_ERROR',
        `Contabo DELETE /v1/compute/instances/${instanceId} respondio HTTP ${response.statusCode}`,
        {
          retryable: response.statusCode >= 500 || response.statusCode === 429,
          statusCode: response.statusCode,
        },
      );
    }
  }

  async listInstances(): Promise<OrphanContainer[]> {
    const token = await this.getAccessToken();
    const response = await this.transport({
      url: `${this.apiBaseUrl}/v1/compute/instances`,
      method: 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        'x-request-id': this.uuid(),
      },
      timeoutMs: this.httpTimeoutMs,
    });

    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw new ProviderError(
        'PROVIDER_ERROR',
        `Contabo GET /v1/compute/instances respondio HTTP ${response.statusCode}`,
        { statusCode: response.statusCode },
      );
    }

    const parsed = parseJsonObject(response.body);
    const data = Array.isArray(parsed?.data) ? parsed.data : [];
    const results: OrphanContainer[] = [];

    for (const item of data) {
      if (!isRecord(item)) continue;
      const displayName =
        typeof item.displayName === 'string' ? item.displayName : '';
      const instanceId =
        typeof item.instanceId === 'number' || typeof item.instanceId === 'string'
          ? String(item.instanceId)
          : '';
      if (!instanceId) continue;

      const labels: Record<string, string> = {};
      if (displayName.startsWith('alice-')) {
        labels['alice.sandboxId'] = displayName.slice('alice-'.length);
      }

      results.push({
        name: displayName || `contabo-${instanceId}`,
        containerId: instanceId,
        labels,
        status: typeof item.status === 'string' ? item.status : 'unknown',
      });
    }

    return results;
  }

  async isReady(): Promise<boolean> {
    return true;
  }

  private async requestAccessToken(signal?: AbortSignal): Promise<string> {
    const form = new URLSearchParams({
      grant_type: 'password',
      client_id: this.clientId,
      client_secret: this.clientSecret,
      username: this.apiUser,
      password: this.apiPassword,
    });

    const response = await this.transport({
      url: this.authUrl,
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
      timeoutMs: this.httpTimeoutMs,
      signal,
    });

    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw new ProviderError(
        'PROVIDER_ERROR',
        `Contabo OAuth2 respondio HTTP ${response.statusCode}`,
        {
          retryable: response.statusCode >= 500 || response.statusCode === 429,
          statusCode: response.statusCode,
        },
      );
    }

    const parsed = parseJsonObject(response.body);
    const accessToken =
      typeof parsed?.access_token === 'string' ? parsed.access_token : '';
    const expiresIn =
      typeof parsed?.expires_in === 'number' && parsed.expires_in > 0
        ? parsed.expires_in
        : 300;

    if (!accessToken) {
      throw new ProviderError(
        'PROVIDER_ERROR',
        'Contabo OAuth2 no devolvio access_token',
        { retryable: false },
      );
    }

    const lifetimeMs = expiresIn * 1000;
    const bufferMs = Math.min(this.tokenRefreshBufferMs, Math.floor(lifetimeMs / 2));
    this.tokenCache = {
      accessToken,
      expiresAt: this.now() + Math.max(1, lifetimeMs - bufferMs),
    };

    return accessToken;
  }
}

function extractPublicIpv4(instance: Record<string, unknown>): string | null {
  const ipConfig = isRecord(instance.ipConfig) ? instance.ipConfig : null;
  const v4 = ipConfig && isRecord(ipConfig.v4) ? ipConfig.v4 : null;
  if (v4 && typeof v4.ip === 'string' && v4.ip.trim().length > 0) {
    return v4.ip.trim();
  }
  return null;
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  if (!raw.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
