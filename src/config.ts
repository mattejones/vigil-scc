// Runtime configuration from the environment.
// Read lazily: ESM imports are evaluated before dotenv.config() runs in index.ts.

function envInt(name: string, fallback: number): number {
  const v = parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(v) ? v : fallback;
}

export const config = {
  // Fallback per-command timeout; 0 = none.
  get cmdTimeoutMs()        { return envInt('CMD_TIMEOUT_MS', 0); },
  // Grace period between SIGINT → SIGTERM → SIGKILL.
  get interruptGraceMs()    { return envInt('INTERRUPT_GRACE_MS', 5000); },
  // Idle time without output before probing for a stdin prompt.
  get inputIdleMs()         { return envInt('INPUT_IDLE_MS', 3000); },
  // Output kept per command (tail).
  get outputMaxBytes()      { return envInt('OUTPUT_MAX_BYTES', 2 * 1024 * 1024); },
  // How long to keep trying to reattach to a run.
  get recoveryTimeoutMs()   { return envInt('RECOVERY_TIMEOUT_MS', 5 * 60 * 1000); },
  // Terminal size and type for `pty: true` batches.
  get ptyCols()             { return envInt('PTY_COLS', 80); },
  get ptyRows()             { return envInt('PTY_ROWS', 24); },
  get ptyTerm()             { return process.env.PTY_TERM?.trim() || 'xterm-256color'; },
  get sshKeepaliveMs()     { return envInt('SSH_KEEPALIVE_INTERVAL_MS', 15000); },
  get sshKeepaliveCountMax(){ return envInt('SSH_KEEPALIVE_COUNT_MAX', 4); },
  get sshReadyTimeoutMs()   { return envInt('SSH_READY_TIMEOUT_MS', 20000); },
  // Run directory base on the remote host; $HOME etc. expand remotely.
  get remoteDir()           { return process.env.VIGIL_REMOTE_DIR?.trim() || '$HOME/.vigil/runs'; },
  get debugSsh()            { return process.env.DEBUG_SSH === 'true'; },

  // ─── File transfer ─────────────────────────────────────────────────────────
  // Where the Vigil file store keeps its bytes (one file per id).
  get fileStoreDir()        { return process.env.FILE_STORE_DIR?.trim() || './data/files'; },
  // Largest file the store will accept from any source.
  get fileMaxBytes()        { return envInt('FILE_MAX_BYTES', 256 * 1024 * 1024); },
  // Cap on content passed inline through an MCP call, and on text returned by
  // vigil_download. Bigger payloads use a local path or the download URL.
  get fileInlineMaxBytes()  { return envInt('FILE_INLINE_MAX_BYTES', 1024 * 1024); },
  // Directories vigil_upload may read a local_path from. Empty disables it:
  // the MCP port is unauthenticated, so this is opt-in.
  // Semicolon-separated — not ':', which would split Windows drive letters.
  get fileLocalRoots() {
    return (process.env.FILE_LOCAL_ROOTS ?? '')
      .split(';')
      .map((r) => r.trim())
      .filter(Boolean);
  },
  // Throttle for transfer progress events pushed to the UI.
  get transferProgressMs()  { return envInt('TRANSFER_PROGRESS_MS', 250); },
};
