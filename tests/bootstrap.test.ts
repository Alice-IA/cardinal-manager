import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildBootstrapBundle,
  renderBootstrapScript,
} from '../src/bootstrap/bundle';
import { redactCloudInit, renderCloudInit } from '../src/bootstrap/cloud-init';
import { parseTarGz } from '../src/bootstrap/tar';
import {
  BootstrapTokenStore,
  DEFAULT_BOOTSTRAP_TOKEN_TTL_MS,
} from '../src/bootstrap/tokens';
import { runDryRun } from '../src/dry-run';
import {
  createTestApp,
  TEST_ATTACH_SECRET,
  TEST_JOB_ID,
  TEST_MODEL_KEY,
  TEST_TOKEN,
  TEST_WS_SECRET,
  type TestApp,
} from './helpers/app';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

describe('cloud-init y bundle de arranque', () => {
  it('8. render del cloud-init: snapshot con secretos sustituidos por placeholders', () => {
    const bootstrapToken = 'deadbeef'.repeat(8) + '.' + 'cafebabe'.repeat(8);
    const rendered = renderCloudInit({
      jobId: TEST_JOB_ID,
      managerPublicUrl: 'https://manager.alice.internal',
      bootstrapToken,
      wsSecret: TEST_WS_SECRET,
      attachSecret: TEST_ATTACH_SECRET,
      modelBaseUrl: 'https://litellm.alice.internal/v1',
      modelKey: TEST_MODEL_KEY,
    });

    const sanitized = redactCloudInit(rendered, {
      bootstrapToken,
      wsSecret: TEST_WS_SECRET,
      attachSecret: TEST_ATTACH_SECRET,
      modelKey: TEST_MODEL_KEY,
    });

    expect(sanitized).not.toContain(bootstrapToken);
    expect(sanitized).not.toContain(TEST_WS_SECRET);
    expect(sanitized).not.toContain(TEST_ATTACH_SECRET);
    expect(sanitized).not.toContain(TEST_MODEL_KEY);

    expect(sanitized).toMatchInlineSnapshot(`
      "#cloud-config
      write_files:
        - path: /run/alice-bootstrap/token
          permissions: '0600'
          owner: root:root
          content: |
            <BOOTSTRAP_TOKEN>
        - path: /run/alice-bootstrap/secrets.env
          permissions: '0600'
          owner: root:root
          content: |
            WS_JWT_SECRET='<WS_SECRET>'
            ATTACH_JWT_SECRET='<ATTACH_SECRET>'
            OPENAI_BASE_URL='https://litellm.alice.internal/v1'
            OPENAI_API_KEY='<MODEL_KEY>'
      runcmd:
        - - bash
          - -euo
          - pipefail
          - -c
          - |
            trap 'rm -rf /run/alice-bootstrap' EXIT
            umask 077
            TOKEN="$(tr -d '\\r\\n' < /run/alice-bootstrap/token)"
            rm -f /run/alice-bootstrap/token
            curl -fsSL --retry 3 --retry-delay 2 --max-time 60 \\
              -H "Authorization: Bearer \${TOKEN}" \\
              "https://manager.alice.internal/bootstrap/11111111-1111-4111-8111-111111111111.tar.gz" \\
              -o /run/alice-bootstrap/bundle.tar.gz
            unset TOKEN
            mkdir -p /run/alice-bootstrap/work
            tar -xzf /run/alice-bootstrap/bundle.tar.gz -C /run/alice-bootstrap/work
            bash /run/alice-bootstrap/work/bootstrap.sh
      "
    `);
  });

  it('9. bundle .tar.gz contiene bootstrap.sh y los archivos esperados, y el token caduca tras el primer uso', async () => {
    const nodeDir = path.resolve(process.cwd(), '..', 'alice-agent-node');
    const attachDir = path.resolve(process.cwd(), '..', 'alice-agent-attach');
    const bundle = buildBootstrapBundle({ nodeDir, attachDir });

    const entries = parseTarGz(bundle);
    const names = entries.map((entry) => entry.name);

    expect(names).toContain('bootstrap.sh');
    expect(names).toContain('alice-agent-node/install.sh');
    expect(names).toContain('alice-agent-node/etc/letta.env.example');
    expect(names).toContain('alice-agent-node/systemd/letta.service.tmpl');
    expect(names).toContain('alice-agent-node/systemd/letta-healthcheck.sh');
    expect(names).toContain('alice-agent-node/systemd/letta-healthcheck.service');
    expect(names).toContain('alice-agent-node/systemd/letta-healthcheck.timer');
    expect(names).toContain('alice-agent-attach/server.js');
    expect(names).toContain('alice-agent-attach/package.json');
    expect(names).toContain('alice-agent-attach/deploy/install-ubuntu.sh');
    expect(names).toContain(
      'alice-agent-attach/deploy/alice-agent-attach.service',
    );

    const bootstrapEntry = entries.find((e) => e.name === 'bootstrap.sh')!;
    expect(bootstrapEntry.mode).toBe(0o755);
    const bootstrapScript = bootstrapEntry.content.toString('utf8');
    expect(bootstrapScript).not.toContain('\r\n');
    expect(bootstrapScript).toContain('setup_22.x');
    expect(bootstrapScript).toContain('@letta-ai/letta-code');
    expect(bootstrapScript).toContain('/etc/alice-agent/ws-jwt-secret');
    expect(bootstrapScript).toContain('/etc/alice-agent-attach/jwt-secret');
    expect(bootstrapScript).toContain('chown root:root /etc/alice-agent/ws-jwt-secret');
    expect(bootstrapScript).toContain(
      'chown alice-attach:root /etc/alice-agent-attach/jwt-secret',
    );
    expect(bootstrapScript).toContain('/etc/alice-agent/letta.env');
    expect(bootstrapScript).toContain('--force-unit');
    expect(bootstrapScript).toContain('--allow-root-agent');
    expect(bootstrapScript).toContain('ATTACH_ROOT="/srv/alice-files"');
    expect(bootstrapScript).toContain('ATTACH_AUTH_MODE=jwt');
    expect(bootstrapScript).toContain('sha256sum');

    // Defecto 4: version de letta-code fijada y verificada al final.
    expect(bootstrapScript).toContain('LETTA_CODE_VERSION="0.34.93"');
    expect(bootstrapScript).toContain(
      'npm install -g "@letta-ai/letta-code@${LETTA_CODE_VERSION}"',
    );
    expect(bootstrapScript).toContain('letta --version');

    // Defecto 2: el user-data con secretos se sobrescribe, no se borra.
    expect(bootstrapScript).toContain('/var/lib/cloud/instance/user-data.txt');
    expect(bootstrapScript).toContain('CLOUD_USER_DATA_NOTICE');
    expect(bootstrapScript).not.toContain(
      'rm -f /var/lib/cloud/instance/user-data.txt',
    );

    // Probar endpoint HTTP GET /bootstrap/:jobId.tar.gz y caducidad tras primer uso.
    const ctx: TestApp = await createTestApp();
    cleanups.push(ctx.close);

    const { token } = ctx.bootstrapTokens.issue(TEST_JOB_ID, bundle);

    const unauth = await ctx.app.inject({
      method: 'GET',
      url: `/bootstrap/${TEST_JOB_ID}.tar.gz`,
    });
    expect(unauth.statusCode).toBe(401);

    const badToken = await ctx.app.inject({
      method: 'GET',
      url: `/bootstrap/${TEST_JOB_ID}.tar.gz`,
      headers: { authorization: 'Bearer wrong.token' },
    });
    expect(badToken.statusCode).toBe(401);

    const first = await ctx.app.inject({
      method: 'GET',
      url: `/bootstrap/${TEST_JOB_ID}.tar.gz`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(first.statusCode).toBe(200);
    expect(first.headers['content-type']).toBe('application/gzip');
    expect(parseTarGz(first.rawPayload).map((e) => e.name)).toEqual(names);

    // Segundo uso con el mismo token -> 401 (un solo uso).
    const replay = await ctx.app.inject({
      method: 'GET',
      url: `/bootstrap/${TEST_JOB_ID}.tar.gz`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(replay.statusCode).toBe(401);
  });

  it('el token de bootstrap expira a los 30 minutos aunque no se haya usado', () => {
    let now = 1_000_000;
    const store = new BootstrapTokenStore({
      signingKey: TEST_TOKEN,
      now: () => now,
    });

    const payload = Buffer.from('tar-gz-bytes');
    const { token } = store.issue(TEST_JOB_ID, payload);

    now += DEFAULT_BOOTSTRAP_TOKEN_TTL_MS + 1;
    expect(store.consume(TEST_JOB_ID, token)).toBeNull();
  });

  it('dry-run genera cloud-init, bundle y spec sin llamar a Contabo', () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'alice-dry-run-'));
    cleanups.push(() => fs.rmSync(tmpBase, { recursive: true, force: true }));

    const result = runDryRun([
      `--job=${TEST_JOB_ID}`,
      `--out=${tmpBase}`,
      '--ssh-secret-id=580583',
    ]);

    expect(fs.existsSync(result.cloudInitPath)).toBe(true);
    expect(fs.existsSync(result.cloudInitRedactedPath)).toBe(true);
    expect(fs.existsSync(result.bundlePath)).toBe(true);
    expect(fs.existsSync(result.specPath)).toBe(true);

    const bundleBytes = fs.readFileSync(result.bundlePath);
    const entryNames = parseTarGz(bundleBytes).map((e) => e.name);
    expect(entryNames).toContain('bootstrap.sh');
    expect(entryNames).toContain('alice-agent-node/install.sh');
    expect(entryNames).toContain('alice-agent-attach/server.js');

    // La version fijada viaja en el bundle que se enviaria de verdad.
    const bootstrapEntry = parseTarGz(bundleBytes).find(
      (entry) => entry.name === 'bootstrap.sh',
    );
    expect(bootstrapEntry?.content.toString('utf8')).toContain(
      'LETTA_CODE_VERSION="0.34.93"',
    );
  });

  it('bootstrap.sh fija la version de letta-code y aborta si no coincide', () => {
    const script = renderBootstrapScript({ lettaCodeVersion: '0.35.0' });

    expect(script).toContain('LETTA_CODE_VERSION="0.35.0"');
    expect(script).toContain(
      '@letta-ai/letta-code@${LETTA_CODE_VERSION}',
    );
    expect(script).toContain('[ "${INSTALLED_LETTA_VERSION}" != "${LETTA_CODE_VERSION}" ]');
    expect(script).toContain('exit 1');

    // El valor se interpola en el script: nunca debe poder inyectar shell.
    expect(() =>
      renderBootstrapScript({ lettaCodeVersion: '0.34.93; rm -rf /' }),
    ).toThrow(/LETTA_CODE_VERSION invalida/);
  });

  it('el dry-run toma SSH_SECRET_ID del entorno y lo refleja en spec.json', () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'alice-dry-run-ssh-'));
    cleanups.push(() => fs.rmSync(tmpBase, { recursive: true, force: true }));

    const previous = process.env.SSH_SECRET_ID;
    process.env.SSH_SECRET_ID = '580583';
    try {
      const result = runDryRun([
        `--job=${TEST_JOB_ID}`,
        `--out=${tmpBase}`,
        '--manager-url=https://manager.alice.example.com',
        '--model-base-url=https://litellm.alice.example.com/v1',
      ]);

      const spec = JSON.parse(fs.readFileSync(result.specPath, 'utf8')) as {
        contaboRequestPreview: { sshKeys: number[] };
        lettaCodeVersion: string;
        warnings: string[];
      };

      expect(spec.contaboRequestPreview.sshKeys).toEqual([580583]);
      expect(spec.lettaCodeVersion).toBe('0.34.93');
      expect(result.sshKeys).toEqual([580583]);
      expect(result.warnings).toEqual([]);
      expect(spec.warnings).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.SSH_SECRET_ID;
      else process.env.SSH_SECRET_ID = previous;
    }
  });

  it('el dry-run avisa visiblemente cuando falta SSH_SECRET_ID', () => {
    const tmpBase = fs.mkdtempSync(
      path.join(os.tmpdir(), 'alice-dry-run-nossh-'),
    );
    cleanups.push(() => fs.rmSync(tmpBase, { recursive: true, force: true }));

    const previous = process.env.SSH_SECRET_ID;
    delete process.env.SSH_SECRET_ID;
    try {
      const result = runDryRun([
        `--job=${TEST_JOB_ID}`,
        `--out=${tmpBase}`,
        '--manager-url=https://manager.alice.example.com',
        '--model-base-url=https://litellm.alice.example.com/v1',
      ]);

      const spec = JSON.parse(fs.readFileSync(result.specPath, 'utf8')) as {
        contaboRequestPreview: { sshKeys: number[] };
        warnings: string[];
      };

      expect(spec.contaboRequestPreview.sshKeys).toEqual([]);
      expect(result.warnings.join('\n')).toContain('SSH_SECRET_ID');
      expect(spec.warnings.join('\n')).toContain('SSH_SECRET_ID');
    } finally {
      if (previous !== undefined) process.env.SSH_SECRET_ID = previous;
    }
  });

  it('el dry-run avisa cuando las URLs del user-data no son publicas', () => {
    const tmpBase = fs.mkdtempSync(
      path.join(os.tmpdir(), 'alice-dry-run-urls-'),
    );
    cleanups.push(() => fs.rmSync(tmpBase, { recursive: true, force: true }));

    const result = runDryRun([
      `--job=${TEST_JOB_ID}`,
      `--out=${tmpBase}`,
      '--ssh-secret-id=580583',
      '--manager-url=http://127.0.0.1:8090',
      '--model-base-url=http://litellm:4000/v1',
    ]);

    const joined = result.warnings.join('\n');
    expect(joined).toContain('MANAGER_PUBLIC_URL');
    expect(joined).toContain('LITELLM_BASE_URL');
    // El spec no debe filtrar secretos aunque lleve las advertencias.
    const specRaw = fs.readFileSync(result.specPath, 'utf8');
    expect(specRaw).not.toContain(TEST_WS_SECRET);
    expect(specRaw).not.toContain(TEST_ATTACH_SECRET);
  });
});
