import { DatabaseSync } from 'node:sqlite'

const summary = `
  SELECT id, agent, mode, start_ms AS start, end_ms AS end, requests, tokens,
         spent_nano / 1e9 AS spent, cap_nano / 1e9 AS cap, blocks,`
const fleetSummary = summary + `
         (SELECT COUNT(*) FROM agent_runs WHERE shift_id = shifts.id) AS agentCount,
         (SELECT COALESCE(SUM(saved_nano), 0) / 1e9 FROM agent_runs WHERE shift_id = shifts.id) AS saved,
         (SELECT COALESCE(SUM(routed), 0) FROM agent_runs WHERE shift_id = shifts.id) AS routed
  FROM shifts
`

export function summarizeProviders(models = []) {
  const grouped = new Map()
  for (const item of models) {
    let bucket = grouped.get(item.provider)
    if (!bucket) {
      bucket = {
        provider: item.provider,
        requests: 0,
        promptTokens: 0,
        completionTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
        tokens: 0,
        spentNano: 0,
        savedNano: 0,
        routed: 0,
        errors: 0,
        rateLimits: 0
      }
      grouped.set(item.provider, bucket)
    }
    bucket.requests += item.requests ?? 0
    bucket.promptTokens += item.promptTokens ?? 0
    bucket.completionTokens += item.completionTokens ?? 0
    bucket.cacheReadTokens += item.cacheReadTokens ?? 0
    bucket.cacheCreateTokens += item.cacheCreateTokens ?? 0
    bucket.tokens += item.tokens ?? 0
    bucket.spentNano += Math.round((item.spent ?? 0) * 1e9)
    bucket.savedNano += Math.round((item.saved ?? 0) * 1e9)
    bucket.routed += item.routed ?? 0
    bucket.errors += item.errors ?? 0
    bucket.rateLimits += item.rateLimits ?? 0
  }
  return Array.from(grouped.values(), ({ spentNano, savedNano, ...rest }) => ({
    ...rest,
    spent: spentNano / 1e9,
    saved: savedNano / 1e9
  })).sort((a, b) =>
    b.spent - a.spent || b.requests - a.requests || (a.provider < b.provider ? -1 : a.provider > b.provider ? 1 : 0)
  )
}

export class LedgerStore {
  constructor(path, { readOnly = false } = {}) {
    this.path = path
    this.db = new DatabaseSync(path, { readOnly })
    try {
      if (!readOnly) this.migrate()
      this.version = this.db.prepare('PRAGMA user_version').get().user_version
      this.legacy = readOnly && this.version < 2
      this.hasModels = !readOnly || this.version >= 3
      this.summary = this.legacy ? summary + ' 1 AS agentCount, 0 AS saved, 0 AS routed FROM shifts' : fleetSummary
      this.loadEventsStmt = this.db.prepare(`
        SELECT at_ms AS at, type, detail, spent_usd AS spent, ${this.legacy ? "'' AS agent" : 'agent'}
        FROM events WHERE shift_id = ? ORDER BY id ASC
      `)
      if (!readOnly) this.prepareWrites()
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  transaction(write) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      write()
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  migrate() {
    this.db.exec('PRAGMA journal_mode = WAL')
    this.transaction(() => {
      const { user_version: version } = this.db.prepare('PRAGMA user_version').get()
      if (version > 3) throw new Error('Unsupported ledger version')
      if (version < 3) {
        if (version < 2) {
          this.db.exec(`
            CREATE TABLE IF NOT EXISTS shifts (
              id TEXT PRIMARY KEY,
              agent TEXT NOT NULL,
              mode TEXT NOT NULL,
              start_ms INTEGER NOT NULL,
              end_ms INTEGER NOT NULL,
              cap_nano INTEGER NOT NULL,
              spent_nano INTEGER NOT NULL,
              requests INTEGER NOT NULL,
              tokens INTEGER NOT NULL,
              blocks INTEGER NOT NULL,
              updated_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS events (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              shift_id TEXT NOT NULL,
              at_ms INTEGER NOT NULL,
              type TEXT NOT NULL,
              detail TEXT NOT NULL,
              spent_usd REAL NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_events_shift ON events(shift_id, id);
            CREATE TABLE IF NOT EXISTS agent_runs (
              shift_id TEXT NOT NULL,
              agent TEXT NOT NULL,
              status TEXT NOT NULL,
              cap_nano INTEGER NOT NULL,
              spent_nano INTEGER NOT NULL,
              saved_nano INTEGER NOT NULL,
              requests INTEGER NOT NULL,
              tokens INTEGER NOT NULL,
              blocks INTEGER NOT NULL,
              routed INTEGER NOT NULL,
              PRIMARY KEY (shift_id, agent)
            );
            INSERT OR IGNORE INTO agent_runs
              SELECT id, agent, CASE WHEN mode IN ('killed', 'frozen') THEN mode ELSE 'live' END,
                     cap_nano, spent_nano, 0, requests, tokens, blocks, 0
              FROM shifts;
          `)
          const columns = this.db.prepare('PRAGMA table_info(events)').all()
          if (!columns.some(column => column.name === 'agent')) {
            this.db.exec("ALTER TABLE events ADD COLUMN agent TEXT NOT NULL DEFAULT ''")
          }
        }
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS shift_models (
            shift_id TEXT NOT NULL,
            provider TEXT NOT NULL,
            model TEXT NOT NULL,
            requests INTEGER NOT NULL,
            prompt_tokens INTEGER NOT NULL,
            completion_tokens INTEGER NOT NULL,
            cache_read_tokens INTEGER NOT NULL,
            cache_create_tokens INTEGER NOT NULL,
            tokens INTEGER NOT NULL,
            spent_nano INTEGER NOT NULL,
            saved_nano INTEGER NOT NULL,
            routed INTEGER NOT NULL,
            errors INTEGER NOT NULL,
            rate_limits INTEGER NOT NULL,
            PRIMARY KEY (shift_id, provider, model)
          );
          CREATE INDEX IF NOT EXISTS idx_shift_models_shift ON shift_models(shift_id);
        `)
        this.db.exec('PRAGMA user_version = 3')
      }
      // 1 when no program Sentinel started for the agent may still run. Unknown counts as 0.
      if (!this.db.prepare('PRAGMA table_info(agent_runs)').all().some(col => col.name === 'programs_stopped')) {
        this.db.exec('ALTER TABLE agent_runs ADD COLUMN programs_stopped INTEGER NOT NULL DEFAULT 0')
      }
      if (!this.db.prepare('PRAGMA table_info(shifts)').all().some(col => col.name === 'reserved_nano')) {
        this.db.exec('ALTER TABLE shifts ADD COLUMN reserved_nano INTEGER NOT NULL DEFAULT 0')
      }
      if (!this.db.prepare('PRAGMA table_info(agent_runs)').all().some(col => col.name === 'reserved_nano')) {
        this.db.exec('ALTER TABLE agent_runs ADD COLUMN reserved_nano INTEGER NOT NULL DEFAULT 0')
      }
      if (!this.db.prepare('PRAGMA table_info(shifts)').all().some(col => col.name === 'freeze_reason')) {
        this.db.exec('ALTER TABLE shifts ADD COLUMN freeze_reason TEXT')
      }
      if (!this.db.prepare('PRAGMA table_info(agent_runs)').all().some(col => col.name === 'freeze_reason')) {
        this.db.exec('ALTER TABLE agent_runs ADD COLUMN freeze_reason TEXT')
      }
      const cloudCols = this.db.prepare('PRAGMA table_info(cloud_commands)').all()
      if (!cloudCols.length) {
        this.db.exec(`
          CREATE TABLE cloud_commands (
            shift_id TEXT NOT NULL,
            cloud_url TEXT NOT NULL DEFAULT '',
            broker_id INTEGER NOT NULL DEFAULT 0,
            command_id INTEGER NOT NULL,
            outcome TEXT NOT NULL,
            detail TEXT,
            acked INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (shift_id, cloud_url, broker_id, command_id)
          );
        `)
      } else if (!cloudCols.some(col => col.name === 'cloud_url')) {
        this.db.exec(`
          ALTER TABLE cloud_commands RENAME TO cloud_commands_legacy;
          CREATE TABLE cloud_commands (
            shift_id TEXT NOT NULL,
            cloud_url TEXT NOT NULL DEFAULT '',
            broker_id INTEGER NOT NULL DEFAULT 0,
            command_id INTEGER NOT NULL,
            outcome TEXT NOT NULL,
            detail TEXT,
            acked INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (shift_id, cloud_url, broker_id, command_id)
          );
          INSERT INTO cloud_commands (shift_id, cloud_url, broker_id, command_id, outcome, detail, acked, updated_at)
            SELECT shift_id, '', 0, command_id, outcome, detail, acked, updated_at FROM cloud_commands_legacy;
          DROP TABLE cloud_commands_legacy;
        `)
      }
    })
  }

  prepareWrites() {
    this.upsertShiftStmt = this.db.prepare(`
      INSERT INTO shifts (id, agent, mode, freeze_reason, start_ms, end_ms, cap_nano, spent_nano, reserved_nano, requests, tokens, blocks, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        mode = excluded.mode,
        freeze_reason = excluded.freeze_reason,
        end_ms = excluded.end_ms,
        cap_nano = excluded.cap_nano,
        spent_nano = excluded.spent_nano,
        reserved_nano = excluded.reserved_nano,
        requests = excluded.requests,
        tokens = excluded.tokens,
        blocks = excluded.blocks,
        updated_at = excluded.updated_at
    `)
    this.insertEventStmt = this.db.prepare(`
      INSERT INTO events (shift_id, at_ms, type, detail, spent_usd, agent) VALUES (?, ?, ?, ?, ?, ?)
    `)
    this.saveAgentStmt = this.db.prepare(`
      INSERT INTO agent_runs (shift_id, agent, status, freeze_reason, cap_nano, spent_nano, reserved_nano, saved_nano, requests, tokens, blocks, routed, programs_stopped)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(shift_id, agent) DO UPDATE SET
        status = excluded.status,
        freeze_reason = excluded.freeze_reason,
        cap_nano = excluded.cap_nano,
        spent_nano = excluded.spent_nano,
        reserved_nano = excluded.reserved_nano,
        saved_nano = excluded.saved_nano,
        requests = excluded.requests,
        tokens = excluded.tokens,
        blocks = excluded.blocks,
        routed = excluded.routed,
        programs_stopped = excluded.programs_stopped
    `)
    this.saveModelStmt = this.db.prepare(`
      INSERT INTO shift_models (
        shift_id, provider, model, requests, prompt_tokens, completion_tokens,
        cache_read_tokens, cache_create_tokens, tokens, spent_nano, saved_nano,
        routed, errors, rate_limits
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(shift_id, provider, model) DO UPDATE SET
        requests = excluded.requests,
        prompt_tokens = excluded.prompt_tokens,
        completion_tokens = excluded.completion_tokens,
        cache_read_tokens = excluded.cache_read_tokens,
        cache_create_tokens = excluded.cache_create_tokens,
        tokens = excluded.tokens,
        spent_nano = excluded.spent_nano,
        saved_nano = excluded.saved_nano,
        routed = excluded.routed,
        errors = excluded.errors,
        rate_limits = excluded.rate_limits
    `)
    this.saveCloudCommandStmt = this.db.prepare(`
      INSERT INTO cloud_commands (shift_id, cloud_url, broker_id, command_id, outcome, detail, acked, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(shift_id, cloud_url, broker_id, command_id) DO UPDATE SET
        outcome = excluded.outcome,
        detail = excluded.detail,
        acked = MAX(cloud_commands.acked, excluded.acked),
        updated_at = excluded.updated_at
    `)
  }

  loadCloudCommands(shiftId, { cloudUrl = '', brokerId = null } = {}) {
    if (typeof cloudUrl !== 'string' || !cloudUrl || !Number.isSafeInteger(brokerId) || brokerId <= 0) {
      return []
    }
    try {
      return this.db.prepare(
        'SELECT command_id, outcome, detail, acked FROM cloud_commands WHERE shift_id = ? AND cloud_url = ? AND broker_id = ?'
      ).all(shiftId, cloudUrl, brokerId)
    } catch {
      return []
    }
  }

  saveCloudCommand(shiftId, { cloudUrl = '', brokerId = null, id, outcome, detail = null, acked = false }) {
    if (!this.saveCloudCommandStmt) return
    if (typeof cloudUrl !== 'string' || !cloudUrl || !Number.isSafeInteger(brokerId) || brokerId <= 0) return
    try {
      this.saveCloudCommandStmt.run(shiftId, cloudUrl, brokerId, id, outcome, detail, acked ? 1 : 0, Date.now())
    } catch {}
  }

  listShifts(limit = 10) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Expected a positive shift limit')
    return this.db.prepare(this.summary + ' ORDER BY start_ms DESC, rowid DESC LIMIT ?').all(limit)
  }

  getShift(shiftId) {
    const shift = this.db.prepare(this.summary + ' WHERE id = ?').get(shiftId)
    if (!shift) return null
    const agents = this.legacy ? [{
      name: shift.agent, status: ['killed', 'frozen'].includes(shift.mode) ? shift.mode : 'live',
      cap: shift.cap, spent: shift.spent, saved: 0, requests: shift.requests,
      tokens: shift.tokens, blocks: shift.blocks, routed: 0
    }] : this.db.prepare(`
      SELECT agent AS name, status, cap_nano / 1e9 AS cap, spent_nano / 1e9 AS spent,
             saved_nano / 1e9 AS saved, requests, tokens, blocks, routed
      FROM agent_runs WHERE shift_id = ? ORDER BY rowid
    `).all(shiftId)
    const models = this.hasModels ? this.db.prepare(`
      SELECT provider, model, requests,
             prompt_tokens AS promptTokens,
             completion_tokens AS completionTokens,
             cache_read_tokens AS cacheReadTokens,
             cache_create_tokens AS cacheCreateTokens,
             tokens,
             spent_nano / 1e9 AS spent,
             saved_nano / 1e9 AS saved,
             routed,
             errors,
             rate_limits AS rateLimits
      FROM shift_models
      WHERE shift_id = ?
      ORDER BY spent_nano DESC, requests DESC, model ASC
    `).all(shiftId).map(row => ({ ...row })) : []
    const providers = summarizeProviders(models)
    const providerErrors = models.reduce((sum, item) => sum + item.errors, 0)
    const rateLimits = models.reduce((sum, item) => sum + item.rateLimits, 0)
    return { ...shift, agents, models, providers, providerErrors, rateLimits, events: this.loadEventsStmt.all(shiftId) }
  }

  loadActiveShift(agent, now = Date.now()) {
    const row = this.db.prepare(`
      SELECT * FROM shifts WHERE agent = ? AND end_ms > ? ORDER BY updated_at DESC LIMIT 1
    `).get(agent, now)
    if (!row) return null
    const agents = this.legacy ? [] : this.db.prepare('SELECT * FROM agent_runs WHERE shift_id = ? ORDER BY rowid').all(row.id)
    const models = this.hasModels ? this.db.prepare('SELECT * FROM shift_models WHERE shift_id = ?').all(row.id) : []
    const events = this.loadEventsStmt.all(row.id)
    return { ...row, agents, models, events }
  }

  saveShift(shift, event) {
    this.transaction(() => {
      this.upsertShiftStmt.run(
        shift.id, shift.agent, shift.mode, shift.freezeReason ?? null, shift.start, shift.end, shift.cap,
        shift.spent, shift.reserved ?? 0, shift.requests, shift.tokens, shift.blocks, Date.now()
      )
      const agents = shift.agents?.values() ?? [{
        ...shift, name: shift.agent, status: ['killed', 'frozen'].includes(shift.mode) ? shift.mode : 'live'
      }]
      for (const agent of agents) {
        this.saveAgentStmt.run(
          shift.id, agent.name, agent.status, agent.freezeReason ?? null, agent.cap, agent.spent, agent.reserved ?? 0, agent.saved ?? 0,
          agent.requests, agent.tokens, agent.blocks, agent.routed ?? 0,
          Number(agent.stops?.size === 0 && !agent.programs.size && !agent.unsure)
        )
      }
      for (const model of shift.models?.values() ?? []) {
        this.saveModelStmt.run(
          shift.id, model.provider, model.model,
          model.requests ?? 0, model.promptTokens ?? 0, model.completionTokens ?? 0,
          model.cacheReadTokens ?? 0, model.cacheCreateTokens ?? 0, model.tokens ?? 0,
          model.spent ?? 0, model.saved ?? 0, model.routed ?? 0,
          model.errors ?? 0, model.rateLimits ?? 0
        )
      }
      if (event) this.appendEvent(shift.id, event)
    })
  }

  appendEvent(shiftId, event) {
    this.insertEventStmt.run(shiftId, event.at, event.type, event.detail, event.spent, event.agent ?? '')
  }

  close() {
    this.db.close()
  }
}
