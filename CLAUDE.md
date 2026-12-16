# Vigil SCC — Claude Code Context

## What this is

Vigil SCC (SSH Command Center) is a **human-on-the-loop** command execution platform.
An AI agent (Claude) submits shell commands to remote servers via MCP tools. A human
operator watches in real time via a web UI and approves or rejects commands before
they execute. The human can also inject commands directly into the session.

Files move the same way: the AI (or the operator, via a drag-drop Files pane) stages a
file in Vigil and proposes an SFTP upload or download, which the operator approves before
any bytes touch the host.

This project is being developed iteratively. Claude Code should read this file in full
before making any changes, and update it when significant decisions are made or
features are completed.

---

## Architecture

```
Claude (AI) ──MCP──► Vigil Server (Node.js)
                           │
                    ┌──────┴──────┐
                    │             │
               Token Store    SSH Registry
               + File Store   (ssh2 persistent shells
               (SQLite+disk)   + an SFTP channel per transfer)
                    │             │
               Queue Engine       │
               (EventEmitter)     │
                    │             │
               WebSocket bridge   │
                    │             │
               Web UI (React) ◄───┘
               Approve / Reject / Inject / Manage
               Files pane: drag-drop in, download out, send to host
```

**Two HTTP servers:**
- Port 3000 — Web UI + REST API + Socket.io
- Port 3001 — MCP endpoint (StreamableHTTP transport)

**Token lifecycle:**
```
PENDING_APPROVAL → APPROVED → RUNNING ⇄ WAITING_FOR_INPUT
                ↘ REJECTED            ↘ COMPLETED
                                      ↘ FAILED (EXEC_FAILURE | STOPPED | TIMEOUT |
                                                CONNECTION_ERROR | SESSION_LOST | SERVER_RESTART)
```

**Transfer lifecycle** (a sibling record to the token, approved the same way):
```
PENDING_APPROVAL → APPROVED → RUNNING → COMPLETED
                ↘ REJECTED            ↘ FAILED (EXEC_FAILURE | SESSION_LOST | SERVER_RESTART)
                                      ↘ STOPPED (operator cancelled mid-flight)
```

---

## Tech Stack

| Layer | Choice | Notes |
|---|---|---|
| Runtime | Node.js + TypeScript | ESM modules (`"type": "module"`) |
| MCP | `@modelcontextprotocol/sdk` v1.29.0 | StreamableHTTP transport |
| SSH | `ssh2` | Persistent shell sessions, no PTY (`client.shell(false, ...)`) unless the connection has `pty` |
| DB | `better-sqlite3` | WAL mode, JSON columns for commands/error/mutations |
| HTTP | Express | Two separate Express apps (web + MCP) |
| Realtime | Socket.io | Queue events bridge to UI |
| UI | React + Vite | TypeScript, no Tailwind (plain CSS custom properties) |
| Terminal | `xterm.js` | Installed, not yet wired |
| Files | `ssh2` SFTP | Own channel per transfer; no multipart dep (raw `PUT` streams to disk) |

**Important SSH decision:** Shell sessions use `client.shell(false, ...)` (no PTY).
This prevents the terminal driver echoing input commands back into the output stream,
which previously caused the sentinel to match prematurely on the command echo.
Without PTY, `isatty()` returns false so programs output in non-interactive mode —
desirable for clean parseable output.

**Important execution decision — tracked runs:** Every command runs out of a run
directory on the remote host (`$VIGIL_REMOTE_DIR/<token_id>-<index>/`, default
`$HOME/.vigil/runs`) holding a stdin FIFO (`in`), output log (`out`), `exit`, and
`shell`/`holder` pids. The command still runs in the persistent shell's foreground
(inside a `__vigil_run` shell function, so cwd/env persist), but its stdout+stderr go
to `out` (followed with `tail -f` over a side exec channel) and its stdin comes from
the FIFO. Consequences:
- Output survives a dropped channel or a Vigil restart → Vigil **reattaches** on
  startup / reconnect (`QueueManager.init()`, `recoverCommand()`).
- Input is written to the FIFO over a separate channel, so it can never be executed
  by the shell (the old "prompt swallows the next queued command" wedge).
- The run dir path is persisted on the command (`commands[i].remote_run`).
- If the run dir can't be created, the command falls back to the untracked
  channel wrapper (no input, no recovery).

**Important PTY decision — per-connection PTY shells:** Tools that negotiate terminal
modes themselves (`asciinema rec`, `script`) desync a no-PTY shell — every later command on the
connection came back exit 0 with empty output until reconnect. Connections with `pty` enabled
(operator toggle in the connection modal; changing it reconnects) open their persistent shell
with a real PTY instead, so a series of commands still shares cwd/env:
- `PTY_HANDSHAKE_LINE` makes the interactive login shell scriptable: `stty -echo`, readline/ZLE
  off (they echo input themselves), `set +m` (commands stay in the shell's process group so Stop
  works unchanged), no prompts/history, `ignoreeof`.
- Commands run in `CommandRun` mode `pty` via `ptyCommandLine()`: no run dir (it would take stdio
  off the terminal), output comes back over the shell stream like `untracked`. The line starts with
  Ctrl+U (drops a stray partial input line) and ends with `stty sane -echo` before the END marker,
  so a command that re-enables echo can't leak our next line into output. Sentinel regexes need
  digits, so an echoed wrapper line can never match.
- Canonical-mode lines cap at 4095 bytes: commands with a line over `PTY_MAX_LINE_BYTES` (3900)
  are refused in `SshRegistry.exec()`.
- Input is typed into the terminal (newline → CR, EOF → Ctrl+D); stdin probe looks for a process
  blocked reading a tty (`probeStdin(..., 'tty')`).
- Trade-offs: stdout+stderr merged; no recovery after restart/disconnect; input sent just as a
  command exits can reach the shell.
Terminal size/type: `PTY_COLS`/`PTY_ROWS`/`PTY_TERM` (80×24, xterm-256color).

**Important stop decision:** There is no timeout by default (`CMD_TIMEOUT_MS=0`).
Stopping (UI Stop button, `vigil_cancel`, or `timeout_seconds`) sends SIGINT to the
shell plus SIGINT → SIGTERM → SIGKILL to the shell's descendants (found via `ps`/`/proc`
from a side channel). While a command runs the shell has `trap 'return 130' INT`, so
loops and builtins that execute in the shell itself are aborted without killing the
shell; between commands the shell has `trap : INT`. Only if the command survives
SIGKILL is the session torn down. **Never release the session lock on timeout** —
that was the original 30s wedge bug: the command kept running while the next one was
written into the same shell.

**Important transfer decision — SFTP on its own channel:** Files move over
`client.sftp()`, never through the shell. That means no `sq()` quoting and no injection
surface (paths are protocol fields, not words in a command line), stdout caps don't
truncate reads, binary survives, and a transfer neither disturbs the persistent shell's
cwd/env nor queues behind a running command — `assertIdle` deliberately does not apply.
Consequences and gotchas:
- **Uploads are atomic.** The bytes go to `<dir>/.<base>.vigil-<rand>.part`, then
  `posix-rename` (falling back to `unlink` + `rename`) swaps it in. The destination is
  only ever a whole file — these are scripts and configs the operator will source or run.
- **Cancelling has to settle the promise itself.** `sftp.end()` stops a transfer but ssh2
  then never calls `fastPut`/`fastGet`'s completion callback, so `stepFor` rejects a raced
  cancellation promise. Without that the upload promise hangs forever and the `.part` file
  is never cleaned up.
- **Temp cleanup needs a fresh channel.** The cancel already destroyed the one the upload
  ran on, so `SshRegistry.putFile` reopens SFTP to unlink the `.part` file.
- **Leftovers are reclaimed on reconnect.** The `.part` path is persisted on the transfer
  (`temp_path`) before any bytes move, so an upload killed by a dropped connection or a
  restart can be cleaned up later without scanning directories or guessing names:
  `TransferManager.reconcileTempFiles()` runs on `connection:connected`, mirroring
  `reconcileRuns` in queue.ts. The column is cleared as soon as the file is renamed into
  place or deleted, so the list only ever holds genuine leftovers, and
  `removeRemoteTemp()` refuses any path that doesn't match the `.vigil-<rand>.part` shape
  (`isVigilTempPath`) — the same instinct as "never `rm -rf` run dirs".
- **Never `ext_openssh_expandPath`.** In ssh2 1.17 it answers "No response from server"
  even where the server advertises it, and leaves the channel desynchronised so every
  later request on it hangs. `resolveRemotePath` uses `realpath('.')` instead.
  (`ext_openssh_rename` is fine, and both extension methods throw *synchronously* when
  unsupported — not via callback.)
- **Overwrites are opt-in.** An upload onto an existing path is refused unless
  `overwrite: true`, and the refusal names the existing size, mode and mtime. The stat is
  kept on the transfer as `remote_before` so the approval card can show what is at risk.
- No resume: a transfer cut off by a dropped connection or a restart is failed, not
  reattached.

**Important MCP decision:** One `McpServer` instance per transport session.
The SDK enforces 1:1 between McpServer and transport. `createMcpServer()` is a
factory in `src/mcp/server.ts`.

---

## Project Structure

```
vigil-scc/
├── src/
│   ├── index.ts          Entry point — bootstraps DB, queue, SSH, starts both servers
│   ├── config.ts         Env-backed config getters (read lazily)
│   ├── mcp/
│   │   ├── server.ts     McpServer factory + all tool/resource definitions
│   │   ├── router.ts     Express router, StreamableHTTP session management
│   │   └── index.ts      Barrel
│   ├── ssh/
│   │   ├── registry.ts       SshRegistry (CommandRunner) — maps connection → ShellSession + CommandRun
│   │   ├── shell-session.ts  ShellSession — ssh2 client + persistent shell (no PTY unless conn.pty), handshake, side exec channels
│   │   ├── command-run.ts    CommandRun — one command's lifecycle: wrapper, tail, stop escalation, stdin probe
│   │   ├── shell-protocol.ts Pure text written to the shell (handshake, run wrapper) + marker parsers
│   │   ├── remote-ops.ts     Side-channel helper scripts + parsing (inspect, signal, probe, input, list, cleanup)
│   │   ├── file-ops.ts       SFTP ops (resolve, stat, mkdirp, atomic upload, download) — no shell
│   │   ├── output-buffer.ts  Capped/decoded command output, prompt extraction
│   │   └── index.ts          Singleton + wires runner/transport into queue + transfers
│   ├── queue/
│   │   ├── types.ts      All shared TypeScript interfaces
│   │   ├── store.ts      SQLite CRUD — tokens, connections, session_events, stored_files, transfers
│   │   ├── queue.ts      QueueManager (EventEmitter) — enqueue/approve/exec/stop/input/recovery
│   │   └── index.ts      Barrel
│   ├── files/
│   │   └── store.ts      File store on disk — streamed ingest + sha256, mime sniff, local-path allowlist
│   ├── transfer/
│   │   ├── manager.ts    TransferManager — request/approve/reject/stop, progress, SFTP execution
│   │   └── index.ts      Barrel
│   └── api/
│       └── router.ts     REST API — tokens, connections, orphans, files, transfers
├── client/               React app (Vite)
│   └── src/
│       ├── App.tsx        Main layout, socket.io, state
│       ├── types.ts       Client-side type mirrors
│       ├── index.css      Design system (CSS custom properties)
│       └── components/
│           ├── Sidebar.tsx       Connection list
│           ├── TokenCard.tsx     Queue item with approve/reject/stop
│           ├── TokenDetail.tsx   Live output, Stop, input panel, AI input approvals
│           ├── TransferCard.tsx  Transfer in the queue — overwrite warning, progress, approve/reject/stop
│           └── FilesModal.tsx    File store — drag-drop upload, download, "send to host"
├── data/                 SQLite DB (gitignored)
│   └── files/            File store bytes, one file per id (gitignored)
├── certs/                mkcert TLS certs for HTTPS MCP (gitignored)
├── .env                  Local config (copy from .env.example)
└── docker-compose.yml
```

---

## Running Locally (WSL)

```bash
npm run up           # server (:3000 web, :3001 mcp, auto-reload) + Vite UI (:5173)
npm run up:prod      # build both, serve UI + API from :3000
```

On Windows, `Vigil.cmd` (repo root) runs `scripts/vigil.sh dev --open` inside WSL.

`scripts/vigil.sh` loads Node 20+ via nvm when the shell's node is older, runs
`npm install` when `node_modules` is missing or older than the lockfile, creates `.env`,
refuses to start if a port is taken, and supervises both processes: each runs in its
own session (process group) with a watchdog, so Ctrl+C, one service exiting, or the
launcher being killed stops everything. `.gitattributes` keeps `*.sh` LF and `*.cmd` CRLF.
When the repo is on a Windows drive (`/mnt/*`) nodemon runs with `--legacy-watch`:
inotify events don't cross into WSL2 there, so file watching must poll.

Manual equivalent: `npm run dev` in the root and `npm run dev` in `client/`.

**Claude Desktop / Claude Code MCP config:**
```json
{
  "mcpServers": {
    "vigil-scc": {
      "command": "npx",
      "args": ["mcp-remote", "http://localhost:3001/mcp"]
    }
  }
}
```

**Debug SSH output:** Add `DEBUG_SSH=true` to `.env` to log raw shell data.

**File transfer env vars** (see `.env.example`): `FILE_STORE_DIR`, `FILE_MAX_BYTES`,
`FILE_INLINE_MAX_BYTES`, `TRANSFER_PROGRESS_MS`, and `FILE_LOCAL_ROOTS` — a
semicolon-separated allowlist of directories `vigil_upload`'s `local_path` may read.
It is **empty by default**, which disables `local_path`: the MCP port has no auth, so an
unrestricted local path would be an arbitrary-file-read of the Vigil host. Windows-style
paths are translated to `/mnt/<drive>/…` when Vigil runs on Linux, and `realpath` is
resolved before the allowlist check so a symlink can't escape a root.

## Running in Docker

`docker compose up -d --build`. The image is Debian-based (`node:20-bookworm-slim`),
not alpine: `better-sqlite3` has no musl prebuild for Node 20, and alpine has no
toolchain for the node-gyp fallback. The `deps` stage carries python3/make/g++ as a
fallback; the runner copies pruned `node_modules` from it rather than re-running
`npm ci`. Vigil has no auth — if the container is reachable beyond localhost, restrict
3000/3001 at the host firewall. Note Docker-published ports bypass ufw; on a ufw host
use `network_mode: host` (compose override) so the INPUT rules apply.

**Execution env vars** (see `.env.example`): `CMD_TIMEOUT_MS` (0 = none), `PTY_COLS`, `PTY_ROWS`, `PTY_TERM`,
`INTERRUPT_GRACE_MS`, `INPUT_IDLE_MS`, `OUTPUT_MAX_BYTES`, `VIGIL_REMOTE_DIR`,
`RECOVERY_TIMEOUT_MS`, `SSH_KEEPALIVE_INTERVAL_MS`, `SSH_KEEPALIVE_COUNT_MAX`,
`SSH_READY_TIMEOUT_MS`. Env is read lazily (ESM imports run before `dotenv.config()`).

---

## MCP Tools (what the AI can call)

| Tool | Purpose |
|---|---|
| `vigil_list_connections` | List registered SSH connections |
| `vigil_add_connection` | Register a new SSH connection |
| `vigil_enqueue` | Submit commands for human approval (optional per-command `timeout_seconds`) |
| `vigil_poll` | Check token status, partial output, `waiting_for_input`, `input_mode` |
| `vigil_wait` | Long-poll (≤50s) until the token changes state |
| `vigil_send_input` | Send stdin to a running command (needs approval unless `auto_approve`/`auto_approve_input`) |
| `vigil_queue_status` | View active queue |
| `vigil_cancel` | Withdraw a pending/queued token, or stop a running one |
| `vigil_upload` | Send a file to a host over SFTP — `content` inline, a `local_path`, or a `file_id` from the store |
| `vigil_download` | Fetch a file from a host into the Vigil store (returns text inline when small and textual) |
| `vigil_list_files` | List the Vigil file store, including files the operator dropped into the UI |
| `vigil_transfer_status` | Poll or long-poll one transfer (`bytes_done`/`bytes_total`, `is_terminal`) |
| `vigil_cancel_transfer` | Withdraw a pending transfer, or abort one in flight |

**MCP resources:** `vigil://guide` (usage guide) and `vigil://file/{id}` (the bytes of a
stored file — lets a client read a whole file without a tool call).

**Polling pattern:** The AI calls `vigil_enqueue`, receives a `token_id`, then
calls `vigil_wait` until `is_terminal: true`. If the token is `WAITING_FOR_INPUT`
and `input_mode` is `requires_approval`, the AI tells the operator what the prompt
says and what it proposes, then calls `vigil_send_input` (shows as a one-click
approval in the UI).

**Waiting-for-input detection:** after `INPUT_IDLE_MS` without output, a side-channel
probe checks whether the shell or a descendant is blocked reading the run's FIFO
(`/proc/<pid>/fd/0` + `wchan`/`syscall`); falls back to "last output line has no
newline" when `/proc` is unavailable.

---

## Database Schema

```sql
tokens (
  id, description, status, connection_id, source,
  commands TEXT (JSON),           -- Command[] (incl. timeout_seconds, remote_run)
  error TEXT (JSON),              -- TokenError | null
  session_mutations TEXT (JSON),  -- SessionMutation[]
  waiting_for_input TEXT (JSON),  -- { command_index, prompt, recent_output, since } | null
  input_requests TEXT (JSON),     -- InputRequest[] (PENDING/SENT/REJECTED/EXPIRED/FAILED)
  recovered INTEGER,              -- reattached after restart / dropped connection
  created_at, updated_at, approved_at, completed_at
)

connections (
  id, name, host, port, username,
  auth_type TEXT ('key' | 'password'),
  auto_approve INTEGER, auto_approve_input INTEGER, auto_approve_transfer INTEGER,
  pty INTEGER,        -- persistent shell runs in a real terminal
  private_key TEXT,   -- PEM content
  password TEXT,
  status, error, created_at, last_connected_at
)

stored_files (
  id,                 -- the bytes live at $FILE_STORE_DIR/<id>
  name, size, sha256, mime,
  origin TEXT ('OPERATOR' | 'INLINE' | 'LOCAL_PATH' | 'DOWNLOAD'),
  connection_id, remote_path,   -- set for DOWNLOAD: where it came from
  created_at
)

transfers (
  id, direction TEXT ('UPLOAD' | 'DOWNLOAD'), connection_id, source, description,
  status TEXT,                  -- TransferStatus
  file_id, file_name,
  remote_path, resolved_remote_path,
  mode, overwrite INTEGER, create_dirs INTEGER,
  bytes_total, bytes_done,
  remote_before TEXT (JSON),    -- RemoteStat | null — what an upload is about to replace
  temp_path,                    -- in-flight .part file; reclaimed on next connect
  error TEXT (JSON),            -- TokenError | null
  created_at, updated_at, approved_at, completed_at
)

session_events (
  id, connection_id, token_id,
  command, output, stderr, exit_code,
  source TEXT ('AI' | 'HUMAN'),
  created_at
)
```

---

## Known Issues / Bugs

- The persistent shell must be POSIX-like (bash/zsh/dash); fish is not supported
- Stop/probe/input rely on `ps` or `/proc`, `mkfifo`, `tail -f` on the host
- Processes running as root under `sudo` may refuse signals — Stop then ends in a session reset
- PTY connections merge stderr into output, refuse command lines over 3900 bytes, and can't recover in-flight commands
- `read -p` prompts aren't printed without a tty, so builtin prompts show no prompt text
- A command that resets the shell's INT trap (`trap - INT`) makes Stop kill the shell (session reset)
- File transfers can't resume: one interrupted by a dropped connection or a Vigil restart
  is failed, not reattached (its `.part` file is reclaimed on the next connect, so nothing
  is left on the host, but the bytes transfer again from scratch)
- One file per transfer — no directories, no recursion, no globs
- No remote file browser; the AI names remote paths and the operator types them
- No terminal pane (xterm.js installed but not wired)
- No browser notifications
- On restart / reconnect, shell state (cwd, env) is lost; in-flight runs are reattached but
  the rest of their batch is not run (`SESSION_LOST`)
- Connections table stores passwords in plaintext — acceptable for homelab, needs encryption for production

---

## Key Conventions

- All TypeScript files use `.js` extension in imports (NodeNext module resolution)
- `better-sqlite3` operations are synchronous — no async/await in store functions
- Queue events are emitted via `queue` (EventEmitter) and bridged to Socket.io in `index.ts`
- New SSH connections lazy-connect on first `exec()` call
- The `QueueManager` uses per-connection FIFOs (`connectionQueues` map) — one batch runs per connection at a time
- The queue talks to SSH only through the `CommandRunner` interface (`queue/types.ts`);
  transfers go through the sibling `FileTransport` interface, which `SshRegistry` also
  implements. They are separate because SFTP shares none of the run-directory,
  stop-escalation or recovery machinery that commands need
- `TransferManager` is a sibling of `QueueManager`, not part of it, so transfers never
  enter `connectionQueues`/`busyConnections`. It emits through the `queue` EventEmitter,
  which doubles as the app-wide bus (as `ssh/index.ts` already does for `connection:*`),
  so only `bridgedEvents` in `index.ts` needs the new names
- `transfers.init()` runs after `queue.init()`; it fails any `APPROVED`/`RUNNING` transfer
  left by a restart (`reconcileStaleTransfers()`) — SFTP has no run dir to reattach to —
  and subscribes to `connection:connected` to reclaim leftover `.part` files
- File uploads from the browser are a raw `PUT` with the body streamed to disk, not
  multipart: `express.json()` ignores `application/octet-stream`, so no upload middleware
  is needed and nothing is buffered in memory
- `index.ts` must call `initSsh()` before `queue.init()`: init reattaches in-flight runs
- On startup APPROVED tokens are marked FAILED (`reconcileStaleTokens()`); RUNNING/WAITING tokens
  with a `remote_run` are reattached, others fail with SERVER_RESTART
- On every connect, finished run dirs no token owns are collected (late results attached to
  SESSION_LOST tokens) and deleted; live ones are listed at `GET /api/connections/:id/orphans`
- Never `rm -rf` run dirs — `cleanupRun()` deletes the known files and `rmdir`s
