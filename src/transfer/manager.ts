// Human-on-the-loop file transfers.
//
// Shaped after the InputRequest flow in queue.ts: the AI proposes, the operator
// approves, and auto-approve on the connection short-circuits the wait. Kept
// separate from QueueManager on purpose — SFTP has its own channel, so a
// transfer must not serialise behind a running command, and it shares none of
// the run-directory, stop-escalation or recovery machinery that commands need.
//
// Events are emitted through the `queue` EventEmitter, which already doubles as
// the application-wide bus (src/ssh/index.ts forwards connection:* the same
// way), so index.ts's WebSocket bridge needs only the new names.
//
//   transfer:created    → Transfer   (awaiting approval, or just queued)
//   transfer:approved   → Transfer
//   transfer:rejected   → Transfer
//   transfer:started    → Transfer   (bytes moving)
//   transfer:progress   → { id, bytes_done, bytes_total }
//   transfer:completed  → Transfer
//   transfer:failed     → Transfer   (includes operator Stop)
//   file:created        → StoredFile
//   file:deleted        → { id }

import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { config } from '../config.js';
import { adoptFile, discardBytes, ensureStoreDir, storePath } from '../files/store.js';
import { queue } from '../queue/queue.js';
import {
  createTransfer,
  getConnection,
  getStoredFile,
  getTransfer,
  listTransfers,
  listTransfersForConnection,
  listTransfersWithTempFiles,
  logSessionEvent,
  reconcileStaleTransfers,
  updateTransfer,
} from '../queue/store.js';
import type {
  Connection,
  FileTransport,
  Transfer,
  TransferRequest,
  TransferStatus,
  TokenSource,
} from '../queue/types.js';

export const TERMINAL_TRANSFER_STATUSES: TransferStatus[] = [
  'COMPLETED', 'FAILED', 'REJECTED', 'STOPPED',
];

const ACTIVE_TRANSFER_STATUSES: TransferStatus[] = [
  'PENDING_APPROVAL', 'APPROVED', 'RUNNING',
];

const CHANGE_EVENTS = [
  'transfer:approved', 'transfer:rejected', 'transfer:started',
  'transfer:completed', 'transfer:failed',
] as const;

const notWired = async (): Promise<never> => {
  throw new Error('[transfer] no file transport wired');
};

const stubTransport: FileTransport = {
  ensureConnected:  notWired,
  inspectRemote:    notWired,
  putFile:          notWired,
  getFile:          notWired,
  removeRemoteTemp: notWired,
};

function humanBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v.toFixed(1)} ${units[i]}`;
}

function parseMode(mode: string | undefined): number | undefined {
  if (!mode) return undefined;
  const n = parseInt(mode.replace(/^0o/, ''), 8);
  if (!Number.isFinite(n) || n < 0 || n > 0o7777) {
    throw new Error(`[transfer] invalid mode ${mode} — expected octal, e.g. 0644 or 0755`);
  }
  return n;
}

export class TransferManager {
  private transport: FileTransport = stubTransport;

  // In-flight transfers, so Stop can abort the SFTP stream.
  private running = new Map<string, { cancelled: boolean }>();

  setTransport(transport: FileTransport): void {
    this.transport = transport;
  }

  // ─── Startup ───────────────────────────────────────────────────────────────

  init(): void {
    ensureStoreDir();

    const stale = reconcileStaleTransfers();
    if (stale > 0) console.log(`[transfer] failed ${stale} transfer(s) left over from the last run`);

    // A dropped connection kills the SFTP channel under any live transfer.
    // There is no run directory to reattach to, so they can only be failed.
    queue.on('connection:disconnected', (id: string) => this.failForConnection(id));
    queue.on('connection:error',        (id: string) => this.failForConnection(id));

    // Reclaim .part files this process never got to delete — the connection
    // died mid-upload, or Vigil restarted. Mirrors reconcileRuns in queue.ts.
    queue.on('connection:connected', (id: string) => {
      this.reconcileTempFiles(id).catch((err) => {
        console.warn(`[transfer] temp-file reconciliation failed for ${id}: ${(err as Error).message}`);
      });
    });

    console.log('[transfer] manager initialised');
  }

  private failForConnection(connectionId: string): void {
    for (const t of listTransfersForConnection(connectionId, ['RUNNING', 'APPROVED'])) {
      this.finish(t.id, 'FAILED', {
        reason: 'SESSION_LOST',
        note:   'the SSH connection dropped while the transfer was in flight — retry it',
      });
    }
  }

  // Delete leftover .part files on a connection that has just come back.
  //
  // The temp path is persisted on the transfer, so this never has to scan
  // directories or guess a name — and removeRemoteTemp refuses anything that
  // isn't shaped like one of ours.
  private async reconcileTempFiles(connectionId: string): Promise<void> {
    const stale = listTransfersWithTempFiles(connectionId);
    if (!stale.length) return;

    let reclaimed = 0;
    for (const transfer of stale) {
      // Leave a live upload's own temp file alone.
      if (this.running.has(transfer.id)) continue;

      try {
        await this.transport.removeRemoteTemp(connectionId, transfer.temp_path!);
        updateTransfer(transfer.id, { temp_path: undefined });
        reclaimed += 1;
      } catch (err) {
        // Keep the record so the next connect tries again.
        console.warn(`[transfer] could not reclaim ${transfer.temp_path}: ${(err as Error).message}`);
      }
    }

    if (reclaimed > 0) {
      console.log(`[transfer] reclaimed ${reclaimed} leftover .part file(s) on ${connectionId}`);
    }
  }

  // ─── Queries ───────────────────────────────────────────────────────────────

  list(statuses?: TransferStatus[]): Transfer[] {
    return listTransfers(statuses);
  }

  get(id: string): Transfer | undefined {
    return getTransfer(id);
  }

  active(): Transfer[] {
    return listTransfers(ACTIVE_TRANSFER_STATUSES);
  }

  // Resolve when the transfer changes state, or on timeout — same contract as
  // QueueManager.waitForChange.
  waitForChange(transferId: string, timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      const handler = (t: Transfer) => { if (t.id === transferId) done(); };
      const done = () => {
        clearTimeout(timer);
        for (const ev of CHANGE_EVENTS) queue.off(ev, handler);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      for (const ev of CHANGE_EVENTS) queue.on(ev, handler);
    });
  }

  // ─── Request / approve / reject ─────────────────────────────────────────────

  private autoApproved(conn: Connection): boolean {
    // The broad command auto-approve implies the narrow transfer one, matching
    // inputAutoApproved in queue.ts.
    return conn.auto_approve || conn.auto_approve_transfer;
  }

  async request(req: TransferRequest, source: TokenSource): Promise<Transfer> {
    const conn = getConnection(req.connection_id);
    if (!conn) throw new Error(`[transfer] connection ${req.connection_id} not found`);

    const remotePath = req.remote_path?.trim();
    if (!remotePath) throw new Error('[transfer] remote_path is required');
    parseMode(req.mode);   // validate early, before anything is persisted

    let fileName: string;
    let bytesTotal: number | undefined;

    if (req.direction === 'UPLOAD') {
      const file = getStoredFile(req.file_id);
      if (!file) throw new Error(`[transfer] file ${req.file_id} is not in the Vigil store`);
      fileName   = file.name;
      bytesTotal = file.size;
    } else {
      fileName = path.posix.basename(remotePath) || 'download';
    }

    // Look at the host before asking the operator: the approval card should say
    // what is about to be replaced, and an unintended overwrite should be
    // refused before it ever becomes a decision.
    let remoteBefore: Transfer['remote_before'];
    let resolved: string | undefined;

    try {
      const seen = await this.transport.inspectRemote(req.connection_id, remotePath);
      resolved     = seen.resolved;
      remoteBefore = seen.stat;
    } catch (err) {
      throw new Error(`[transfer] could not inspect ${remotePath}: ${(err as Error).message}`);
    }

    if (req.direction === 'UPLOAD' && remoteBefore) {
      if (remoteBefore.is_dir) {
        throw new Error(`[transfer] ${resolved} is a directory — give the full destination path`);
      }
      if (!req.overwrite) {
        throw new Error(
          `[transfer] ${resolved} already exists (${humanBytes(remoteBefore.size)}, `
          + `mode ${remoteBefore.mode}, modified ${remoteBefore.mtime}). `
          + 'Pass overwrite: true if you really mean to replace it.',
        );
      }
    }

    if (req.direction === 'DOWNLOAD') {
      if (!remoteBefore)       throw new Error(`[transfer] ${resolved} does not exist`);
      if (remoteBefore.is_dir) throw new Error(`[transfer] ${resolved} is a directory — transfer one file at a time`);
      bytesTotal = remoteBefore.size;
    }

    const transfer = createTransfer({
      direction:     req.direction,
      connection_id: req.connection_id,
      source,
      description:   req.description,
      file_id:       req.direction === 'UPLOAD' ? req.file_id : undefined,
      file_name:     fileName,
      remote_path:   remotePath,
      resolved_remote_path: resolved,
      mode:          req.mode,
      overwrite:     req.overwrite   ?? false,
      create_dirs:   req.create_dirs ?? false,
      bytes_total:   bytesTotal,
      remote_before: remoteBefore,
    });

    queue.emit('transfer:created', transfer);

    // The operator's own transfers run straight away; the AI's wait unless the
    // connection says otherwise.
    if (source === 'AI' && !this.autoApproved(conn)) return transfer;
    return this.approve(transfer.id);
  }

  async approve(id: string): Promise<Transfer> {
    const transfer = this.require(id, 'PENDING_APPROVAL');
    const approved = updateTransfer(id, { status: 'APPROVED', approved_at: new Date().toISOString() });
    queue.emit('transfer:approved', approved);

    // Run in the background: approve() returns as soon as it's accepted, and
    // progress arrives over the socket, exactly like an approved command batch.
    void this.run(approved).catch((err) => {
      console.error(`[transfer] ${id} failed unexpectedly: ${(err as Error).message}`);
    });

    return approved;
  }

  reject(id: string, humanNote?: string): Transfer {
    this.require(id, 'PENDING_APPROVAL');
    const rejected = updateTransfer(id, {
      status:       'REJECTED',
      completed_at: new Date().toISOString(),
      error:        { reason: 'REJECTED', human_note: humanNote },
    });
    queue.emit('transfer:rejected', rejected);
    queue.emit('transfer:failed', rejected);
    return rejected;
  }

  // Withdraw a pending transfer, or abort one in flight.
  async stop(id: string, cause: TokenSource = 'HUMAN'): Promise<Transfer> {
    const transfer = getTransfer(id);
    if (!transfer) throw new Error(`[transfer] ${id} not found`);

    if (transfer.status === 'PENDING_APPROVAL') {
      return this.reject(id, cause === 'AI' ? 'withdrawn by the AI' : 'cancelled by the operator');
    }

    if (transfer.status === 'APPROVED' || transfer.status === 'RUNNING') {
      const live = this.running.get(id);
      if (live) live.cancelled = true;
      return this.finish(id, 'STOPPED', { reason: 'STOPPED', stopped_by: cause });
    }

    throw new Error(`[transfer] ${id} is already ${transfer.status}`);
  }

  // ─── Execution ─────────────────────────────────────────────────────────────

  private async run(transfer: Transfer): Promise<void> {
    const { id, connection_id: connectionId } = transfer;
    const state = { cancelled: false };
    this.running.set(id, state);

    const started = updateTransfer(id, { status: 'RUNNING' });
    queue.emit('transfer:started', started);

    // Progress is high-frequency, so it's throttled and ships only the counts —
    // every other transfer event carries the whole record.
    let lastEmit = 0;
    let lastBytes = 0;
    const onProgress = (done: number, total: number) => {
      lastBytes = done;
      const nowMs = Date.now();
      if (nowMs - lastEmit < config.transferProgressMs) return;
      lastEmit = nowMs;
      queue.emit('transfer:progress', { id, bytes_done: done, bytes_total: total || transfer.bytes_total });
    };
    const isCancelled = () => state.cancelled;

    try {
      if (transfer.direction === 'UPLOAD') {
        if (!transfer.file_id) throw new Error('upload has no file in the store');
        try {
          await this.transport.putFile(connectionId, storePath(transfer.file_id), transfer.remote_path, {
            mode:       parseMode(transfer.mode),
            createDirs: transfer.create_dirs,
            overwrite:  transfer.overwrite,
            onProgress,
            isCancelled,
            // Persisted before any bytes move, so a leftover .part file can be
            // reclaimed on the next connect even if this process dies here.
            onTemp: (tempPath) => updateTransfer(id, { temp_path: tempPath }),
          });
        } catch (err) {
          // Keep the path on the record only while a .part file is really still
          // out there; anything else (a failed mkdir, an already-deleted temp)
          // has nothing to reclaim.
          const leftBehind = (err as { tempRemoved?: boolean }).tempRemoved === false;
          if (!leftBehind) updateTransfer(id, { temp_path: undefined });
          throw err;
        }
        // The rename consumed it.
        updateTransfer(id, { temp_path: undefined });
      } else {
        // Land the bytes directly in the store, then register them so the
        // file's size and digest describe what actually arrived.
        const fileId = uuidv4();
        ensureStoreDir();
        try {
          await this.transport.getFile(connectionId, transfer.remote_path, storePath(fileId), {
            onProgress,
            isCancelled,
          });
        } catch (err) {
          // Nothing registered it yet, so a partial file would just sit there.
          await discardBytes(fileId).catch(() => {});
          throw err;
        }
        const stored = await adoptFile(fileId, transfer.file_name, {
          origin:        'DOWNLOAD',
          connection_id: connectionId,
          remote_path:   transfer.resolved_remote_path ?? transfer.remote_path,
        });
        queue.emit('file:created', stored);
        updateTransfer(id, { file_id: stored.id, bytes_total: stored.size });
      }

      if (state.cancelled) {
        this.finish(id, 'STOPPED', { reason: 'STOPPED', stopped_by: 'HUMAN' });
        return;
      }

      const done = updateTransfer(id, {
        status:       'COMPLETED',
        bytes_done:   lastBytes || transfer.bytes_total || 0,
        completed_at: new Date().toISOString(),
      });
      this.running.delete(id);
      this.log(done);
      queue.emit('transfer:completed', done);
    } catch (err) {
      this.running.delete(id);
      const message = (err as Error).message;

      // A cancelled transfer surfaces as a stream error; report the Stop.
      if (state.cancelled || /cancelled/i.test(message)) {
        this.finish(id, 'STOPPED', { reason: 'STOPPED', stopped_by: 'HUMAN' });
        return;
      }
      this.finish(id, 'FAILED', { reason: 'EXEC_FAILURE', note: message });
    }
  }

  // Single terminal writer: persist, log, emit. Idempotent, because a Stop and
  // the resulting stream error both land here.
  private finish(id: string, status: TransferStatus, error: Transfer['error']): Transfer {
    const current = getTransfer(id);
    if (!current) throw new Error(`[transfer] ${id} not found`);
    if (TERMINAL_TRANSFER_STATUSES.includes(current.status)) return current;

    this.running.delete(id);
    const done = updateTransfer(id, {
      status,
      error,
      completed_at: new Date().toISOString(),
    });
    this.log(done);
    queue.emit('transfer:failed', done);
    return done;
  }

  // Transfers belong in the same audit trail as commands.
  private log(transfer: Transfer): void {
    const target = transfer.resolved_remote_path ?? transfer.remote_path;
    const arrow  = transfer.direction === 'UPLOAD' ? '→' : '←';
    const verb   = transfer.direction === 'UPLOAD' ? 'put' : 'get';
    const size   = transfer.bytes_total !== undefined ? `, ${humanBytes(transfer.bytes_total)}` : '';
    const mode   = transfer.mode ? `, mode ${transfer.mode}` : '';

    logSessionEvent({
      connection_id: transfer.connection_id,
      command:       `[sftp] ${verb} ${transfer.file_name} ${arrow} ${target} (${transfer.status}${size}${mode})`,
      output:        transfer.error ? undefined : `${transfer.bytes_done} bytes`,
      stderr:        transfer.error?.note ?? transfer.error?.human_note,
      source:        transfer.source,
    });
  }

  private require(id: string, status: TransferStatus): Transfer {
    const transfer = getTransfer(id);
    if (!transfer) throw new Error(`[transfer] ${id} not found`);
    if (transfer.status !== status) {
      throw new Error(`[transfer] ${id} is ${transfer.status}, expected ${status}`);
    }
    return transfer;
  }
}

export const transfers = new TransferManager();
