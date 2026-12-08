import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { buildBootstrapBundle } from './bootstrap/bundle';
import { redactCloudInit, renderCloudInit } from './bootstrap/cloud-init';
import { parseTarGz } from './bootstrap/tar';
import { BootstrapTokenStore } from './bootstrap/tokens';
import {
  DEFAULT_FAKE_LITELLM_BASE_URL,
  DEFAULT_IMAGE_ID,
  DEFAULT_LETTA_CODE_VERSION,
  DEFAULT_PRODUCT_ID,
  DEFAULT_PROVISION_PORT,
  DEFAULT_REGION,
  findUnreachableUrlProblem,
} from './config/env';
import { buildDisplayName } from './jobs/runner';
import { JobStore } from './jobs/store';

interface DryRunArgs {
  jobId: string;
  sandboxId: string;
  userId: string;
  outBaseDir: string;
  productId: string;
  region: string;
  imageId: string;
  sshSecretId?: number;
  managerPublicUrl: string;
  modelBaseUrl: string;
  modelKey: string;
  lettaCodeVersion: string;
  nodeDir: string;
  attachDir: string;
}

export interface DryRunResult {
  jobId: string;
  outDir: string;
  cloudInitPath: string;
  cloudInitRedactedPath: string;
  bundlePath: string;
  specPath: string;
  bundleEntries: string[];
  /** `sshKeys` que se enviarian a la API de Contabo. */
  sshKeys: number[];
  /** Problemas detectados que harian fallar el aprovisionamiento real. */
  warnings: string[];
}

function parseCliArgs(argv: readonly string[]): DryRunArgs {
  const map = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (!arg.startsWith('--')) continue;
    const eqIndex = arg.indexOf('=');
    if (eqIndex !== -1) {
      map.set(arg.slice(2, eqIndex), arg.slice(eqIndex + 1));
    } else {
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        map.set(arg.slice(2), next);
        i += 1;
      }
    }
  }

  const rawJobId = map.get('job') ?? randomUUID();
  const jobIdParsed = z.string().uuid().safeParse(rawJobId);
  if (!jobIdParsed.success) {
    throw new Error(`--job debe ser un UUID valido (recibido: "${rawJobId}")`);
  }

  const jobId = jobIdParsed.data;
  const sandboxId = map.get('sandbox') ?? `sbx-${jobId.slice(0, 8)}`;
  const userId = map.get('user') ?? '00000000-0000-4000-8000-000000000001';
  const outBaseDir = map.get('out') ?? '/tmp/alice-provision';

  const rawSshId = map.get('ssh-secret-id') ?? process.env.SSH_SECRET_ID;
  const sshSecretId =
    rawSshId && /^\d+$/.test(rawSshId) ? Number.parseInt(rawSshId, 10) : undefined;

  return {
    jobId,
    sandboxId,
    userId,
    outBaseDir,
    productId: map.get('product') ?? process.env.PRODUCT_ID ?? DEFAULT_PRODUCT_ID,
    region: map.get('region') ?? process.env.REGION ?? DEFAULT_REGION,
    imageId: map.get('image') ?? process.env.IMAGE_ID ?? DEFAULT_IMAGE_ID,
    // Igual que el proveedor: SSH_SECRET_ID sale del entorno, salvo que se
    // pase --ssh-secret-id explicito.
    sshSecretId,
    managerPublicUrl:
      map.get('manager-url') ??
      process.env.MANAGER_PUBLIC_URL ??
      `http://127.0.0.1:${process.env.MANAGER_PORT ?? '8090'}`,
    modelBaseUrl:
      map.get('model-base-url') ??
      process.env.LITELLM_BASE_URL ??
      DEFAULT_FAKE_LITELLM_BASE_URL,
    modelKey:
      map.get('model-key') ??
      process.env.LITELLM_API_KEY ??
      'sk-dry-run-placeholder-key',
    lettaCodeVersion:
      map.get('letta-code-version') ??
      process.env.LETTA_CODE_VERSION ??
      DEFAULT_LETTA_CODE_VERSION,
    nodeDir: path.resolve(
      process.env.ALICE_AGENT_NODE_DIR ??
        path.join(process.cwd(), '..', 'alice-agent-node'),
    ),
    attachDir: path.resolve(
      process.env.ALICE_AGENT_ATTACH_DIR ??
        path.join(process.cwd(), '..', 'alice-agent-attach'),
    ),
  };
}

export function runDryRun(argv: readonly string[] = process.argv.slice(2)): DryRunResult {
  const args = parseCliArgs(argv);
  const store = new JobStore();
  const signingKey =
    process.env.INTERNAL_TOKEN && process.env.INTERNAL_TOKEN.length >= 32
      ? process.env.INTERNAL_TOKEN
      : randomBytes(32).toString('hex');
  const tokenStore = new BootstrapTokenStore({ signingKey });

  const tokenSha256 = createHash('sha256')
    .update(`dry-run:${args.jobId}`)
    .digest('hex');

  const job = store.create({
    jobId: args.jobId,
    sandboxId: args.sandboxId,
    userId: args.userId,
    tokenSha256,
  });

  if (!job) {
    throw new Error(`No se pudo crear el job ${args.jobId}`);
  }

  const wsSecret = randomBytes(32).toString('hex');
  const attachSecret = randomBytes(32).toString('hex');

  const sshKeys = args.sshSecretId !== undefined ? [args.sshSecretId] : [];
  const warnings = collectWarnings(args, sshKeys);

  const bundle = buildBootstrapBundle(
    {
      nodeDir: args.nodeDir,
      attachDir: args.attachDir,
    },
    {
      port: DEFAULT_PROVISION_PORT,
      lettaCodeVersion: args.lettaCodeVersion,
    },
  );

  const issued = tokenStore.issue(job.jobId, bundle);

  const cloudInit = renderCloudInit({
    jobId: job.jobId,
    managerPublicUrl: args.managerPublicUrl,
    bootstrapToken: issued.token,
    wsSecret,
    attachSecret,
    modelBaseUrl: args.modelBaseUrl,
    modelKey: args.modelKey,
  });

  const cloudInitRedacted = redactCloudInit(cloudInit, {
    bootstrapToken: issued.token,
    wsSecret,
    attachSecret,
    modelKey: args.modelKey,
  });

  const displayName = buildDisplayName(args.sandboxId);
  const bundleEntries = parseTarGz(bundle).map((entry) => entry.name);

  const outDir = path.join(args.outBaseDir, job.jobId);
  fs.mkdirSync(outDir, { recursive: true });

  const cloudInitPath = path.join(outDir, 'cloud-init.yaml');
  const cloudInitRedactedPath = path.join(outDir, 'cloud-init.redacted.yaml');
  const bundlePath = path.join(outDir, 'bundle.tar.gz');
  const specPath = path.join(outDir, 'spec.json');

  fs.writeFileSync(cloudInitPath, cloudInit, { encoding: 'utf8', mode: 0o600 });
  fs.writeFileSync(cloudInitRedactedPath, cloudInitRedacted, 'utf8');
  fs.writeFileSync(bundlePath, bundle);
  fs.writeFileSync(
    specPath,
    JSON.stringify(
      {
        dryRun: true,
        jobId: job.jobId,
        sandboxId: job.sandboxId,
        displayName,
        contaboRequestPreview: {
          imageId: args.imageId,
          productId: args.productId,
          region: args.region,
          sshKeys,
          displayName,
          defaultUser: 'root',
          period: 1,
          userDataBytes: Buffer.byteLength(cloudInit, 'utf8'),
        },
        lettaCodeVersion: args.lettaCodeVersion,
        warnings,
        fingerprintsSha256: {
          wsSecret: fingerprint(wsSecret),
          attachSecret: fingerprint(attachSecret),
          bootstrapToken: fingerprint(issued.token),
          modelKey: fingerprint(args.modelKey),
        },
        bootstrapTokenExpiresAt: new Date(issued.expiresAt).toISOString(),
        bundleBytes: bundle.length,
        bundleEntries,
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );

  return {
    jobId: job.jobId,
    outDir,
    cloudInitPath,
    cloudInitRedactedPath,
    bundlePath,
    specPath,
    bundleEntries,
    sshKeys,
    warnings,
  };
}

/**
 * Detecta los valores que harian fallar el aprovisionamiento real para que el
 * dry-run no ensene un `spec.json` enganoso.
 */
function collectWarnings(args: DryRunArgs, sshKeys: readonly number[]): string[] {
  const warnings: string[] = [];

  if (sshKeys.length === 0) {
    warnings.push(
      'SSH_SECRET_ID no definido (ni --ssh-secret-id ni el entorno): spec.json sale con "sshKeys": [] y Contabo rechazaria la instancia.',
    );
  }

  const urls = [
    [
      'MANAGER_PUBLIC_URL',
      args.managerPublicUrl,
      'el nodo no podria descargar el bundle',
    ],
    [
      'LITELLM_BASE_URL',
      args.modelBaseUrl,
      'el agente arrancaria sin modelo y fallaria en cada turno',
    ],
  ] as const;

  for (const [variable, value, consequence] of urls) {
    const problem = findUnreachableUrlProblem(value);
    if (problem) {
      warnings.push(
        `${variable}="${value}" no es alcanzable desde el VPS (${problem.reason}): escrito en el user-data, ${consequence}.`,
      );
    }
  }

  return warnings;
}

function fingerprint(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 16);
}

if (require.main === module) {
  try {
    const result = runDryRun(process.argv.slice(2));
    console.log('Dry-run completado (NO se llamo a Contabo):');
    console.log(`  jobId              : ${result.jobId}`);
    console.log(`  directorio         : ${result.outDir}`);
    console.log(`  cloud-init         : ${result.cloudInitPath}`);
    console.log(`  cloud-init (safe)  : ${result.cloudInitRedactedPath}`);
    console.log(`  bundle (.tar.gz)   : ${result.bundlePath}`);
    console.log(`  spec (sin secretos): ${result.specPath}`);
    console.log(`  archivos en bundle : ${result.bundleEntries.length}`);
    console.log(
      `  sshKeys (Contabo)  : ${
        result.sshKeys.length > 0 ? result.sshKeys.join(', ') : '(vacio)'
      }`,
    );
    for (const warning of result.warnings) {
      console.warn(`  AVISO: ${warning}`);
    }
    // Los artefactos se escriben igual, para poder inspeccionarlos, pero si el
    // spec no serviria para un VPS real el comando falla: un dry-run que
    // termina en verde con un spec invalido ensena algo que no es, y el
    // proposito de esta herramienta es revisar antes de gastar dinero.
    const forced = process.argv.slice(2).includes('--force');
    if (result.warnings.length > 0 && !forced) {
      console.error(
        `\nDry-run INVALIDO: ${result.warnings.length} aviso(s). Los artefactos quedaron en ${result.outDir} para inspeccionarlos, pero este spec fallaria al crear la instancia. Corrige los avisos, o repite con --force si solo querias el render.`,
      );
      process.exit(2);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
