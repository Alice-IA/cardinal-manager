# cardinal-manager

Sandbox Manager de Alice (Node 22 + TypeScript + Fastify + Zod). Es el único
componente que habla con Contabo y el único que tiene sus credenciales. El
backend (`cardinal-backend`) sigue siendo la única fuente de verdad del estado
de los sandboxes y jobs.

```text
backend  --POST /provision {jobId, sandboxId, userId, tokenSha256, ...}-->  manager
manager  --SandboxProvider (fake | contabo)-->  VPS / nodo local
VPS      --GET /bootstrap/:jobId.tar.gz (token 1 uso)-->  manager
manager  --GET http://<ip>:4500/healthz-->  VPS
manager  --POST {BACKEND_URL}/internal/provision/ready {jobId, ok, ...}-->  backend
```

## Requisitos

- Node 22+
- Directorios locales de `alice-agent-node` y `alice-agent-attach` accesibles
  para construir el bundle `.tar.gz` (por defecto `../alice-agent-node` y
  `../alice-agent-attach`, configurables por entorno).

## Configuración (`.env`)

| Variable | Obligatoria | Default | Uso |
|---|---|---|---|
| `MANAGER_PORT` | no | `8090` | Puerto HTTP del manager. |
| `MANAGER_PUBLIC_URL` | no | `http://127.0.0.1:<port>` | URL desde la que el VPS descarga `/bootstrap/:jobId.tar.gz`. |
| `INTERNAL_TOKEN` | **sí** (32+) | — | Secreto compartido para `X-Internal-Token` y firma HMAC de tokens de bootstrap. |
| `BACKEND_URL` | no | `http://backend:3000` | Base del callback `/internal/provision/ready`. |
| `PROVIDER` | no | `fake` | Proveedor activo: `fake` o `contabo`. |
| `PRODUCT_ID` | no | `V153` | Producto VPS en Contabo. |
| `REGION` | no | `EU` | Región de despliegue en Contabo. |
| `IMAGE_ID` | no | `afecbb85-e2fc-46f0-9684-b46b1faf00bb` | Imagen Ubuntu 22.04 en Contabo. |
| `SSH_SECRET_ID` | si `PROVIDER=contabo` | — (`580583` en `.env.example`) | ID de secreto de la llave SSH de flota en Contabo (en configuración, nunca en código). |
| `CONTABO_CLIENT_ID` | si `PROVIDER=contabo` | — | Client ID OAuth2 de Contabo. |
| `CONTABO_CLIENT_SECRET` | si `PROVIDER=contabo` | — | Client Secret OAuth2 de Contabo. |
| `CONTABO_API_USER` | si `PROVIDER=contabo` | — | Usuario API de Contabo. |
| `CONTABO_API_PASSWORD` | si `PROVIDER=contabo` | — | Contraseña API de Contabo. |
| `PROVISION_TIMEOUT_MS` | no | `900000` (15 min) | Timeout global del job de aprovisionamiento. |
| `PROVISION_MAX_ATTEMPTS` | no | `3` | Intentos máximos con backoff acotado ante `PROVIDER_ERROR`. |
| `PROVISION_PORT` | no | `4500` | Puerto del App Server en el VPS. |
| `FAKE_NODE_PORT` | no | `4500` | Puerto local consultado por `FakeProvider.healthCheck`. |
| `LITELLM_BASE_URL` | no | `http://litellm:4000/v1` | Fallback si el request no incluye `modelBaseUrl`. |
| `LITELLM_API_KEY` | no | — | Fallback si el request no incluye `modelKey`. |
| `ALICE_AGENT_NODE_DIR` | no | `../alice-agent-node` | Ruta a los scripts/units de `alice-agent-node`. |
| `ALICE_AGENT_ATTACH_DIR` | no | `../alice-agent-attach` | Ruta a los archivos de `alice-agent-attach`. |
| `LOG_LEVEL` | no | `info` | `fatal\|error\|warn\|info\|debug\|trace\|silent`. |
| `NODE_ENV` | no | `development` | `development\|test\|production`. |

Si `PROVIDER=contabo` y falta cualquiera de `CONTABO_CLIENT_ID`,
`CONTABO_CLIENT_SECRET`, `CONTABO_API_USER`, `CONTABO_API_PASSWORD` o
`SSH_SECRET_ID`, el proceso **no arranca** e indica exactamente cuál falta.

## Contrato HTTP

Las rutas `/provision`, `/provision/:jobId` y `/provision/orphans` exigen
`X-Internal-Token` (`401 INTERNAL_UNAUTHORIZED` si falta o no coincide en
tiempo constante). `/health` y `/readyz` no llevan autenticación. `/bootstrap/:jobId.tar.gz`
usa su propio token de un solo uso.

### `GET /health` y `GET /readyz`

- `GET /health` -> `200 {"ok":true}`
- `GET /readyz` -> `200 {"ok":true}` si el proveedor está listo (`503 {"ok":false}` si no).

### `POST /provision`

```json
{
  "jobId": "uuid",
  "sandboxId": "string",
  "userId": "uuid",
  "tokenSha256": "64 hex",
  "wsSecret": "opcional (>=32 chars, aud appserver)",
  "attachSecret": "opcional (>=32 chars, aud attach)",
  "modelKey": "opcional (virtual key LiteLLM)",
  "modelBaseUrl": "opcional (URL OpenAI-compatible de LiteLLM)",
  "imageId": "opcional (default Ubuntu 22.04)",
  "productId": "opcional (default V153)",
  "region": "opcional (default EU)"
}
```

- **Compatibilidad**: todos los campos nuevos son opcionales. El backend actual
  puede seguir enviando solo `{ jobId, sandboxId, userId, tokenSha256 }`.
- **Idempotencia**: si llega un `jobId` ya visto en memoria, responde `202` sin
  crear una segunda instancia.
- **Respuesta rápida**: responde `202 {"jobId":"..."}` en `<100 ms` y ejecuta el
  aprovisionamiento en segundo plano.

### `GET /provision/:jobId`

`200 { jobId, status, containerName?, internalHost?, port?, transport?, containerId?, code?, message? }`
o `404 JOB_NOT_FOUND` si no existe en el `Map` (por ejemplo tras un reinicio,
que el backend traduce a `'unknown'`). Nunca devuelve `tokenSha256`, `userId`
ni secretos.

### `GET /provision/orphans`

`200 { containers: [ { name, labels, containerId, status } ] }` con las
instancias del proveedor que no están presentes en el `JobStore` en memoria.

### `GET /bootstrap/:jobId.tar.gz`

Autenticado mediante `Authorization: Bearer <token>` (o `X-Bootstrap-Token`).
El token es un nonce aleatorio de 32 bytes firmado con HMAC-SHA256, guardado en
memoria: **caduca tras el primer uso exitoso y a los 30 minutos**. Devuelve
`200 application/gzip` con `bootstrap.sh`, `alice-agent-node/*` y
`alice-agent-attach/*`.

### Callback manager -> backend (`POST {BACKEND_URL}/internal/provision/ready`)

Reinterpretación de campos para VPS (sin romper el contrato ni el esquema Zod
del backend):

- `containerName`: `displayName` de la instancia (`alice-<sandboxId>`)
- `containerId`: `instanceId` de Contabo en string (o `fake-<n>`)
- `internalHost`: IP pública del VPS (o `127.0.0.1` en `FakeProvider`)
- `port`: `4500` (o puerto configurado en `FakeProvider`)
- `transport`: `"ws"`
- `secrets`: `{ ws, attach }` — presente **solo** cuando el backend no envió
  `wsSecret` y/o `attachSecret` y el manager los generó. El esquema Zod actual
  del backend ignora campos extra hasta que decida persistirlos.
- En fallo (`ok: false`): `code` corto (`PROVIDER_ERROR`, `TIMEOUT` o
  `HEALTHCHECK_FAILED`) y `message` humano saneado (nunca incluye secretos).

## Proveedores (`SandboxProvider`)

- **`FakeProvider`** (default en desarrollo y tests): no llama a servicios
  externos; crea instancias falsas en memoria con IP `127.0.0.1` y puerto
  configurable, y su `healthCheck` consulta de verdad
  `http://127.0.0.1:<port>/healthz`.
- **`ContaboProvider`**: habla con la API real de Contabo usando `node:https`
  nativo:
  - OAuth2 `password` grant contra
    `https://auth.contabo.com/auth/realms/contabo/protocol/openid-connect/token`,
    cacheando `access_token` y renovándolo antes de expirar.
  - `POST https://api.contabo.com/v1/compute/instances` con cabecera
    `x-request-id` (UUIDv4 obligatoria), `sshKeys: [<SSH_SECRET_ID>]`,
    `defaultUser: "root"` y `period: 1`.
  - Polling de `GET /v1/compute/instances/{id}` hasta `status: "running"`.
  - `DELETE /v1/compute/instances/{id}` al limpiar o destruir instancias.

## Seguridad del `user-data` (`#cloud-config`)

> [!IMPORTANT]
> El `user-data` de cloud-init **queda visible para el proveedor de nube**
> (API/metadata de Contabo) y **para `root` dentro de la instancia** (por
> ejemplo en `/var/lib/cloud/instance/user-data.txt` y el servicio local de
> metadatos de cloud-init).

En este primer corte los secretos del job (`wsSecret`, `attachSecret`,
`modelKey`) se inyectan en `write_files` del `user-data` (con permisos `0600`
`root:root` y borrado inmediato de `/run/alice-bootstrap` mediante `trap EXIT`
en `runcmd`) para arrancar nodos sin requerir acceso a GitHub ni un servicio de
enrolamiento adicional.

**Alternativa futura recomendada**: eliminar por completo los secretos del
`user-data`. En su lugar, el nodo generará sus propios secretos HS256
(`ws-jwt-secret` y `jwt-secret`) localmente en el primer arranque y los
entregará al plano de control mediante un callback TLS autenticado con un token
de enrolamiento de un solo uso (o un intercambio con clave pública efímera),
dejando en `user-data` únicamente el token efímero de descarga/enrolamiento.

## Decisiones de diseño

1. **Sin persistencia local**: el estado de jobs vive únicamente en un `Map` en
   memoria (TTL 1 h). Si el manager se reinicia, `GET /provision/:jobId`
   responde `404` y el backend lo traduce a `unknown`.
2. **Idempotencia estricta (`202`)**: un reintento del backend con el mismo
   `jobId` devuelve `202` sin volver a lanzar el runner ni crear una segunda
   instancia facturable en Contabo.
3. **Sin GitHub en el nodo**: el manager empaqueta `bootstrap.sh`,
   `alice-agent-node` y `alice-agent-attach` en un `.tar.gz` POSIX USTAR en
   memoria (normalizando fin de línea LF y permisos `0755` en scripts) y lo
   sirve bajo un token HMAC de un solo uso.
4. **Alineación con los instaladores reales**: `bootstrap.sh` instala primero
   `alice-agent-node` (`install.sh --force-unit --agent-user root`) y luego
   `alice-agent-attach` (`deploy/install-ubuntu.sh --allow-root-agent` con
   `ATTACH_ROOT=/srv/alice-files` y `BIND_HOST=<IP pública>`), conmutando
   después `/etc/alice-agent-attach/env` a `ATTACH_AUTH_MODE=jwt` con
   `/etc/alice-agent-attach/jwt-secret` (`0600 alice-attach:root`).
5. **Cero secretos en logs**: Pino redacta cabeceras de auth y todos los campos
   sensibles (`INTERNAL_TOKEN`, `wsSecret`, `attachSecret`, `modelKey`,
   `bootstrapToken`, credenciales de Contabo), y los mensajes de error pasan
   por `sanitizeMessage` antes de guardarse o enviarse al callback.

## Pruebas y modo seco (`dry-run`)

```bash
npm test
npm run typecheck
npm run build
npm run dry-run -- --job=11111111-1111-4111-8111-111111111111
```

`npm run dry-run -- --job=<uuid>` ejecuta todo el pipeline excepto la llamada a
Contabo y escribe en `/tmp/alice-provision/<jobId>/`:

- `cloud-init.yaml`: `#cloud-config` renderizado
- `cloud-init.redacted.yaml`: versión con placeholders (`<BOOTSTRAP_TOKEN>`, `<WS_SECRET>`, `<ATTACH_SECRET>`, `<MODEL_KEY>`) lista para revisión
- `bundle.tar.gz`: bundle completo de arranque
- `spec.json`: resumen del payload de Contabo y fingerprints SHA-256 (sin secretos)
