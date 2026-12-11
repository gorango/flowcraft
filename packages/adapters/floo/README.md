# Flowcraft Adapter for Floo

This package provides a distributed adapter for [Flowcraft](https://www.npmjs.com/package/flowcraft) for workflows hosted on [Floo](https://getfloo.com). The job queue, context store, status store, and coordination store all live in the app's Floo managed Postgres, claimed with `SELECT ... FOR UPDATE SKIP LOCKED`, so no Redis or external broker is required.

## Installation

```bash
npm install flowcraft @flowcraft/floo-adapter pg
npm install --save-dev @types/pg
```

## Usage

```typescript
import { FlooAdapter } from '@flowcraft/floo-adapter'
import { FlowRuntime } from 'flowcraft'
import { Pool } from 'pg'

const pgClient = new Pool({ connectionString: process.env.DATABASE_URL })
const runtime = new FlowRuntime({ blueprints, registry })

const adapter = new FlooAdapter({
	runtimeOptions: runtime.options,
	pgClient,
})

adapter.start()
```

The adapter creates its tables (`flowcraft_jobs`, `flowcraft_contexts`, `flowcraft_statuses`, `flowcraft_coordination`) on start; names are configurable via `tables`. See the [Floo adapter guide](https://flowcraft.js.org/guide/adapters/floo) for starting workflows and reconciliation.

## Components

- **`FlooAdapter`**: Polls the Postgres job queue and executes jobs.
- **`FlooPostgresContext`**: `IAsyncContext` over a JSONB column.
- **`PostgresCoordinationStore`**: `ICoordinationStore` with TTLs on Postgres.
- **`createFlooReconciler`**: Resumes stalled workflows.
- **`ensureFlooSchema`**: Creates the tables if missing.

## License

This package is licensed under the [MIT License](https://github.com/gorango/flowcraft/blob/master/LICENSE).
