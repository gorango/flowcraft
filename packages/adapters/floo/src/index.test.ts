import { describe, expect, it, vi } from 'vitest'
import { FlooPostgresContext, PostgresCoordinationStore } from './index'

function mockPg(rows: Record<string, any>[] = [], rowCount: number | null = 1) {
	return { query: vi.fn().mockResolvedValue({ rows, rowCount }) }
}

describe('PostgresCoordinationStore', () => {
	it('increments atomically and returns the new counter', async () => {
		const pg = mockPg([{ counter: '3' }])
		const store = new PostgresCoordinationStore(pg as any)
		expect(await store.increment('fanin:run:node', 60)).toBe(3)
		expect(pg.query.mock.calls[0][0]).toContain('ON CONFLICT (key) DO UPDATE')
		expect(pg.query.mock.calls[0][1]).toEqual(['fanin:run:node', '60'])
	})

	it('setIfNotExist only succeeds for a missing or expired key', async () => {
		const pg = mockPg([{ key: 'lock' }])
		const store = new PostgresCoordinationStore(pg as any)
		expect(await store.setIfNotExist('lock', 'owner', 60)).toBe(true)
		expect(pg.query.mock.calls[0][0]).toContain('expires_at <= NOW()')

		const taken = new PostgresCoordinationStore(mockPg([]) as any)
		expect(await taken.setIfNotExist('lock', 'owner', 60)).toBe(false)
	})

	it('get ignores expired keys', async () => {
		const pg = mockPg([])
		const store = new PostgresCoordinationStore(pg as any)
		expect(await store.get('lock')).toBeUndefined()
		expect(pg.query.mock.calls[0][0]).toContain('expires_at > NOW()')
	})

	it('rejects unsafe table names', () => {
		expect(() => new PostgresCoordinationStore(mockPg() as any, 'x; DROP TABLE y')).toThrow(
			'Invalid table name',
		)
	})
})

describe('FlooPostgresContext', () => {
	it('reads keys from the JSONB context row', async () => {
		const pg = mockPg([{ context_data: { answer: 42 } }])
		const context = new FlooPostgresContext('run-1', pg as any)
		expect(await context.get('answer')).toBe(42)
		expect(await context.has('answer')).toBe(true)
		expect(await context.toJSON()).toEqual({ answer: 42 })
	})

	it('merges set values into the context row', async () => {
		const pg = mockPg()
		const context = new FlooPostgresContext('run-1', pg as any)
		await context.set('answer', 42)
		expect(pg.query.mock.calls[0][1]).toEqual(['run-1', JSON.stringify({ answer: 42 })])
	})
})
