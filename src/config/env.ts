import path from 'node:path';
import { z } from 'zod';

export const LOG_LEVELS = [
  'fatal',
  'error',
  'warn',
  'info',
  'debug',
  'trace',
  'silent',
] as const;

export const NODE_ENVS = ['development', 'test', 'production'] as const;
export const PROVIDERS = ['fake', 'contabo'] as const;

export const DEFAULT_PRODUCT_ID = 'V153';
export const DEFAULT_REGION = 'EU';
export const DEFAULT_IMAGE_ID = 'afecbb85-e2fc-46f0-9684-b46b1faf00bb';
export const DEFAULT_PROVISION_TIMEOUT_MS = 15 * 60 * 1000;
export const DEFAULT_PROVISION_PORT = 4500;

/**
 * Version exacta de `@letta-ai/letta-code` que se instala en cada nodo.
 *
 * Debe coincidir con la que corre en los nodos ya operativos (`.61` usa
 * 0.34.93): los flags de `--ws-auth` del arranque dependen de ella.
 */
export const DEFAULT_LETTA_CODE_VERSION = '0.34.93';
export const LETTA_CODE_VERSION_PATTERN =
  /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.]+)*$/;

/**
 * Valor de `LITELLM_BASE_URL` que solo resuelve dentro del compose de cardinal.
 * Sirve unicamente para `PROVIDER=fake`: en un VPS no existe el servicio
 * `litellm` y el agente arrancaria sin modelo.
 */
export const DEFAULT_FAKE_LITELLM_BASE_URL = 'http://litellm:4000/v1';

/**
 * Hosts que solo resuelven en la red local / compose del proyecto.
 *
 * `MANAGER_PUBLIC_URL` y `LITELLM_BASE_URL` viajan dentro del user-data de la
 * instancia, asi que con `PROVIDER=contabo` tienen que ser alcanzables desde
 * internet: ninguno de estos sirve.
 */
export const INTERNAL_HOSTNAMES: ReadonlySet<string> = new Set([
  'localhost',
  '127.0.0.1',
  '0.0.0.0',
  '::1',
  '::',
  'litellm',
  'backend',
  'gateway',
  'redis',
]);

export interface UnreachableUrlProblem {
  reason: string;
}

/**
 * Comprueba que una URL configurada sea alcanzable desde internet y no una
 * direccion loopback o un nombre de servicio del compose.
 *
 * Devuelve `null` si la URL sirve, o el motivo por el que se rechaza.
 *
 * Decision: los rangos privados (10/8, 172.16/12, 192.168/16) NO se rechazan
 * porque un manager puede ser alcanzable desde el VPS por VPN/interconexion.
 */
export function findUnreachableUrlProblem(
  value: string,
): UnreachableUrlProblem | null {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return { reason: 'no es una URL valida' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      reason: `el esquema '${parsed.protocol}' no es http(s)`,
    };
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');

  if (INTERNAL_HOSTNAMES.has(host) || host.endsWith('.localhost')) {
    return {
      reason: `'${host}' es loopback o un servicio interno del compose`,
    };
  }

  if (host.startsWith('127.')) {
    return { reason: `'${host}' esta en el rango loopback 127.0.0.0/8` };
  }

  if (host.includes(':')) {
    return {
      reason: `'${host}' es una IPv6 literal; usa un nombre DNS publico`,
    };
  }

  if (!host.includes('.')) {
    return {
      reason: `'${host}' no tiene dominio: es un nombre interno que no resuelve fuera del compose`,
    };
  }

  return null;
}

const PUBLIC_INSTANCE_URLS = [
  'MANAGER_PUBLIC_URL',
  'LITELLM_BASE_URL',
] as const;

const PUBLIC_INSTANCE_URL_EXAMPLES: Record<
  (typeof PUBLIC_INSTANCE_URLS)[number],
  string
> = {
  MANAGER_PUBLIC_URL: 'https://manager.example.com',
  LITELLM_BASE_URL: 'https://litellm.example.com/v1',
};

const PUBLIC_INSTANCE_URL_EXPLANATION =
  'ese valor se escribe dentro del user-data de la instancia y el nodo tiene que ser capaz de alcanzarlo desde internet';

const emptyToUndefined = (value: unknown): unknown => {
  if (typeof value === 'string' && value.trim() === '') return undefined;
  return value;
};

const optionalString = z.preprocess(
  emptyToUndefined,
  z.string().min(1).optional(),
);

const optionalPositiveInt = z.preprocess(
  emptyToUndefined,
  z.coerce.number().int().positive().optional(),
);

const envSchema = z.object({
  MANAGER_PORT: z.coerce.number().int().min(0).max(65535).default(8090),
  MANAGER_PUBLIC_URL: z.preprocess(
    emptyToUndefined,
    z.string().url('MANAGER_PUBLIC_URL debe ser una URL valida').optional(),
  ),
  INTERNAL_TOKEN: z
    .string()
    .min(32, 'INTERNAL_TOKEN debe tener al menos 32 caracteres'),
  BACKEND_URL: z.string().url().default('http://backend:3000'),
  PROVIDER: z.enum(PROVIDERS).default('fake'),
  PRODUCT_ID: z.string().min(1).default(DEFAULT_PRODUCT_ID),
  REGION: z.string().min(1).default(DEFAULT_REGION),
  IMAGE_ID: z.string().min(1).default(DEFAULT_IMAGE_ID),
  SSH_SECRET_ID: optionalPositiveInt,
  CONTABO_CLIENT_ID: optionalString,
  CONTABO_CLIENT_SECRET: optionalString,
  CONTABO_API_USER: optionalString,
  CONTABO_API_PASSWORD: optionalString,
  PROVISION_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(DEFAULT_PROVISION_TIMEOUT_MS),
  PROVISION_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(3),
  PROVISION_PORT: z.coerce
    .number()
    .int()
    .min(1)
    .max(65535)
    .default(DEFAULT_PROVISION_PORT),
  FAKE_NODE_PORT: z.coerce
    .number()
    .int()
    .min(1)
    .max(65535)
    .default(DEFAULT_PROVISION_PORT),
  // Sin default en el esquema: el fallback al servicio `litellm` del compose
  // solo es valido para PROVIDER=fake y se aplica mas abajo.
  LITELLM_BASE_URL: z.preprocess(
    emptyToUndefined,
    z.string().url('LITELLM_BASE_URL debe ser una URL valida').optional(),
  ),
  LITELLM_API_KEY: optionalString,
  LETTA_CODE_VERSION: z
    .string()
    .regex(
      LETTA_CODE_VERSION_PATTERN,
      'LETTA_CODE_VERSION debe ser una version exacta (p. ej. 0.34.93)',
    )
    .default(DEFAULT_LETTA_CODE_VERSION),
  ALICE_AGENT_NODE_DIR: optionalString,
  ALICE_AGENT_ATTACH_DIR: optionalString,
  LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
  NODE_ENV: z.enum(NODE_ENVS).default('development'),
});

export interface Env extends Omit<
  z.infer<typeof envSchema>,
  | 'MANAGER_PUBLIC_URL'
  | 'LITELLM_BASE_URL'
  | 'ALICE_AGENT_NODE_DIR'
  | 'ALICE_AGENT_ATTACH_DIR'
> {
  MANAGER_PUBLIC_URL: string;
  LITELLM_BASE_URL: string;
  ALICE_AGENT_NODE_DIR: string;
  ALICE_AGENT_ATTACH_DIR: string;
}

export class EnvValidationError extends Error {
  readonly issues: string[];

  constructor(message: string, issues: string[] = []) {
    super(message);
    this.name = 'EnvValidationError';
    this.issues = issues;
  }
}

const REQUIRED_CONTABO_VARS = [
  'CONTABO_CLIENT_ID',
  'CONTABO_CLIENT_SECRET',
  'CONTABO_API_USER',
  'CONTABO_API_PASSWORD',
] as const;

export function parseEnv(raw: NodeJS.ProcessEnv = process.env): Env {
  const parsed = envSchema.safeParse(raw);

  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => {
      const key = issue.path.length > 0 ? issue.path.join('.') : '(root)';
      return `${key}: ${issue.message}`;
    });
    throw new EnvValidationError(
      `Configuracion invalida:\n${issues.join('\n')}`,
      issues,
    );
  }

  const data = parsed.data;

  if (data.PROVIDER === 'contabo') {
    const missing: string[] = [];
    for (const key of REQUIRED_CONTABO_VARS) {
      if (!data[key]) {
        missing.push(
          `${key}: obligatoria cuando PROVIDER=contabo`,
        );
      }
    }
    if (data.SSH_SECRET_ID === undefined) {
      missing.push(
        'SSH_SECRET_ID: obligatoria cuando PROVIDER=contabo (id de la llave SSH en Contabo)',
      );
    }
    // Las URLs viajan dentro del user-data: un loopback o un nombre del
    // compose deja el nodo a medias (sin bundle o sin modelo), asi que se
    // exigen publicas y se rechaza el valor, no solo el default.
    for (const variable of PUBLIC_INSTANCE_URLS) {
      const value = data[variable];
      if (!value) {
        missing.push(
          `${variable}: obligatoria cuando PROVIDER=contabo (${PUBLIC_INSTANCE_URL_EXPLANATION}; p. ej. ${PUBLIC_INSTANCE_URL_EXAMPLES[variable]})`,
        );
        continue;
      }
      const problem = findUnreachableUrlProblem(value);
      if (problem) {
        missing.push(
          `${variable}: "${value}" no sirve cuando PROVIDER=contabo (${problem.reason}): ${PUBLIC_INSTANCE_URL_EXPLANATION}`,
        );
      }
    }
    if (missing.length > 0) {
      throw new EnvValidationError(
        `Configuracion incompleta para PROVIDER=contabo:\n${missing.join('\n')}`,
        missing,
      );
    }
  }

  const managerPublicUrl =
    data.MANAGER_PUBLIC_URL ?? `http://127.0.0.1:${data.MANAGER_PORT || 8090}`;
  const litellmBaseUrl =
    data.LITELLM_BASE_URL ?? DEFAULT_FAKE_LITELLM_BASE_URL;
  const nodeDir = path.resolve(
    data.ALICE_AGENT_NODE_DIR ?? path.join(process.cwd(), '..', 'alice-agent-node'),
  );
  const attachDir = path.resolve(
    data.ALICE_AGENT_ATTACH_DIR ?? path.join(process.cwd(), '..', 'alice-agent-attach'),
  );

  return {
    ...data,
    MANAGER_PUBLIC_URL: managerPublicUrl.replace(/\/+$/, ''),
    LITELLM_BASE_URL: litellmBaseUrl,
    ALICE_AGENT_NODE_DIR: nodeDir,
    ALICE_AGENT_ATTACH_DIR: attachDir,
  };
}
