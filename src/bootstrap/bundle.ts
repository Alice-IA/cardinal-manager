import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_LETTA_CODE_VERSION,
  DEFAULT_PROVISION_PORT,
  LETTA_CODE_VERSION_PATTERN,
} from '../config/env';
import { createTarGz, type TarEntry } from './tar';

export interface BundleSources {
  nodeDir: string;
  attachDir: string;
}

export interface BundleOptions {
  port?: number;
  attachRoot?: string;
  /** Version exacta de `@letta-ai/letta-code` que se instala en el nodo. */
  lettaCodeVersion?: string;
}

const TEXT_EXTENSIONS = new Set([
  '.sh',
  '.service',
  '.timer',
  '.tmpl',
  '.example',
  '.env',
  '.json',
  '.js',
  '.conf',
]);

/**
 * Genera el script `bootstrap.sh` que se empaqueta en la raiz del bundle.
 *
 * Lee los secretos escritos por cloud-init en `/run/alice-bootstrap/secrets.env`
 * (nunca los imprime ni activa `set -x`), instala Node 22 + git + letta-code en
 * la version exacta `LETTA_CODE_VERSION`, configura ambos servicios con sus
 * permisos y duenos exactos, sobrescribe el user-data que contuvo los secretos,
 * verifica que la version instalada de letta es la esperada y muestra solo los
 * fingerprints SHA-256 truncados en el log de arranque.
 */
export function renderBootstrapScript(options: BundleOptions = {}): string {
  const port = options.port ?? DEFAULT_PROVISION_PORT;
  const attachRoot = options.attachRoot ?? '/srv/alice-files';
  const lettaCodeVersion =
    options.lettaCodeVersion ?? DEFAULT_LETTA_CODE_VERSION;

  if (!LETTA_CODE_VERSION_PATTERN.test(lettaCodeVersion)) {
    // El valor se interpola literalmente en bootstrap.sh: nunca debe poder
    // inyectar shell.
    throw new Error(
      `LETTA_CODE_VERSION invalida: "${lettaCodeVersion}" (se espera una version exacta, p. ej. ${DEFAULT_LETTA_CODE_VERSION})`,
    );
  }

  return `#!/usr/bin/env bash
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
SECRETS_ENV="\${ALICE_SECRETS_ENV:-/run/alice-bootstrap/secrets.env}"
PORT="${port}"
ATTACH_ROOT="${attachRoot}"
ATTACH_PORT="\${ATTACH_PORT:-8787}"
# Version fijada por el manager: los flags de --ws-auth dependen de ella.
LETTA_CODE_VERSION="${lettaCodeVersion}"

log() { printf '[alice-bootstrap] %s\\n' "$*"; }

if [[ "\${EUID}" -ne 0 ]]; then
  echo "ERROR: bootstrap.sh debe ejecutarse como root." >&2
  exit 1
fi

if [[ ! -f "\${SECRETS_ENV}" ]]; then
  echo "ERROR: no existe \${SECRETS_ENV}." >&2
  exit 1
fi

# Cargar secretos del job sin trazas (nunca usar set -x).
# shellcheck disable=SC1090
source "\${SECRETS_ENV}"

: "\${WS_JWT_SECRET:?WS_JWT_SECRET es obligatorio}"
: "\${ATTACH_JWT_SECRET:?ATTACH_JWT_SECRET es obligatorio}"
: "\${OPENAI_BASE_URL:?OPENAI_BASE_URL es obligatorio}"

# 1. Instalar Node 22 (NodeSource), git y @letta-ai/letta-code (version fijada)
log "Paso 1/6: instalando dependencias base, Node 22 y @letta-ai/letta-code@\${LETTA_CODE_VERSION}"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y --no-install-recommends curl ca-certificates gnupg git openssl

if ! command -v node >/dev/null 2>&1 || [[ "$(node -p 'Number(process.versions.node.split(".")[0])')" -lt 22 ]]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi

npm install -g "@letta-ai/letta-code@\${LETTA_CODE_VERSION}"

# Detectar IP publica del VPS para BIND_HOST de alice-agent-attach (nunca 0.0.0.0)
PUBLIC_IP="\${BIND_HOST:-}"
if [[ -z "\${PUBLIC_IP}" ]]; then
  PUBLIC_IP="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src") {print $(i+1); exit}}' || true)"
fi
if [[ -z "\${PUBLIC_IP}" ]]; then
  PUBLIC_IP="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
fi
if [[ -z "\${PUBLIC_IP}" ]]; then
  PUBLIC_IP="127.0.0.1"
fi
log "IP detectada para BIND_HOST: \${PUBLIC_IP}"

# 2. Escribir secretos JWT (0600, dueno root y alice-attach respectivamente)
log "Paso 2/6: escribiendo secretos JWT con permisos 0600"
if ! id -u alice-attach >/dev/null 2>&1; then
  useradd --system --no-create-home --shell /usr/sbin/nologin --gid root alice-attach
fi

install -d -m 0700 -o root -g root /etc/alice-agent
install -d -m 0750 -o root -g root /etc/alice-agent-attach

install -m 0600 -o root -g root /dev/null /etc/alice-agent/ws-jwt-secret
printf '%s\\n' "\${WS_JWT_SECRET}" > /etc/alice-agent/ws-jwt-secret
chown root:root /etc/alice-agent/ws-jwt-secret
chmod 0600 /etc/alice-agent/ws-jwt-secret

install -m 0600 -o alice-attach -g root /dev/null /etc/alice-agent-attach/jwt-secret
printf '%s\\n' "\${ATTACH_JWT_SECRET}" > /etc/alice-agent-attach/jwt-secret
chown alice-attach:root /etc/alice-agent-attach/jwt-secret
chmod 0600 /etc/alice-agent-attach/jwt-secret

# 3. Escribir /etc/alice-agent/letta.env con OPENAI_BASE_URL y OPENAI_API_KEY
log "Paso 3/6: escribiendo /etc/alice-agent/letta.env"
install -m 0600 -o root -g root /dev/null /etc/alice-agent/letta.env
{
  printf 'OPENAI_BASE_URL=%s\\n' "\${OPENAI_BASE_URL}"
  printf 'OPENAI_API_KEY=%s\\n' "\${OPENAI_API_KEY:-}"
} > /etc/alice-agent/letta.env
chown root:root /etc/alice-agent/letta.env
chmod 0600 /etc/alice-agent/letta.env

# 4. Instalar y arrancar alice-agent-node (--force-unit)
log "Paso 4/6: instalando alice-agent-node (puerto \${PORT})"
chmod +x "\${SCRIPT_DIR}/alice-agent-node/install.sh" "\${SCRIPT_DIR}/alice-agent-node/systemd/letta-healthcheck.sh"
ATTACH_ROOT="\${ATTACH_ROOT}" BIND_HOST="\${PUBLIC_IP}" \\
  bash "\${SCRIPT_DIR}/alice-agent-node/install.sh" \\
    --force-unit \\
    --agent-user root \\
    --port "\${PORT}" \\
    --bind 0.0.0.0 \\
    --issuer alice-control \\
    --audience appserver

# Esperar a que letta server responda /healthz antes de instalar attach
for _ in $(seq 1 30); do
  if curl -fsS --max-time 2 "http://127.0.0.1:\${PORT}/healthz" >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

# 5. Instalar y arrancar alice-agent-attach en modo jwt (--allow-root-agent)
log "Paso 5/6: instalando alice-agent-attach en modo jwt (ATTACH_ROOT=\${ATTACH_ROOT}, BIND_HOST=\${PUBLIC_IP})"
chmod +x "\${SCRIPT_DIR}/alice-agent-attach/deploy/install-ubuntu.sh" "\${SCRIPT_DIR}/alice-agent-attach/deploy/verify-ubuntu.sh"
ATTACH_ROOT="\${ATTACH_ROOT}" BIND_HOST="\${PUBLIC_IP}" ATTACH_PORT="\${ATTACH_PORT}" AGENT_USER=root \\
  bash "\${SCRIPT_DIR}/alice-agent-attach/deploy/install-ubuntu.sh" --allow-root-agent

# Configurar modo JWT en /etc/alice-agent-attach/env (sin token estatico)
cat > /etc/alice-agent-attach/env <<EOF
ATTACH_AUTH_MODE=jwt
ATTACH_JWT_SECRET_FILE=/etc/alice-agent-attach/jwt-secret
ATTACH_JWT_ISSUER=alice-control
ATTACH_JWT_AUDIENCE=attach
ATTACH_JWT_MAX_CLOCK_SKEW_SECONDS=30
ATTACH_ROOT=\${ATTACH_ROOT}
BIND_HOST=\${PUBLIC_IP}
ATTACH_PORT=\${ATTACH_PORT}
MAX_FILE_BYTES=209715200
REQUEST_TIMEOUT_MS=120000
RETENTION_DAYS=14
SWEEP_INTERVAL_MS=86400000
ATTACH_DIR_MODE=2770
ATTACH_FILE_MODE=0640
EOF
chown root:root /etc/alice-agent-attach/env
chmod 0640 /etc/alice-agent-attach/env
chown alice-attach:root /etc/alice-agent-attach/jwt-secret
chmod 0600 /etc/alice-agent-attach/jwt-secret

systemctl restart alice-agent-attach.service
for _ in $(seq 1 30); do
  if curl -fsS --max-time 2 "http://\${PUBLIC_IP}:\${ATTACH_PORT}/health" >/dev/null 2>&1; then
    break
  fi
  sleep 0.5
done

# 6. Imprimir solo fingerprints SHA-256 (nunca los secretos en claro)
log "Paso 6/6: verificacion de fingerprints"
WS_FP="$(sha256sum /etc/alice-agent/ws-jwt-secret | cut -c1-16)"
ATTACH_FP="$(sha256sum /etc/alice-agent-attach/jwt-secret | cut -c1-16)"
MODEL_FP="$(printf '%s' "\${OPENAI_API_KEY:-}" | sha256sum | cut -c1-16)"
log "ws-jwt-secret sha256[0:16]=\${WS_FP} perms=$(stat -c '%a %U:%G' /etc/alice-agent/ws-jwt-secret)"
log "attach-jwt-secret sha256[0:16]=\${ATTACH_FP} perms=$(stat -c '%a %U:%G' /etc/alice-agent-attach/jwt-secret)"
log "openai-api-key sha256[0:16]=\${MODEL_FP}"

# 7. Sobrescribir el user-data que contuvo los secretos del job.
#
# cloud-init conserva el user-data original (WS_JWT_SECRET, ATTACH_JWT_SECRET y
# OPENAI_API_KEY en claro) en /var/lib/cloud/instance/user-data.txt y en copias
# del mismo arbol (instance/cloud-config.txt, seed/<datasource>/user-data, ...),
# legible para root y para cualquiera que lea el estado local de cloud-init.
# Borrar el archivo puede dejar el estado inconsistente, asi que se sobrescribe
# con un aviso neutro. Los *.pkl (estado binario interno de cloud-init) no se
# tocan: sobrescribirlos corrompe cloud-init.
CLOUD_DATA_DIR="/var/lib/cloud"
CLOUD_INSTANCE_DIR="\${CLOUD_DATA_DIR}/instance"
CLOUD_USER_DATA_NOTICE="# user-data eliminado por alice-bootstrap durante el arranque: contenia los secretos del job."

scrub_cloud_file() {
  local file="$1"
  [[ -f "\${file}" && ! -L "\${file}" ]] || return 0
  if ! printf '%s\\n' "\${CLOUD_USER_DATA_NOTICE}" > "\${file}"; then
    log "AVISO: no se pudo limpiar \${file}"
    return 0
  fi
  chmod 0600 "\${file}" 2>/dev/null || true
  log "user-data con secretos sobrescrito: \${file}"
  return 0
}

file_has_job_secrets() {
  local file="$1"
  local needle
  for needle in 'WS_JWT_SECRET=' 'ATTACH_JWT_SECRET=' 'OPENAI_API_KEY=' "\${WS_JWT_SECRET}" "\${ATTACH_JWT_SECRET}" "\${OPENAI_API_KEY:-}"; do
    [[ -n "\${needle}" ]] || continue
    # -I evita leer binarios como texto: nunca se toca un archivo binario.
    if grep -IqF -e "\${needle}" "\${file}" 2>/dev/null; then
      return 0
    fi
  done
  return 1
}

if [[ -d "\${CLOUD_INSTANCE_DIR}" ]]; then
  # Se comprueba que el archivo exista antes de sobrescribirlo.
  if [[ -f "\${CLOUD_INSTANCE_DIR}/user-data.txt" ]]; then
    scrub_cloud_file "\${CLOUD_INSTANCE_DIR}/user-data.txt"
  else
    log "Aviso: \${CLOUD_INSTANCE_DIR}/user-data.txt no existe; nada que limpiar"
  fi
  while IFS= read -r -d '' copy; do
    if file_has_job_secrets "\${copy}"; then
      scrub_cloud_file "\${copy}"
    fi
  done < <(find "\${CLOUD_DATA_DIR}" -type f ! -name 'user-data.txt' ! -name '*.pkl' -print0 2>/dev/null || true)
fi

# 8. Verificar que la version instalada de letta es exactamente la esperada.
# Los flags de --ws-auth dependen de ella: si no coincide se aborta
# ruidosamente en vez de dejar un nodo que arranca con otra version.
log "Verificando letta-code (esperada \${LETTA_CODE_VERSION})"
INSTALLED_LETTA_VERSION="$(letta --version 2>/dev/null | grep -Eo '[0-9]+\\.[0-9]+\\.[0-9]+([-+][0-9A-Za-z.]+)?' | head -n 1 || true)"
if [[ "\${INSTALLED_LETTA_VERSION}" != "\${LETTA_CODE_VERSION}" ]]; then
  echo "ERROR: letta-code instalada '\${INSTALLED_LETTA_VERSION:-desconocida}' != '\${LETTA_CODE_VERSION}' (LETTA_CODE_VERSION). Se aborta el bootstrap para no dejar un nodo con una version distinta de la probada; reinstalar con: npm install -g @letta-ai/letta-code@\${LETTA_CODE_VERSION}" >&2
  exit 1
fi
log "letta-code \${INSTALLED_LETTA_VERSION} verificada."

log "Bootstrap completado."
`;
}

/**
 * Empaqueta bootstrap.sh + archivos de alice-agent-node y alice-agent-attach
 * en un .tar.gz listo para servirse en GET /bootstrap/:jobId.tar.gz.
 */
export function buildBootstrapBundle(
  sources: BundleSources,
  options: BundleOptions = {},
): Buffer {
  const entries: TarEntry[] = [
    {
      name: 'bootstrap.sh',
      content: Buffer.from(renderBootstrapScript(options), 'utf8'),
      mode: 0o755,
    },
  ];

  // alice-agent-node: install.sh, etc/letta.env.example, systemd/*
  addFileEntry(
    entries,
    path.join(sources.nodeDir, 'install.sh'),
    'alice-agent-node/install.sh',
    0o755,
  );
  addFileEntry(
    entries,
    path.join(sources.nodeDir, 'etc', 'letta.env.example'),
    'alice-agent-node/etc/letta.env.example',
    0o644,
  );
  addDirectoryFiles(
    entries,
    path.join(sources.nodeDir, 'systemd'),
    'alice-agent-node/systemd',
  );

  // alice-agent-attach: server.js, package*.json, deploy/*
  addFileEntry(
    entries,
    path.join(sources.attachDir, 'server.js'),
    'alice-agent-attach/server.js',
    0o644,
  );
  addFileEntry(
    entries,
    path.join(sources.attachDir, 'package.json'),
    'alice-agent-attach/package.json',
    0o644,
  );
  const lockPath = path.join(sources.attachDir, 'package-lock.json');
  if (fs.existsSync(lockPath)) {
    addFileEntry(
      entries,
      lockPath,
      'alice-agent-attach/package-lock.json',
      0o644,
    );
  }
  addDirectoryFiles(
    entries,
    path.join(sources.attachDir, 'deploy'),
    'alice-agent-attach/deploy',
  );

  return createTarGz(entries);
}

function addDirectoryFiles(
  entries: TarEntry[],
  dirPath: string,
  tarPrefix: string,
): void {
  if (!fs.existsSync(dirPath)) {
    throw new Error(`Directorio requerido para el bundle no existe: ${dirPath}`);
  }

  const items = fs
    .readdirSync(dirPath, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const item of items) {
    const fullPath = path.join(dirPath, item.name);
    const tarName = `${tarPrefix}/${item.name}`;
    if (item.isDirectory()) {
      addDirectoryFiles(entries, fullPath, tarName);
    } else if (item.isFile()) {
      const mode = item.name.endsWith('.sh') ? 0o755 : 0o644;
      addFileEntry(entries, fullPath, tarName, mode);
    }
  }
}

function addFileEntry(
  entries: TarEntry[],
  filePath: string,
  tarName: string,
  mode: number,
): void {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Archivo requerido para el bundle no existe: ${filePath}`);
  }

  let content = fs.readFileSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  if (TEXT_EXTENSIONS.has(ext)) {
    // Normalizar CRLF -> LF para evitar errores en Linux si el repo se clono en Windows.
    content = Buffer.from(
      content.toString('utf8').replace(/\r\n/g, '\n'),
      'utf8',
    );
  }

  entries.push({ name: tarName, content, mode });
}
