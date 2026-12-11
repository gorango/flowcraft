# Runtime Adapter: Floo (Managed Postgres)

[Floo](https://getfloo.com) runs your agent's web apps in production with managed Postgres, sign-in, scheduled jobs, and storage. This adapter runs distributed Flowcraft workflows inside a Floo-hosted app using only that managed Postgres: the job queue, context store, status store, and coordination store are tables in the same database, so there is no Redis or external broker to provision.

Jobs are claimed with `SELECT ... FOR UPDATE SKIP LOCKED`, so any number of worker processes can poll the same queue safely. Jobs whose worker dies mid-processing are reclaimed after a visibility timeout, and failed jobs are requeued with backoff.

## Installation

```bash
npm install flowcraft @flowcraft/floo-adapter pg
npm install --save-dev @types/pg
```

## Architecture

```mermaid
graph TD
    subgraph "Floo app"
        Worker("⚙️ Flowcraft Worker")
    end
    subgraph "Floo managed Postgres"
        Queue[("flowcraft_jobs<br>(SKIP LOCKED queue)")]
        State[("flowcraft_contexts<br>(JSONB)")]
        Coordination[("flowcraft_coordination<br>(locks/counters)")]
        Status[("flowcraft_statuses")]
    end
    Worker -- "Claims Jobs" --> Queue
    Worker -- "Reads/Writes State" --> State
    Worker -- "Manages Locks/Counters" --> Coordination
    Worker -- "Publishes Results" --> Status
```

## Infrastructure Setup

Deploy your app on Floo with a Postgres database attached; Floo injects its connection string as `DATABASE_URL`. The adapter creates its four tables on worker start (`ensureFlooSchema` is also exported if you prefer to run it in a migration). Table names are configurable via the `tables` option.

## Worker Usage

```typescript
import { FlooAdapter } from '@flowcraft/floo-adapter'
import { FlowRuntime } from 'flowcraft'
import { Pool } from 'pg'

const blueprints = {
	/* your workflow blueprints */
}
const registry = {
	/* your node implementations */
}

const pgClient = new Pool({ connectionString: process.env.DATABASE_URL })
const runtime = new FlowRuntime({ blueprints, registry })

const adapter = new FlooAdapter({
	runtimeOptions: runtime.options,
	pgClient,
	// coordinationStore defaults to Postgres on the same database;
	// pollIntervalMs, batchSize, and visibilityTimeoutSeconds are optional.
	webhookBaseUrl: process.env.APP_URL, // optional, for webhook nodes
})

adapter.start()
console.log('Flowcraft worker with Floo adapter is running...')
```

Run the worker as a long-lived process in your Floo app, or start it alongside your HTTP server. For periodic reconciliation, schedule `createFlooReconciler(...).run()` with a Floo scheduled job.

## Starting a Workflow (Client-Side)

Seed the context and status rows, then enqueue the start nodes:

```typescript
import { analyzeBlueprint } from 'flowcraft'

async function startWorkflow(adapter, pgClient, blueprint, initialContext) {
	const runId = crypto.randomUUID()
	await pgClient.query(
		'INSERT INTO flowcraft_contexts (run_id, context_data) VALUES ($1, $2)',
		[runId, initialContext],
	)
	await pgClient.query('INSERT INTO flowcraft_statuses (run_id, status) VALUES ($1, $2)', [
		runId,
		'running',
	])
	for (const nodeId of analyzeBlueprint(blueprint).startNodeIds) {
		await adapter.enqueue({ runId, blueprintId: blueprint.id, nodeId })
	}
	return runId
}
```

## Reconciliation

```typescript
import { createFlooReconciler } from '@flowcraft/floo-adapter'

const reconciler = createFlooReconciler({
	adapter,
	pgClient,
	stalledThresholdSeconds: 300,
})
const stats = await reconciler.run()
console.log(`Reconciled ${stats.reconciledRuns} of ${stats.stalledRuns} stalled runs.`)
```

## Key Components

- **`FlooAdapter`**: Polls the Postgres job queue and orchestrates job execution.
- **`FlooPostgresContext`**: An `IAsyncContext` implementation over a JSONB column.
- **`PostgresCoordinationStore`**: An `ICoordinationStore` for locks and counters with TTLs, replacing the Redis store other adapters use.
- **`createFlooReconciler`**: Resumes stalled workflows from the status table.
- **`ensureFlooSchema`**: Creates the four tables if they do not exist.
