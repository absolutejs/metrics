import { test, expect } from 'bun:test';
import { createMetricsRegistry } from '../src';
import {
	computeCollector,
	type ComputeMetricsShape
} from '../src/collectors/compute';

const pool = {
	limit: 3,
	workers: 2,
	active: 1,
	pending: 2,
	closed: false,
	retiring: 0,
	maxPending: 8,
	backgroundLimit: 1,
	backgroundActive: 1,
	backgroundPending: 2,
	reservationBlocked: true
};
const distribution = { count: 2, sum: 0.04, buckets: [{ le: 0.01, count: 1 }] };
const workload = {
	outcomes: { completed: 2, OVERLOADED: 1 },
	queueSeconds: distribution,
	executionSeconds: distribution,
	totalSeconds: distribution
};
const source: ComputeMetricsShape = {
	...pool,
	timings: {
		background: workload,
		foreground: workload,
		foregroundBusySeconds: 1,
		backgroundBusySeconds: 2
	}
};

test('Compute gauges expose reservation pressure without fabricating timing samples', async () => {
	const samples = await computeCollector(() => pool)();
	const value = (name: string, workload?: string) =>
		samples.find(
			(s) =>
				s.name === 'abs_compute_' + name &&
				s.labels?.workload === workload
		)?.value;
	expect(value('active', 'background')).toBe(1);
	expect(value('active', 'foreground')).toBe(0);
	expect(value('pending', 'background')).toBe(2);
	expect(value('reserved')).toBe(2);
	expect(value('reservation_blocked')).toBe(1);
	expect(value('timings_enabled')).toBe(0);
	expect(samples.every((s) => s.type === 'gauge')).toBe(true);
});

test('two pools share histogram metadata and keep separate series across scrapes', async () => {
	const registry = createMetricsRegistry();
	for (const pool of ['api', 'reports'])
		registry.register(
			pool,
			computeCollector(async () => source, { labels: { pool } })
		);
	const text = await registry.render();
	expect(await registry.render()).toBe(text);
	expect(
		text.match(/# TYPE abs_compute_queue_seconds histogram/g)
	).toHaveLength(1);
	expect(text).toContain(
		'abs_compute_execution_seconds_bucket{pool="api",workload="background",le="+Inf"} 2'
	);
	expect(text).toContain(
		'abs_compute_queue_seconds_count{pool="reports",workload="foreground"} 2'
	);
	expect(text).toContain(
		'abs_compute_busy_seconds_total{pool="reports",workload="foreground"} 1'
	);
	expect(text).toContain(
		'abs_compute_tasks_total{pool="api",workload="foreground",outcome="OVERLOADED"} 1'
	);
	for (const name of ['workload', 'outcome', 'le'])
		expect(() =>
			computeCollector(() => source, { labels: { [name]: 'bad' } })
		).toThrow('reserved');
});

test('real Elysia authorizes before collecting Compute metrics', async () => {
	const { Elysia } = await import('elysia');
	const { metricsPlugin } = await import('../src');
	const registry = createMetricsRegistry();
	let calls = 0;
	registry.register(
		'compute',
		computeCollector(() => {
			calls++;
			return source;
		})
	);
	const app = new Elysia().use(
		await metricsPlugin({
			registry,
			authorize: (req) =>
				req.headers.get('authorization') === 'Bearer test'
		})
	);
	const url = 'http://localhost/metrics';
	const reject = await app.handle(new Request(url));
	expect(reject.status).toBe(401);
	expect(calls).toBe(0);
	const accept = await app.handle(
		new Request(url, { headers: { authorization: 'Bearer test' } })
	);
	expect(accept.status).toBe(200);
	expect(await accept.text()).toContain('abs_compute_reservation_blocked 1');
	expect(calls).toBe(1);
});

test('slot labels stay bounded and resource gauges disappear on retirement', async () => {
	const stopped = {
		slot: 0,
		state: 'stopped',
		starts: 3,
		restarts: 1,
		unexpectedExits: 1
	} as const;
	const metrics = () => ({ ...pool, processes: [stopped] });
	const registry = createMetricsRegistry();
	registry.register(
		'reports',
		computeCollector(metrics, { labels: { pool: 'reports' } })
	);
	const text = await registry.render();
	expect(text).toContain(
		'abs_compute_process_restarts_total{pool="reports",process_slot="0"} 1'
	);
	expect(text).not.toContain('abs_compute_process_cpu_seconds');
	await expect(
		computeCollector(metrics, { labels: { process_slot: 'other' } })()
	).rejects.toThrow('reserved');
	await expect(
		computeCollector(() => ({
			...pool,
			processes: [{ ...stopped, slot: pool.limit }]
		}))()
	).rejects.toThrow('invalid process slot');
});
