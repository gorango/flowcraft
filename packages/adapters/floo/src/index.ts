import type {
	AdapterOptions,
	IAsyncContext,
	ICoordinationStore,
	ILogger,
	JobPayload,
	PatchOperation,
	WorkflowResult,
} from 'flowcraft'
import { BaseDistributedAdapter } from 'flowcraft'

/**
 * The subset of a `pg` Pool or Client this adapter needs. A Floo app's
 * managed Postgres connection string (DATABASE_URL) can back either one.
 */
export interface PgQueryable {
	query(
		text: string,
		params?: unknown[],
	): Promise<{ rows: Record<string, any>[]; rowCount: number | null }>
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/

function table(name: string): string {
	if (!IDENTIFIER.test(name)) throw new Error(`Invalid table name: ${name}`)
	return name
}

export interface FlooTables {
	jobs?: string
	contexts?: string
	statuses?: string
	coordination?: string
}

function resolveTables(tables: FlooTables = {}) {
	return {
		jobs: table(tables.jobs ?? 'flowcraft_jobs'),
		contexts: table(tables.contexts ?? 'flowcraft_contexts'),
		statuses: table(tables.statuses ?? 'flowcraft_statuses'),
		coordination: table(tables.coordination ?? 'flowcraft_coordination'),
	}
}

/** Create the queue, context, status, and coordination tables if missing. */
export async function ensureFlooSchema(pg: PgQueryable, tables?: FlooTables): Promise<void> {
	const t = resolveTables(tables)
	await pg.query(`
		CREATE TABLE IF NOT EXISTS ${t.jobs} (
			id BIGSERIAL PRIMARY KEY,
			payload JSONB NOT NULL,
			status TEXT NOT NULL DEFAULT 'pending',
			attempts INT NOT NULL DEFAULT 0,
			available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
			locked_at TIMESTAMPTZ,
			created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
		);
		CREATE INDEX IF NOT EXISTS ${t.jobs.split('.').pop()}_pending_idx
			ON ${t.jobs} (available_at, id) WHERE status = 'pending';
		CREATE TABLE IF NOT EXISTS ${t.contexts} (
			run_id TEXT PRIMARY KEY,
			context_data JSONB NOT NULL DEFAULT '{}'::jsonb
		);
		CREATE TABLE IF NOT EXISTS ${t.statuses} (
			run_id TEXT PRIMARY KEY,
			status TEXT NOT NULL,
			status_data JSONB,
			updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
		);
		CREATE TABLE IF NOT EXISTS ${t.coordination} (
			key TEXT PRIMARY KEY,
			value TEXT,
			counter BIGINT NOT NULL DEFAULT 0,
			expires_at TIMESTAMPTZ NOT NULL
		)`)
}

/** IAsyncContext over a JSONB column, modeled on the RabbitMQ adapter's PostgresContext. */
export class FlooPostgresContext implements IAsyncContext<Record<string, any>> {
	public readonly type = 'async' as const
	private readonly tableName: string

	constructor(
		private readonly runId: string,
		private readonly pg: PgQueryable,
		tableName = 'flowcraft_contexts',
	) {
		this.tableName = table(tableName)
	}

	private async readContext(): Promise<Record<string, any>> {
		const res = await this.pg.query(
			`SELECT context_data FROM ${this.tableName} WHERE run_id = $1`,
			[this.runId],
		)
		return res.rows[0]?.context_data || {}
	}

	async get<K extends string>(key: K): Promise<any> {
		return (await this.readContext())[key]
	}

	async set<K extends string>(key: K, value: any): Promise<void> {
		await this.pg.query(
			`INSERT INTO ${this.tableName} (run_id, context_data) VALUES ($1, $2)
			 ON CONFLICT (run_id) DO UPDATE
			 SET context_data = ${this.tableName}.context_data || $2::jsonb`,
			[this.runId, JSON.stringify({ [key]: value })],
		)
	}

	async has<K extends string>(key: K): Promise<boolean> {
		return Object.hasOwn(await this.readContext(), key)
	}

	async delete<K extends string>(key: K): Promise<boolean> {
		const res = await this.pg.query(
			`UPDATE ${this.tableName} SET context_data = context_data - $2
			 WHERE run_id = $1 AND context_data ? $2`,
			[this.runId, key],
		)
		return !!res.rowCount
	}

	async toJSON(): Promise<Record<string, any>> {
		return this.readContext()
	}

	async patch(operations: PatchOperation[]): Promise<void> {
		if (operations.length === 0) return
		let expr = 'context_data'
		const values: unknown[] = [this.runId]
		for (const op of operations) {
			if (op.op === 'set') {
				values.push(JSON.stringify(op.value))
				// Keys come from workflow definitions; pass the path as a parameter.
				values.push([op.key])
				expr = `jsonb_set(${expr}, $${values.length}, $${values.length - 1}::jsonb)`
			} else {
				values.push(op.key)
				expr = `(${expr} - $${values.length})`
			}
		}
		await this.pg.query(
			`INSERT INTO ${this.tableName} (run_id, context_data) VALUES ($1, '{}'::jsonb)
			 ON CONFLICT (run_id) DO NOTHING`,
			[this.runId],
		)
		await this.pg.query(
			`UPDATE ${this.tableName} SET context_data = ${expr} WHERE run_id = $1`,
			values,
		)
	}
}

/**
 * ICoordinationStore on Postgres, replacing the Redis store the other
 * adapters use, so a Floo deployment needs no second datastore.
 */
export class PostgresCoordinationStore implements ICoordinationStore {
	private readonly tableName: string

	constructor(
		private readonly pg: PgQueryable,
		tableName = 'flowcraft_coordination',
	) {
		this.tableName = table(tableName)
	}

	async increment(key: string, ttlSeconds: number): Promise<number> {
		const res = await this.pg.query(
			`INSERT INTO ${this.tableName} (key, counter, expires_at)
			 VALUES ($1, 1, NOW() + ($2 || ' seconds')::interval)
			 ON CONFLICT (key) DO UPDATE SET
				counter = CASE WHEN ${this.tableName}.expires_at <= NOW()
					THEN 1 ELSE ${this.tableName}.counter + 1 END,
				expires_at = NOW() + ($2 || ' seconds')::interval
			 RETURNING counter`,
			[key, String(ttlSeconds)],
		)
		return Number(res.rows[0]?.counter ?? 0)
	}

	async setIfNotExist(key: string, value: string, ttlSeconds: number): Promise<boolean> {
		const res = await this.pg.query(
			`INSERT INTO ${this.tableName} (key, value, expires_at)
			 VALUES ($1, $2, NOW() + ($3 || ' seconds')::interval)
			 ON CONFLICT (key) DO UPDATE SET
				value = EXCLUDED.value, counter = 0, expires_at = EXCLUDED.expires_at
			 WHERE ${this.tableName}.expires_at <= NOW()
			 RETURNING key`,
			[key, value, String(ttlSeconds)],
		)
		return res.rows.length > 0
	}

	async extendTTL(key: string, ttlSeconds: number): Promise<boolean> {
		const res = await this.pg.query(
			`UPDATE ${this.tableName}
			 SET expires_at = NOW() + ($2 || ' seconds')::interval
			 WHERE key = $1 AND expires_at > NOW()`,
			[key, String(ttlSeconds)],
		)
		return !!res.rowCount
	}

	async delete(key: string): Promise<void> {
		await this.pg.query(`DELETE FROM ${this.tableName} WHERE key = $1`, [key])
	}

	async get(key: string): Promise<string | undefined> {
		const res = await this.pg.query(
			`SELECT value FROM ${this.tableName} WHERE key = $1 AND expires_at > NOW()`,
			[key],
		)
		return res.rows[0]?.value ?? undefined
	}
}

export interface FlooAdapterOptions extends Omit<AdapterOptions, 'coordinationStore'> {
	/** A pg Pool or Client connected to the app's Floo managed Postgres. */
	pgClient: PgQueryable
	/** Defaults to a PostgresCoordinationStore on the same database. */
	coordinationStore?: ICoordinationStore
	tables?: FlooTables
	/** How often the worker polls for jobs. Default 1000ms. */
	pollIntervalMs?: number
	/** Max jobs claimed per poll. Default 10. */
	batchSize?: number
	/** Jobs stuck in 'processing' longer than this are reclaimed. Default 300s. */
	visibilityTimeoutSeconds?: number
	/** Base URL of the hosting app, used to build webhook URLs. */
	webhookBaseUrl?: string
}

/**
 * Distributed adapter for workflows hosted on Floo: the job queue, context
 * store, status store, and coordination store all live in the app's managed
 * Postgres, claimed with SELECT ... FOR UPDATE SKIP LOCKED. No Redis or
 * external broker is required.
 */
export class FlooAdapter extends BaseDistributedAdapter {
	private readonly pg: PgQueryable
	private readonly tables: ReturnType<typeof resolveTables>
	private readonly pollIntervalMs: number
	private readonly batchSize: number
	private readonly visibilityTimeoutSeconds: number
	private readonly webhookBaseUrl?: string
	private timer?: ReturnType<typeof setTimeout>
	private polling = false
	private stopped = false

	constructor(options: FlooAdapterOptions) {
		super({
			...options,
			coordinationStore:
				options.coordinationStore ??
				new PostgresCoordinationStore(options.pgClient, options.tables?.coordination),
		})
		this.pg = options.pgClient
		this.tables = resolveTables(options.tables)
		this.pollIntervalMs = options.pollIntervalMs ?? 1000
		this.batchSize = options.batchSize ?? 10
		this.visibilityTimeoutSeconds = options.visibilityTimeoutSeconds ?? 300
		this.webhookBaseUrl = options.webhookBaseUrl
	}

	protected createContext(runId: string): FlooPostgresContext {
		return new FlooPostgresContext(runId, this.pg, this.tables.contexts)
	}

	/** Enqueue a job; also usable client-side to start a workflow's first node. */
	public async enqueue(job: JobPayload): Promise<void> {
		await this.pg.query(`INSERT INTO ${this.tables.jobs} (payload) VALUES ($1)`, [
			JSON.stringify(job),
		])
	}

	protected async enqueueJob(job: JobPayload): Promise<void> {
		await this.enqueue(job)
	}

	protected async onJobStart(runId: string): Promise<void> {
		await this.pg.query(
			`INSERT INTO ${this.tables.statuses} (run_id, status, updated_at)
			 VALUES ($1, 'running', NOW())
			 ON CONFLICT (run_id) DO UPDATE SET status = 'running', updated_at = NOW()
			 WHERE ${this.tables.statuses}.status = 'running'`,
			[runId],
		)
	}

	protected async publishFinalResult(
		runId: string,
		result: { status: string; payload?: WorkflowResult; reason?: string },
	): Promise<void> {
		await this.pg.query(
			`INSERT INTO ${this.tables.statuses} (run_id, status, status_data, updated_at)
			 VALUES ($1, $2, $3, NOW())
			 ON CONFLICT (run_id) DO UPDATE
			 SET status = $2, status_data = $3, updated_at = NOW()`,
			[runId, result.status, JSON.stringify(result)],
		)
		this.logger.info(`[FlooAdapter] Published final result for Run ID ${runId}.`)
	}

	public async registerWebhookEndpoint(
		runId: string,
		nodeId: string,
	): Promise<{ url: string; event: string }> {
		if (!this.webhookBaseUrl) {
			throw new Error(
				'registerWebhookEndpoint requires webhookBaseUrl (the Floo app URL) in FlooAdapter options',
			)
		}
		return {
			url: `${this.webhookBaseUrl.replace(/\/$/, '')}/webhooks/${runId}/${nodeId}`,
			event: `webhook:${runId}:${nodeId}`,
		}
	}

	protected async processJobs(handler: (job: JobPayload) => Promise<void>): Promise<void> {
		if (this.polling) {
			this.logger.warn('[FlooAdapter] Worker is already polling.')
			return
		}
		this.polling = true
		this.stopped = false
		await ensureFlooSchema(this.pg, this.tables)
		this.logger.info(`[FlooAdapter] Worker polling ${this.tables.jobs} for jobs.`)

		const poll = async () => {
			if (this.stopped) return
			try {
				await this.claimAndRun(handler)
			} catch (error) {
				this.logger.error('[FlooAdapter] Poll failed:', { error })
			}
			if (!this.stopped) this.timer = setTimeout(poll, this.pollIntervalMs)
		}
		await poll()
	}

	private async claimAndRun(handler: (job: JobPayload) => Promise<void>): Promise<void> {
		// Reclaim jobs whose worker died mid-processing.
		await this.pg.query(
			`UPDATE ${this.tables.jobs} SET status = 'pending', locked_at = NULL
			 WHERE status = 'processing'
			 AND locked_at < NOW() - ($1 || ' seconds')::interval`,
			[String(this.visibilityTimeoutSeconds)],
		)
		const claimed = await this.pg.query(
			`UPDATE ${this.tables.jobs} SET status = 'processing', locked_at = NOW(),
				attempts = attempts + 1
			 WHERE id IN (
				SELECT id FROM ${this.tables.jobs}
				WHERE status = 'pending' AND available_at <= NOW()
				ORDER BY id FOR UPDATE SKIP LOCKED LIMIT $1
			 )
			 RETURNING id, payload`,
			[this.batchSize],
		)
		await Promise.all(
			claimed.rows.map(async (row) => {
				try {
					await handler(row.payload as JobPayload)
					await this.pg.query(`DELETE FROM ${this.tables.jobs} WHERE id = $1`, [row.id])
				} catch (error) {
					this.logger.error('[FlooAdapter] Job failed, requeueing with backoff:', { error })
					await this.pg.query(
						`UPDATE ${this.tables.jobs}
						 SET status = 'pending', locked_at = NULL,
							available_at = NOW() + INTERVAL '30 seconds'
						 WHERE id = $1`,
						[row.id],
					)
				}
			}),
		)
	}

	public async stop(): Promise<void> {
		this.stopped = true
		this.polling = false
		if (this.timer) clearTimeout(this.timer)
		this.logger.info('[FlooAdapter] Worker stopped.')
	}
}

export interface FlooReconcilerOptions {
	adapter: FlooAdapter
	pgClient: PgQueryable
	tables?: FlooTables
	stalledThresholdSeconds: number
	logger?: ILogger
}

export interface ReconciliationStats {
	stalledRuns: number
	reconciledRuns: number
	failedRuns: number
}

/** Resumes stalled runs, modeled on the RabbitMQ adapter's reconciler. */
export function createFlooReconciler(options: FlooReconcilerOptions) {
	const { adapter, pgClient, stalledThresholdSeconds } = options
	const tables = resolveTables(options.tables)
	const logger = options.logger ?? (adapter as any).logger
	return {
		async run(): Promise<ReconciliationStats> {
			const stats: ReconciliationStats = { stalledRuns: 0, reconciledRuns: 0, failedRuns: 0 }
			const res = await pgClient.query(
				`SELECT run_id FROM ${tables.statuses}
				 WHERE status = 'running'
				 AND updated_at < NOW() - ($1 || ' seconds')::interval`,
				[String(stalledThresholdSeconds)],
			)
			for (const row of res.rows) {
				const runId = row.run_id as string
				if (!runId) continue
				stats.stalledRuns++
				try {
					const enqueued = await (adapter as any).reconcile(runId)
					if (enqueued.size > 0) {
						stats.reconciledRuns++
						logger.info(
							`[Reconciler] Resumed run ${runId}, enqueued nodes: ${[...enqueued].join(', ')}`,
						)
					}
				} catch (error) {
					stats.failedRuns++
					logger.error(`[Reconciler] Failed to reconcile run ${runId}:`, error)
				}
			}
			return stats
		},
	}
}
