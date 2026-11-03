// SFTP file operations, one level above ssh2's SFTPWrapper.
//
// Mirrors remote-ops.ts (which takes a ShellSession first) but takes the SFTP
// wrapper first. Nothing here goes through a shell, so there is no sq() quoting
// and no injection surface: paths are protocol fields, not words in a command
// line. That is the main reason to prefer this over scp/cat heredocs.

import path from 'path';
import type { SFTPWrapper, Stats } from 'ssh2';
import type { GetOptions, PutOptions, RemoteStat } from '../queue/types.js';

const NO_SUCH_FILE = 2;  // SFTP status code

function isMissing(err: unknown): boolean {
  const e = err as { code?: number; message?: string } | undefined;
  return e?.code === NO_SUCH_FILE || /no such file/i.test(e?.message ?? '');
}

// SFTP paths are absolute and unexpanded — join with forward slashes whatever
// the platform Vigil itself runs on.
export function remoteJoin(dir: string, base: string): string {
  return dir.endsWith('/') ? `${dir}${base}` : `${dir}/${base}`;
}

export function remoteDirname(p: string): string {
  const d = path.posix.dirname(p);
  return d === '.' ? '/' : d;
}

export function remoteBasename(p: string): string {
  return path.posix.basename(p) || 'file';
}

function toRemoteStat(stats: Stats): RemoteStat {
  return {
    size:   stats.size ?? 0,
    mtime:  new Date((stats.mtime ?? 0) * 1000).toISOString(),
    mode:   ((stats.mode ?? 0) & 0o7777).toString(8).padStart(4, '0'),
    is_dir: stats.isDirectory(),
  };
}

// ─── Paths ───────────────────────────────────────────────────────────────────

// SFTP performs no shell expansion, so `~/x` and bare relative paths have to be
// resolved explicitly against the session's starting directory (the login home).
//
// Deliberately NOT using OpenSSH's expand-path extension: in ssh2 1.17 that
// request comes back "No response from server" even on servers that advertise
// it, and worse, it leaves the SFTP channel desynchronised so every later
// request on it hangs. realpath is universally supported and costs one round
// trip.
export function resolveRemotePath(sftp: SFTPWrapper, p: string): Promise<string> {
  const want = p.trim();
  if (!want) return Promise.reject(new Error('[sftp] remote path is empty'));
  if (want.startsWith('/')) return Promise.resolve(path.posix.normalize(want));

  return new Promise((resolve, reject) => {
    sftp.realpath('.', (err, home) => {
      if (err) return reject(err);
      const rest = want === '~' ? '' : want.replace(/^~\/?/, '');
      resolve(path.posix.normalize(rest ? remoteJoin(home, rest) : home));
    });
  });
}

export function statPath(sftp: SFTPWrapper, p: string): Promise<RemoteStat | null> {
  return new Promise((resolve, reject) => {
    sftp.stat(p, (err, stats) => {
      if (err) return isMissing(err) ? resolve(null) : reject(err);
      resolve(toRemoteStat(stats));
    });
  });
}

// mkdir -p. Walks from the root so a missing intermediate directory is created
// too; "already exists" is not an error.
export async function mkdirp(sftp: SFTPWrapper, dir: string): Promise<void> {
  const parts = path.posix.normalize(dir).split('/').filter(Boolean);
  let cur = '';
  for (const part of parts) {
    cur += `/${part}`;
    const existing = await statPath(sftp, cur);
    if (existing?.is_dir) continue;
    if (existing) throw new Error(`[sftp] ${cur} exists and is not a directory`);
    await new Promise<void>((resolve, reject) => {
      sftp.mkdir(cur, (err) => {
        // A racing writer may have created it between the stat and the mkdir.
        if (err && !/exist/i.test(String(err))) return reject(err);
        resolve();
      });
    });
  }
}

// Best-effort delete that reports whether the path is now gone. A missing file
// counts as gone; a dead channel does not.
export function removePath(sftp: SFTPWrapper, p: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      sftp.unlink(p, (err) => resolve(!err || isMissing(err)));
    } catch {
      resolve(false);
    }
  });
}

export async function unlinkQuiet(sftp: SFTPWrapper, p: string): Promise<void> {
  await removePath(sftp, p);
}

// Shape of the temp name uploadAtomic creates. Any unlink of a "leftover" is
// checked against this first — the same instinct as isRunDir: never delete a
// path the operator might actually care about because of a bug upstream.
const TEMP_NAME = /^\.[^/]+\.vigil-[a-z0-9]{1,16}\.part$/;

export function isVigilTempPath(p: string): boolean {
  return p.startsWith('/') && TEMP_NAME.test(remoteBasename(p));
}

// Thrown when an upload failed and its temp file may still be on the host.
// Cancelling destroys the SFTP channel the upload ran on, so the caller has to
// open a fresh one to clean up — see SshRegistry.putFile.
export class UploadFailedError extends Error {
  // Set once the caller has managed to delete tempPath, so a transfer only
  // stays on the reconnect-cleanup list while something is really left behind.
  tempRemoved = false;

  constructor(message: string, readonly tempPath: string) {
    super(message);
    this.name = 'UploadFailedError';
  }
}

// ─── Transfers ───────────────────────────────────────────────────────────────

const CANCELLED = '[sftp] transfer cancelled';

// Progress + cancellation, shared by both directions. ssh2 calls step as
// (bytesTransferred, chunkSize, totalSize).
//
// Ending the wrapper stops the transfer, but ssh2 then never calls fastPut's /
// fastGet's completion callback — so cancelling also has to settle the pending
// promise itself (`fail`), or the caller waits forever and never cleans up.
function stepFor(
  sftp: SFTPWrapper,
  opts: { onProgress?: (done: number, total: number) => void; isCancelled?: () => boolean },
  state: { cancelled: boolean },
  fail: (err: Error) => void,
) {
  return (done: number, _chunk: number, total: number) => {
    if (opts.isCancelled?.() && !state.cancelled) {
      state.cancelled = true;
      try { sftp.end(); } catch { /* already gone */ }
      fail(new Error(CANCELLED));
      return;
    }
    opts.onProgress?.(done, total);
  };
}

// A promise that only ever rejects, for racing against a transfer.
function cancellation(): { promise: Promise<never>; fail: (err: Error) => void } {
  let fail!: (err: Error) => void;
  const promise = new Promise<never>((_resolve, reject) => { fail = reject; });
  return { promise, fail };
}

// Upload via a temp file in the destination directory, then rename into place.
//
// The destination is only ever a complete file: a dropped connection or a Stop
// mid-flight leaves the previous content untouched. These are scripts and
// configs the operator will source or execute, so a half-written file at the
// real path would be actively dangerous.
export async function uploadAtomic(
  sftp: SFTPWrapper,
  localPath: string,
  remotePath: string,
  opts: PutOptions = {},
): Promise<void> {
  const dir  = remoteDirname(remotePath);
  const base = remoteBasename(remotePath);
  const temp = remoteJoin(dir, `.${base}.vigil-${Math.random().toString(36).slice(2, 10)}.part`);
  opts.onTemp?.(temp);

  if (opts.createDirs) await mkdirp(sftp, dir);

  const state = { cancelled: false };
  const mode = opts.mode;
  const abort = cancellation();

  try {
    await Promise.race([
      new Promise<void>((resolve, reject) => {
        sftp.fastPut(
          localPath,
          temp,
          { step: stepFor(sftp, opts, state, abort.fail), ...(mode !== undefined ? { mode } : {}) },
          (err) => (err ? reject(err) : resolve()),
        );
      }),
      abort.promise,
    ]);

    // POSIX rename replaces the destination atomically. Where the server lacks
    // the OpenSSH extension, unlink first — plain SFTP rename fails on an
    // existing target.
    const plainRename = async () => {
      if (opts.overwrite) await unlinkQuiet(sftp, remotePath);
      await new Promise<void>((resolve, reject) => {
        sftp.rename(temp, remotePath, (err) => (err ? reject(err) : resolve()));
      });
    };

    await new Promise<void>((resolve, reject) => {
      const fallback = () => plainRename().then(resolve, reject);
      try {
        sftp.ext_openssh_rename(temp, remotePath, (err) => (err ? fallback() : resolve()));
      } catch {
        // Thrown synchronously by ssh2 when posix-rename isn't advertised.
        fallback();
      }
    });
  } catch (err) {
    // Works for an ordinary failure; a cancel has already torn the channel
    // down, so the temp path travels with the error for the caller to retry.
    const failure = new UploadFailedError((err as Error).message, temp);
    failure.tempRemoved = await removePath(sftp, temp);
    throw failure;
  }
}

// Download into a local path, returning the byte count.
export async function download(
  sftp: SFTPWrapper,
  remotePath: string,
  localPath: string,
  opts: GetOptions = {},
): Promise<number> {
  const stat = await statPath(sftp, remotePath);
  if (!stat)       throw new Error(`[sftp] ${remotePath} does not exist`);
  if (stat.is_dir) throw new Error(`[sftp] ${remotePath} is a directory — transfer one file at a time`);

  const state = { cancelled: false };
  const abort = cancellation();

  await Promise.race([
    new Promise<void>((resolve, reject) => {
      sftp.fastGet(
        remotePath,
        localPath,
        { step: stepFor(sftp, opts, state, abort.fail) },
        (err) => (err ? reject(err) : resolve()),
      );
    }),
    abort.promise,
  ]);

  return stat.size;
}
