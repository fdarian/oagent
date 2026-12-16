import { expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect } from 'effect';
import { startManagedServer } from './process.ts';

test('the managed server runs in the given cwd, creating it first', async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oagent-process-'));
	const cwd = path.join(root, 'home');
	const marker = path.join(root, 'cwd.txt');
	const result = await Effect.runPromise(
		startManagedServer({
			command: ['/bin/sh', '-c', `pwd -P > '${marker}'`],
			pidPath: path.join(root, 'service.pid'),
			cwd,
		}),
	);
	expect(result.started).toBe(true);
	const deadline = Date.now() + 5_000;
	while (!fs.existsSync(marker) && Date.now() < deadline) {
		await Bun.sleep(20);
	}
	expect(fs.readFileSync(marker, 'utf8').trim()).toBe(fs.realpathSync(cwd));
	fs.rmSync(root, { recursive: true, force: true });
});
