import pino, {
  type DestinationStream,
  type Logger,
  type LoggerOptions,
} from 'pino';
import type { Env } from '../config/env';

export const REDACT_PATHS: string[] = [
  'req.headers["x-internal-token"]',
  'req.headers.authorization',
  'req.headers["x-bootstrap-token"]',
  'req.headers["ws_token_sha256"]',
  'x-internal-token',
  'authorization',
  'x-bootstrap-token',
  'ws_token_sha256',
  'internalToken',
  '*.internalToken',
  'INTERNAL_TOKEN',
  '*.INTERNAL_TOKEN',
  'wsSecret',
  '*.wsSecret',
  'attachSecret',
  '*.attachSecret',
  'secrets',
  '*.secrets',
  'secrets.ws',
  'secrets.attach',
  '*.secrets.ws',
  '*.secrets.attach',
  'modelKey',
  '*.modelKey',
  'apiKey',
  '*.apiKey',
  'litellmApiKey',
  '*.litellmApiKey',
  'LITELLM_API_KEY',
  '*.LITELLM_API_KEY',
  'OPENAI_API_KEY',
  '*.OPENAI_API_KEY',
  'bootstrapToken',
  '*.bootstrapToken',
  'token',
  '*.token',
  'accessToken',
  '*.accessToken',
  'access_token',
  '*.access_token',
  'clientSecret',
  '*.clientSecret',
  'client_secret',
  '*.client_secret',
  'password',
  '*.password',
  'CONTABO_CLIENT_SECRET',
  '*.CONTABO_CLIENT_SECRET',
  'CONTABO_API_PASSWORD',
  '*.CONTABO_API_PASSWORD',
  'userData',
  '*.userData',
];

/**
 * Logs en JSON. Nunca debe aparecer el token interno, los secretos HS256,
 * las claves de modelo ni las credenciales de Contabo en ningun log.
 */
export function createLogger(
  env: Pick<Env, 'LOG_LEVEL' | 'NODE_ENV'>,
  destination?: DestinationStream,
): Logger {
  const options: LoggerOptions = {
    level: env.LOG_LEVEL,
    base: { service: 'cardinal-manager' },
    redact: {
      paths: REDACT_PATHS,
      censor: '[REDACTED]',
    },
  };

  return destination ? pino(options, destination) : pino(options);
}
