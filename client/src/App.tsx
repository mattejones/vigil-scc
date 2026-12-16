import { useEffect, useState, useCallback } from 'react'
import { io } from 'socket.io-client'
import type {
  Token, Connection, InputPayload, RemoteRunInfo,
  StoredFile, Transfer, TransferPayload,
} from './types'
import { Sidebar }           from './components/Sidebar'
import { TokenCard }         from './components/TokenCard'
import { TokenDetail }       from './components/TokenDetail'
import { ConnectionModal }   from './components/ConnectionModal'
import { TransferCard }      from './components/TransferCard'
import { FilesModal }        from './components/FilesModal'

// Production: the UI is served by the API server itself, so use the page's own origin
// (works on any host). Vite dev server (:5173) still talks to the API on :3000.
const API  = import.meta.env.DEV ? 'http://localhost:3000' : window.location.origin
const socket = io(API)

const ACTIVE_STATUSES   = ['PENDING_APPROVAL', 'APPROVED', 'RUNNING', 'WAITING_FOR_INPUT']
const TERMINAL_STATUSES = ['COMPLETED', 'FAILED', 'REJECTED']
const ACTIVE_TRANSFER_STATUSES   = ['PENDING_APPROVAL', 'APPROVED', 'RUNNING']
const TERMINAL_TRANSFER_STATUSES = ['COMPLETED', 'FAILED', 'REJECTED', 'STOPPED']
const MAX_RECENT = 20
const MAX_LIVE_OUTPUT = 2 * 1024 * 1024

export default function App() {
  const [tokens,      setTokens]      = useState<Token[]>([])
  const [transfers,   setTransfers]   = useState<Transfer[]>([])
  const [files,       setFiles]       = useState<StoredFile[]>([])
  const [connections, setConnections] = useState<Connection[]>([])
  const [selectedId,  setSelectedId]  = useState<string | null>(null)
  const [connected,   setConnected]   = useState(false)
  const [filesOpen,   setFilesOpen]   = useState(false)

  // Modal state: null = closed, undefined = create mode, Connection = edit mode
  const [modalConn, setModalConn] = useState<Connection | undefined | null>(null)

  // ── Fetch helpers ─────────────────────────────────────────────────────────

  const fetchTokens = useCallback(async () => {
    try {
      const res = await fetch(`${API}/api/tokens`)
      const data: Token[] = await res.json()
      setTokens(data)
    } catch { /* server may not be ready yet */ }
  }, [])

  const fetchConnections = useCallback(async () => {
    try {
      const res = await fetch(`${API}/api/connections`)
      const data: Connection[] = await res.json()
      setConnections(data)
    } catch { /* ignore */ }
  }, [])

  const fetchTransfers = useCallback(async () => {
    try {
      const res = await fetch(`${API}/api/transfers`)
      const data: Transfer[] = await res.json()
      setTransfers(data)
    } catch { /* ignore */ }
  }, [])

  const fetchFiles = useCallback(async () => {
    try {
      const res = await fetch(`${API}/api/files`)
      const data: StoredFile[] = await res.json()
      setFiles(data)
    } catch { /* ignore */ }
  }, [])

  // ── Mount ─────────────────────────────────────────────────────────────────

  useEffect(() => {
    fetchTokens()
    fetchConnections()
    fetchTransfers()
    fetchFiles()

    // Re-sync on (re)connect — live output chunks may have been missed.
    socket.on('connect',    () => { setConnected(true); fetchTokens(); fetchTransfers() })
    socket.on('disconnect', () => setConnected(false))

    // Token events — upsert into state
    const tokenEvents = [
      'token:created', 'token:approved', 'token:rejected',
      'token:started', 'token:command:complete', 'token:completed', 'token:failed',
      'token:waiting', 'token:running', 'token:input:requested', 'token:input:resolved', 'token:recovered',
    ]

    const handleTokenEvent = (payload: Token | { token: Token }) => {
      const token = 'token' in payload ? payload.token : payload
      setTokens(prev => {
        const idx = prev.findIndex(t => t.id === token.id)
        if (idx === -1) return [token, ...prev]
        const next = [...prev]
        next[idx] = token
        return next
      })
    }

    tokenEvents.forEach(ev => socket.on(ev, handleTokenEvent))

    // Live output — append the chunk to the running command.
    const handleOutput = ({ token_id, command_index, chunk }: { token_id: string; command_index: number; chunk: string }) => {
      setTokens(prev => prev.map(t => {
        if (t.id !== token_id) return t
        const commands = t.commands.map(c => {
          if (c.index !== command_index) return c
          const output = (c.output ?? '') + chunk
          return { ...c, output: output.length > MAX_LIVE_OUTPUT ? output.slice(-MAX_LIVE_OUTPUT) : output }
        })
        return { ...t, commands }
      }))
    }
    socket.on('token:command:output', handleOutput)

    // Transfer events — upsert the whole record, same shape as tokens.
    const transferEvents = [
      'transfer:created', 'transfer:approved', 'transfer:rejected',
      'transfer:started', 'transfer:completed', 'transfer:failed',
    ]

    const handleTransferEvent = (transfer: Transfer) => {
      setTransfers(prev => {
        const idx = prev.findIndex(t => t.id === transfer.id)
        if (idx === -1) return [transfer, ...prev]
        const next = [...prev]
        next[idx] = transfer
        return next
      })
    }

    transferEvents.forEach(ev => socket.on(ev, handleTransferEvent))

    // Progress carries only the counts — patch them in place.
    const handleProgress = ({ id, bytes_done, bytes_total }: { id: string; bytes_done: number; bytes_total?: number }) => {
      setTransfers(prev => prev.map(t => (
        t.id === id ? { ...t, bytes_done, bytes_total: bytes_total ?? t.bytes_total } : t
      )))
    }
    socket.on('transfer:progress', handleProgress)

    // File store events
    socket.on('file:created', (file: StoredFile) => {
      setFiles(prev => prev.some(f => f.id === file.id) ? prev : [file, ...prev])
    })
    socket.on('file:deleted', ({ id }: { id: string }) => {
      setFiles(prev => prev.filter(f => f.id !== id))
    })

    // Connection CRUD events — update state directly from payload
    socket.on('connection:created', (conn: Connection) => {
      setConnections(prev => [...prev, conn].sort((a, b) => a.name.localeCompare(b.name)))
    })
    socket.on('connection:updated', (conn: Connection) => {
      setConnections(prev => prev.map(c => c.id === conn.id ? conn : c))
    })
    socket.on('connection:deleted', ({ id }: { id: string }) => {
      setConnections(prev => prev.filter(c => c.id !== id))
    })

    // Status-only connection events — re-fetch to get updated status/error
    socket.on('connection:connected',    fetchConnections)
    socket.on('connection:disconnected', fetchConnections)
    socket.on('connection:error',        fetchConnections)

    return () => {
      tokenEvents.forEach(ev => socket.off(ev, handleTokenEvent))
      socket.off('token:command:output', handleOutput)
      transferEvents.forEach(ev => socket.off(ev, handleTransferEvent))
      socket.off('transfer:progress', handleProgress)
      socket.off('file:created')
      socket.off('file:deleted')
      socket.off('connect')
      socket.off('connection:created')
      socket.off('connection:updated')
      socket.off('connection:deleted')
      socket.off('connection:connected',    fetchConnections)
      socket.off('connection:disconnected', fetchConnections)
      socket.off('connection:error',        fetchConnections)
    }
  }, [fetchTokens, fetchConnections, fetchTransfers, fetchFiles])

  // ── Token actions ─────────────────────────────────────────────────────────

  const approve = async (tokenId: string) => {
    await fetch(`${API}/api/tokens/${tokenId}/approve`, { method: 'POST' })
  }

  const reject = async (tokenId: string) => {
    const note = window.prompt('Rejection note (optional):')
    if (note === null) return // cancelled
    await fetch(`${API}/api/tokens/${tokenId}/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note }),
    })
  }

  const stop = async (tokenId: string) => {
    const res = await fetch(`${API}/api/tokens/${tokenId}/stop`, { method: 'POST' })
    if (!res.ok) {
      const data = await res.json().catch(() => ({}))
      alert(data.error ?? 'Failed to stop command')
    }
  }

  // Returns an error message, or null on success.
  const sendInput = async (tokenId: string, input: InputPayload): Promise<string | null> => {
    try {
      const res = await fetch(`${API}/api/tokens/${tokenId}/input`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify(input),
      })
      if (res.ok) return null
      const data = await res.json().catch(() => ({}))
      return data.error ?? 'Failed to send input'
    } catch {
      return 'Network error'
    }
  }

  const resolveInput = async (tokenId: string, requestId: string, action: 'approve' | 'reject') => {
    const res = await fetch(`${API}/api/tokens/${tokenId}/input/${requestId}/${action}`, { method: 'POST' })
    if (!res.ok) {
      const data = await res.json().catch(() => ({}))
      alert(data.error ?? `Failed to ${action} input`)
    }
  }

  // ── Transfer / file actions ───────────────────────────────────────────────
  // These render their errors inline, so they return the message rather than
  // reaching for alert().

  const approveTransfer = async (id: string): Promise<string | null> => {
    try {
      const res = await fetch(`${API}/api/transfers/${id}/approve`, { method: 'POST' })
      if (res.ok) return null
      const data = await res.json().catch(() => ({}))
      return data.error ?? 'Failed to approve transfer'
    } catch { return 'Network error' }
  }

  const rejectTransfer = async (id: string): Promise<string | null> => {
    const note = window.prompt('Rejection note (optional):')
    if (note === null) return null // cancelled
    try {
      const res = await fetch(`${API}/api/transfers/${id}/reject`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ note }),
      })
      if (res.ok) return null
      const data = await res.json().catch(() => ({}))
      return data.error ?? 'Failed to reject transfer'
    } catch { return 'Network error' }
  }

  const stopTransfer = async (id: string): Promise<string | null> => {
    try {
      const res = await fetch(`${API}/api/transfers/${id}/stop`, { method: 'POST' })
      if (res.ok) return null
      const data = await res.json().catch(() => ({}))
      return data.error ?? 'Failed to stop transfer'
    } catch { return 'Network error' }
  }

  const requestTransfer = async (payload: TransferPayload): Promise<string | null> => {
    try {
      const res = await fetch(`${API}/api/transfers`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify(payload),
      })
      if (res.ok) return null
      const data = await res.json().catch(() => ({}))
      return data.error ?? 'Failed to start transfer'
    } catch { return 'Network error' }
  }

  // Raw PUT, not multipart: the body streams straight to the store on the
  // server, so file size is bounded by FILE_MAX_BYTES rather than memory.
  const uploadFile = async (file: File): Promise<string | null> => {
    try {
      const res = await fetch(`${API}/api/files?name=${encodeURIComponent(file.name)}`, {
        method:  'PUT',
        headers: { 'Content-Type': file.type || 'application/octet-stream' },
        body:    file,
      })
      if (res.ok) return null
      const data = await res.json().catch(() => ({}))
      return data.error ?? 'Upload failed'
    } catch { return 'Network error' }
  }

  const deleteFile = async (id: string): Promise<string | null> => {
    try {
      const res = await fetch(`${API}/api/files/${id}`, { method: 'DELETE' })
      if (res.ok) return null
      const data = await res.json().catch(() => ({}))
      return data.error ?? 'Delete failed'
    } catch { return 'Network error' }
  }

  // ── Connection actions ────────────────────────────────────────────────────

  const listOrphans = async (id: string): Promise<RemoteRunInfo[] | string> => {
    try {
      const res  = await fetch(`${API}/api/connections/${id}/orphans`)
      const data = await res.json()
      return res.ok ? data as RemoteRunInfo[] : (data.error ?? 'Failed to list runs')
    } catch {
      return 'Network error'
    }
  }

  const stopOrphan = async (id: string, name: string): Promise<string | null> => {
    try {
      const res = await fetch(`${API}/api/connections/${id}/orphans/${encodeURIComponent(name)}/stop`, { method: 'POST' })
      if (res.ok) return null
      const data = await res.json().catch(() => ({}))
      return data.error ?? 'Failed to stop run'
    } catch {
      return 'Network error'
    }
  }

  const handleConnect = async (id: string) => {
    await fetch(`${API}/api/connections/${id}/connect`, { method: 'POST' })
  }

  const handleDisconnect = async (id: string) => {
    await fetch(`${API}/api/connections/${id}/disconnect`, { method: 'POST' })
  }

  const handleDeleteConnection = async (id: string) => {
    const res = await fetch(`${API}/api/connections/${id}`, { method: 'DELETE' })
    if (!res.ok) {
      const data = await res.json()
      alert(data.error ?? 'Failed to delete connection')
    }
  }

  const handleToggleAutoApprove = async (conn: Connection) => {
    await fetch(`${API}/api/connections/${conn.id}`, {
      method:  'PUT',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ auto_approve: !conn.auto_approve }),
    })
  }

  const handleModalSaved = (conn: Connection) => {
    setConnections(prev => {
      const idx = prev.findIndex(c => c.id === conn.id)
      if (idx === -1) return [...prev, conn].sort((a, b) => a.name.localeCompare(b.name))
      const next = [...prev]
      next[idx] = conn
      return next
    })
    setModalConn(null)
  }

  // ── Derived state ─────────────────────────────────────────────────────────

  const active   = tokens.filter(t => ACTIVE_STATUSES.includes(t.status))
  const recent   = tokens.filter(t => TERMINAL_STATUSES.includes(t.status)).slice(0, MAX_RECENT)
  const pending  = tokens.filter(t => t.status === 'PENDING_APPROVAL')
  const waiting  = tokens.filter(t =>
    t.status === 'WAITING_FOR_INPUT' || t.input_requests?.some(r => r.status === 'PENDING'))
  const selected = tokens.find(t => t.id === selectedId) ?? null

  const activeTransfers  = transfers.filter(t => ACTIVE_TRANSFER_STATUSES.includes(t.status))
  const recentTransfers  = transfers.filter(t => TERMINAL_TRANSFER_STATUSES.includes(t.status)).slice(0, MAX_RECENT)
  const pendingTransfers = transfers.filter(t => t.status === 'PENDING_APPROVAL')

  // Commands and transfers share the queue column, newest first.
  const activeItems = [
    ...active.map(t => ({ kind: 'token'    as const, at: t.created_at, token: t })),
    ...activeTransfers.map(t => ({ kind: 'transfer' as const, at: t.created_at, transfer: t })),
  ].sort((a, b) => b.at.localeCompare(a.at))

  const recentItems = [
    ...recent.map(t => ({ kind: 'token'    as const, at: t.created_at, token: t })),
    ...recentTransfers.map(t => ({ kind: 'transfer' as const, at: t.created_at, transfer: t })),
  ].sort((a, b) => b.at.localeCompare(a.at)).slice(0, MAX_RECENT)

  // Tab badge: anything that needs the operator.
  useEffect(() => {
    const count = pending.length + waiting.length + pendingTransfers.length
    document.title = count > 0 ? `(${count}) Vigil` : 'Vigil'
  }, [pending.length, waiting.length, pendingTransfers.length])

  const connName = (id: string) =>
    connections.find(c => c.id === id)?.name ?? id.slice(0, 8)

  type QueueItem =
    | { kind: 'token';    at: string; token: Token }
    | { kind: 'transfer'; at: string; transfer: Transfer }

  const renderItem = (item: QueueItem) => item.kind === 'token' ? (
    <TokenCard
      key={item.token.id}
      token={item.token}
      selected={item.token.id === selectedId}
      connName={connName(item.token.connection_id)}
      onSelect={() => setSelectedId(prev => prev === item.token.id ? null : item.token.id)}
      onApprove={() => approve(item.token.id)}
      onReject={() => reject(item.token.id)}
      onStop={() => stop(item.token.id)}
    />
  ) : (
    <TransferCard
      key={item.transfer.id}
      transfer={item.transfer}
      connName={connName(item.transfer.connection_id)}
      onApprove={() => { void approveTransfer(item.transfer.id) }}
      onReject={() => { void rejectTransfer(item.transfer.id) }}
      onStop={() => { void stopTransfer(item.transfer.id) }}
    />
  )

  // ── Render ────────────────────────────────────────────────────────────────

  return (
    <>
      {/* Header */}
      <header className="header">
        <span className="header-logo">VIGIL</span>
        <div className="header-sep" />
        <span className="header-stat">
          <span className={`dot ${connected ? 'green' : ''}`} />
          {connected ? 'live' : 'reconnecting'}
        </span>
        {pending.length > 0 && (
          <>
            <div className="header-sep" />
            <span className="header-stat">
              <span className="dot amber pulse" />
              {pending.length} pending approval
            </span>
          </>
        )}
        {waiting.length > 0 && (
          <>
            <div className="header-sep" />
            <span className="header-stat">
              <span className="dot amber pulse" />
              {waiting.length} waiting for input
            </span>
          </>
        )}
        {pendingTransfers.length > 0 && (
          <>
            <div className="header-sep" />
            <span className="header-stat">
              <span className="dot amber pulse" />
              {pendingTransfers.length} file transfer{pendingTransfers.length === 1 ? '' : 's'} to approve
            </span>
          </>
        )}
        <div className="header-spacer" />
        <button className="btn btn-ghost header-files" onClick={() => setFilesOpen(true)}>
          Files{files.length > 0 ? ` (${files.length})` : ''}
        </button>
        <div className="header-sep" />
        <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--text-muted)' }}>
          SSH Command Center
        </span>
      </header>

      {/* Layout */}
      <div className="layout">
        <Sidebar
          connections={connections}
          pendingCount={pending.length}
          onAddConnection={() => setModalConn(undefined)}
          onEditConnection={(conn) => setModalConn(conn)}
          onDeleteConnection={handleDeleteConnection}
          onConnect={handleConnect}
          onDisconnect={handleDisconnect}
          onToggleAutoApprove={handleToggleAutoApprove}
          onListOrphans={listOrphans}
          onStopOrphan={stopOrphan}
        />

        <div className="main">
          {/* Queue */}
          <div className="queue">
            {tokens.length === 0 && transfers.length === 0 ? (
              <div className="queue-empty">
                <div className="queue-empty-icon">◎</div>
                <div>No tasks yet</div>
                <div style={{ fontSize: 11, maxWidth: 260, textAlign: 'center', lineHeight: 1.7 }}>
                  Ask the AI to run something, or drop a file in Files to send it to a host.
                  Anything needing your approval appears here.
                </div>
              </div>
            ) : (
              <>
                {activeItems.length > 0 && (
                  <>
                    <div className="queue-section-label">Active</div>
                    {activeItems.map(item => renderItem(item))}
                  </>
                )}

                {recentItems.length > 0 && (
                  <>
                    <div className="queue-section-label" style={{ marginTop: activeItems.length > 0 ? 8 : 0 }}>Recent</div>
                    {recentItems.map(item => renderItem(item))}
                  </>
                )}
              </>
            )}
          </div>

          {/* Detail panel */}
          {selected && (
            <TokenDetail
              token={selected}
              connName={connName(selected.connection_id)}
              onClose={() => setSelectedId(null)}
              onApprove={() => approve(selected.id)}
              onReject={() => reject(selected.id)}
              onStop={() => stop(selected.id)}
              onSendInput={(input) => sendInput(selected.id, input)}
              onApproveInput={(requestId) => resolveInput(selected.id, requestId, 'approve')}
              onRejectInput={(requestId) => resolveInput(selected.id, requestId, 'reject')}
            />
          )}
        </div>
      </div>

      {/* File store — drag-drop in, download out, send to a host */}
      {filesOpen && (
        <FilesModal
          files={files}
          connections={connections}
          onClose={() => setFilesOpen(false)}
          onUpload={uploadFile}
          onDelete={deleteFile}
          onTransfer={requestTransfer}
        />
      )}

      {/* Connection modal — null=closed, undefined=create, Connection=edit */}
      {modalConn !== null && (
        <ConnectionModal
          connection={modalConn}
          onClose={() => setModalConn(null)}
          onSaved={handleModalSaved}
        />
      )}
    </>
  )
}
