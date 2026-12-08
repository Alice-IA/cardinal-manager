import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { InternalAuth } from '../auth/internal-token';
import type { Runner } from '../jobs/runner';
import { toPublicJob, type JobStore } from '../jobs/store';
import type { SandboxProvider } from '../providers/provider';
import type { ManagerProvisionRequest, OrphanContainer } from '../types';

export interface ProvisionRouteDeps {
  store: JobStore;
  runner: Runner;
  provider: SandboxProvider;
  logger: Logger;
  auth: InternalAuth;
}

const provisionBodySchema = z.object({
  jobId: z.string().uuid(),
  sandboxId: z.string().min(1),
  userId: z.string().uuid(),
  tokenSha256: z
    .string()
    .transform((value) => value.toLowerCase())
    .pipe(z.string().regex(/^[0-9a-f]{64}$/)),
  wsSecret: z.string().min(32).optional(),
  attachSecret: z.string().min(32).optional(),
  modelKey: z.string().min(1).optional(),
  modelBaseUrl: z.string().url().optional(),
  imageId: z.string().min(1).optional(),
  productId: z.string().min(1).optional(),
  region: z.string().min(1).optional(),
  // Compatibilidad con el nombre anterior en caso de clientes legados.
  apiKey: z.string().min(1).optional(),
});

export function registerProvisionRoutes(
  app: FastifyInstance,
  deps: ProvisionRouteDeps,
): void {
  app.post(
    '/provision',
    { preHandler: deps.auth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const parsed = provisionBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: { code: 'VALIDATION_ERROR' } });
      }

      const data = parsed.data;
      const job = deps.store.create({
        jobId: data.jobId,
        sandboxId: data.sandboxId,
        userId: data.userId,
        tokenSha256: data.tokenSha256,
      });

      // Idempotencia: un reintento con el mismo jobId devuelve 202 sin crear nada.
      if (!job) {
        deps.logger.info({ jobId: data.jobId }, 'provision_idempotent_hit');
        return reply.code(202).send({ jobId: data.jobId });
      }

      const provisionRequest: ManagerProvisionRequest = {
        jobId: data.jobId,
        sandboxId: data.sandboxId,
        userId: data.userId,
        tokenSha256: data.tokenSha256,
        wsSecret: data.wsSecret,
        attachSecret: data.attachSecret,
        modelKey: data.modelKey ?? data.apiKey,
        modelBaseUrl: data.modelBaseUrl,
        imageId: data.imageId,
        productId: data.productId,
        region: data.region,
      };

      reply.code(202).send({ jobId: job.jobId });

      const start = (): void => {
        void deps.runner.run(job, provisionRequest).catch((error: unknown) => {
          deps.logger.error(
            {
              jobId: job.jobId,
              err: error instanceof Error ? error.message : String(error),
            },
            'RUNNER_FAILED',
          );
        });
      };

      setImmediate(start);

      return reply;
    },
  );

  app.get(
    '/provision/orphans',
    { preHandler: deps.auth },
    async (_request: FastifyRequest, reply: FastifyReply) => {
      let instances: OrphanContainer[] = [];
      if (deps.provider.listInstances) {
        try {
          instances = await deps.provider.listInstances();
        } catch (error) {
          deps.logger.error(
            {
              provider: deps.provider.name,
              err: error instanceof Error ? error.message : String(error),
            },
            'provider_list_failed',
          );
          return reply
            .code(503)
            .send({ error: { code: 'PROVIDER_UNAVAILABLE' } });
        }
      }

      const activeInstanceIds = new Set(
        deps.store
          .all()
          .map((item) => item.result.containerId)
          .filter((id): id is string => typeof id === 'string' && id.length > 0),
      );

      const orphans = instances.filter((instance) => {
        const jobId = instance.labels['alice.jobId'];
        if (jobId && deps.store.get(jobId) !== null) return false;
        if (activeInstanceIds.has(instance.containerId)) return false;
        return true;
      });

      return reply.code(200).send({ containers: orphans });
    },
  );

  app.get(
    '/provision/:jobId',
    { preHandler: deps.auth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { jobId } = request.params as { jobId: string };
      const job = deps.store.get(jobId);
      if (!job) {
        return reply.code(404).send({ error: { code: 'JOB_NOT_FOUND' } });
      }
      return reply.code(200).send(toPublicJob(job));
    },
  );
}
