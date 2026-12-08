export interface CloudInitParams {
  jobId: string;
  managerPublicUrl: string;
  bootstrapToken: string;
  wsSecret: string;
  attachSecret: string;
  modelBaseUrl: string;
  modelKey: string;
}

/**
 * Renderiza el user-data `#cloud-config` para Contabo.
 *
 * Solo escribe el token de un solo uso y el archivo temporal de secretos del
 * job (0600, root:root), descarga el bundle desde el manager, ejecuta
 * bootstrap.sh y elimina inmediatamente token y secretos con trap EXIT.
 */
export function renderCloudInit(params: CloudInitParams): string {
  const baseUrl = params.managerPublicUrl.replace(/\/+$/, '');
  const bundleUrl = `${baseUrl}/bootstrap/${encodeURIComponent(params.jobId)}.tar.gz`;

  const secretsEnvLines = [
    `WS_JWT_SECRET=${shellSingleQuote(params.wsSecret)}`,
    `ATTACH_JWT_SECRET=${shellSingleQuote(params.attachSecret)}`,
    `OPENAI_BASE_URL=${shellSingleQuote(params.modelBaseUrl)}`,
    `OPENAI_API_KEY=${shellSingleQuote(params.modelKey)}`,
  ];

  const indentedSecretsEnv = secretsEnvLines
    .map((line) => `      ${line}`)
    .join('\n');

  return `#cloud-config
write_files:
  - path: /run/alice-bootstrap/token
    permissions: '0600'
    owner: root:root
    content: |
      ${params.bootstrapToken}
  - path: /run/alice-bootstrap/secrets.env
    permissions: '0600'
    owner: root:root
    content: |
${indentedSecretsEnv}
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
        "${bundleUrl}" \\
        -o /run/alice-bootstrap/bundle.tar.gz
      unset TOKEN
      mkdir -p /run/alice-bootstrap/work
      tar -xzf /run/alice-bootstrap/bundle.tar.gz -C /run/alice-bootstrap/work
      bash /run/alice-bootstrap/work/bootstrap.sh
`;
}

/**
 * Sustituye los secretos de un cloud-init renderizado por placeholders seguros
 * para snapshots de tests, revisores humanos o salidas de dry-run.
 */
export function redactCloudInit(
  cloudInit: string,
  secrets: {
    bootstrapToken?: string;
    wsSecret?: string;
    attachSecret?: string;
    modelKey?: string;
  },
): string {
  let output = cloudInit;
  const pairs: Array<[string | undefined, string]> = [
    [secrets.bootstrapToken, '<BOOTSTRAP_TOKEN>'],
    [secrets.wsSecret, '<WS_SECRET>'],
    [secrets.attachSecret, '<ATTACH_SECRET>'],
    [secrets.modelKey, '<MODEL_KEY>'],
  ];

  for (const [value, placeholder] of pairs) {
    if (value && value.length > 0) {
      output = output.split(value).join(placeholder);
    }
  }

  return output;
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
