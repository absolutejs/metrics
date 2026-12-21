import { beforeEach, describe, expect, test } from 'bun:test';
import {
	clearMetricsHealthLog,
	createMetricsHealthChecks,
	type MetricsHealthCheckName,
	type MetricsHealthOptions
} from '../src/health';
import {
	metricsFailureKind,
	recordCollection,
	recordMetricsProblem,
	startMetricsWait
} from '../src/healthLog';
import {
	createMetricsRegistry,
	gauge,
	metricsPlugin,
	type MetricsPluginOptions,
	type MetricsRegistry
} from '../src/index';

const MINUTE = 60_000;
const run = async (
	name: MetricsHealthCheckName,
	options: MetricsHealthOptions = {}
) => {
	const check = createMetricsHealthChecks({ graceMs: 0, ...options }).find(
		(candidate) => candidate.name === name
	);
	if (!check) throw new Error(`no ${name}`);

	return check.check();
};
const status = async (
	name: MetricsHealthCheckName,
	options?: MetricsHealthOptions
) => (await run(name, options)).status;
const later = (ms: number) => ({ now: () => Date.now() + ms });
const times = async (count: number, act: () => Promise<unknown>) => {
	for (let index = 0; index < count; index += 1) await act();
};
const good = () => [gauge('abs_good', 1)];
const bad = () => {
	throw new Error('secret-host refused');
};

type Handler = (context: { request: Request }) => Promise<Response> | Response;
const serve = async (
	registry: MetricsRegistry,
	options: Partial<MetricsPluginOptions> = {}
) => {
	const routes = new Map<string, Handler>();
	const app = {
		get: (path: string, handler: Handler) => {
			routes.set(path, handler);

			return app;
		}
	};
	await metricsPlugin({
		publicScrape: !options.authorize,
		...options,
		makeElysia: () => app,
		registry
	});

	return async (path = '/metrics') => {
		const handler = routes.get(path);
		if (!handler) throw new Error(`no ${path}`);

		return handler({ request: new Request(`http://site.test${path}`) });
	};
};

beforeEach(clearMetricsHealthLog);

describe('a source that fails', () => {
	test('is left out, and the others still render', async () => {
		const registry = createMetricsRegistry();
		registry.register('bad', bad);
		registry.register('good', good);
		registry.register('named wrong', () => [gauge('no spaces', 1)]);
		const scrape = await serve(registry);
		const response = await scrape();
		expect(response.status).toBe(200);
		const text = await response.text();
		expect(text).toContain('abs_good 1');
		expect(text).toContain('abs_metrics_source_up{source="bad"} 0');
		expect(text).toContain('abs_metrics_source_up{source="good"} 1');
		expect(text).toContain('abs_metrics_source_up{source="named wrong"} 0');
		expect(text).not.toContain('secret-host');
		expect(registry.collect()).rejects.toThrow('Metrics collection failed');
	});

	test('by hanging is given up on, and never started twice', async () => {
		const registry = createMetricsRegistry({ timeoutMs: 5 });
		let started = 0;
		let finish = () => {};
		registry.register('slow', () => {
			started += 1;

			return new Promise((resolve) => {
				finish = () => resolve([gauge('abs_slow', started)]);
			});
		});
		registry.register('good', good);
		await times(3, () => registry.render());
		expect(started).toBe(1);
		expect(await run('metrics_sources')).toMatchObject({
			message:
				"Reading the metrics of a source failed 3 times in a row: it doesn't answer in time",
			status: 'fail'
		});
		finish();
		await Bun.sleep(1);
		void registry.render();
		finish();
		expect(started).toBe(2);
	});
});

describe('metrics health checks', () => {
	test('pass when nothing has happened, and when metrics are read', async () => {
		const pass = async () => {
			for (const check of createMetricsHealthChecks({ graceMs: 0 }))
				expect((await check.check()).status).toBe('pass');
		};
		await pass();
		const registry = createMetricsRegistry();
		registry.register('good', () => [gauge('abs_compute_capacity', 2)]);
		const scrape = await serve(registry, {
			authorize: () => true,
			computeDashboard: true
		});
		expect((await scrape()).status).toBe(200);
		expect((await scrape('/metrics/compute/data')).status).toBe(200);
		await pass();
		expect((await run('metrics_access')).observed).toMatchObject({
			allowed: 2,
			refused: 0
		});
	});

	test('describe themselves, for the team unless told otherwise', () => {
		const described = new Map(
			createMetricsHealthChecks({
				describe: { metrics_sources: { audience: 'public' } },
				exclude: ['metrics_compute_dashboard'],
				group: 'Monitoring'
			}).map((check) => [check.name, check.describe])
		);
		expect(described.has('metrics_compute_dashboard')).toBe(false);
		expect(described.get('metrics_sources')).toMatchObject({
			audience: 'public',
			group: 'Monitoring',
			source: '@absolutejs/metrics',
			title: 'Reading metrics'
		});
		expect(described.get('metrics_access')?.audience).toBe('team');
		expect(described.get('metrics_access')).not.toHaveProperty('group');
	});

	test('pass during the grace period, and forget old failures', async () => {
		await times(3, async () =>
			recordMetricsProblem('sources', 'queue', 'down')
		);
		const result = await run('metrics_sources', { graceMs: MINUTE });
		expect(result.status).toBe('pass');
		expect(result.observed?.wouldBe).toBe('fail');
		expect(await status('metrics_sources', later(5 * MINUTE))).toBe('fail');
		expect(await status('metrics_sources', later(30 * MINUTE))).toBe(
			'pass'
		);
	});

	test('one broken source fails while the others work, without naming it', async () => {
		const registry = createMetricsRegistry();
		registry.register('private-name', bad);
		registry.register('good', good);
		await times(2, () => registry.render());
		expect(await status('metrics_sources')).toBe('warn');
		await registry.render();
		const result = await run('metrics_sources');
		expect(result.status).toBe('fail');
		expect(JSON.stringify(result)).not.toMatch(/private|secret/u);
	});

	test('warn about a source that is still awaited', async () => {
		const done = startMetricsWait('sources');
		expect(await status('metrics_sources', later(2 * MINUTE))).toBe('warn');
		done();
		expect(await status('metrics_sources', later(2 * MINUTE))).toBe('pass');
	});

	test('a reader whose token is always refused warns; a check that breaks fails', async () => {
		const registry = createMetricsRegistry();
		const refused = await serve(registry, { authorize: () => false });
		await times(2, () => refused());
		expect(await status('metrics_access')).toBe('pass');
		expect((await refused()).status).toBe(401);
		expect(await run('metrics_access')).toMatchObject({
			message:
				'All 3 requests for the metrics were refused in the last 15 min',
			status: 'warn'
		});
		// Someone else knocking while the real reader gets in.
		await (
			await serve(registry, { authorize: () => true })
		)();
		expect(await status('metrics_access')).toBe('pass');

		const broken = await serve(registry, { authorize: bad });
		for (let index = 0; index < 3; index += 1)
			expect((await broken()).status).toBe(503);
		await Bun.sleep(1);
		expect(await status('metrics_access')).toBe('fail');
	});

	test('a regular collection that stops warns, and a few by hand never do', async () => {
		const start = Date.now() - 20 * MINUTE;
		for (let index = 0; index < 5; index += 1)
			recordCollection(0, 0, start + index * 1_000);
		expect(await status('metrics_collection')).toBe('pass');
		for (let at = start; at <= Date.now(); at += 30_000)
			recordCollection(0, 0, at);
		expect(await status('metrics_collection')).toBe('pass');
		expect(await status('metrics_collection', later(4 * MINUTE))).toBe(
			'pass'
		);
		expect(
			await run('metrics_collection', later(8 * MINUTE))
		).toMatchObject({
			message: 'No metrics collected for 8 min, usually every 30 seconds',
			status: 'warn'
		});
	});

	test("metrics that can't be told apart, or have no number, warn", async () => {
		const registry = createMetricsRegistry();
		registry.register('one', good);
		registry.register('two', good);
		await registry.render();
		expect(await run('metrics_series')).toMatchObject({
			message:
				'Not told apart: 1 metric with the name and labels of another',
			status: 'warn'
		});
		registry.register('two', () => [gauge('abs_other', Number.NaN)]);
		await registry.render();
		expect(await run('metrics_series')).toMatchObject({
			message: '1 metric without a number',
			status: 'warn'
		});
		registry.unregister('two');
		await registry.render();
		expect(await status('metrics_series')).toBe('pass');
	});

	test('a Compute dashboard without data fails', async () => {
		const registry = createMetricsRegistry();
		registry.register('one', good);
		const scrape = await serve(registry, {
			authorize: () => true,
			computeDashboard: true
		});
		await times(3, async () =>
			expect((await scrape('/metrics/compute/data')).status).toBe(503)
		);
		expect(await status('metrics_compute_dashboard')).toBe('fail');
		expect(await status('metrics_sources')).toBe('pass');
	});

	test('tell failures apart', () => {
		expect(
			metricsFailureKind(new Error('[metrics] a source timed out'))
		).toBe('timeout');
		expect(
			metricsFailureKind(
				new Error('query failed', { cause: { code: 'ECONNREFUSED' } })
			)
		).toBe('down');
	});
});
