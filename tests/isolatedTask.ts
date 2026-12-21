import { defineTask } from '@absolutejs/compute';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';
export default defineTask(import.meta.url, () => {
	const dir = dirname(
		join(
			'/sys/fs/cgroup',
			readFileSync('/proc/self/cgroup', 'utf8').trim().slice(3)
		)
	);
	const read = (file: string) => readFileSync(join(dir, file), 'utf8').trim();
	assert.equal(read('memory.max'), String(128 * 1024 ** 2));
	assert.equal(read('cpu.max'), '50000 100000');
	assert.equal(read('pids.max'), '48');
	return [{ name: 'isolated_process', type: 'gauge', value: 1 }];
});
