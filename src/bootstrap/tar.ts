import { gunzipSync, gzipSync } from 'node:zlib';

export interface TarEntry {
  name: string;
  content: Buffer;
  mode?: number;
  mtime?: number;
}

export interface ParsedTarEntry {
  name: string;
  mode: number;
  content: Buffer;
}

const BLOCK_SIZE = 512;

/**
 * Construye un archivo .tar.gz POSIX USTAR en memoria sin depender del binario
 * `tar` del sistema operativo (funciona igual en Linux y Windows).
 */
export function createTarGz(entries: readonly TarEntry[]): Buffer {
  const chunks: Buffer[] = [];

  for (const entry of entries) {
    const normalizedName = entry.name.replace(/\\/g, '/').replace(/^\/+/, '');
    const mode = entry.mode ?? 0o644;
    const mtime = entry.mtime ?? 0;
    const header = buildUstarHeader(normalizedName, entry.content.length, mode, mtime);
    chunks.push(header);
    chunks.push(entry.content);

    const remainder = entry.content.length % BLOCK_SIZE;
    if (remainder !== 0) {
      chunks.push(Buffer.alloc(BLOCK_SIZE - remainder));
    }
  }

  // Dos bloques de 512 bytes de ceros marcan el fin del archivo tar.
  chunks.push(Buffer.alloc(BLOCK_SIZE * 2));

  const tarBuffer = Buffer.concat(chunks);
  return gzipSync(tarBuffer, { level: 6 });
}

/**
 * Lee un .tar.gz USTAR y devuelve sus entradas. Util para pruebas y verificacion.
 */
export function parseTarGz(gzBuffer: Buffer): ParsedTarEntry[] {
  const tar = gunzipSync(gzBuffer);
  const entries: ParsedTarEntry[] = [];
  let offset = 0;

  while (offset + BLOCK_SIZE <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK_SIZE);
    offset += BLOCK_SIZE;

    if (isZeroBlock(header)) break;

    const namePart = readString(header, 0, 100);
    const prefixPart = readString(header, 345, 155);
    const fullName = prefixPart ? `${prefixPart}/${namePart}` : namePart;

    const modeOctal = readString(header, 100, 8).trim();
    const sizeOctal = readString(header, 124, 12).trim();
    const mode = modeOctal ? Number.parseInt(modeOctal, 8) : 0o644;
    const size = sizeOctal ? Number.parseInt(sizeOctal, 8) : 0;

    const content = Buffer.from(tar.subarray(offset, offset + size));
    const paddedSize = Math.ceil(size / BLOCK_SIZE) * BLOCK_SIZE;
    offset += paddedSize;

    entries.push({ name: fullName, mode, content });
  }

  return entries;
}

function buildUstarHeader(
  fullName: string,
  size: number,
  mode: number,
  mtime: number,
): Buffer {
  const { name, prefix } = splitUstarPath(fullName);
  const header = Buffer.alloc(BLOCK_SIZE, 0);

  writeString(header, name, 0, 100);
  writeOctal(header, mode & 0o7777, 100, 8);
  writeOctal(header, 0, 108, 8); // uid
  writeOctal(header, 0, 116, 8); // gid
  writeOctal(header, size, 124, 12);
  writeOctal(header, Math.floor(mtime), 136, 12);

  // Checksum placeholder: 8 espacios ASCII.
  header.fill(0x20, 148, 156);

  header[156] = '0'.charCodeAt(0); // regular file
  writeString(header, 'ustar', 257, 6);
  header[262] = 0;
  writeString(header, '00', 263, 2);
  writeString(header, 'root', 265, 32);
  writeString(header, 'root', 297, 32);
  writeOctal(header, 0, 329, 8); // devmajor
  writeOctal(header, 0, 337, 8); // devminor
  if (prefix) {
    writeString(header, prefix, 345, 155);
  }

  let checksum = 0;
  for (let i = 0; i < BLOCK_SIZE; i += 1) {
    checksum += header[i] ?? 0;
  }
  const checksumStr = checksum.toString(8).padStart(6, '0');
  header.write(checksumStr, 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;

  return header;
}

function splitUstarPath(fullName: string): { name: string; prefix: string } {
  if (Buffer.byteLength(fullName, 'utf8') <= 100) {
    return { name: fullName, prefix: '' };
  }

  const slashIdx = fullName.indexOf('/', fullName.length - 100);
  if (slashIdx > 0 && slashIdx <= 155) {
    const prefix = fullName.slice(0, slashIdx);
    const name = fullName.slice(slashIdx + 1);
    if (
      Buffer.byteLength(prefix, 'utf8') <= 155 &&
      Buffer.byteLength(name, 'utf8') <= 100
    ) {
      return { name, prefix };
    }
  }

  throw new Error(`Ruta demasiado larga para cabecera USTAR: ${fullName}`);
}

function writeString(
  buf: Buffer,
  value: string,
  offset: number,
  length: number,
): void {
  buf.write(value, offset, Math.min(length, Buffer.byteLength(value, 'utf8')), 'utf8');
}

function writeOctal(
  buf: Buffer,
  value: number,
  offset: number,
  length: number,
): void {
  const encoded = value.toString(8).padStart(length - 1, '0');
  buf.write(encoded, offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

function readString(buf: Buffer, offset: number, length: number): string {
  const slice = buf.subarray(offset, offset + length);
  const zeroIndex = slice.indexOf(0);
  const end = zeroIndex === -1 ? slice.length : zeroIndex;
  return slice.subarray(0, end).toString('utf8');
}

function isZeroBlock(block: Buffer): boolean {
  for (let i = 0; i < block.length; i += 1) {
    if (block[i] !== 0) return false;
  }
  return true;
}
