// The Vigil file store: a staging area between the operator's browser, the AI,
// and the remote hosts.
//
// Bytes live in FILE_STORE_DIR named by uuid with no extension, so nothing
// user-supplied ever reaches the filesystem; the display name is a column in
// SQLite. ./data is already the Docker volume, so the default location
// persists across container restarts for free.

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { v4 as uuidv4 } from 'uuid';
import { config } from '../config.js';
import { createStoredFile, deleteStoredFile, getStoredFile } from '../queue/store.js';
import type { FileOrigin, StoredFile } from '../queue/types.js';

export function ensureStoreDir(): string {
  const dir = path.resolve(config.fileStoreDir);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function storePath(id: string): string {
  return path.join(path.resolve(config.fileStoreDir), id);
}

export function readStream(id: string): fs.ReadStream {
  return fs.createReadStream(storePath(id));
}

// ─── Names and types ─────────────────────────────────────────────────────────

const MIME_BY_EXT: Record<string, string> = {
  '.conf': 'text/plain',  '.cfg': 'text/plain',   '.ini': 'text/plain',
  '.env': 'text/plain',   '.log': 'text/plain',   '.txt': 'text/plain',
  '.md': 'text/markdown', '.sh': 'text/x-shellscript',
  '.py': 'text/x-python', '.rb': 'text/x-ruby',   '.pl': 'text/x-perl',
  '.js': 'text/javascript', '.ts': 'text/typescript',
  '.json': 'application/json', '.yaml': 'application/yaml', '.yml': 'application/yaml',
  '.toml': 'application/toml', '.xml': 'application/xml',   '.csv': 'text/csv',
  '.service': 'text/plain', '.sql': 'application/sql',
  '.pem': 'application/x-pem-file', '.crt': 'application/x-x509-ca-cert',
  '.tar': 'application/x-tar', '.gz': 'application/gzip', '.tgz': 'application/gzip',
  '.zip': 'application/zip',  '.bz2': 'application/x-bzip2', '.xz': 'application/x-xz',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.pdf': 'application/pdf',
};

export function sniffMime(name: string): string {
  return MIME_BY_EXT[path.extname(name).toLowerCase()] ?? 'application/octet-stream';
}

// Mime types whose content is safe to hand back to the AI as text.
export function looksTextual(mime: string | undefined): boolean {
  if (!mime) return false;
  return mime.startsWith('text/')
    || /^application\/(json|yaml|toml|xml|sql|x-pem-file)$/.test(mime);
}

// Keep only the basename and strip anything that would be awkward in a
// Content-Disposition header or a shell. Purely cosmetic — the file on disk is
// named by id regardless.
export function safeName(raw: string | undefined): string {
  const base = path.basename((raw ?? '').replace(/\\/g, '/')).trim();
  const clean = base.replace(/[\x00-\x1f"\\]/g, '').replace(/^\.+/, '');
  return clean.slice(0, 200) || 'file';
}

// ─── Ingest ──────────────────────────────────────────────────────────────────

export interface IngestMeta {
  origin:         FileOrigin;
  connection_id?: string;
  remote_path?:   string;
}

// Stream bytes into the store, hashing as they go and aborting past maxBytes.
// Nothing is buffered, so the operator can drop in a file far larger than the
// process heap.
export async function ingestStream(
  source: Readable,
  name: string,
  meta: IngestMeta,
  maxBytes = config.fileMaxBytes,
): Promise<StoredFile> {
  const id   = uuidv4();
  const dest = storePath(id);
  ensureStoreDir();

  const hash = crypto.createHash('sha256');
  let size = 0;
  let tooBig = false;

  const count = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      size += chunk.length;
      if (size > maxBytes) {
        tooBig = true;
        return cb(new Error(`file exceeds FILE_MAX_BYTES (${maxBytes} bytes)`));
      }
      hash.update(chunk);
      cb(null, chunk);
    },
  });

  try {
    await pipeline(source, count, fs.createWriteStream(dest));
  } catch (err) {
    await fs.promises.rm(dest, { force: true });
    throw tooBig ? err : new Error(`[files] upload failed: ${(err as Error).message}`);
  }

  return createStoredFile({
    id,
    name:   safeName(name),
    size,
    sha256: hash.digest('hex'),
    mime:   sniffMime(name),
    ...meta,
  });
}

export async function ingestBuffer(
  buf: Buffer,
  name: string,
  meta: IngestMeta,
): Promise<StoredFile> {
  if (buf.length > config.fileMaxBytes) {
    throw new Error(`file exceeds FILE_MAX_BYTES (${config.fileMaxBytes} bytes)`);
  }

  const id = uuidv4();
  ensureStoreDir();
  await fs.promises.writeFile(storePath(id), buf);

  return createStoredFile({
    id,
    name:   safeName(name),
    size:   buf.length,
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    mime:   sniffMime(name),
    ...meta,
  });
}

// Adopt a file already written to the store's directory (a completed download).
export async function adoptFile(
  id: string,
  name: string,
  meta: IngestMeta,
): Promise<StoredFile> {
  const p = storePath(id);
  const stat = await fs.promises.stat(p);

  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(p), hash);

  return createStoredFile({
    id,
    name:   safeName(name),
    size:   stat.size,
    sha256: hash.digest('hex'),
    mime:   sniffMime(name),
    ...meta,
  });
}

// Drop bytes that were never registered — a download that failed part-way.
export async function discardBytes(id: string): Promise<void> {
  await fs.promises.rm(storePath(id), { force: true });
}

export async function removeFile(id: string): Promise<void> {
  await fs.promises.rm(storePath(id), { force: true });
  deleteStoredFile(id);
}

export async function readFileBytes(id: string): Promise<Buffer> {
  const file = getStoredFile(id);
  if (!file) throw new Error(`[files] ${id} not found`);
  return fs.promises.readFile(storePath(id));
}

// ─── Local paths (vigil_upload local_path) ───────────────────────────────────

// Vigil normally runs in WSL while the MCP client runs on Windows, so the AI
// will naturally hand over `C:\Users\...`. Translate drive paths to /mnt/<d>/
// when we're on Linux; elsewhere leave them alone.
export function toServerPath(p: string): string {
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(p.trim());
  if (!m || process.platform !== 'linux') return p.trim();
  return `/mnt/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}`;
}

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// Resolve a local path for reading, refusing anything outside FILE_LOCAL_ROOTS.
//
// The MCP endpoint has no authentication, so an unrestricted local_path would
// be an arbitrary-file-read of the Vigil host (including ~/.ssh/id_rsa). The
// allowlist is therefore opt-in and empty by default. realpath is resolved
// first so a symlink inside a root can't point out of it.
export function resolveLocalPath(raw: string): string {
  const roots = config.fileLocalRoots;
  if (!roots.length) {
    throw new Error(
      'reading local paths is disabled — set FILE_LOCAL_ROOTS in Vigil\'s .env to the '
      + 'directories Vigil may read from (semicolon-separated), or pass `content` instead',
    );
  }

  const wanted = path.resolve(toServerPath(raw));

  let real: string;
  try {
    real = fs.realpathSync(wanted);
  } catch {
    throw new Error(`local path not found on the Vigil host: ${wanted}`);
  }

  const allowed = roots.some((root) => {
    try {
      return isInside(real, fs.realpathSync(path.resolve(toServerPath(root))));
    } catch {
      return false;   // a root that doesn't exist allows nothing
    }
  });

  if (!allowed) {
    throw new Error(`${wanted} is outside FILE_LOCAL_ROOTS (${roots.join('; ')})`);
  }

  if (!fs.statSync(real).isFile()) {
    throw new Error(`${wanted} is not a regular file`);
  }

  return real;
}
