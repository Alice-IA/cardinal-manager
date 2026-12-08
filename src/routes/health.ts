import type { FastifyInstance } from 'fastify';
import type { SandboxProvider } from '../providers/provider';

export interface HealthRouteDeps {
  provider: SandboxProvider;
}

export function registerHealthRoutes(
  app: FastifyInstance,
  deps: HealthRouteDeps,
): void {
  app.get('/health', async (_request, reply) => {
    return reply.code(200).send({ ok: true });
  });

  app.get('/readyz', async (_request, reply) => {
    let ok = true;
    if (deps.provider.isReady) {
      try {
        ok = await deps.provider.isReady();
      } catch {
        ok = false;
      }
    }
    return reply.code(ok ? 200 : 503).send({ ok });
  });
}
