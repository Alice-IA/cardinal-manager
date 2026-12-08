export type Transport = 'ws' | 'wss';

export type ProvisionErrorCode =
  | 'PROVIDER_ERROR'
  | 'TIMEOUT'
  | 'HEALTHCHECK_FAILED';

export interface ManagerProvisionRequest {
  jobId: string;
  sandboxId: string;
  userId: string;
  tokenSha256: string;
  wsSecret?: string;
  attachSecret?: string;
  modelKey?: string;
  modelBaseUrl?: string;
  imageId?: string;
  productId?: string;
  region?: string;
}

export interface GeneratedSecrets {
  ws: string;
  attach: string;
}

export interface ManagerCallback {
  jobId: string;
  ok: boolean;
  containerName?: string;
  internalHost?: string;
  port?: number;
  transport?: Transport;
  containerId?: string;
  code?: string;
  message?: string;
  secrets?: GeneratedSecrets;
}

export interface OrphanContainer {
  name: string;
  labels: Record<string, string>;
  containerId: string;
  status: string;
}

export type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export type SleepFn = (ms: number, signal?: AbortSignal) => Promise<void>;
