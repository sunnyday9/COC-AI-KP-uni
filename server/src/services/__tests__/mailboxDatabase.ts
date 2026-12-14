/**
 * In-memory PostgreSQL double for the room mailbox.
 *
 * The mailbox owns two tables (`room_commands`, `rooms`). This double models
 * the predicates the real SQL relies on: `clock_timestamp()`, the partial
 * active-action unique index, the ordered claim fence, and the retention
 * window narrowing after a result is written. It recognises exactly the
 * statements `roomMailbox.ts` and `roomStorage.claimNextRoomCommand` emit and
 * throws on anything else so a drifted query fails loudly instead of passing.
 */
export interface MailboxCommandRow {
  sequence: number
  request_id: string
  room_id: string
  user_id: number
  action_id: string | null
  command: unknown
  expires_at: number
  claimed_by: string | null
  claim_expires_at: number | null
  presence_loss: boolean
  result: unknown | null
  admission_partition: number
}

export interface MailboxRoomRow {
  worker_id: string | null
  worker_expires_at: number | null
}

type QueryResult = { rows: Record<string, unknown>[]; rowCount: number }
type StatementWaiter = { match: (sql: string) => boolean; resolve: () => void }

const ADMISSION_MASK = 15

/**
 * Deterministic JS partition hash for this test double, not Postgres
 * `hashtextextended`. The double only needs one stable partition per room.
 */
export function mailboxPartition(roomId: string): number {
  let hash = 0
  for (const char of roomId) hash = (Math.imul(hash, 31) + (char.codePointAt(0) ?? 0)) | 0
  return hash & ADMISSION_MASK
}

function queryText(first: unknown): string {
  const raw = typeof first === 'string' ? first : (first as { text?: unknown } | null)?.text
  return String(raw ?? '').replace(/\s+/g, ' ').trim()
}

function queryParams(first: unknown, values: unknown[] | undefined): unknown[] {
  if (typeof first === 'string') return values ?? []
  return ((first as { values?: unknown[] } | null)?.values) ?? []
}

function parseStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String)
  return String(value ?? '').replace(/^\{|\}$/g, '').split(',').filter(Boolean)
}

export class MailboxDatabase {
  /** Simulated clock shared by every `clock_timestamp()` predicate. */
  now = 0
  rows: MailboxCommandRow[] = []
  rooms = new Map<string, MailboxRoomRow>()
  statements: string[] = []
  ddl: string[] = []
  private sequence = 0
  private waiters: StatementWaiter[] = []

  reset(): void {
    this.now = 0
    this.rows = []
    this.rooms = new Map()
    this.statements = []
    this.ddl = []
    this.sequence = 0
    this.waiters = []
  }

  addRoom(roomId: string, lease: Partial<MailboxRoomRow> = {}): void {
    this.rooms.set(roomId, { worker_id: lease.worker_id ?? null, worker_expires_at: lease.worker_expires_at ?? null })
  }

  get pool(): { query: (first: unknown, values?: unknown[]) => Promise<QueryResult> } {
    return { query: (first, values) => this.query(first, values) }
  }

  async query(first: unknown, values?: unknown[]): Promise<QueryResult> {
    const sql = queryText(first)
    const params = queryParams(first, values)
    this.statements.push(sql)
    this.settleWaiters(sql)
    return this.run(sql, params)
  }

  /** Resolve once at least `count` statements with the prefix have run. */
  async waitForStatementCount(prefix: string, count: number): Promise<void> {
    const seen = () => this.statements.filter((sql) => sql.startsWith(prefix)).length
    while (seen() < count) {
      await new Promise<void>((resolve) => {
        this.waiters.push({ match: (sql) => sql.startsWith(prefix), resolve })
      })
    }
  }

  private settleWaiters(sql: string): void {
    const remaining: StatementWaiter[] = []
    for (const waiter of this.waiters) {
      if (waiter.match(sql)) waiter.resolve()
      else remaining.push(waiter)
    }
    this.waiters = remaining
  }

  private run(sql: string, params: unknown[]): QueryResult {
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK' || sql.startsWith('SET LOCAL')) {
      return { rows: [], rowCount: 0 }
    }
    if (sql.includes('CREATE TABLE IF NOT EXISTS room_commands')) {
      this.ddl.push(sql)
      return { rows: [], rowCount: 0 }
    }
    if (sql.includes('pg_advisory_xact_lock(17407, 121)')) {
      return { rows: [], rowCount: 1 }
    }
    if (sql.includes('pg_advisory_xact_lock(17407, 1210')) {
      return { rows: [{ partition: mailboxPartition(String(params[0])) }], rowCount: 1 }
    }
    if (sql.startsWith('DELETE FROM room_commands WHERE sequence IN') && sql.includes('admission_partition')) {
      const partition = Number(params[0])
      const expired = this.rows
        .filter((row) => row.admission_partition === partition && !row.presence_loss && row.expires_at <= this.now &&
          (row.result !== null || row.claimed_by === null || row.claim_expires_at === null || row.claim_expires_at <= this.now))
        .sort((left, right) => left.expires_at - right.expires_at)
        .slice(0, 32)
      const removed = new Set(expired.map((row) => row.sequence))
      this.rows = this.rows.filter((row) => !removed.has(row.sequence))
      return { rows: [], rowCount: expired.length }
    }
    if (sql.startsWith('DELETE FROM room_commands WHERE NOT presence_loss AND room_id = $1')) {
      const [roomId, rawUserId, actionId] = params
      const before = this.rows.length
      this.rows = this.rows.filter((row) => !(row.room_id === roomId && row.user_id === Number(rawUserId) &&
        row.action_id === actionId && !row.presence_loss && row.result === null && row.expires_at <= this.now &&
        (row.claimed_by === null || row.claim_expires_at === null || row.claim_expires_at <= this.now)))
      return { rows: [], rowCount: before - this.rows.length }
    }
    if (sql.startsWith('UPDATE room_commands SET expires_at = CASE WHEN')) {
      const [roomId, rawUserId, actionId, ttl, rawCommand] = params
      const active = this.rows.find((row) => row.room_id === roomId && row.user_id === Number(rawUserId) &&
        row.action_id === actionId && !row.presence_loss && row.result === null)
      if (!active) return { rows: [], rowCount: 0 }
      const samePayload = JSON.stringify(active.command) === String(rawCommand)
      if (samePayload) active.expires_at = Math.max(active.expires_at, this.now + Number(ttl))
      return {
        rows: [{
          request_id: active.request_id,
          same_payload: samePayload,
        }],
        rowCount: 1,
      }
    }
    if (sql.startsWith('SELECT count(*)::int AS total FROM room_commands')) {
      const partition = Number(params[0])
      const finishedFilter = sql.includes('result IS NULL')
      const total = this.rows.filter((row) => row.admission_partition === partition && !row.presence_loss &&
        row.expires_at > this.now && (!finishedFilter || row.result === null)).length
      return { rows: [{ total }], rowCount: 1 }
    }
    if (sql.startsWith('INSERT INTO room_commands')) return this.insert(sql, params)
    if (sql.startsWith('SELECT request_id, result FROM room_commands')) return this.selectResults(params)
    if (sql.startsWith('SELECT 1 FROM room_commands WHERE request_id = $1 AND claimed_by = $2')) {
      const row = this.rows.find((entry) => entry.request_id === params[0] && entry.claimed_by === params[1])
      const live = row !== undefined && row.result === null && row.claim_expires_at !== null && row.claim_expires_at > this.now
      return { rows: live ? [{ '?column?': 1 }] : [], rowCount: live ? 1 : 0 }
    }
    if (sql.startsWith('UPDATE room_commands SET result = $3')) return this.writeResult(params)
    if (sql.startsWith('UPDATE room_commands SET claim_expires_at = clock_timestamp() +')) return this.renewClaim(params)
    if (sql.startsWith('UPDATE room_commands SET claimed_by = NULL, claim_expires_at = NULL')) {
      const row = this.rows.find((entry) => entry.request_id === params[0] && entry.claimed_by === params[1] && entry.result === null)
      if (!row) return { rows: [], rowCount: 0 }
      row.claimed_by = null
      row.claim_expires_at = null
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('DELETE FROM room_commands WHERE request_id = $1')) {
      const before = this.rows.length
      const guarded = sql.includes('claimed_by IS NULL')
      this.rows = this.rows.filter((row) => !(row.request_id === params[0] && (
        !guarded || row.result !== null || row.claimed_by === null ||
        row.claim_expires_at === null || row.claim_expires_at <= this.now
      )))
      return { rows: [], rowCount: before - this.rows.length }
    }
    if (sql.startsWith('DELETE FROM room_commands WHERE sequence IN') && sql.includes('expires_at <= clock_timestamp()')) {
      const before = this.rows.length
      this.rows = this.rows.filter((row) => row.expires_at > this.now ||
        (row.result === null && row.claimed_by !== null && row.claim_expires_at !== null && row.claim_expires_at > this.now))
      return { rows: [], rowCount: before - this.rows.length }
    }
    if (sql.startsWith('SELECT c.sequence, c.room_id FROM room_commands c')) return this.probeClaim(params)
    if (sql.startsWith('SELECT (earlier.expires_at > clock_timestamp()')) return this.checkPredecessors(params)
    if (sql.startsWith('WITH command AS')) return this.claim(sql, params)
    throw new Error('mailbox double received an unexpected statement: ' + sql.slice(0, 160))
  }

  private insert(sql: string, params: unknown[]): QueryResult {
    const durable = sql.includes('action_id')
    const [requestId, roomId, rawUserId, ...rest] = params
    const userId = Number(rawUserId)
    if (!durable) {
      const [rawCommand, ttl] = rest
      this.rows.push(this.row(String(requestId), String(roomId), userId, null, rawCommand, this.now + Number(ttl)))
      return { rows: [{ request_id: requestId }], rowCount: 1 }
    }
    const [actionId, rawCommand, ttl] = rest
    const key = actionId === null ? null : String(actionId)
    const expiresAt = this.now + Number(ttl)
    const active = key === null ? undefined : this.rows.find((row) => row.room_id === roomId &&
      row.user_id === userId && row.action_id === key && !row.presence_loss && row.result === null)
    if (active) {
      active.expires_at = Math.max(active.expires_at, expiresAt)
      return {
        rows: [{
          request_id: active.request_id,
          same_payload: JSON.stringify(active.command) === String(rawCommand),
        }],
        rowCount: 1,
      }
    }
    this.rows.push(this.row(String(requestId), String(roomId), userId, key, rawCommand, expiresAt))
    return { rows: [{ request_id: requestId, same_payload: true }], rowCount: 1 }
  }

  private row(
    requestId: string, roomId: string, userId: number, actionId: string | null, rawCommand: unknown, expiresAt: number,
  ): MailboxCommandRow {
    return {
      sequence: ++this.sequence,
      request_id: requestId,
      room_id: roomId,
      user_id: userId,
      action_id: actionId,
      command: typeof rawCommand === 'string' ? JSON.parse(rawCommand) : rawCommand,
      expires_at: expiresAt,
      claimed_by: null,
      claim_expires_at: null,
      presence_loss: false,
      result: null,
      admission_partition: mailboxPartition(roomId),
    }
  }

  private selectResults(params: unknown[]): QueryResult {
    const ids = new Set(parseStringArray(params[0]))
    const rows = this.rows
      .filter((row) => ids.has(row.request_id) && (
        row.result !== null || row.expires_at > this.now ||
        (row.claimed_by !== null && row.claim_expires_at !== null && row.claim_expires_at > this.now)
      ))
      .map((row) => ({ request_id: row.request_id, result: row.result }))
    return { rows, rowCount: rows.length }
  }

  /** Only a still-live claim is extended; a released slot is never resurrected. */
  private renewClaim(params: unknown[]): QueryResult {
    const row = this.rows.find((entry) => entry.request_id === params[0] && entry.claimed_by === params[1] &&
      entry.result === null && entry.claim_expires_at !== null && entry.claim_expires_at > this.now)
    if (!row) return { rows: [], rowCount: 0 }
    row.claim_expires_at = this.now + Number(params[2])
    return { rows: [], rowCount: 1 }
  }

  private writeResult(params: unknown[]): QueryResult {
    const row = this.rows.find((entry) => entry.request_id === params[0] && entry.claimed_by === params[1])
    if (!row) return { rows: [], rowCount: 0 }
    // Retention starts at completion; the pre-execution live check is the only
    // expiry gate, so a late result is still written for stage-two readers.
    row.result = typeof params[2] === 'string' ? JSON.parse(params[2]) : params[2]
    row.expires_at = this.now + Number(params[3])
    return { rows: [], rowCount: 1 }
  }

  private probeClaim(params: unknown[]): QueryResult {
    const active = new Set(parseStringArray(params[0]))
    const blockedRooms = new Set(parseStringArray(params[1]))
    const worker = String(params[2])
    const candidate = this.rows
      .filter((row) => row.claimed_by === null ||
        (row.result === null && (row.presence_loss || row.action_id !== null) &&
          row.claim_expires_at !== null && row.claim_expires_at <= this.now))
      .filter((row) => row.expires_at > this.now && !active.has(row.request_id) && !blockedRooms.has(row.room_id))
      .filter((row) => this.roomAcceptsClaim(row.room_id, worker))
      .filter((row) => !this.rows.some((earlier) => earlier.room_id === row.room_id &&
        earlier.sequence < row.sequence && earlier.result === null &&
        (earlier.expires_at > this.now ||
          (earlier.claimed_by !== null && earlier.claim_expires_at !== null && earlier.claim_expires_at > this.now))))
      .sort((left, right) => left.sequence - right.sequence)[0]
    return candidate
      ? { rows: [{ sequence: candidate.sequence, room_id: candidate.room_id }], rowCount: 1 }
      : { rows: [], rowCount: 0 }
  }

  private checkPredecessors(params: unknown[]): QueryResult {
    const roomId = String(params[0])
    const sequence = Number(params[1])
    const rows = this.rows
      .filter((earlier) => earlier.room_id === roomId && earlier.sequence < sequence && earlier.result === null)
      .map((earlier) => ({
        live: earlier.expires_at > this.now ||
          (earlier.claimed_by !== null && earlier.claim_expires_at !== null && earlier.claim_expires_at > this.now),
      }))
    return { rows, rowCount: rows.length }
  }

  private claim(sql: string, params: unknown[]): QueryResult {
    if (sql.startsWith('WITH command AS (SELECT $1::bigint AS sequence)')) {
      const sequence = Number(params[0])
      const row = this.rows.find((entry) => entry.sequence === sequence)
      if (!row) return { rows: [], rowCount: 0 }
      row.claimed_by = String(params[1])
      row.claim_expires_at = this.now + Number(params[2])
      return {
        rows: [{
          request_id: row.request_id, room_id: row.room_id, user_id: row.user_id,
          action_id: row.action_id, command: row.command, presence_loss: row.presence_loss,
        }],
        rowCount: 1,
      }
    }
    const active = new Set(parseStringArray(params[0]))
    const worker = String(params[1])
    const claimable = this.rows
      .filter((row) => row.claimed_by === null ||
        (row.result === null && (row.presence_loss || row.action_id !== null) &&
          row.claim_expires_at !== null && row.claim_expires_at <= this.now))
      .filter((row) => row.expires_at > this.now && !active.has(row.request_id))
      .filter((row) => this.roomAcceptsClaim(row.room_id, worker))
      .filter((row) => !this.rows.some((earlier) => earlier.room_id === row.room_id &&
        earlier.sequence < row.sequence && earlier.result === null &&
        (earlier.expires_at > this.now ||
          (earlier.claimed_by !== null && earlier.claim_expires_at !== null && earlier.claim_expires_at > this.now))))
      .sort((left, right) => left.sequence - right.sequence)
    const row = claimable[0]
    if (!row) return { rows: [], rowCount: 0 }
    row.claimed_by = String(params[2])
    row.claim_expires_at = this.now + Number(params[3])
    return {
      rows: [{
        request_id: row.request_id, room_id: row.room_id, user_id: row.user_id,
        action_id: row.action_id, command: row.command, presence_loss: row.presence_loss,
      }],
      rowCount: 1,
    }
  }

  private roomAcceptsClaim(roomId: string, worker: string): boolean {
    const room = this.rooms.get(roomId)
    if (!room) return true
    return room.worker_id === worker || room.worker_expires_at === null || room.worker_expires_at <= this.now
  }
}

let database: MailboxDatabase | undefined

export function getMailboxDatabase(): MailboxDatabase {
  database ??= new MailboxDatabase()
  return database
}

export function resetMailboxDatabase(): MailboxDatabase {
  const instance = getMailboxDatabase()
  instance.reset()
  return instance
}
