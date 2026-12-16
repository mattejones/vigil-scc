import type { Transfer } from '../types'

interface Props {
  transfer: Transfer
  connName: string
  onApprove: () => void
  onReject:  () => void
  onStop:    () => void
}

export function formatBytes(n: number | undefined): string {
  if (n === undefined) return '—'
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = n / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1 }
  return `${v.toFixed(1)} ${units[i]}`
}

function badgeClass(status: Transfer['status']): string {
  switch (status) {
    case 'PENDING_APPROVAL': return 'badge-pending'
    case 'APPROVED':         return 'badge-approved'
    case 'RUNNING':          return 'badge-running'
    case 'COMPLETED':        return 'badge-completed'
    case 'REJECTED':         return 'badge-rejected'
    default:                 return 'badge-failed'
  }
}

function cardClass(status: Transfer['status']): string {
  switch (status) {
    case 'PENDING_APPROVAL': return 'pending'
    case 'APPROVED':
    case 'RUNNING':          return 'running'
    case 'COMPLETED':        return 'completed'
    case 'REJECTED':         return 'rejected'
    default:                 return 'failed'
  }
}

function statusLabel(status: Transfer['status']): string {
  switch (status) {
    case 'PENDING_APPROVAL': return 'NEEDS YOU'
    case 'APPROVED':         return 'QUEUED'
    case 'RUNNING':          return 'TRANSFERRING'
    default:                 return status
  }
}

export function TransferCard({ transfer, connName, onApprove, onReject, onStop }: Props) {
  const up       = transfer.direction === 'UPLOAD'
  const pending  = transfer.status === 'PENDING_APPROVAL'
  const inFlight = transfer.status === 'RUNNING' || transfer.status === 'APPROVED'
  const target   = transfer.resolved_remote_path ?? transfer.remote_path

  const total   = transfer.bytes_total
  const percent = total && total > 0
    ? Math.min(100, Math.round((transfer.bytes_done / total) * 100))
    : undefined

  return (
    <div className={`token-card transfer-card ${cardClass(transfer.status)}`}>
      <div className="token-card-top">
        <span className={`token-status-badge ${badgeClass(transfer.status)}`}>
          {statusLabel(transfer.status)}
        </span>
        <span className="transfer-kind">{up ? 'UPLOAD' : 'DOWNLOAD'}</span>
        <div style={{ flex: 1 }} />
        <span className="transfer-conn">{connName}</span>
      </div>

      <div className="transfer-path">
        <span className="transfer-file">{transfer.file_name}</span>
        <span className="transfer-arrow">{up ? '→' : '←'}</span>
        <span className="transfer-remote">{target}</span>
      </div>

      <div className="transfer-meta">
        <span>{formatBytes(total)}</span>
        {transfer.mode && <span>mode {transfer.mode}</span>}
        {transfer.create_dirs && <span>creates parent dirs</span>}
        <span>{transfer.source === 'AI' ? 'from the AI' : 'from you'}</span>
      </div>

      {transfer.description && (
        <div className="transfer-desc">{transfer.description}</div>
      )}

      {/* The one thing the operator must not miss before approving. */}
      {up && transfer.remote_before && (
        <div className="transfer-warn">
          Replaces an existing file — {formatBytes(transfer.remote_before.size)},
          mode {transfer.remote_before.mode}, modified{' '}
          {new Date(transfer.remote_before.mtime).toLocaleString()}
        </div>
      )}

      {inFlight && (
        <div className="progress-track">
          <div
            className={`progress-bar ${percent === undefined ? 'indeterminate' : ''}`}
            style={percent !== undefined ? { width: `${percent}%` } : undefined}
          />
        </div>
      )}
      {inFlight && (
        <div className="transfer-meta">
          <span>
            {formatBytes(transfer.bytes_done)}
            {total ? ` of ${formatBytes(total)}` : ''}
            {percent !== undefined ? ` · ${percent}%` : ''}
          </span>
        </div>
      )}

      {transfer.error && (
        <div className="transfer-error">
          {transfer.error.reason}
          {transfer.error.human_note ? ` — ${transfer.error.human_note}` : ''}
          {transfer.error.note ? ` — ${transfer.error.note}` : ''}
        </div>
      )}

      {(pending || inFlight) && (
        <div className="token-actions">
          {pending && (
            <>
              <button className="btn btn-approve" onClick={onApprove}>Approve</button>
              <button className="btn btn-reject"  onClick={onReject}>Reject</button>
            </>
          )}
          {inFlight && (
            <button className="btn btn-stop" onClick={onStop}>Stop</button>
          )}
        </div>
      )}
    </div>
  )
}
