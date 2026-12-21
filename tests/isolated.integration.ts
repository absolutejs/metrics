import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { createIsolatedCollector } from '../src/isolated';
import { createMetricsRegistry } from '../src/index';
const host = join(
	'/sys/fs/cgroup',
	readFileSync('/proc/self/cgroup', 'utf8').trim().slice(3)
);
const parent = dirname(host);
assert.equal(basename(host), 'server');
assert.ok(
	Number(readFileSync(join(parent, 'memory.max'), 'utf8')) <= 768 * 1024 ** 2
);
writeFileSync(join(parent, 'cgroup.subtree_control'), '+cpu +memory +pids', {
	flag: 'r+'
});
const collector = createIsolatedCollector({
	module: new URL('./isolatedTask.ts', import.meta.url),
	parent
});
try {
	const registry = createMetricsRegistry();
	registry.register('default', collector);
	assert.match(await registry.render(), /isolated_process 1/);
} finally {
	await collector.close();
}
assert(!readdirSync(parent).some((k) => k.startsWith('absolute-compute-')));
console.log('Verified capped defaults and cleanup');
if (process.argv.includes('--benchmark')) {
	process.env.METRICS_CGROUP = parent;
	await import('../benchmarks/isolated');
	assert(!readdirSync(parent).some((k) => k.startsWith('absolute-compute-')));
}
