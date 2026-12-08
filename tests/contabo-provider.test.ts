import { describe, expect, it } from 'vitest';
import {
  CONTABO_API_BASE_URL,
  CONTABO_AUTH_URL,
  ContaboProvider,
  ProviderError,
  type HttpsRequestInput,
  type HttpsResponse,
} from '../src/providers';

const UUID4_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

describe('ContaboProvider (contra fixtures, sin red)', () => {
  it('autentica con OAuth2 password grant, cachea el token y lo renueva antes de expirar', async () => {
    let now = 1_000_000;
    let authCalls = 0;
    const calls: HttpsRequestInput[] = [];

    const transport = async (
      input: HttpsRequestInput,
    ): Promise<HttpsResponse> => {
      calls.push(input);

      if (input.url === CONTABO_AUTH_URL) {
        authCalls += 1;
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            access_token: `token-${authCalls}`,
            expires_in: 300,
            token_type: 'Bearer',
          }),
        };
      }

      if (input.url === `${CONTABO_API_BASE_URL}/v1/compute/instances`) {
        return {
          statusCode: 201,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: [{ instanceId: 90123456 }],
          }),
        };
      }

      return { statusCode: 404, headers: {}, body: '{}' };
    };

    const provider = new ContaboProvider({
      clientId: 'client-id-fixture',
      clientSecret: 'super-secret-client',
      apiUser: 'ops@example.com',
      apiPassword: 'super-secret-password',
      sshSecretId: 580583,
      transport,
      now: () => now,
      sleep: async () => {},
    });

    const created1 = await provider.create({
      jobId: '11111111-1111-4111-8111-111111111111',
      sandboxId: 'sbx-1',
      displayName: 'alice-sbx-1',
      imageId: 'afecbb85-e2fc-46f0-9684-b46b1faf00bb',
      productId: 'V153',
      region: 'EU',
      sshSecretId: 580583,
      userData: '#cloud-config\n',
    });

    expect(created1).toEqual({ instanceId: '90123456' });
    expect(authCalls).toBe(1);

    // Verificar payload OAuth2 password grant.
    const authCall = calls[0]!;
    expect(authCall.method).toBe('POST');
    expect(authCall.headers?.['content-type']).toBe(
      'application/x-www-form-urlencoded',
    );
    const form = new URLSearchParams(authCall.body);
    expect(form.get('grant_type')).toBe('password');
    expect(form.get('client_id')).toBe('client-id-fixture');
    expect(form.get('client_secret')).toBe('super-secret-client');
    expect(form.get('username')).toBe('ops@example.com');
    expect(form.get('password')).toBe('super-secret-password');

    // Verificar POST /v1/compute/instances con x-request-id UUID4 y sshKeys=[580583].
    const createCall = calls[1]!;
    expect(createCall.method).toBe('POST');
    expect(createCall.headers?.authorization).toBe('Bearer token-1');
    expect(createCall.headers?.['x-request-id']).toMatch(UUID4_REGEX);
    expect(JSON.parse(createCall.body ?? '{}')).toEqual({
      imageId: 'afecbb85-e2fc-46f0-9684-b46b1faf00bb',
      productId: 'V153',
      region: 'EU',
      sshKeys: [580583],
      userData: '#cloud-config\n',
      displayName: 'alice-sbx-1',
      defaultUser: 'root',
      period: 1,
    });

    // Segunda llamada dentro del tiempo valido reutiliza el token cacheado.
    now += 100_000;
    await provider.create({
      jobId: '22222222-2222-4222-8222-222222222222',
      sandboxId: 'sbx-2',
      displayName: 'alice-sbx-2',
      imageId: 'afecbb85-e2fc-46f0-9684-b46b1faf00bb',
      productId: 'V153',
      region: 'EU',
      sshSecretId: 580583,
      userData: '#cloud-config\n',
    });
    expect(authCalls).toBe(1);

    // Al entrar en la ventana de renovacion (60s antes de 300s), renueva el token.
    now += 150_000;
    await provider.create({
      jobId: '33333333-3333-4333-8333-333333333333',
      sandboxId: 'sbx-3',
      displayName: 'alice-sbx-3',
      imageId: 'afecbb85-e2fc-46f0-9684-b46b1faf00bb',
      productId: 'V153',
      region: 'EU',
      sshSecretId: 580583,
      userData: '#cloud-config\n',
    });
    expect(authCalls).toBe(2);
    expect(calls[calls.length - 1]?.headers?.authorization).toBe(
      'Bearer token-2',
    );
  });

  it('hace polling de GET /v1/compute/instances/{id} hasta running y ejecuta DELETE al destruir', async () => {
    let pollCount = 0;
    const calls: HttpsRequestInput[] = [];

    const transport = async (
      input: HttpsRequestInput,
    ): Promise<HttpsResponse> => {
      calls.push(input);

      if (input.url === CONTABO_AUTH_URL) {
        return {
          statusCode: 200,
          headers: {},
          body: JSON.stringify({ access_token: 'tok', expires_in: 300 }),
        };
      }

      if (
        input.method === 'GET' &&
        input.url === `${CONTABO_API_BASE_URL}/v1/compute/instances/90123456`
      ) {
        pollCount += 1;
        const status = pollCount < 3 ? 'provisioning' : 'running';
        return {
          statusCode: 200,
          headers: {},
          body: JSON.stringify({
            data: [
              {
                instanceId: 90123456,
                displayName: 'alice-sbx-1',
                status,
                ipConfig: { v4: { ip: '203.0.113.42' } },
              },
            ],
          }),
        };
      }

      if (
        input.method === 'DELETE' &&
        input.url === `${CONTABO_API_BASE_URL}/v1/compute/instances/90123456`
      ) {
        return { statusCode: 204, headers: {}, body: '' };
      }

      return { statusCode: 404, headers: {}, body: '{}' };
    };

    const provider = new ContaboProvider({
      clientId: 'cid',
      clientSecret: 'csec',
      apiUser: 'u',
      apiPassword: 'p',
      sshSecretId: 580583,
      pollIntervalMs: 1,
      transport,
      sleep: async () => {},
    });

    const running = await provider.waitUntilRunning('90123456');
    expect(running).toEqual({ ip: '203.0.113.42' });
    expect(pollCount).toBe(3);

    await provider.destroy('90123456');
    const deleteCall = calls.find((c) => c.method === 'DELETE');
    expect(deleteCall?.url).toBe(
      `${CONTABO_API_BASE_URL}/v1/compute/instances/90123456`,
    );
    expect(deleteCall?.headers?.['x-request-id']).toMatch(UUID4_REGEX);
  });

  it('falla con PROVIDER_ERROR sin filtrar credenciales cuando OAuth2 rechaza', async () => {
    const provider = new ContaboProvider({
      clientId: 'cid',
      clientSecret: 'NEVER_LEAK_THIS_SECRET',
      apiUser: 'ops@example.com',
      apiPassword: 'NEVER_LEAK_THIS_PASSWORD',
      sshSecretId: 580583,
      transport: async () => ({
        statusCode: 401,
        headers: {},
        body: JSON.stringify({ error: 'invalid_grant' }),
      }),
    });

    let caught: unknown;
    try {
      await provider.getAccessToken();
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ProviderError);
    const err = caught as ProviderError;
    expect(err.code).toBe('PROVIDER_ERROR');
    expect(err.message).not.toContain('NEVER_LEAK_THIS_SECRET');
    expect(err.message).not.toContain('NEVER_LEAK_THIS_PASSWORD');
  });
});
