import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const DEFAULT_BOOTSTRAP_TOKEN_TTL_MS = 30 * 60 * 1000;
const DEFAULT_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

export interface BootstrapTokenStoreOptions {
  signingKey: string;
  ttlMs?: number;
  sweepIntervalMs?: number;
  now?: () => number;
}

export interface IssuedBootstrapToken {
  token: string;
  expiresAt: number;
}

interface StoredBootstrapEntry {
  tokenHash: Buffer;
  bundle: Buffer;
  expiresAt: number;
}

/**
 * Tokens de un solo uso firmados con HMAC-SHA256 + nonce en memoria.
 * Caducan tras el primer consumo exitoso o a los 30 minutos.
 */
export class BootstrapTokenStore {
  private readonly entries = new Map<string, StoredBootstrapEntry>();
  private readonly signingKey: string;
  private readonly ttlMs: number;
  private readonly sweepIntervalMs: number;
  private readonly now: () => number;
  private timer: NodeJS.Timeout | null = null;

  constructor(options: BootstrapTokenStoreOptions) {
    this.signingKey = options.signingKey;
    this.ttlMs = options.ttlMs ?? DEFAULT_BOOTSTRAP_TOKEN_TTL_MS;
    this.sweepIntervalMs = options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  issue(jobId: string, bundle: Buffer): IssuedBootstrapToken {
    const nonce = randomBytes(32).toString('hex');
    const signature = this.sign(jobId, nonce);
    const token = `${nonce}.${signature}`;
    const expiresAt = this.now() + this.ttlMs;

    this.entries.set(jobId, {
      tokenHash: sha256(token),
      bundle,
      expiresAt,
    });

    return { token, expiresAt };
  }

  /**
   * Valida firma HMAC, vigencia y coincidencia con el nonce almacenado.
   * Si es valido, borra el registro de inmediato (un solo uso) y devuelve el bundle.
   */
  consume(jobId: string, presentedToken: string): Buffer | null {
    const entry = this.entries.get(jobId);
    if (!entry) return null;

    if (this.now() > entry.expiresAt) {
      this.entries.delete(jobId);
      return null;
    }

    const parts = presentedToken.split('.');
    if (parts.length !== 2) return null;
    const [nonce, presentedSig] = parts;
    if (!nonce || !presentedSig) return null;

    const expectedSig = this.sign(jobId, nonce);
    const expectedSigBuf = Buffer.from(expectedSig, 'utf8');
    const presentedSigBuf = Buffer.from(presentedSig, 'utf8');
    if (
      expectedSigBuf.length !== presentedSigBuf.length ||
      !timingSafeEqual(expectedSigBuf, presentedSigBuf)
    ) {
      return null;
    }

    const presentedHash = sha256(presentedToken);
    if (
      presentedHash.length !== entry.tokenHash.length ||
      !timingSafeEqual(presentedHash, entry.tokenHash)
    ) {
      return null;
    }

    // Consumo atomico: un segundo intento siempre falla con 401.
    this.entries.delete(jobId);
    return entry.bundle;
  }

  revoke(jobId: string): void {
    this.entries.delete(jobId);
  }

  has(jobId: string): boolean {
    const entry = this.entries.get(jobId);
    if (!entry) return false;
    if (this.now() > entry.expiresAt) {
      this.entries.delete(jobId);
      return false;
    }
    return true;
  }

  sweep(): number {
    const current = this.now();
    let removed = 0;
    for (const [jobId, entry] of this.entries) {
      if (current > entry.expiresAt) {
        this.entries.delete(jobId);
        removed += 1;
      }
    }
    return removed;
  }

  startSweeper(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.sweep();
    }, this.sweepIntervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private sign(jobId: string, nonce: string): string {
    return createHmac('sha256', this.signingKey)
      .update(`${jobId}:${nonce}`, 'utf8')
      .digest('hex');
  }
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}
