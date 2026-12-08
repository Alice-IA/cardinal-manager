import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FAKE_LITELLM_BASE_URL,
  DEFAULT_IMAGE_ID,
  DEFAULT_LETTA_CODE_VERSION,
  DEFAULT_PRODUCT_ID,
  DEFAULT_PROVISION_TIMEOUT_MS,
  DEFAULT_REGION,
  EnvValidationError,
  INTERNAL_HOSTNAMES,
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

/** Credenciales completas de Contabo + URLs publicas: configuracion valida. */
function contaboRaw(
  overrides: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  return raw({
    PROVIDER: 'contabo',
    CONTABO_CLIENT_ID: 'cid',
    CONTABO_CLIENT_SECRET: 'csec',
    CONTABO_API_USER: 'user@example.com',
    CONTABO_API_PASSWORD: 'secret-password',
    SSH_SECRET_ID: '580583',
    MANAGER_PUBLIC_URL: 'https://manager.alice.example.com',
    LITELLM_BASE_URL: 'https://litellm.alice.example.com/v1',
    ...overrides,
  });
}

function parseError(env: NodeJS.ProcessEnv): EnvValidationError {
  let caught: unknown;
  try {
    parseEnv(env);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(EnvValidationError);
  return caught as EnvValidationError;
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
    // Los defaults de la red de docker solo valen con PROVIDER=fake.
    expect(env.MANAGER_PUBLIC_URL).toBe('http://127.0.0.1:8090');
    expect(env.LITELLM_BASE_URL).toBe(DEFAULT_FAKE_LITELLM_BASE_URL);
    expect(env.LITELLM_BASE_URL).toBe('http://litellm:4000/v1');
    expect(env.LETTA_CODE_VERSION).toBe(DEFAULT_LETTA_CODE_VERSION);
    expect(env.LETTA_CODE_VERSION).toBe('0.34.93');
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
    const err = parseError(contaboRaw({ CONTABO_API_PASSWORD: undefined }));

    expect(err.message).toContain('CONTABO_API_PASSWORD');
    expect(err.message).not.toContain('CONTABO_CLIENT_ID');
  });

  it('PROVIDER=contabo arranca con credenciales, SSH_SECRET_ID y URLs publicas', () => {
    const env = parseEnv(contaboRaw());

    expect(env.PROVIDER).toBe('contabo');
    expect(env.SSH_SECRET_ID).toBe(580583);
    expect(env.MANAGER_PUBLIC_URL).toBe('https://manager.alice.example.com');
    expect(env.LITELLM_BASE_URL).toBe('https://litellm.alice.example.com/v1');
  });

  it('PROVIDER=contabo rechaza MANAGER_PUBLIC_URL loopback explicando por que', () => {
    const err = parseError(
      contaboRaw({ MANAGER_PUBLIC_URL: 'http://127.0.0.1:8090' }),
    );

    expect(err.message).toContain('MANAGER_PUBLIC_URL');
    expect(err.message).toContain('http://127.0.0.1:8090');
    expect(err.message).toContain('dentro del user-data');
    expect(err.message).toContain('desde internet');
  });

  it('PROVIDER=contabo exige MANAGER_PUBLIC_URL y LITELLM_BASE_URL si no se definen', () => {
    const err = parseError(
      contaboRaw({
        MANAGER_PUBLIC_URL: undefined,
        LITELLM_BASE_URL: undefined,
      }),
    );

    expect(err.message).toContain('MANAGER_PUBLIC_URL: obligatoria');
    expect(err.message).toContain('LITELLM_BASE_URL: obligatoria');
  });

  it.each([...INTERNAL_HOSTNAMES])(
    'PROVIDER=contabo rechaza el host interno %s en LITELLM_BASE_URL',
    (host) => {
      const urlHost = host.includes(':') ? `[${host}]` : host;
      const err = parseError(
        contaboRaw({ LITELLM_BASE_URL: `http://${urlHost}:4000/v1` }),
      );

      expect(err.message).toContain('LITELLM_BASE_URL');
      expect(err.message).toContain('desde internet');
    },
  );

  it.each([
    'http://manager:8090',
    'http://litellm.localhost:4000/v1',
    'ftp://manager.example.com',
  ])(
    'PROVIDER=contabo rechaza LITELLM_BASE_URL=%s',
    (liteLlmBaseUrl) => {
      const err = parseError(contaboRaw({ LITELLM_BASE_URL: liteLlmBaseUrl }));

      expect(err.message).toContain('LITELLM_BASE_URL');
    },
  );

  it('PROVIDER=fake sigue aceptando las URLs de la red de docker', () => {
    const env = parseEnv(
      raw({
        MANAGER_PUBLIC_URL: 'http://127.0.0.1:8090',
        LITELLM_BASE_URL: 'http://litellm:4000/v1',
      }),
    );

    expect(env.MANAGER_PUBLIC_URL).toBe('http://127.0.0.1:8090');
    expect(env.LITELLM_BASE_URL).toBe('http://litellm:4000/v1');
  });

  it('LETTA_CODE_VERSION debe ser una version exacta', () => {
    const err = parseError(raw({ LETTA_CODE_VERSION: 'latest' }));

    expect(err.message).toContain('LETTA_CODE_VERSION');
    expect(parseEnv(raw({ LETTA_CODE_VERSION: '0.35.0' })).LETTA_CODE_VERSION).toBe(
      '0.35.0',
    );
  });
});
