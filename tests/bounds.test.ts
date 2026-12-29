import { test, expect } from 'bun:test';
import { Elysia } from 'elysia';
import {
	createMetricsRegistry,
	gauge,
	histogram,
	counter,
	metricsPlugin,
	renderPrometheus
} from '../src';
test('one bad batch cannot reserve names, replace status or leak a partial family', async () => {
	const r = createMetricsRegistry();
	r.register('first', () => [
		gauge('base', 1, { labels: { b: '2', a: '1' } })
	]);
	r.register('duplicate', () => [
		gauge('other', 0),
		gauge('base', 2, { labels: { a: '1', b: '2', c: '' } })
	]);
	r.register('conflict', () => [counter('base', 3, { labels: { a: 'x' } })]);
	r.register('fake', () => [gauge('abs_metrics_source_up', 1)]);
	r.register('oversized', () => [
		gauge('huge', 1, { labels: { label: 'a'.repeat(1025) } })
	]);
	r.register('valid', () => [gauge('other', 2)]);
	const out = await r.render();
	for (const name of ['duplicate', 'conflict', 'fake', 'oversized'])
		expect(out).toContain('abs_metrics_source_up{source="' + name + '"} 0');
	expect(out).toContain('other 2');
	expect(out).not.toContain('other 0');
	await expect(r.collect()).rejects.toThrow();
});
test('bounded samples, source count, cumulative bytes and whole-source rejection', async () => {
	for (const options of [
		{ timeoutMs: 0 },
		{ maxBytes: NaN },
		{ maxSamples: -1 },
		{ maxSources: 2 ** 31 }
	])
		expect(() => createMetricsRegistry(options)).toThrow();
	const r = createMetricsRegistry({
		maxSamples: 2,
		maxBytes: 500,
		maxSources: 3
	});
	r.register('two', () => [gauge('a', 1), gauge('b', 1), gauge('c', 1)]);
	r.register('bytes', () => [
		gauge('b', 1, { labels: { k: '🍊'.repeat(150) } })
	]);
	r.register('ok', () => [gauge('ok', 1)]);
	expect(() => r.register('no', () => [])).toThrow();
	const out = await r.render();
	expect(out).toContain('ok 1');
	expect(out).not.toContain('🍊');
	expect(out).not.toContain('a 1');
	r.unregister('ok');
	await expect(r.render()).rejects.toThrow();
});
test('plain rendering rejects conflicting metadata and repeated series', () => {
	expect(() => renderPrometheus([gauge('v', 1), gauge('v', 2)])).toThrow();
	expect(() =>
		renderPrometheus([
			gauge('v', 1, { help: 'a' }),
			gauge('v', 2, { help: 'b', labels: { x: 'y' } })
		])
	).toThrow();
});
test('missing, contradictory, throwing, stalled and nonboolean authorization fail closed', async () => {
	const registry = createMetricsRegistry();
	let collected = 0;
	registry.register('ok', () => {
		collected++;
		return [gauge('ok', 1)];
	});
	await expect(metricsPlugin({ registry })).rejects.toThrow();
	await expect(
		metricsPlugin({ registry, publicScrape: true, authorize: () => true })
	).rejects.toThrow();
	for (const authorize of [
		() => {
			throw Error('PRIVATE');
		},
		() => new Promise<boolean>(() => {}),
		() => 'true' as unknown as boolean,
		() => false
	]) {
		const app = new Elysia().use(
			await metricsPlugin({
				registry,
				authorize,
				computeDashboard: true,
				authorizeTimeoutMs: 10,
				onUnauthorized: () => undefined as unknown as Response
			})
		);
		for (const path of ['', '/compute', '/compute/data']) {
			const resp = await app.handle(
				new Request('http://localhost/metrics' + path)
			);
			expect([401, 503]).toContain(resp.status);
			expect(resp.headers.get('cache-control')).toBe('no-store');
			expect(await resp.text()).not.toContain('PRIVATE');
		}
	}
	expect(collected).toBe(0);
});

test('plain rendering rejects a second family claiming histogram series in either order', () => {
	const rows = histogram('latency', { count: 1, sum: 2, buckets: [] });
	for (const suffix of ['sum', 'count', 'bucket']) {
		const other = gauge('latency_' + suffix, 2, {
			labels: { other: 'label' }
		});
		expect(() => renderPrometheus([...rows, other])).toThrow(
			'Conflicting metric family'
		);
		expect(() => renderPrometheus([other, ...rows])).toThrow(
			'Conflicting metric family'
		);
	}
});
