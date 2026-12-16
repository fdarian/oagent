import fs from 'node:fs';
import { getOagentHomeDir } from '@oagent/engine';
import { Effect } from 'effect';
import { createEngineClient } from './engine-client.ts';
import { getServiceStartCommand } from './service/environment.ts';
import { getServiceLogFile, getServicePaths } from './service/paths.ts';
import {
	loadManagedServerStatus,
	type ManagedServerStatus,
} from './service/process.ts';
import { parseServeArgv } from './service/serve-argv.ts';

export function isConnectionRefused(cause: unknown): boolean {
	if (typeof cause !== 'object' || cause === null) return false;
	return (
		('code' in cause &&
			(cause.code === 'ECONNREFUSED' || cause.code === 'ConnectionRefused')) ||
		('cause' in cause && isConnectionRefused(cause.cause))
	);
}

export function retryEngineRpc<A, E, R = never>(
	call: () => Promise<A>,
	ensure: Effect.Effect<void, E, R>,
) {
	const request = Effect.tryPromise({
		try: call,
		catch: (cause) =>
			new Error(cause instanceof Error ? cause.message : String(cause), {
				cause,
			}),
	});
	return request.pipe(
		Effect.catch((error) =>
			isConnectionRefused(error)
				? ensure.pipe(Effect.andThen(request))
				: Effect.fail(error),
		),
	);
}

/**
 * A live daemon already recorded in the pid file must not be orphaned by a
 * second spawn: only one pid is tracked, so `service stop` could not find it.
 */
export function describeRecordedDaemonConflict(
	daemon: ManagedServerStatus,
	engineUrl: string,
): string | undefined {
	if (!daemon.running || daemon.argv === undefined) return undefined;
	const port = parseServeArgv(daemon.argv)?.port;
	return `oagent serve is already running (pid ${daemon.pid}, port ${port ?? 'unknown'}), but ${engineUrl} points elsewhere; use that port or run \`oagent service stop\` first`;
}

export function engineSpawnEnvironment(port: string) {
	return { ...process.env, OPENCODE_MCP_PORT: port };
}

export function ensureEngine(url: string, idleExit = '10m') {
	return Effect.gen(function* () {
		const client = createEngineClient(url);
		const probe = Effect.tryPromise(() => client.aliases.list());
		const first = yield* Effect.result(probe);
		if (first._tag === 'Success') return;
		const parsed = yield* Effect.try(() => new URL(url));
		if (
			!isConnectionRefused(first.failure) ||
			!['localhost', '127.0.0.1'].includes(parsed.hostname)
		)
			return yield* Effect.fail(first.failure);
		const pidPath = (yield* getServicePaths()).pidPath;
		const conflict = describeRecordedDaemonConflict(
			yield* loadManagedServerStatus(pidPath),
			url,
		);
		if (conflict !== undefined) return yield* Effect.fail(new Error(conflict));
		const command = yield* getServiceStartCommand();
		const logFile = yield* getServiceLogFile;
		const homeDir = yield* getOagentHomeDir;
		yield* Effect.try(() => {
			fs.mkdirSync(homeDir, { recursive: true });
			const child = Bun.spawn(
				[
					...command,
					'serve',
					'--port',
					parsed.port || '80',
					'--idle-exit',
					idleExit,
					'--log-file',
					logFile,
				],
				{
					env: engineSpawnEnvironment(parsed.port || '80'),
					// The caller's cwd may be a worktree that is deleted later; ACP
					// adapter spawns then fail with ENOENT for the daemon's lifetime.
					cwd: homeDir,
					detached: true,
					stdin: 'ignore',
					stdout: 'ignore',
					stderr: 'ignore',
				},
			);
			child.unref();
			fs.writeFileSync(pidPath, `${child.pid}\n`, 'utf8');
		});
		const deadline = Date.now() + 15_000;
		while (Date.now() < deadline) {
			yield* Effect.sleep(100);
			const result = yield* Effect.result(probe);
			if (result._tag === 'Success') return;
		}
		return yield* Effect.fail(
			new Error(`Engine at ${url} did not become ready within 15 seconds`),
		);
	});
}
