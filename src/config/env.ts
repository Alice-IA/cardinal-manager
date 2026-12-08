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
  LITELLM_BASE_URL: z
    .string()
    .url('LITELLM_BASE_URL debe ser una URL valida')
    .default('http://litellm:4000/v1'),
  LITELLM_API_KEY: optionalString,
  ALICE_AGENT_NODE_DIR: optionalString,
  ALICE_AGENT_ATTACH_DIR: optionalString,
  LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
  NODE_ENV: z.enum(NODE_ENVS).default('development'),
});

export interface Env extends Omit<
  z.infer<typeof envSchema>,
  'MANAGER_PUBLIC_URL' | 'ALICE_AGENT_NODE_DIR' | 'ALICE_AGENT_ATTACH_DIR'
> {
  MANAGER_PUBLIC_URL: string;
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
    if (missing.length > 0) {
      throw new EnvValidationError(
        `Configuracion incompleta para PROVIDER=contabo:\n${missing.join('\n')}`,
        missing,
      );
    }
  }

  const managerPublicUrl =
    data.MANAGER_PUBLIC_URL ?? `http://127.0.0.1:${data.MANAGER_PORT || 8090}`;
  const nodeDir = path.resolve(
    data.ALICE_AGENT_NODE_DIR ?? path.join(process.cwd(), '..', 'alice-agent-node'),
  );
  const attachDir = path.resolve(
    data.ALICE_AGENT_ATTACH_DIR ?? path.join(process.cwd(), '..', 'alice-agent-attach'),
  );

  return {
    ...data,
    MANAGER_PUBLIC_URL: managerPublicUrl.replace(/\/+$/, ''),
    ALICE_AGENT_NODE_DIR: nodeDir,
    ALICE_AGENT_ATTACH_DIR: attachDir,
  };
}
