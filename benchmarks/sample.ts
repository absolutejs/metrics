import { defineTask } from '@absolutejs/compute';
export default defineTask(import.meta.url, () => [
	{ type: 'gauge', name: 'sample', value: 42 }
]);
