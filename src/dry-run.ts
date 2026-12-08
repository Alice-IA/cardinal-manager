import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { buildBootstrapBundle } from './bootstrap/bundle';
import { redactCloudInit, renderCloudInit } from './bootstrap/cloud-init';
import { parseTarGz } from './bootstrap/tar';
import { BootstrapTokenStore } from './bootstrap/tokens';
import {
  DEFAULT_IMAGE_ID,
  DEFAULT_PRODUCT_ID,
  DEFAULT_PROVISION_PORT,
  DEFAULT_REGION,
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
    sshSecretId,
    managerPublicUrl:
      map.get('manager-url') ??
      process.env.MANAGER_PUBLIC_URL ??
      `http://127.0.0.1:${process.env.MANAGER_PORT ?? '8090'}`,
    modelBaseUrl:
      map.get('model-base-url') ??
      process.env.LITELLM_BASE_URL ??
      'http://litellm:4000/v1',
    modelKey:
      map.get('model-key') ??
      process.env.LITELLM_API_KEY ??
      'sk-dry-run-placeholder-key',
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

  const bundle = buildBootstrapBundle(
    {
      nodeDir: args.nodeDir,
      attachDir: args.attachDir,
    },
    { port: DEFAULT_PROVISION_PORT },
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
          sshKeys: args.sshSecretId !== undefined ? [args.sshSecretId] : [],
          displayName,
          defaultUser: 'root',
          period: 1,
          userDataBytes: Buffer.byteLength(cloudInit, 'utf8'),
        },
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
  };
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
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
