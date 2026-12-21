// Run after building. Use only an already delegated parent for the capped case.
import { createMetricsRegistry } from '../src/index';
import { createIsolatedCollector } from '../src/isolated';
const module = new URL('./sample.ts', import.meta.url);
const parent = process.env.METRICS_CGROUP;
for (const isolation of [
	'inline',
	'trusted-thread',
	'trusted-process',
	'capped'
] as const) {
	if (isolation === 'capped' && !parent) continue;
	const collector =
		isolation === 'inline'
			? undefined
			: createIsolatedCollector(
					isolation === 'capped'
						? { module, parent: parent! }
						: { module, isolation }
				);
	const registry = createMetricsRegistry();
	registry.register(
		'sample',
		collector ?? (() => [{ type: 'gauge', name: 'sample', value: 42 }])
	);
	const run = async () => {
		const start = performance.now();
		if (!(await registry.render()).includes('sample 42'))
			throw Error('Missing result');
		return performance.now() - start;
	};
	try {
		const cold = await run();
		const times = [];
		for (let i = 0; i < 110; i++) {
			const ms = await run();
			if (i >= 10) times.push(ms);
		}
		times.sort((a, b) => a - b);
		console.log(
			isolation,
			'cold, warm median, p95 (ms)',
			...[cold, (times[49]! + times[50]!) / 2, times[94]!].map((n) =>
				n.toFixed(3)
			)
		);
	} finally {
		await collector?.close();
	}
}
