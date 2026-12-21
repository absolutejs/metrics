import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createMetricsRegistry, gauge } from '../src/index';
import { createIsolatedCollector } from '../src/isolated';

test('never silently weaken resource limits', () => {
	const module = new URL(import.meta.url);
	for (const options of [
		{},
		{ isolation: 'unknown' },
		{ parent: tmpdir() },
		{ isolation: 'trusted-thread', memoryMiB: 64 },
		{ isolation: 'trusted-process', timeoutMs: 0 },
		{ isolation: 'trusted-thread', maxReplyBytes: 0 },
		{ isolation: 'trusted-process', module: 'https://example.invalid/task' }
	]) {
		expect(() =>
			createIsolatedCollector({ module, ...options } as any)
		).toThrow();
	}
});
for (const isolation of ['trusted-process', 'trusted-thread'] as const)
	test(
		isolation +
			' bounds replies, masks errors and cancels a timed out scrape',
		async () => {
			const dir = mkdtempSync(join(tmpdir(), 'metrics-test-'));
			const mode = join(dir, 'mode');
			const file = join(dir, 'task.mjs');
			writeFileSync(
				file,
				`import {readFileSync,appendFileSync} from "node:fs";
 export default { url:import.meta.url,execute(){
 const mode=readFileSync(new URL('./mode',import.meta.url),'utf8');
 appendFileSync(new URL('./calls',import.meta.url),'x');
 if(mode==='error') throw new Error('PRIVATE');
 if(mode==='busy'){const start=performance.now();while(performance.now()-start<1800){}}
 return [{name:'value',type:'gauge',value:42,help:mode==='large'?'x'.repeat(1048576):'ok'}];
 }}`
			);
			const source = createIsolatedCollector({
				module: pathToFileURL(file),
				isolation,
				maxReplyBytes: 512,
				timeoutMs: 3000
			});
			const registry = createMetricsRegistry({ timeoutMs: 350 });
			registry.register('demo', source);
			try {
				for (const action of ['large', 'error']) {
					writeFileSync(mode, action);
					await expect(source()).rejects.toThrow(
						/^Isolated collector failed$/
					);
					await expect(registry.render()).rejects.toThrow(
						'Metrics collection failed'
					);
				}
				registry.register('live', () => [gauge('live', 1)]);
				writeFileSync(mode, 'busy');
				const concurrent = await Promise.all([
					registry.render(),
					registry.render()
				]);
				expect(concurrent[0]).toContain('source="demo"} 0');
				expect(concurrent[0]).toContain('live 1');
				expect(concurrent[0]).toEqual(concurrent[1]);
				expect(await Bun.file(join(dir, 'calls')).text()).toBe('xxxxx');
				writeFileSync(mode, 'normal');
				expect(await registry.render()).toContain('value 42');
			} finally {
				await source.close();
				rmSync(dir, { recursive: true, force: true });
			}
			await expect(source()).rejects.toThrow('Isolated collector failed');
		}
	);
