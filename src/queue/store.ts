import Database from 'better-sqlite3';
import { v4 as uuidv4 } from 'uuid';
import path from 'path';
import fs from 'fs';
import type {
  StoredFile,
  Transfer,
  TransferStatus,
  Token,
  TokenStatus,
  TokenError,
  Command,
  SessionMutation,
  InputRequest,
  WaitingForInput,
  Connection,
  SessionEvent,
  TokenSource,
} from './types.js';

let db: Database.Database;

// ─── Init ─────────────────────────────────────────────────────────────────────

export function initDb(): void {
  const dbPath = process.env.DB_PATH ?? './data/vigil.db';
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  db.exec(`
    CREATE TABLE IF NOT EXISTS tokens (
      id               TEXT PRIMARY KEY,
      description      TEXT NOT NULL,
      status           TEXT NOT NULL DEFAULT 'PENDING_APPROVAL',
      connection_id    TEXT NOT NULL,
      source           TEXT NOT NULL DEFAULT 'AI',
      commands         TEXT NOT NULL DEFAULT '[]',
      error            TEXT,
      session_mutations TEXT NOT NULL DEFAULT '[]',
      created_at       TEXT NOT NULL,
      updated_at       TEXT NOT NULL,
      approved_at      TEXT,
      completed_at     TEXT
    );

    CREATE TABLE IF NOT EXISTS connections (
      id                TEXT PRIMARY KEY,
      name              TEXT NOT NULL UNIQUE,
      host              TEXT NOT NULL,
      port              INTEGER NOT NULL DEFAULT 22,
      username          TEXT NOT NULL,
      auth_type         TEXT NOT NULL DEFAULT 'key',
      private_key       TEXT,
      password          TEXT,
      auto_approve      INTEGER NOT NULL DEFAULT 0,
      status            TEXT NOT NULL DEFAULT 'DISCONNECTED',
      error             TEXT,
      created_at        TEXT NOT NULL,
      last_connected_at TEXT
    );

    CREATE TABLE IF NOT EXISTS session_events (
      id            TEXT PRIMARY KEY,
      connection_id TEXT NOT NULL,
      token_id      TEXT,
      command       TEXT NOT NULL,
      output        TEXT,
      stderr        TEXT,
      exit_code     INTEGER,
      source        TEXT NOT NULL,
      created_at    TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS stored_files (
      id            TEXT PRIMARY KEY,
      name          TEXT NOT NULL,
      size          INTEGER NOT NULL,
      sha256        TEXT NOT NULL,
      mime          TEXT,
      origin        TEXT NOT NULL,
      connection_id TEXT,
      remote_path   TEXT,
      created_at    TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS transfers (
      id             TEXT PRIMARY KEY,
      direction      TEXT NOT NULL,
      connection_id  TEXT NOT NULL,
      source         TEXT NOT NULL DEFAULT 'AI',
      description    TEXT,
      status         TEXT NOT NULL DEFAULT 'PENDING_APPROVAL',
      file_id        TEXT,
      file_name      TEXT NOT NULL,
      remote_path    TEXT NOT NULL,
      resolved_remote_path TEXT,
      mode           TEXT,
      overwrite      INTEGER NOT NULL DEFAULT 0,
      create_dirs    INTEGER NOT NULL DEFAULT 0,
      bytes_total    INTEGER,
      bytes_done     INTEGER NOT NULL DEFAULT 0,
      remote_before  TEXT,
      temp_path      TEXT,
      error          TEXT,
      created_at     TEXT NOT NULL,
      updated_at     TEXT NOT NULL,
      approved_at    TEXT,
      completed_at   TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_tokens_status        ON tokens(status);
    CREATE INDEX IF NOT EXISTS idx_tokens_connection    ON tokens(connection_id);
    CREATE INDEX IF NOT EXISTS idx_session_events_conn  ON session_events(connection_id);
    CREATE INDEX IF NOT EXISTS idx_transfers_status     ON transfers(status);
    CREATE INDEX IF NOT EXISTS idx_transfers_connection ON transfers(connection_id);
  `);

  // Migrations — safe to run on every startup.
  const migrations = [
    `ALTER TABLE connections ADD COLUMN auto_approve INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE connections ADD COLUMN auto_approve_input INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE tokens ADD COLUMN waiting_for_input TEXT`,
    `ALTER TABLE tokens ADD COLUMN input_requests TEXT NOT NULL DEFAULT '[]'`,
    `ALTER TABLE tokens ADD COLUMN recovered INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE connections ADD COLUMN pty INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE connections ADD COLUMN auto_approve_transfer INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE transfers ADD COLUMN temp_path TEXT`,
  ];
  for (const sql of migrations) {
    try { db.exec(sql); } catch { /* column already exists */ }
  }

  console.log(`[db] initialised → ${dbPath}`);
}

export function getDb(): Database.Database {
  if (!db) throw new Error('[db] not initialised — call initDb() first');
  return db;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function now(): string {
  return new Date().toISOString();
}

function rowToToken(row: Record<string, unknown>): Token {
  return {
    id:               row.id as string,
    description:      row.description as string,
    status:           row.status as TokenStatus,
    connection_id:    row.connection_id as string,
    source:           row.source as TokenSource,
    commands:         JSON.parse(row.commands as string),
    error:            row.error ? JSON.parse(row.error as string) : undefined,
    session_mutations: JSON.parse(row.session_mutations as string),
    waiting_for_input: row.waiting_for_input ? JSON.parse(row.waiting_for_input as string) : undefined,
    input_requests:   row.input_requests ? JSON.parse(row.input_requests as string) : [],
    recovered:        Boolean(row.recovered),
    created_at:       row.created_at as string,
    updated_at:       row.updated_at as string,
    approved_at:      row.approved_at as string | undefined,
    completed_at:     row.completed_at as string | undefined,
  };
}

// ─── Token CRUD ───────────────────────────────────────────────────────────────

export function createToken(
  params: Pick<Token, 'description' | 'connection_id' | 'source' | 'commands'>
): Token {
  const token: Token = {
    id:               uuidv4(),
    description:      params.description,
    status:           'PENDING_APPROVAL',
    connection_id:    params.connection_id,
    source:           params.source,
    commands:         params.commands,
    session_mutations: [],
    input_requests:   [],
    created_at:       now(),
    updated_at:       now(),
  };

  getDb().prepare(`
    INSERT INTO tokens
      (id, description, status, connection_id, source, commands, session_mutations, created_at, updated_at)
    VALUES
      (@id, @description, @status, @connection_id, @source, @commands, @session_mutations, @created_at, @updated_at)
  `).run({
    ...token,
    commands:          JSON.stringify(token.commands),
    session_mutations: JSON.stringify(token.session_mutations),
  });

  return token;
}

export function getToken(id: string): Token | undefined {
  const row = getDb().prepare('SELECT * FROM tokens WHERE id = ?').get(id) as
    Record<string, unknown> | undefined;
  return row ? rowToToken(row) : undefined;
}

export function listTokens(statuses?: TokenStatus[]): Token[] {
  const rows = statuses?.length
    ? getDb()
        .prepare(`SELECT * FROM tokens WHERE status IN (${statuses.map(() => '?').join(',')}) ORDER BY created_at DESC`)
        .all(...statuses) as Record<string, unknown>[]
    : getDb()
        .prepare('SELECT * FROM tokens ORDER BY created_at DESC')
        .all() as Record<string, unknown>[];

  return rows.map(rowToToken);
}

export function updateTokenStatus(
  id: string,
  status: TokenStatus,
  extra: { approved_at?: string; completed_at?: string } = {}
): void {
  getDb().prepare(`
    UPDATE tokens
    SET status = @status, updated_at = @updated_at
      ${extra.approved_at  ? ', approved_at  = @approved_at'  : ''}
      ${extra.completed_at ? ', completed_at = @completed_at' : ''}
    WHERE id = @id
  `).run({ id, status, updated_at: now(), ...extra });
}

export function updateTokenError(id: string, error: TokenError): void {
  getDb().prepare(`
    UPDATE tokens SET error = @error, updated_at = @updated_at WHERE id = @id
  `).run({ id, error: JSON.stringify(error), updated_at: now() });
}

export function updateCommand(
  tokenId: string,
  commandIndex: number,
  patch: Partial<Pick<Command, 'output' | 'stderr' | 'exit_code' | 'executed_at' | 'completed_at' | 'remote_run'>>
): void {
  const token = getToken(tokenId);
  if (!token) throw new Error(`[db] token ${tokenId} not found`);

  const commands = token.commands.map((cmd) =>
    cmd.index === commandIndex ? { ...cmd, ...patch } : cmd
  );

  getDb().prepare(`
    UPDATE tokens SET commands = @commands, updated_at = @updated_at WHERE id = @id
  `).run({ id: tokenId, commands: JSON.stringify(commands), updated_at: now() });
}

export function addSessionMutation(tokenId: string, mutation: SessionMutation): void {
  const token = getToken(tokenId);
  if (!token) throw new Error(`[db] token ${tokenId} not found`);

  const mutations = [...token.session_mutations, mutation];
  getDb().prepare(`
    UPDATE tokens SET session_mutations = @mutations, updated_at = @updated_at WHERE id = @id
  `).run({ id: tokenId, mutations: JSON.stringify(mutations), updated_at: now() });
}

export function setWaitingForInput(id: string, waiting: WaitingForInput | null): void {
  getDb().prepare(`
    UPDATE tokens SET waiting_for_input = @waiting, updated_at = @updated_at WHERE id = @id
  `).run({ id, waiting: waiting ? JSON.stringify(waiting) : null, updated_at: now() });
}

export function setInputRequests(id: string, requests: InputRequest[]): void {
  getDb().prepare(`
    UPDATE tokens SET input_requests = @requests, updated_at = @updated_at WHERE id = @id
  `).run({ id, requests: JSON.stringify(requests), updated_at: now() });
}

export function setTokenRecovered(id: string, recovered: boolean): void {
  getDb().prepare(`
    UPDATE tokens SET recovered = @recovered, updated_at = @updated_at WHERE id = @id
  `).run({ id, recovered: recovered ? 1 : 0, updated_at: now() });
}

// Mark tokens that were APPROVED (queued, never started) at shutdown as failed.
// RUNNING / WAITING_FOR_INPUT tokens are handled by run recovery in QueueManager.
export function reconcileStaleTokens(): number {
  const result = getDb().prepare(`
    UPDATE tokens
    SET status = 'FAILED',
        error  = '{"reason":"SERVER_RESTART"}',
        updated_at = ?
    WHERE status = 'APPROVED'
  `).run(now());

  return result.changes;
}

// ─── Connection CRUD ──────────────────────────────────────────────────────────

function rowToConnection(row: Record<string, unknown>): Connection {
  return {
    id:                row.id as string,
    name:              row.name as string,
    host:              row.host as string,
    port:              row.port as number,
    username:          row.username as string,
    auth_type:         row.auth_type as Connection['auth_type'],
    private_key:       row.private_key as string | undefined,
    password:          row.password as string | undefined,
    auto_approve:      Boolean(row.auto_approve),
    auto_approve_input: Boolean(row.auto_approve_input),
    auto_approve_transfer: Boolean(row.auto_approve_transfer),
    pty:               Boolean(row.pty),
    status:            row.status as Connection['status'],
    error:             row.error as string | undefined,
    created_at:        row.created_at as string,
    last_connected_at: row.last_connected_at as string | undefined,
  };
}

export function createConnection(
  params: Omit<Connection, 'id' | 'status' | 'created_at' | 'auto_approve' | 'auto_approve_input' | 'auto_approve_transfer' | 'pty'>
    & { auto_approve?: boolean; auto_approve_input?: boolean; auto_approve_transfer?: boolean; pty?: boolean }
): Connection {
  const conn: Connection = {
    id:                 uuidv4(),
    status:             'DISCONNECTED',
    created_at:         now(),
    auto_approve:       false,
    auto_approve_input: false,
    auto_approve_transfer: false,
    pty:                false,
    ...params,
  };

  const { auto_approve, auto_approve_input, auto_approve_transfer, pty, ...rest } = conn;
  getDb().prepare(`
    INSERT INTO connections
      (id, name, host, port, username, auth_type, private_key, password, auto_approve, auto_approve_input, auto_approve_transfer, pty, status, created_at)
    VALUES
      (@id, @name, @host, @port, @username, @auth_type, @private_key, @password, @auto_approve, @auto_approve_input, @auto_approve_transfer, @pty, @status, @created_at)
  `).run({
    private_key: null,
    password:    null,
    ...rest,
    auto_approve:       auto_approve ? 1 : 0,
    auto_approve_input: auto_approve_input ? 1 : 0,
    auto_approve_transfer: auto_approve_transfer ? 1 : 0,
    pty:                pty ? 1 : 0,
  });

  return conn;
}

export function getConnection(id: string): Connection | undefined {
  const row = getDb().prepare('SELECT * FROM connections WHERE id = ?').get(id) as
    Record<string, unknown> | undefined;
  return row ? rowToConnection(row) : undefined;
}

export function listConnections(): Connection[] {
  const rows = getDb().prepare('SELECT * FROM connections ORDER BY name').all() as
    Record<string, unknown>[];
  return rows.map(rowToConnection);
}

export function updateConnection(
  id: string,
  patch: Partial<Pick<Connection, 'name' | 'host' | 'port' | 'username' | 'auth_type' | 'private_key' | 'password' | 'auto_approve' | 'auto_approve_input' | 'auto_approve_transfer' | 'pty'>>
): Connection {
  const conn = getConnection(id);
  if (!conn) throw new Error(`[db] connection ${id} not found`);

  const merged = { ...conn, ...patch };

  getDb().prepare(`
    UPDATE connections
    SET name=@name, host=@host, port=@port, username=@username,
        auth_type=@auth_type, private_key=@private_key, password=@password, auto_approve=@auto_approve,
        auto_approve_input=@auto_approve_input, auto_approve_transfer=@auto_approve_transfer, pty=@pty
    WHERE id=@id
  `).run({
    id,
    name:         merged.name,
    host:         merged.host,
    port:         merged.port,
    username:     merged.username,
    auth_type:    merged.auth_type,
    private_key:  merged.private_key ?? null,
    password:     merged.password ?? null,
    auto_approve: merged.auto_approve ? 1 : 0,
    auto_approve_input: merged.auto_approve_input ? 1 : 0,
    auto_approve_transfer: merged.auto_approve_transfer ? 1 : 0,
    pty:          merged.pty ? 1 : 0,
  });

  return getConnection(id)!;
}

export function deleteConnection(id: string): void {
  getDb().prepare('DELETE FROM connections WHERE id = ?').run(id);
}

export function updateConnectionStatus(
  id: string,
  status: Connection['status'],
  extra: { error?: string; last_connected_at?: string } = {}
): void {
  getDb().prepare(`
    UPDATE connections
    SET status = @status
      ${extra.error             ? ', error = @error'                         : ', error = NULL'}
      ${extra.last_connected_at ? ', last_connected_at = @last_connected_at' : ''}
    WHERE id = @id
  `).run({ id, status, ...extra });
}

// ─── Session Events ───────────────────────────────────────────────────────────

export function logSessionEvent(event: Omit<SessionEvent, 'id' | 'created_at'>): SessionEvent {
  const full: SessionEvent = { id: uuidv4(), created_at: now(), ...event };

  // better-sqlite3 requires every named parameter to be bound.
  getDb().prepare(`
    INSERT INTO session_events (id, connection_id, token_id, command, output, stderr, exit_code, source, created_at)
    VALUES (@id, @connection_id, @token_id, @command, @output, @stderr, @exit_code, @source, @created_at)
  `).run({
    ...full,
    token_id:  full.token_id  ?? null,
    output:    full.output    ?? null,
    stderr:    full.stderr    ?? null,
    exit_code: full.exit_code ?? null,
  });

  return full;
}

export function getSessionEvents(connectionId: string, limit = 200): SessionEvent[] {
  return getDb().prepare(`
    SELECT * FROM session_events WHERE connection_id = ? ORDER BY created_at DESC LIMIT ?
  `).all(connectionId, limit) as SessionEvent[];
}

// ─── Stored Files ─────────────────────────────────────────────────────────────
// Metadata for the Vigil file store. The bytes live on disk under
// FILE_STORE_DIR named by id — see src/files/store.ts.

function rowToStoredFile(row: Record<string, unknown>): StoredFile {
  return {
    id:            row.id as string,
    name:          row.name as string,
    size:          row.size as number,
    sha256:        row.sha256 as string,
    mime:          row.mime as string | undefined,
    origin:        row.origin as StoredFile['origin'],
    connection_id: row.connection_id as string | undefined,
    remote_path:   row.remote_path as string | undefined,
    created_at:    row.created_at as string,
  };
}

export function createStoredFile(
  params: Omit<StoredFile, 'id' | 'created_at'> & { id?: string }
): StoredFile {
  const file: StoredFile = {
    created_at: now(),
    ...params,
    id: params.id ?? uuidv4(),
  };

  getDb().prepare(`
    INSERT INTO stored_files (id, name, size, sha256, mime, origin, connection_id, remote_path, created_at)
    VALUES (@id, @name, @size, @sha256, @mime, @origin, @connection_id, @remote_path, @created_at)
  `).run({
    ...file,
    mime:          file.mime          ?? null,
    connection_id: file.connection_id ?? null,
    remote_path:   file.remote_path   ?? null,
  });

  return file;
}

export function getStoredFile(id: string): StoredFile | undefined {
  const row = getDb().prepare('SELECT * FROM stored_files WHERE id = ?').get(id) as
    Record<string, unknown> | undefined;
  return row ? rowToStoredFile(row) : undefined;
}

export function listStoredFiles(limit = 200): StoredFile[] {
  const rows = getDb().prepare(
    'SELECT * FROM stored_files ORDER BY created_at DESC LIMIT ?'
  ).all(limit) as Record<string, unknown>[];
  return rows.map(rowToStoredFile);
}

export function deleteStoredFile(id: string): void {
  getDb().prepare('DELETE FROM stored_files WHERE id = ?').run(id);
}

// ─── Transfers ────────────────────────────────────────────────────────────────

function rowToTransfer(row: Record<string, unknown>): Transfer {
  return {
    id:            row.id as string,
    direction:     row.direction as Transfer['direction'],
    connection_id: row.connection_id as string,
    source:        row.source as TokenSource,
    description:   row.description as string | undefined,
    status:        row.status as TransferStatus,
    file_id:       row.file_id as string | undefined,
    file_name:     row.file_name as string,
    remote_path:   row.remote_path as string,
    resolved_remote_path: row.resolved_remote_path as string | undefined,
    mode:          row.mode as string | undefined,
    overwrite:     Boolean(row.overwrite),
    create_dirs:   Boolean(row.create_dirs),
    bytes_total:   row.bytes_total as number | undefined,
    bytes_done:    row.bytes_done as number,
    remote_before: row.remote_before ? JSON.parse(row.remote_before as string) : undefined,
    temp_path:     row.temp_path as string | undefined,
    error:         row.error         ? JSON.parse(row.error as string)         : undefined,
    created_at:    row.created_at as string,
    updated_at:    row.updated_at as string,
    approved_at:   row.approved_at as string | undefined,
    completed_at:  row.completed_at as string | undefined,
  };
}

export function createTransfer(
  params: Omit<Transfer, 'id' | 'status' | 'bytes_done' | 'created_at' | 'updated_at'>
    & { status?: TransferStatus }
): Transfer {
  const ts = now();
  const transfer: Transfer = {
    status:     'PENDING_APPROVAL',
    ...params,
    id:         uuidv4(),
    bytes_done: 0,
    created_at: ts,
    updated_at: ts,
  };

  getDb().prepare(`
    INSERT INTO transfers
      (id, direction, connection_id, source, description, status, file_id, file_name,
       remote_path, resolved_remote_path, mode, overwrite, create_dirs,
       bytes_total, bytes_done, remote_before, temp_path, error, created_at, updated_at, approved_at, completed_at)
    VALUES
      (@id, @direction, @connection_id, @source, @description, @status, @file_id, @file_name,
       @remote_path, @resolved_remote_path, @mode, @overwrite, @create_dirs,
       @bytes_total, @bytes_done, @remote_before, @temp_path, @error, @created_at, @updated_at, @approved_at, @completed_at)
  `).run({
    ...transfer,
    description:   transfer.description   ?? null,
    file_id:       transfer.file_id       ?? null,
    resolved_remote_path: transfer.resolved_remote_path ?? null,
    mode:          transfer.mode          ?? null,
    overwrite:     transfer.overwrite   ? 1 : 0,
    create_dirs:   transfer.create_dirs ? 1 : 0,
    bytes_total:   transfer.bytes_total   ?? null,
    remote_before: transfer.remote_before ? JSON.stringify(transfer.remote_before) : null,
    temp_path:     transfer.temp_path      ?? null,
    error:         transfer.error         ? JSON.stringify(transfer.error)         : null,
    approved_at:   transfer.approved_at   ?? null,
    completed_at:  transfer.completed_at  ?? null,
  });

  return transfer;
}

export function getTransfer(id: string): Transfer | undefined {
  const row = getDb().prepare('SELECT * FROM transfers WHERE id = ?').get(id) as
    Record<string, unknown> | undefined;
  return row ? rowToTransfer(row) : undefined;
}

export function listTransfers(statuses?: TransferStatus[], limit = 200): Transfer[] {
  const db = getDb();
  const placeholders = statuses?.length ? statuses.map(() => '?').join(', ') : '';
  const rows = statuses?.length
    ? db.prepare(
        `SELECT * FROM transfers WHERE status IN (${placeholders}) ORDER BY created_at DESC LIMIT ?`
      ).all(...statuses, limit)
    : db.prepare('SELECT * FROM transfers ORDER BY created_at DESC LIMIT ?').all(limit);
  return (rows as Record<string, unknown>[]).map(rowToTransfer);
}

export function listTransfersForConnection(
  connectionId: string,
  statuses: TransferStatus[]
): Transfer[] {
  const placeholders = statuses.map(() => '?').join(', ');
  const rows = getDb().prepare(
    `SELECT * FROM transfers WHERE connection_id = ? AND status IN (${placeholders})
     ORDER BY created_at DESC`
  ).all(connectionId, ...statuses) as Record<string, unknown>[];
  return rows.map(rowToTransfer);
}

// Patch a transfer in place. Only the named columns are written, so a progress
// update doesn't have to re-serialise the whole row.
export function updateTransfer(
  id: string,
  patch: Partial<Pick<Transfer,
    'status' | 'bytes_done' | 'bytes_total' | 'resolved_remote_path' |
    'remote_before' | 'temp_path' | 'error' | 'file_id' | 'approved_at' | 'completed_at'>>
): Transfer {
  const cols: string[] = ['updated_at = @updated_at'];
  const params: Record<string, unknown> = { id, updated_at: now() };

  const scalars = [
    'status', 'bytes_done', 'bytes_total', 'resolved_remote_path',
    'temp_path', 'file_id', 'approved_at', 'completed_at',
  ] as const;
  for (const key of scalars) {
    if (key in patch) {
      cols.push(`${key} = @${key}`);
      params[key] = patch[key] ?? null;
    }
  }
  for (const key of ['remote_before', 'error'] as const) {
    if (key in patch) {
      cols.push(`${key} = @${key}`);
      params[key] = patch[key] ? JSON.stringify(patch[key]) : null;
    }
  }

  getDb().prepare(`UPDATE transfers SET ${cols.join(', ')} WHERE id = @id`).run(params);

  const updated = getTransfer(id);
  if (!updated) throw new Error(`[db] transfer ${id} not found`);
  return updated;
}

// Transfers left mid-flight by a shutdown. SFTP has no run directory to
// reattach to, so they can only be failed.
export function reconcileStaleTransfers(): number {
  const ts = now();
  return getDb().prepare(`
    UPDATE transfers
    SET status = 'FAILED',
        error  = '{"reason":"SERVER_RESTART"}',
        updated_at = ?,
        completed_at = ?
    WHERE status IN ('APPROVED', 'RUNNING')
  `).run(ts, ts).changes;
}

// Transfers whose .part file may still be sitting on the host: this process
// never managed to delete it (the connection went away, or Vigil restarted).
export function listTransfersWithTempFiles(connectionId: string): Transfer[] {
  const rows = getDb().prepare(`
    SELECT * FROM transfers
    WHERE connection_id = ? AND temp_path IS NOT NULL
    ORDER BY created_at ASC
  `).all(connectionId) as Record<string, unknown>[];
  return rows.map(rowToTransfer);
}
