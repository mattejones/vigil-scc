import { useEffect, useRef, useState } from 'react'
import type { Connection, StoredFile, TransferPayload } from '../types'
import { formatBytes } from './TransferCard'

const API = import.meta.env.DEV ? 'http://localhost:3000' : window.location.origin

interface Props {
  files:       StoredFile[]
  connections: Connection[]
  onClose:     () => void
  onUpload:    (file: File) => Promise<string | null>
  onDelete:    (id: string) => Promise<string | null>
  onTransfer:  (payload: TransferPayload) => Promise<string | null>
}

const ORIGIN_LABEL: Record<StoredFile['origin'], string> = {
  OPERATOR:   'you',
  INLINE:     'the AI',
  LOCAL_PATH: 'the AI (server path)',
  DOWNLOAD:   'a download',
}

export function FilesModal({ files, connections, onClose, onUpload, onDelete, onTransfer }: Props) {
  const [dragging, setDragging] = useState(false)
  const [busy,     setBusy]     = useState(false)
  const [error,    setError]    = useState<string | null>(null)
  const [sendFor,  setSendFor]  = useState<string | null>(null)
  const picker = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  async function upload(list: FileList | null) {
    if (!list?.length) return
    setBusy(true)
    setError(null)
    for (const file of Array.from(list)) {
      const err = await onUpload(file)
      if (err) { setError(`${file.name}: ${err}`); break }
    }
    setBusy(false)
    if (picker.current) picker.current.value = ''
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal modal-wide" onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <div className="modal-title">Files</div>
          <button className="btn btn-ghost" onClick={onClose}>Close</button>
        </div>

        <div className="modal-body">
          <div
            className={`dropzone ${dragging ? 'active' : ''}`}
            onDragOver={e => { e.preventDefault(); setDragging(true) }}
            onDragLeave={() => setDragging(false)}
            onDrop={e => {
              e.preventDefault()
              setDragging(false)
              void upload(e.dataTransfer.files)
            }}
            onClick={() => picker.current?.click()}
          >
            <input
              ref={picker}
              type="file"
              multiple
              style={{ display: 'none' }}
              onChange={e => void upload(e.target.files)}
            />
            <div className="dropzone-icon">↑</div>
            <div>{busy ? 'Uploading…' : 'Drop files here, or click to browse'}</div>
            <div className="dropzone-hint">
              Staged in Vigil, not sent anywhere yet. Send one to a host below, or let the
              AI deploy it by file id.
            </div>
          </div>

          {error && <div className="file-error">{error}</div>}

          {files.length === 0 ? (
            <div className="file-empty">Nothing staged yet.</div>
          ) : (
            <div className="file-list">
              {files.map(file => (
                <div key={file.id} className="file-row">
                  <div className="file-main">
                    <div className="file-name">{file.name}</div>
                    <div className="file-meta">
                      <span>{formatBytes(file.size)}</span>
                      <span>from {ORIGIN_LABEL[file.origin]}</span>
                      {file.remote_path && <span className="file-path">{file.remote_path}</span>}
                      <span>{new Date(file.created_at).toLocaleString()}</span>
                    </div>
                    <div className="file-id">
                      <span title="Pass this to the AI so it can deploy the file">{file.id}</span>
                      <span className="file-sha" title={file.sha256}>sha256 {file.sha256.slice(0, 12)}…</span>
                    </div>
                  </div>

                  <div className="file-actions">
                    <a
                      className="btn btn-ghost"
                      href={`${API}/api/files/${file.id}/content`}
                      download={file.name}
                    >
                      Download
                    </a>
                    <button
                      className="btn btn-ghost"
                      onClick={() => setSendFor(prev => prev === file.id ? null : file.id)}
                    >
                      Send to host
                    </button>
                    <button
                      className="btn btn-reject"
                      onClick={async () => {
                        const err = await onDelete(file.id)
                        if (err) setError(err)
                      }}
                    >
                      Delete
                    </button>
                  </div>

                  {sendFor === file.id && (
                    <SendForm
                      file={file}
                      connections={connections}
                      onCancel={() => setSendFor(null)}
                      onSend={async (payload) => {
                        const err = await onTransfer(payload)
                        if (err) return err
                        setSendFor(null)
                        onClose()
                        return null
                      }}
                    />
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

// Pick a host and a destination path for one staged file. Operator-initiated,
// so it starts transferring as soon as it's submitted.
function SendForm({
  file, connections, onCancel, onSend,
}: {
  file:        StoredFile
  connections: Connection[]
  onCancel:    () => void
  onSend:      (payload: TransferPayload) => Promise<string | null>
}) {
  const [connId,     setConnId]     = useState(connections[0]?.id ?? '')
  const [remotePath, setRemotePath] = useState(`/tmp/${file.name}`)
  const [mode,       setMode]       = useState('')
  const [overwrite,  setOverwrite]  = useState(false)
  const [createDirs, setCreateDirs] = useState(false)
  const [sending,    setSending]    = useState(false)
  const [error,      setError]      = useState<string | null>(null)

  async function submit() {
    if (!connId)     { setError('Pick a connection'); return }
    if (!remotePath) { setError('Enter a destination path'); return }

    setSending(true)
    setError(null)
    const err = await onSend({
      direction:     'UPLOAD',
      connection_id: connId,
      remote_path:   remotePath,
      file_id:       file.id,
      mode:          mode.trim() || undefined,
      overwrite,
      create_dirs:   createDirs,
      description:   `Sent from the Vigil file store by the operator`,
    })
    setSending(false)
    if (err) setError(err)
  }

  return (
    <div className="file-send">
      <div className="file-send-row">
        <select
          className="form-input file-send-conn"
          value={connId}
          onChange={e => setConnId(e.target.value)}
        >
          {connections.length === 0 && <option value="">No connections</option>}
          {connections.map(c => (
            <option key={c.id} value={c.id}>{c.name}</option>
          ))}
        </select>
        <input
          className="form-input file-send-path"
          value={remotePath}
          placeholder="/opt/app/deploy.sh"
          onChange={e => setRemotePath(e.target.value)}
        />
        <input
          className="form-input file-send-mode"
          value={mode}
          placeholder="0644"
          onChange={e => setMode(e.target.value)}
        />
      </div>

      <div className="file-send-row">
        <label className="file-send-check">
          <input type="checkbox" checked={overwrite} onChange={e => setOverwrite(e.target.checked)} />
          Replace if it exists
        </label>
        <label className="file-send-check">
          <input type="checkbox" checked={createDirs} onChange={e => setCreateDirs(e.target.checked)} />
          Create parent dirs
        </label>
        <div style={{ flex: 1 }} />
        <button className="btn btn-ghost" onClick={onCancel} disabled={sending}>Cancel</button>
        <button className="btn btn-primary" onClick={submit} disabled={sending}>
          {sending ? 'Sending…' : 'Send'}
        </button>
      </div>

      {error && <div className="file-error">{error}</div>}
    </div>
  )
}
