import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { makeVersionLookup } from './binary-version.ts';

test('detects again only when the installed binary changes', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'binary-version-'));
	const latest = join(directory, 'latest');
	writeFileSync(join(directory, '1'), '');
	writeFileSync(join(directory, '2'), '');
	symlinkSync(join(directory, '1'), latest);
	const state = { detections: 0 };
	const version = makeVersionLookup({
		resolveBinary: () => latest,
		detect: () => Effect.sync(() => ++state.detections),
	});
	expect(await Effect.runPromise(version())).toBe(1);
	expect(await Effect.runPromise(version())).toBe(1);
	rmSync(latest);
	symlinkSync(join(directory, '2'), latest);
	expect(await Effect.runPromise(version())).toBe(2);
});
