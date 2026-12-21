import { expect, test } from 'bun:test';
import { Elysia } from 'elysia';
import { createMetricsRegistry, metricsPlugin, gauge } from '../src';
import { computeCollector } from '../src/collectors/compute';
import {
	processRows,
	append,
	advice,
	percentile,
	interval
} from '../src/dashboard/model.js';

test('the dashboard is opt-in and requires authorization', async () => {
	const registry = createMetricsRegistry();
	const app = new Elysia().use(
		await metricsPlugin({ registry, publicScrape: true })
	);
	expect(
		(await app.handle(new Request('http://localhost/metrics/compute')))
			.status
	).toBe(404);
	await expect(
		metricsPlugin({ registry, computeDashboard: true })
	).rejects.toThrow('requires authorize');
});
test('custom-path shell contains no data and protected feed includes only Compute measurements', async () => {
	const registry = createMetricsRegistry();
	let calls = 0;
	const source = () => ({
		limit: 3,
		processGroup: {
			memoryBytes: 1048576,
			tasks: 4,
			oomKills: 1,
			throttledPeriods: 12,
			taskRejections: 0,
			parent: 'sensitive'
		},
		processes: [
			{
				slot: 0,
				state: 'idle',
				starts: 2,
				unexpectedExits: 1,
				restarts: 1,
				usage: { cpuSeconds: 1, rssBytes: 4096, ageSeconds: 0 },
				pid: 1234567
			}
		],
		workers: 1,
		retiring: 0,
		active: 1,
		pending: 1,
		maxPending: 3,
		closed: false,
		backgroundLimit: 2,
		backgroundActive: 0,
		backgroundPending: 1,
		reservationBlocked: false
	});
	registry.register('other', () => {
		calls++;
		return [
			gauge('abs_unrelated_secret', 42),
			gauge('abs_compute_process_cpu_seconds', 42, {
				labels: { pool: 'reports', process_slot: 'sensitive' }
			})
		];
	});
	registry.register(
		'api',
		computeCollector(source, {
			labels: { pool: 'reports', user: 'sensitive' }
		})
	);
	const app = new Elysia().use(
		await metricsPlugin({
			registry,
			computeDashboard: true,
			path: '/ops',
			authorize: (req) => req.headers.get('authorization') === 'Bearer ok'
		})
	);
	const get = (suffix = '', token = '') =>
		app.handle(
			new Request('http://localhost/ops/compute' + suffix, {
				headers: { authorization: token }
			})
		);
	expect((await get()).status).toBe(401);
	const html = await get('', 'Bearer ok');
	expect(html.headers.get('content-security-policy')).toContain(
		"connect-src 'self'"
	);
	const text = await html.text();
	expect(text).toContain('function percentile');
	expect(text).not.toMatch(/reports|sensitive|__SCRIPT__|__NONCE__/);
	expect((await get('/data')).status).toBe(401);
	expect(calls).toBe(0);
	const reply = await get('/data', 'Bearer ok');
	expect(reply.headers.get('cache-control')).toBe('no-store');
	const data = await reply.json();
	expect(data.pools[0]).toMatchObject({
		pool: 'reports',
		values: {
			capacity: 3,
			'foreground.active': 1,
			process_monitoring: 1,
			group_memory_bytes: 1048576,
			group_tasks: 4,
			group_oom_kills_total: 1,
			group_throttled_periods_total: 12,
			group_task_rejections_total: 0,
			'slot.0.state': 2,
			'slot.0.resident_memory_bytes': 4096,
			'slot.0.cpu_seconds': 1,
			'slot.0.restarts_total': 1,
			'slot.0.unexpected_exits_total': 1
		}
	});
	expect(JSON.stringify(data)).not.toMatch(/sensitive|secret|1234567|pid/);
	registry.register(
		'duplicate',
		computeCollector(source, { labels: { pool: 'reports' } })
	);
	expect((await get('/data', 'Bearer ok')).status).toBe(503);
	registry.register('duplicate', () => {
		throw Error('secret fault');
	});
	expect(await (await get('/data', 'Bearer ok')).text()).not.toContain(
		'secret fault'
	);
});
test('percentiles interpolate window deltas and flag overflow and empty samples', () => {
	const series = (a, b, n) =>
		Object.fromEntries(
			[
				['0.01', a],
				['0.05', b],
				['+Inf', n]
			].map(([key, v]) => ['foreground.queue_seconds_bucket.' + key, v])
		);
	const start = series(50, 60, 70),
		end = series(55, 69, 80);
	const p = (q) => percentile(start, end, 'foreground', 'queue', q);
	expect(p(0.5)).toEqual({ n: 10, ms: 10 });
	expect(p(0.7).ms).toBeCloseTo(30);
	expect(p(0.99)).toEqual({ overflow: true, ms: 50, n: 10 });
	expect(percentile(start, start, 'foreground', 'queue', 0.5)).toBeNull();
});
test('bounded history resets on counters, restarts, reconfiguration and missing samples', () => {
	const history = [];
	const sample = (at, counter, instance = 'a', reserved = 1) =>
		append(history, {
			instance,
			at,
			v: { reserved, 'foreground.busy_seconds_total': counter }
		});
	for (let i = 0; i < 100; i++) sample(i * 5000, i);
	expect(history.length).toBe(61);
	sample(500000, 0);
	expect(history.length).toBe(1);
	sample(505000, 1, 'b');
	expect(history.length).toBe(1);
	sample(510000, 2, 'b', 0);
	expect(history.length).toBe(1);
	sample(550000, 3, 'b', 0);
	expect(history.length).toBe(1);
});
test('utilization uses elapsed time and recommendations require sustained evidence', () => {
	const rows = Array.from({ length: 7 }, (_, i) => ({
		at: i * 5000,
		v: {
			capacity: 2,
			reserved: 1,
			timings_enabled: 1,
			reservation_blocked: 1,
			'foreground.busy_seconds_total': 0,
			'background.busy_seconds_total': 5 * i
		}
	}));
	expect(interval(rows[0], rows[6]).util).toBe(0.5);
	expect(advice(rows.slice(0, 2))[0]).toBe('Watching the pool');
	expect(advice(rows)[0]).toBe('Review reserved slots');
	rows[6].v.capacity = 0;
	expect(advice(rows)[0]).toBe('No worker capacity');
});

test('sustained foreground contention, rejection and timeouts have distinct recommendations', () => {
	const rows = Array.from({ length: 7 }, (_, i) => ({
		at: i * 5000,
		v: {
			capacity: 2,
			reserved: 0,
			timings_enabled: 1,
			'foreground.pending': 1,
			'foreground.busy_seconds_total': 5 * i,
			'background.busy_seconds_total': 5 * i
		}
	}));
	expect(advice(rows)[0]).toBe('Foreground work is waiting');
	for (const row of rows)
		for (const w of ['foreground', 'background'])
			for (const reason of ['OVERLOADED', 'NO_CAPACITY', 'TIMEOUT'])
				row.v[w + '.tasks_total.' + reason] = 0;
	rows[6].v['foreground.tasks_total.TIMEOUT'] = 1;
	expect(advice(rows)[0]).toBe('Inspect failures');
	rows[6].v['background.tasks_total.OVERLOADED'] = 2;
	expect(advice(rows)[0]).toBe('Check rejected work');
});

test('slot CPU is computed only across fresh samples from the same child', () => {
	const frame = (at, starts, cpu, age = 0) => ({
		at,
		instance: 'a',
		v: {
			'slot.0.state': 3,
			'slot.0.starts_total': starts,
			'slot.0.cpu_seconds': cpu,
			'slot.0.sample_age_seconds': age,
			'slot.0.resident_memory_bytes': 31457280
		}
	});
	const first = frame(1000, 1, 1);
	expect(processRows([first])[0]).toMatchObject({
		cpu: null,
		rss: 30,
		state: 'Foreground'
	});
	expect(processRows([first, frame(6000, 1, 4, 1)])[0].cpu).toBe(0.75);
	expect(processRows([first, frame(6000, 1, 1, 5)])[0].cpu).toBeNull();
	expect(processRows([first, frame(6000, 2, 2)])[0].cpu).toBeNull();
	expect(processRows([first, frame(6000, 1, 0)])[0].cpu).toBeNull();
	expect(processRows([{ v: {} }])).toEqual([]);
});
