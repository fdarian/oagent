import os from 'node:os';
import { Effect, Schema, Semaphore } from 'effect';
import { killProcessGroup } from './process-group.ts';

const SHELL_TIMEOUT = '5 seconds';
/** Long enough that probing every harness at once starts one shell. */
const REFRESH_INTERVAL_MS = 10_000;
/** A broken or hanging shell must not delay every launch by the timeout. */
const RETRY_INTERVAL_MS = 10 * 60_000;
const MARKER = '__OAGENT_PATH__';

export class LoginShellPathError extends Schema.TaggedError<LoginShellPathError>()(
	'LoginShellPathError',
	{ cause: Schema.Defect() },
) {
	override get message() {
		return `Could not read PATH from the login shell: ${this.cause instanceof Error ? this.cause.message : String(this.cause)}`;
	}
}

/**
 * Finds a command on the current `process.env.PATH`. `Bun.which` alone keeps
 * using the PATH the process started with.
 */
export function findBinary(command: string): string | undefined {
	return Bun.which(command, { PATH: process.env.PATH }) ?? undefined;
}

async function readUntilSecondMarker(stream: ReadableStream<Uint8Array>) {
	const decoder = new TextDecoder();
	let output = '';
	// Not read to the end: a daemon started by the shell's startup files can
	// hold stdout open after the shell exits.
	for await (const chunk of stream) {
		output += decoder.decode(chunk, { stream: true });
		const parts = output.split(MARKER);
		const value = parts[1];
		if (parts.length > 2 && value !== undefined) return value.trim();
	}
	throw new Error('the shell exited without printing PATH');
}

/** The PATH a new interactive login shell sets up, as in a new terminal tab. */
export function readLoginShellPath(
	shell: string,
): Effect.Effect<string, LoginShellPathError> {
	const user = os.userInfo();
	return Effect.scoped(
		Effect.gen(function* () {
			const child = yield* Effect.acquireRelease(
				Effect.try({
					try: () =>
						Bun.spawn(
							[
								shell,
								'-l',
								'-i',
								'-c',
								`echo ${MARKER}; /usr/bin/printenv PATH; echo ${MARKER}`,
							],
							{
								cwd: user.homedir,
								// Not this process's env: its PATH and version-manager state are
								// what may be out of date.
								env: {
									HOME: user.homedir,
									USER: user.username,
									LOGNAME: user.username,
									SHELL: shell,
									TERM: 'dumb',
									PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
									// Startup files start another ssh-agent when this is missing.
									SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
									TMPDIR: process.env.TMPDIR,
								},
								stdin: 'ignore',
								stdout: 'pipe',
								stderr: 'ignore',
								detached: true,
							},
						),
					catch: (cause) => new LoginShellPathError({ cause }),
				}),
				(child) =>
					// macOS refuses to signal the group of an exited shell that has not
					// been reaped yet, so give it a moment to finish.
					Effect.promise(() => child.exited).pipe(
						Effect.timeoutOption(500),
						Effect.andThen(killProcessGroup(child.pid)),
					),
			);
			const value = yield* Effect.tryPromise({
				try: () => readUntilSecondMarker(child.stdout),
				catch: (cause) => new LoginShellPathError({ cause }),
			});
			if (value.length === 0) {
				return yield* new LoginShellPathError({
					cause: new Error('the shell printed an empty PATH'),
				});
			}
			return value;
		}),
	).pipe(
		Effect.timeout(SHELL_TIMEOUT),
		Effect.catchTag(
			'TimeoutError',
			(cause) => new LoginShellPathError({ cause }),
		),
	);
}

/** Shell entries first; the saved ones stay as a fallback for what it lacks. */
export function mergePaths(shellPath: string, savedPath: string | undefined) {
	const saved = savedPath === undefined ? [] : savedPath.split(':');
	return [...new Set([...shellPath.split(':'), ...saved])]
		.filter((entry) => entry.length > 0)
		.join(':');
}

export function makePathRefresh(options: {
	readShellPath: Effect.Effect<string, LoginShellPathError>;
	savedPath: string | undefined;
	setPath: (value: string) => void;
}): Effect.Effect<void> {
	const lock = Semaphore.makeUnsafe(1);
	const state = { nextReadAt: 0 };
	return lock.withPermit(
		Effect.gen(function* () {
			if (performance.now() < state.nextReadAt) return;
			const interval = yield* options.readShellPath.pipe(
				Effect.map((shellPath) => {
					options.setPath(mergePaths(shellPath, options.savedPath));
					return REFRESH_INTERVAL_MS;
				}),
				Effect.catchTag('LoginShellPathError', (error) =>
					Effect.logWarning(`${error.message}; keeping the current PATH`).pipe(
						Effect.as(RETRY_INTERVAL_MS),
					),
				),
			);
			state.nextReadAt = performance.now() + interval;
		}),
	);
}

const active = { refresh: undefined as Effect.Effect<void> | undefined };

/**
 * Makes `refreshPath` follow the login shell. Only for the background service:
 * its PATH was saved at install time, while a foreground engine's PATH is the
 * one its caller chose.
 */
export function useLoginShellPath() {
	// A second call would take the already refreshed PATH for the saved one.
	if (active.refresh !== undefined) return;
	const shell = os.userInfo().shell;
	if (shell === null) return;
	active.refresh = makePathRefresh({
		readShellPath: readLoginShellPath(shell),
		savedPath: process.env.PATH,
		setPath: (value) => {
			process.env.PATH = value;
		},
	});
}

/** Brings `process.env.PATH` up to date before looking up a harness binary. */
export const refreshPath: Effect.Effect<void> = Effect.suspend(
	() => active.refresh ?? Effect.void,
);
