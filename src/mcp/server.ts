import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createReadStream } from 'fs';
import { basename, posix } from 'path';
import { z } from 'zod';
import { config } from '../config.js';
import {
  ingestBuffer,
  ingestStream,
  looksTextual,
  readFileBytes,
  removeFile,
  resolveLocalPath,
} from '../files/store.js';
import { queue, TERMINAL_STATUSES } from '../queue/queue.js';
import {
  listConnections,
  getToken,
  listTokens,
  createConnection,
  getStoredFile,
  listStoredFiles,
} from '../queue/store.js';
import { TERMINAL_TRANSFER_STATUSES, transfers } from '../transfer/index.js';
import type { Token, Transfer } from '../queue/types.js';

// Factory — each transport connection gets its own McpServer instance.
// The SDK does not allow a single McpServer to connect to more than one transport.
export function createMcpServer(): McpServer {
  const server = new McpServer({
    name:    'vigil-scc',
    version: '0.1.0',
  });

  registerAll(server);
  return server;
}

function registerAll(mcpServer: McpServer): void {

// ─── Resource: usage guide ────────────────────────────────────────────────────

mcpServer.resource(
  'vigil-guide',
  'vigil://guide',
  { description: 'How to use Vigil SCC — read this before using any tools.' },
  async () => ({
    contents: [{
      uri:      'vigil://guide',
      mimeType: 'text/plain',
      text: `
VIGIL SSH COMMAND CENTER — USAGE GUIDE
=======================================

Vigil is a human-supervised command execution system. Every command you submit
is reviewed by a human operator before it runs on a remote server.

WORKFLOW
--------
1. Call vigil_list_connections to see available servers.
2. Call vigil_enqueue to submit one or more commands for approval.
   - You MUST provide a clear, specific description — the human reads this to decide whether to approve.
   - Commands run sequentially. A non-zero exit on a fatal command halts the batch.
3. Call vigil_wait (preferred) or vigil_poll with the returned token_id until is_terminal is true.
   - vigil_wait blocks up to ~50s and returns as soon as something changes.
   - Commands may run for a long time; there is no timeout by default. Partial output
     appears in commands[i].output while the token is RUNNING.
4. On COMPLETED: read the output from each command's output field.
5. On FAILED or REJECTED: read the error field. Replan accordingly — do not blindly retry.

LONG-RUNNING COMMANDS
---------------------
- Set commands[i].timeout_seconds if a command should be stopped after a known time.
- To stop a running command yourself, call vigil_cancel (SIGINT, then SIGTERM, then SIGKILL).
- The operator can also Stop a command at any time. error.reason is then STOPPED (or TIMEOUT).

PTY CONNECTIONS
---------------
Connections with pty: true (see vigil_list_connections) run their persistent shell in a real
terminal, for tools that need one (asciinema rec, script, anything negotiating terminal modes).
cwd/env carry over between commands exactly as on other connections. Differences:
- stdout and stderr are merged into output (stderr is empty); output passes through a terminal,
  so pagers may kick in (use --no-pager / PAGER=cat) and progress bars redraw.
- No line of a command may exceed 3900 bytes (terminal line limit) — use a script file instead.
- vigil_send_input types into the terminal: newline = Enter, eof = Ctrl+D.
- Runs are not tracked on the host, so a command in flight when Vigil restarts or the connection
  drops is not recovered (error.reason SERVER_RESTART / CONNECTION_ERROR).
Only use a PTY connection when a command needs a terminal.

INTERACTIVE PROMPTS
-------------------
Prefer non-interactive flags (apt-get -y, --yes, --non-interactive, heredocs). If a command
does block on input, the token becomes WAITING_FOR_INPUT and vigil_poll / vigil_wait return
waiting_for_input.prompt and recent_output, plus input_mode:
- input_mode "direct": call vigil_send_input with the answer; it is delivered immediately.
- input_mode "requires_approval": tell the operator in chat what the prompt says and what you
  propose to send, then call vigil_send_input. The request appears in Vigil for one-click
  approval; follow it in input_requests (PENDING → SENT / REJECTED / EXPIRED).
Never send passwords or secrets as input — ask the operator to type those in Vigil.

MOVING FILES
------------
Do not write files with shell heredocs (cat > f <<'EOF') or read them with \`cat\`.
Use the transfer tools: nothing has to be escaped or split across commands, output
caps don't truncate anything, binary survives, and the destination is replaced
atomically (a failed or cancelled upload leaves the old file intact).
- vigil_upload sends a file. Pass content inline for a script or config you wrote,
  file_id for something already in the Vigil store, or local_path for a file on the
  Vigil server. Set mode: "0755" for an executable. Overwriting an existing file
  requires overwrite: true, and the call tells you what is there first.
- vigil_download fetches a file into the Vigil store. When it completes you get the
  text back inline if the file is textual and small; otherwise read it from the
  resource vigil://file/<file_id>.
- vigil_list_files shows what is in the store, including files the operator dropped
  into the web UI for you to deploy.
- Transfers need operator approval just like commands (unless the connection
  auto-approves), so follow them with vigil_transfer_status — and they run on their
  own SFTP channel, so a transfer does not wait for a running command.

TOKEN STATUSES
--------------
PENDING_APPROVAL  Waiting for the human operator to approve or reject.
APPROVED          Approved, queued for execution (another batch may be ahead of it).
RUNNING           Currently executing on the server.
WAITING_FOR_INPUT The running command is blocked waiting for stdin (see INTERACTIVE PROMPTS).
COMPLETED         All commands finished successfully.
FAILED            A command exited non-zero (fatal=true), was stopped, or a connection error occurred.
REJECTED          The human operator rejected the batch.

IMPORTANT BEHAVIOURS
--------------------
- The human operator may inject commands directly into the session. If this happens,
  session_mutations in the token will contain those commands and their output.
  Reconcile your understanding of server state with these mutations before proceeding.
- If a batch is rejected, check error.human_note for the operator's reason.
- Connections are persistent SSH sessions. You do not need to re-authenticate between batches.
- Commands are tracked on the host. If Vigil restarts or the connection drops mid-command, it
  reattaches (recovered: true). Shell state (cwd, env) from earlier commands is lost in that case,
  so the rest of the batch is not run (error.reason SESSION_LOST) — replan from the output.
- Per connection, only one batch runs at a time. Multiple connections run in parallel.
`.trim(),
    }],
  })
);

// ─── Resource: stored file contents ───────────────────────────────────────────
// Lets a client read a file in the Vigil store without spending a tool call —
// the whole file, in one read, text or binary.

mcpServer.registerResource(
  'vigil-file',
  new ResourceTemplate('vigil://file/{id}', {
    list: async () => ({
      resources: listStoredFiles(50).map((f) => ({
        uri:         `vigil://file/${f.id}`,
        name:        f.name,
        description: `${f.size} bytes, ${f.origin.toLowerCase()}${f.remote_path ? ` from ${f.remote_path}` : ''}`,
        mimeType:    f.mime,
      })),
    }),
  }),
  { description: 'Contents of a file in the Vigil store (see vigil_list_files).' },
  async (uri, { id }) => {
    const fileId = Array.isArray(id) ? id[0] : id;
    const file = getStoredFile(String(fileId));
    if (!file) throw new Error(`No file ${fileId} in the Vigil store`);

    const bytes = await readFileBytes(file.id);
    const mimeType = file.mime ?? 'application/octet-stream';

    if (looksTextual(file.mime)) {
      const text = bytes.toString('utf8');
      if (!text.includes('\uFFFD')) {
        return { contents: [{ uri: uri.href, mimeType, text }] };
      }
    }
    return { contents: [{ uri: uri.href, mimeType, blob: bytes.toString('base64') }] };
  }
);

// ─── Tool: list connections ───────────────────────────────────────────────────

mcpServer.tool(
  'vigil_list_connections',
  'List all available SSH connections. Call this first to get connection IDs for vigil_enqueue.',
  {},
  async () => {
    const connections = listConnections().map((c) => ({
      id:                 c.id,
      name:               c.name,
      host:               c.host,
      port:               c.port,
      username:           c.username,
      status:             c.status,
      auto_approve:       c.auto_approve,
      auto_approve_input: c.auto_approve_input,
      auto_approve_transfer: c.auto_approve_transfer,
      pty:                c.pty,
    }));

    return {
      content: [{
        type: 'text' as const,
        text: JSON.stringify({ connections }, null, 2),
      }],
    };
  }
);

// ─── Tool: add connection ─────────────────────────────────────────────────────

mcpServer.tool(
  'vigil_add_connection',
  `Register a new SSH connection in the Vigil connection registry.
The connection is stored in the database and available immediately for vigil_enqueue.
Connections are lazy — the SSH session is not opened until the first command is enqueued.
Use auth_type "key" with the PEM-encoded private key content, or "password" with a plaintext password.`,
  {
    name:        z.string().min(1).describe('Human-friendly label for this connection (e.g. "prod-web-01")'),
    host:        z.string().min(1).describe('Hostname or IP address'),
    port:        z.number().int().min(1).max(65535).optional().describe('SSH port, defaults to 22'),
    username:    z.string().min(1).describe('SSH username'),
    auth_type:   z.enum(['key', 'password']).describe('Authentication method'),
    private_key: z.string().optional().describe('PEM-encoded private key content (required when auth_type is "key")'),
    password:    z.string().optional().describe('Password (required when auth_type is "password")'),
  },
  async ({ name, host, port, username, auth_type, private_key, password }) => {
    try {
      if (auth_type === 'key' && !private_key) {
        return {
          isError: true,
          content: [{ type: 'text' as const, text: JSON.stringify({ error: 'private_key is required when auth_type is "key"' }) }],
        };
      }
      if (auth_type === 'password' && !password) {
        return {
          isError: true,
          content: [{ type: 'text' as const, text: JSON.stringify({ error: 'password is required when auth_type is "password"' }) }],
        };
      }

      const conn = createConnection({
        name,
        host,
        port:        port ?? 22,
        username,
        auth_type,
        private_key,
        password,
      });

      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify({
            connection_id: conn.id,
            name:          conn.name,
            host:          conn.host,
            port:          conn.port,
            username:      conn.username,
            message:       `Connection "${name}" registered. Use connection_id "${conn.id}" in vigil_enqueue.`,
          }, null, 2),
        }],
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text' as const, text: JSON.stringify({ error: String(err) }) }],
      };
    }
  }
);

// ─── Tool: enqueue ────────────────────────────────────────────────────────────

mcpServer.tool(
  'vigil_enqueue',
  `Submit one or more shell commands to run on a remote server.
Commands are queued for human approval before execution.

IMPORTANT:
- description is required and must clearly explain what you are doing and why.
  The human operator reads this to make the approval decision.
- Commands run sequentially in the order given.
- fatal (default: true) — if a command exits non-zero, the batch halts.
  Set fatal: false for commands where failure is expected or acceptable (e.g. mkdir -p).
- Long-running commands are fine: there is no timeout unless you set timeout_seconds.
- Prefer non-interactive flags; if a command prompts for input, see vigil_send_input.
- Tools that need a real terminal (asciinema rec, script) must run on a connection with pty: true.
  See PTY CONNECTIONS in vigil://guide.
- After calling this, use vigil_wait (or vigil_poll) with the returned token_id to follow progress.`,
  {
    connection_id: z.string().describe('ID of the target SSH connection from vigil_list_connections'),
    description:   z.string().min(10).describe('Clear human-readable explanation of what this batch does and why'),
    commands: z.array(z.object({
      command: z.string().min(1).describe('The shell command to run'),
      fatal:   z.boolean().optional().describe('Halt batch on non-zero exit. Defaults to true.'),
      timeout_seconds: z.number().int().min(1).optional()
        .describe('Stop the command (SIGINT → SIGTERM → SIGKILL) if it runs longer than this. Default: no timeout.'),
    })).min(1).describe('Ordered list of commands to execute'),
  },
  async ({ connection_id, description, commands }) => {
    try {
      const token = queue.enqueue({ connection_id, description, commands });
      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify({
            token_id:      token.id,
            status:        token.status,
            command_count: token.commands.length,
            message: `${commands.length} command(s) queued for human approval. ` +
                     `Call vigil_wait with token_id "${token.id}" until is_terminal is true.`,
          }, null, 2),
        }],
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text' as const, text: JSON.stringify({ error: String(err) }) }],
      };
    }
  }
);

// ─── Tool: poll ───────────────────────────────────────────────────────────────

mcpServer.tool(
  'vigil_poll',
  `Check the status and output of a previously enqueued token.
Call this until is_terminal is true (or use vigil_wait, which blocks until something changes).
While RUNNING, commands[i].output holds partial output.
If status is WAITING_FOR_INPUT, read waiting_for_input and input_mode, then see vigil_send_input.
On COMPLETED: read output from each command in the commands array.
On FAILED or REJECTED: read the error field and replan — do not blindly retry.
Check session_mutations for any commands the human injected directly into the session.`,
  {
    token_id: z.string().describe('Token ID returned by vigil_enqueue'),
  },
  async ({ token_id }) => {
    const token = getToken(token_id);
    if (!token) return tokenNotFound(token_id);
    return tokenResponse(token);
  }
);

// ─── Tool: wait ───────────────────────────────────────────────────────────────

mcpServer.tool(
  'vigil_wait',
  `Like vigil_poll, but blocks until the token changes state (approved, started, completed, failed,
starts or stops waiting for input, an input request resolves) or timeout_seconds elapses, then
returns the same payload as vigil_poll. Use this instead of polling in a tight loop.`,
  {
    token_id:        z.string().describe('Token ID returned by vigil_enqueue'),
    timeout_seconds: z.number().int().min(1).max(50).optional().describe('Maximum time to block (default 30, max 50)'),
  },
  async ({ token_id, timeout_seconds }) => {
    const token = getToken(token_id);
    if (!token) return tokenNotFound(token_id);

    // Return immediately when the caller has something to act on.
    const actionable = TERMINAL_STATUSES.includes(token.status) ||
      (token.status === 'WAITING_FOR_INPUT' && !token.input_requests.some((r) => r.status === 'PENDING'));
    if (!actionable) {
      await queue.waitForChange(token_id, (timeout_seconds ?? 30) * 1000);
    }
    return tokenResponse(getToken(token_id)!);
  }
);

// ─── Tool: send input ─────────────────────────────────────────────────────────

mcpServer.tool(
  'vigil_send_input',
  `Send stdin to a running command, typically one whose token is WAITING_FOR_INPUT (e.g. to answer
a "Continue? [Y/n]" prompt).
- If input_mode is "direct", it is delivered immediately (status SENT).
- Otherwise it needs operator approval (status PENDING). Tell the operator in chat what the prompt
  says and what you are sending, then use vigil_wait to see it resolve (SENT / REJECTED / EXPIRED).
Never send passwords or other secrets — ask the operator to enter those in Vigil.`,
  {
    token_id: z.string().describe('Token ID of the running command'),
    data:     z.string().describe('Text to send (may be empty when only sending EOF)'),
    newline:  z.boolean().optional().describe('Append a newline (press Enter). Defaults to true.'),
    eof:      z.boolean().optional().describe('Close stdin after sending (like Ctrl+D). Defaults to false.'),
  },
  async ({ token_id, data, newline, eof }) => {
    try {
      const request = await queue.sendInput(token_id, { data, newline, eof }, 'AI');
      const message =
        request.status === 'PENDING' ? 'Input is awaiting operator approval in Vigil. Let the operator know, then call vigil_wait.' :
        request.status === 'SENT'    ? 'Input delivered to the command.' :
        `Input was not delivered: ${request.error ?? request.status}`;

      return {
        ...(request.status === 'FAILED' || request.status === 'EXPIRED' ? { isError: true } : {}),
        content: [{
          type: 'text' as const,
          text: JSON.stringify({ request_id: request.id, status: request.status, error: request.error, message }, null, 2),
        }],
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text' as const, text: JSON.stringify({ error: String(err) }) }],
      };
    }
  }
);

// ─── Tool: queue status ───────────────────────────────────────────────────────

mcpServer.tool(
  'vigil_queue_status',
  'View all active tokens in the queue (PENDING_APPROVAL, APPROVED, RUNNING, WAITING_FOR_INPUT). Useful for understanding what is currently waiting or in progress.',
  {},
  async () => {
    const active = listTokens(['PENDING_APPROVAL', 'APPROVED', 'RUNNING', 'WAITING_FOR_INPUT']);
    return {
      content: [{
        type: 'text' as const,
        text: JSON.stringify({
          count:  active.length,
          tokens: active.map((t) => ({
            token_id:      t.id,
            status:        t.status,
            description:   t.description,
            connection_id: t.connection_id,
            command_count: t.commands.length,
            created_at:    t.created_at,
          })),
        }, null, 2),
      }],
    };
  }
);

// ─── Tool: cancel ─────────────────────────────────────────────────────────────

mcpServer.tool(
  'vigil_cancel',
  `Cancel a token at any non-terminal stage.
- PENDING_APPROVAL / APPROVED: withdrawn before it runs.
- RUNNING / WAITING_FOR_INPUT: the running command is stopped (SIGINT, then SIGTERM, then SIGKILL)
  and the rest of the batch is skipped. The token becomes FAILED with error.reason STOPPED — use
  vigil_wait to see the final output.`,
  {
    token_id: z.string().describe('Token ID to cancel'),
    reason:   z.string().optional().describe('Optional reason for cancellation'),
  },
  async ({ token_id, reason }) => {
    try {
      const before  = getToken(token_id);
      const running = before?.status === 'RUNNING' || before?.status === 'WAITING_FOR_INPUT';
      await queue.cancel(token_id, 'AI', reason ? `[AI cancelled] ${reason}` : '[AI cancelled]');
      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify({
            success: true,
            token_id,
            message: running ? 'Stop requested. Call vigil_wait to see the final status and output.' : 'Token cancelled.',
          }),
        }],
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text' as const, text: JSON.stringify({ error: String(err) }) }],
      };
    }
  }
);

// ─── Tool: upload ─────────────────────────────────────────────────────────────

mcpServer.tool(
  'vigil_upload',
  `Put a file on a remote host over SFTP. Use this instead of writing files with
shell heredocs (cat > file <<'EOF') — the content never has to be escaped, never
has to be split across commands, and the destination is replaced atomically.

Give the content exactly one of three ways:
- content    — the file body, inline. The normal choice for a script or config you
               are writing yourself. Set encoding: "base64" for binary.
- local_path — a path on the Vigil server's own filesystem. Only works for
               directories the operator allowlisted in FILE_LOCAL_ROOTS.
- file_id    — a file already in the Vigil store (one the operator dropped into
               the UI, or one vigil_download fetched earlier). See vigil_list_files.

The transfer needs operator approval unless the connection auto-approves, so it
comes back PENDING_APPROVAL: call vigil_transfer_status to follow it.

Overwriting is deliberate: if the destination already exists the call fails and
tells you its size and mtime. Pass overwrite: true only if replacing it is what
you intend.`,
  {
    connection_id: z.string().describe('Connection ID from vigil_list_connections'),
    remote_path:   z.string().describe('Absolute destination path on the host, or ~/… (e.g. /opt/app/deploy.sh)'),
    content:       z.string().optional().describe('File body, inline. Mutually exclusive with local_path and file_id.'),
    encoding:      z.enum(['utf8', 'base64']).optional().describe('How `content` is encoded (default utf8)'),
    local_path:    z.string().optional().describe("A path on the Vigil server's filesystem (needs FILE_LOCAL_ROOTS)"),
    file_id:       z.string().optional().describe('ID of a file already in the Vigil store'),
    mode:          z.string().optional().describe('Octal permissions to set, e.g. "0755" for an executable script'),
    overwrite:     z.boolean().optional().describe('Replace the destination if it already exists (default false)'),
    create_dirs:   z.boolean().optional().describe('Create missing parent directories (default false)'),
    description:   z.string().optional().describe('Why this file is being sent — the operator reads this'),
  },
  async ({ connection_id, remote_path, content, encoding, local_path, file_id, mode, overwrite, create_dirs, description }) => {
    try {
      const sources = [content !== undefined, local_path !== undefined, file_id !== undefined]
        .filter(Boolean).length;
      if (sources !== 1) {
        return toolError('Give exactly one of content, local_path or file_id.');
      }

      const name = remoteBasename(remote_path);
      let stored;
      // True when this call put the bytes in the store, so a refused request
      // can take them back out instead of leaving an orphan behind.
      let ingested = false;

      if (content !== undefined) {
        const buf = Buffer.from(content, encoding === 'base64' ? 'base64' : 'utf8');
        if (buf.length > config.fileInlineMaxBytes) {
          return toolError(
            `content is ${buf.length} bytes, over the ${config.fileInlineMaxBytes}-byte inline limit. `
            + 'Use local_path for a file on the Vigil server, or ask the operator to drop it into the Vigil UI '
            + 'and pass the file_id from vigil_list_files.',
          );
        }
        stored = await ingestBuffer(buf, name, { origin: 'INLINE' });
        ingested = true;
      } else if (local_path !== undefined) {
        const resolved = resolveLocalPath(local_path);
        stored = await ingestStream(
          createReadStream(resolved),
          basename(resolved) || name,
          { origin: 'LOCAL_PATH' },
        );
        ingested = true;
      } else {
        stored = getStoredFile(file_id!);
        if (!stored) return toolError(`No file ${file_id} in the Vigil store — call vigil_list_files.`);
      }

      let transfer;
      try {
        transfer = await transfers.request({
          direction: 'UPLOAD',
          connection_id,
          remote_path,
          file_id:     stored.id,
          mode,
          overwrite,
          create_dirs,
          description,
        }, 'AI');
      } catch (err) {
        if (ingested) await removeFile(stored.id).catch(() => {});
        throw err;
      }

      return toolOk({
        ...transferResponse(transfer),
        file: { id: stored.id, name: stored.name, size: stored.size, sha256: stored.sha256 },
      });
    } catch (err) {
      return toolError(String(err).replace(/^Error:\s*/, ''));
    }
  }
);

// ─── Tool: download ───────────────────────────────────────────────────────────

mcpServer.tool(
  'vigil_download',
  `Fetch a file from a remote host over SFTP into the Vigil file store. Use this
instead of \`cat\`-ing a file through a command: the whole file arrives intact,
it is not truncated at the output cap, and binary survives.

Needs operator approval unless the connection auto-approves, so follow it with
vigil_transfer_status. Once COMPLETED the status call returns the file's id,
size and sha256, plus its text when the file is textual and small enough. The
full bytes are always readable at the resource vigil://file/<file_id>, and the
operator can download it from the Vigil UI.`,
  {
    connection_id: z.string().describe('Connection ID from vigil_list_connections'),
    remote_path:   z.string().describe('Absolute path on the host, or ~/… (one file, not a directory)'),
    description:   z.string().optional().describe('Why this file is needed — the operator reads this'),
  },
  async ({ connection_id, remote_path, description }) => {
    try {
      const transfer = await transfers.request({
        direction:   'DOWNLOAD',
        connection_id,
        remote_path,
        file_id:     '',
        description,
      }, 'AI');

      return toolOk(await transferResponseWithContent(transfer));
    } catch (err) {
      return toolError(String(err).replace(/^Error:\s*/, ''));
    }
  }
);

// ─── Tool: list files ─────────────────────────────────────────────────────────

mcpServer.tool(
  'vigil_list_files',
  `List the files in the Vigil store: ones the operator dropped into the web UI
for you to deploy, ones you sent inline, and ones vigil_download fetched.
Pass a file_id from here to vigil_upload to send it to a host, or read a file's
contents from the resource vigil://file/<id>.`,
  {
    limit: z.number().int().min(1).max(200).optional().describe('Maximum files to return (default 50)'),
  },
  async ({ limit }) => {
    try {
      const files = listStoredFiles(limit ?? 50).map((f) => ({
        file_id:      f.id,
        name:         f.name,
        size:         f.size,
        sha256:       f.sha256,
        mime:         f.mime,
        origin:       f.origin,
        remote_path:  f.remote_path,
        resource_uri: `vigil://file/${f.id}`,
        created_at:   f.created_at,
      }));
      return toolOk({ files, count: files.length });
    } catch (err) {
      return toolError(String(err));
    }
  }
);

// ─── Tool: transfer status ────────────────────────────────────────────────────

mcpServer.tool(
  'vigil_transfer_status',
  `Check a file transfer. Pass wait_seconds to block until it changes state
(like vigil_wait does for commands) instead of polling in a loop.

Terminal statuses: COMPLETED, FAILED, REJECTED, STOPPED. For a completed
download the response carries the stored file's id, size and sha256, and its
text when the file is textual and small enough.`,
  {
    transfer_id:  z.string().describe('Transfer ID returned by vigil_upload or vigil_download'),
    wait_seconds: z.number().int().min(1).max(50).optional().describe('Block up to this long waiting for a change'),
  },
  async ({ transfer_id, wait_seconds }) => {
    try {
      let transfer = transfers.get(transfer_id);
      if (!transfer) return toolError(`Transfer not found: ${transfer_id}`);

      if (wait_seconds && !TERMINAL_TRANSFER_STATUSES.includes(transfer.status)) {
        await transfers.waitForChange(transfer_id, wait_seconds * 1000);
        transfer = transfers.get(transfer_id) ?? transfer;
      }

      const payload = await transferResponseWithContent(transfer);
      const failed  = transfer.status === 'FAILED' || transfer.status === 'STOPPED';
      return failed ? { ...toolOk(payload), isError: true } : toolOk(payload);
    } catch (err) {
      return toolError(String(err));
    }
  }
);

// ─── Tool: cancel transfer ────────────────────────────────────────────────────

mcpServer.tool(
  'vigil_cancel_transfer',
  `Cancel a file transfer. A transfer still awaiting approval is withdrawn; one
in flight is aborted, and for an upload the destination keeps its previous
contents (nothing is written there until the whole file has arrived).`,
  {
    transfer_id: z.string().describe('Transfer ID to cancel'),
    reason:      z.string().optional().describe('Optional reason, shown to the operator'),
  },
  async ({ transfer_id, reason }) => {
    try {
      const transfer = await transfers.stop(transfer_id, 'AI');
      return toolOk({
        ...transferResponse(transfer),
        message: reason ? `Cancelled: ${reason}` : 'Transfer cancelled.',
      });
    } catch (err) {
      return toolError(String(err).replace(/^Error:\s*/, ''));
    }
  }
);

} // end registerAll

// ─── Helpers ──────────────────────────────────────────────────────────────────

function tokenNotFound(tokenId: string) {
  return {
    isError: true,
    content: [{ type: 'text' as const, text: JSON.stringify({ error: `Token not found: ${tokenId}` }) }],
  };
}

function tokenResponse(token: Token) {
  const isTerminal = TERMINAL_STATUSES.includes(token.status);
  const running    = token.commands.find((c) => c.executed_at && !c.completed_at);
  const inputMode  = queue.inputAutoApproved(token.connection_id) ? 'direct' : 'requires_approval';
  const pending    = token.input_requests.some((r) => r.status === 'PENDING');

  let hint: string | undefined;
  if (token.status === 'WAITING_FOR_INPUT') {
    hint = pending
      ? 'Your input is awaiting operator approval in Vigil. Remind the operator if needed, then call vigil_wait.'
      : inputMode === 'direct'
        ? 'The command is waiting for input. Answer with vigil_send_input, or vigil_cancel to stop it.'
        : 'The command is waiting for input, and input needs operator approval. Tell the operator what the ' +
          'prompt says and what you propose to send, then call vigil_send_input (or vigil_cancel to stop it).';
  } else if (!isTerminal) {
    hint = 'Status is not yet terminal. Call vigil_wait to block until it changes.';
  }

  return {
    content: [{
      type: 'text' as const,
      text: JSON.stringify({
        token_id:              token.id,
        status:                token.status,
        is_terminal:           isTerminal,
        description:           token.description,
        connection_id:         token.connection_id,
        running_command_index: running && !isTerminal ? running.index : null,
        recovered:             token.recovered ?? false,
        waiting_for_input:     token.waiting_for_input ?? null,
        input_mode:            inputMode,
        input_requests:        token.input_requests,
        commands:              token.commands.map(({ remote_run: _run, ...c }) => c),
        error:                 token.error ?? null,
        session_mutations:     token.session_mutations,
        created_at:            token.created_at,
        updated_at:            token.updated_at,
        approved_at:           token.approved_at ?? null,
        completed_at:          token.completed_at ?? null,
        ...(hint ? { hint } : {}),
      }, null, 2),
    }],
  };
}

// ─── File transfer helpers ────────────────────────────────────────────────────

function toolOk(payload: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }] };
}

function toolError(message: string) {
  return {
    isError: true,
    content: [{ type: 'text' as const, text: JSON.stringify({ error: message }, null, 2) }],
  };
}

function remoteBasename(p: string): string {
  return posix.basename(p.replace(/\/+$/, '')) || 'file';
}

function transferResponse(transfer: Transfer) {
  const terminal = TERMINAL_TRANSFER_STATUSES.includes(transfer.status);

  let hint: string | undefined;
  switch (transfer.status) {
    case 'PENDING_APPROVAL':
      hint = 'Awaiting operator approval in Vigil. Tell the operator what this file is for, '
           + 'then call vigil_transfer_status with wait_seconds.';
      break;
    case 'APPROVED':
    case 'RUNNING':
      hint = 'Transfer in progress. Call vigil_transfer_status with wait_seconds.';
      break;
    case 'REJECTED':
      hint = 'The operator rejected this transfer — see error.human_note. Do not simply retry.';
      break;
    case 'FAILED':
      hint = 'The transfer failed — see error. Shell state on the host is untouched.';
      break;
    case 'STOPPED':
      hint = 'The transfer was cancelled. For an upload the destination still holds its previous contents.';
      break;
    default:
      hint = undefined;
  }

  return {
    transfer_id:   transfer.id,
    direction:     transfer.direction,
    status:        transfer.status,
    is_terminal:   terminal,
    connection_id: transfer.connection_id,
    remote_path:   transfer.resolved_remote_path ?? transfer.remote_path,
    file_name:     transfer.file_name,
    mode:          transfer.mode,
    bytes_done:    transfer.bytes_done,
    bytes_total:   transfer.bytes_total,
    overwrote:     transfer.direction === 'UPLOAD' ? Boolean(transfer.remote_before) : undefined,
    error:         transfer.error,
    hint,
  };
}

// As transferResponse, plus the stored file for a finished download — including
// its text when the file is textual and fits the inline cap, so a config comes
// back complete in one call rather than being read out through commands.
async function transferResponseWithContent(transfer: Transfer) {
  const base = transferResponse(transfer);
  if (transfer.status !== 'COMPLETED' || !transfer.file_id) return base;

  const file = getStoredFile(transfer.file_id);
  if (!file) return base;

  const info = {
    file_id:      file.id,
    name:         file.name,
    size:         file.size,
    sha256:       file.sha256,
    mime:         file.mime,
    resource_uri: `vigil://file/${file.id}`,
  };

  if (!looksTextual(file.mime) || file.size > config.fileInlineMaxBytes) {
    return {
      ...base,
      file: info,
      note: looksTextual(file.mime)
        ? `File is ${file.size} bytes, over the ${config.fileInlineMaxBytes}-byte inline limit — `
          + `read it from ${info.resource_uri}, or ask the operator to fetch it from the Vigil UI.`
        : `File is ${file.mime ?? 'binary'} — read it from ${info.resource_uri} if you need the bytes.`,
    };
  }

  const buf  = await readFileBytes(file.id);
  const text = buf.toString('utf8');

  // A replacement char means the bytes weren't valid UTF-8 after all.
  if (text.includes('\uFFFD')) {
    return { ...base, file: info, note: `File is not valid UTF-8 — read it from ${info.resource_uri}.` };
  }

  return { ...base, file: { ...info, text } };
}
