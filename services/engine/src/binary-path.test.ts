import { afterEach, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import {
	findBinary,
	LoginShellPathError,
	makePathRefresh,
	mergePaths,
	readLoginShellPath,
} from './binary-path.ts';

const originalPath = process.env.PATH;

afterEach(() => {
	process.env.PATH = originalPath;
});

function writeExecutable(name: string, body: string) {
	const directory = mkdtempSync(join(tmpdir(), 'binary-path-'));
	const file = join(directory, name);
	writeFileSync(file, `#!/bin/sh\n${body}\n`);
	chmodSync(file, 0o755);
	return { directory, file };
}

/** Stands in for the user's shell: runs `startup`, then the `-c` command. */
const writeShell = (startup: string) =>
	writeExecutable('shell', `${startup}\neval "$4"`).file;

test('findBinary follows PATH changes made after startup', () => {
	const old = writeExecutable('my-adapter', '');
	const current = writeExecutable('my-adapter', '');
	process.env.PATH = old.directory;
	expect(findBinary('my-adapter')).toBe(old.file);
	process.env.PATH = `${current.directory}:${old.directory}`;
	expect(findBinary('my-adapter')).toBe(current.file);
	expect(findBinary('missing-adapter')).toBeUndefined();
});

test('reads PATH past startup output and a daemon holding stdout open', async () => {
	const shell = writeShell(
		'echo welcome\nsleep 30 &\nexport PATH="/from/startup:$PATH"',
	);
	const startedAt = performance.now();
	expect(await Effect.runPromise(readLoginShellPath(shell))).toBe(
		'/from/startup:/usr/bin:/bin:/usr/sbin:/sbin',
	);
	expect(performance.now() - startedAt).toBeLessThan(4_000);
});

test('fails when the shell exits early or is missing', async () => {
	const error = await Effect.runPromise(
		readLoginShellPath(writeShell('exit 1')).pipe(Effect.flip),
	);
	expect(error).toBeInstanceOf(LoginShellPathError);
	const missing = await Effect.runPromise(
		readLoginShellPath('/nonexistent/shell').pipe(Effect.flip),
	);
	expect(missing).toBeInstanceOf(LoginShellPathError);
});

test('puts shell entries before saved ones without duplicates', () => {
	expect(mergePaths('/new:/bin', '/old:/bin:/usr/bin')).toBe(
		'/new:/bin:/old:/usr/bin',
	);
	expect(mergePaths('/new', undefined)).toBe('/new');
});

test('concurrent refreshes read the shell once', async () => {
	const reads: Array<string> = [];
	const paths: Array<string> = [];
	const refresh = makePathRefresh({
		readShellPath: Effect.sync(() => {
			reads.push('read');
			return '/new';
		}),
		savedPath: '/old',
		setPath: (value) => {
			paths.push(value);
		},
	});
	await Effect.runPromise(
		Effect.all([refresh, refresh, refresh], { concurrency: 'unbounded' }),
	);
	expect(reads).toHaveLength(1);
	expect(paths).toEqual(['/new:/old']);
});

test('a failed read keeps the current PATH', async () => {
	const paths: Array<string> = [];
	const state = { reads: 0 };
	const refresh = makePathRefresh({
		readShellPath: Effect.suspend(() => {
			state.reads += 1;
			return new LoginShellPathError({ cause: new Error('broken shell') });
		}),
		savedPath: '/old',
		setPath: (value) => {
			paths.push(value);
		},
	});
	await Effect.runPromise(Effect.andThen(refresh, refresh));
	expect(paths).toEqual([]);
	expect(state.reads).toBe(1);
});
