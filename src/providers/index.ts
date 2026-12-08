import type { Env } from '../config/env';
import type { FetchLike } from '../types';
import { ContaboProvider } from './contabo-provider';
import { FakeProvider } from './fake-provider';
import type { SandboxProvider } from './provider';

export * from './provider';
export * from './fake-provider';
export * from './contabo-provider';

export function createProviderFromEnv(
  env: Env,
  options: { fetchImpl?: FetchLike } = {},
): SandboxProvider {
  if (env.PROVIDER === 'contabo') {
    if (
      !env.CONTABO_CLIENT_ID ||
      !env.CONTABO_CLIENT_SECRET ||
      !env.CONTABO_API_USER ||
      !env.CONTABO_API_PASSWORD ||
      env.SSH_SECRET_ID === undefined
    ) {
      throw new Error(
        'Faltan credenciales de Contabo o SSH_SECRET_ID para PROVIDER=contabo',
      );
    }

    return new ContaboProvider({
      clientId: env.CONTABO_CLIENT_ID,
      clientSecret: env.CONTABO_CLIENT_SECRET,
      apiUser: env.CONTABO_API_USER,
      apiPassword: env.CONTABO_API_PASSWORD,
      sshSecretId: env.SSH_SECRET_ID,
      fetchImpl: options.fetchImpl,
    });
  }

  return new FakeProvider({
    port: env.FAKE_NODE_PORT,
    fetchImpl: options.fetchImpl,
  });
}
