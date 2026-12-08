import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Logger } from 'pino';
import type { BootstrapTokenStore } from '../bootstrap/tokens';

export interface BootstrapRouteDeps {
  bootstrapTokens: BootstrapTokenStore;
  logger: Logger;
}

const ARCHIVE_SUFFIX = '.tar.gz';

export function registerBootstrapRoutes(
  app: FastifyInstance,
  deps: BootstrapRouteDeps,
): void {
  app.get(
    '/bootstrap/:archive',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { archive } = request.params as { archive: string };
      if (!archive.endsWith(ARCHIVE_SUFFIX)) {
        return reply.code(404).send({ error: { code: 'NOT_FOUND' } });
      }

      const jobId = archive.slice(0, -ARCHIVE_SUFFIX.length);
      if (!jobId) {
        return reply.code(404).send({ error: { code: 'NOT_FOUND' } });
      }

      const token = extractBootstrapToken(request);
      if (!token) {
        return reply
          .code(401)
          .send({ error: { code: 'BOOTSTRAP_UNAUTHORIZED' } });
      }

      const bundle = deps.bootstrapTokens.consume(jobId, token);
      if (!bundle) {
        return reply
          .code(401)
          .send({ error: { code: 'BOOTSTRAP_UNAUTHORIZED' } });
      }

      deps.logger.info(
        { jobId, bytes: bundle.length },
        'bootstrap_bundle_served',
      );

      return reply
        .code(200)
        .header('content-type', 'application/gzip')
        .header('content-disposition', `attachment; filename="${jobId}.tar.gz"`)
        .header('cache-control', 'no-store')
        .send(bundle);
    },
  );
}

function extractBootstrapToken(request: FastifyRequest): string | null {
  const authHeader = request.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice('Bearer '.length).trim();
    if (token.length > 0) return token;
  }

  const customHeader = request.headers['x-bootstrap-token'];
  if (typeof customHeader === 'string' && customHeader.trim().length > 0) {
    return customHeader.trim();
  }

  return null;
}
