import { describe, expect, it } from 'vitest';
import {
  DEFAULT_IMAGE_ID,
  DEFAULT_PRODUCT_ID,
  DEFAULT_PROVISION_TIMEOUT_MS,
  DEFAULT_REGION,
  EnvValidationError,
  parseEnv,
} from '../src/config/env';

function raw(
  overrides: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  return {
    INTERNAL_TOKEN: 'x'.repeat(32),
    ...overrides,
  };
}

describe('parseEnv', () => {
  it('aplica los defaults documentados con PROVIDER=fake', () => {
    const env = parseEnv(raw());

    expect(env.MANAGER_PORT).toBe(8090);
    expect(env.BACKEND_URL).toBe('http://backend:3000');
    expect(env.PROVIDER).toBe('fake');
    expect(env.PRODUCT_ID).toBe(DEFAULT_PRODUCT_ID);
    expect(env.REGION).toBe(DEFAULT_REGION);
    expect(env.IMAGE_ID).toBe(DEFAULT_IMAGE_ID);
    expect(env.SSH_SECRET_ID).toBeUndefined();
    expect(env.PROVISION_TIMEOUT_MS).toBe(DEFAULT_PROVISION_TIMEOUT_MS);
    expect(env.PROVISION_TIMEOUT_MS).toBe(900_000);
    expect(env.LOG_LEVEL).toBe('info');
    expect(env.NODE_ENV).toBe('development');
  });

  it('sin INTERNAL_TOKEN o con menos de 32 caracteres falla', () => {
    expect(() => parseEnv(raw({ INTERNAL_TOKEN: undefined }))).toThrow(
      EnvValidationError,
    );
    expect(() => parseEnv(raw({ INTERNAL_TOKEN: 'x'.repeat(31) }))).toThrow(
      EnvValidationError,
    );
  });

  it('PROVIDER=contabo sin credenciales falla indicando exactamente cual falta', () => {
    let caught: unknown;
    try {
      parseEnv(raw({ PROVIDER: 'contabo' }));
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(EnvValidationError);
    const err = caught as EnvValidationError;
    expect(err.message).toContain('CONTABO_CLIENT_ID');
    expect(err.message).toContain('CONTABO_CLIENT_SECRET');
    expect(err.message).toContain('CONTABO_API_USER');
    expect(err.message).toContain('CONTABO_API_PASSWORD');
    expect(err.message).toContain('SSH_SECRET_ID');
  });

  it('PROVIDER=contabo detecta una credencial individual faltante', () => {
    let caught: unknown;
    try {
      parseEnv(
        raw({
          PROVIDER: 'contabo',
          CONTABO_CLIENT_ID: 'cid',
          CONTABO_CLIENT_SECRET: 'csec',
          CONTABO_API_USER: 'user@example.com',
          SSH_SECRET_ID: '580583',
        }),
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(EnvValidationError);
    const err = caught as EnvValidationError;
    expect(err.message).toContain('CONTABO_API_PASSWORD');
    expect(err.message).not.toContain('CONTABO_CLIENT_ID');
  });

  it('PROVIDER=contabo arranca con todas las credenciales y SSH_SECRET_ID', () => {
    const env = parseEnv(
      raw({
        PROVIDER: 'contabo',
        CONTABO_CLIENT_ID: 'cid',
        CONTABO_CLIENT_SECRET: 'csec',
        CONTABO_API_USER: 'user@example.com',
        CONTABO_API_PASSWORD: 'secret-password',
        SSH_SECRET_ID: '580583',
      }),
    );

    expect(env.PROVIDER).toBe('contabo');
    expect(env.SSH_SECRET_ID).toBe(580583);
  });
});
