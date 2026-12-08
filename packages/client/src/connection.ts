import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { Effect, Schema } from 'effect';
import { OagentUnavailableError } from './errors.ts';

export type AutoStartOptions = {
	/**
	 * Executable to run `service ensure` with. Defaults to the launcher of the
	 * installed `oagent` package, then `oagent` on PATH.
	 */
	readonly binary?: string;
	/** Idle duration after which an engine started on demand exits, e.g. `10m`. */
	readonly idleExit?: string;
};

export class ConnectionRefused extends Schema.TaggedError<ConnectionRefused>()(
	'ConnectionRefused',
	{ cause: Schema.Defect() },
) {}

// Node reports ECONNREFUSED, Bun ConnectionRefused; either can be nested under
// `cause` (fetch, oRPC) or `reason` (Effect's HttpClientError).
export function isConnectionRefused(cause: unknown, depth = 0): boolean {
	if (typeof cause !== 'object' || cause === null || depth > 8) return false;
	if (
		'code' in cause &&
		(cause.code === 'ECONNREFUSED' || cause.code === 'ConnectionRefused')
	) {
		return true;
	}
	return (
		('cause' in cause && isConnectionRefused(cause.cause, depth + 1)) ||
		('reason' in cause && isConnectionRefused(cause.reason, depth + 1))
	);
}

export function isLocalUrl(url: string): boolean {
	const hostname = new URL(url).hostname;
	return (
		hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
	);
}

type Command = { readonly file: string; readonly prefixArgs: string[] };

/**
 * Prefers the launcher of the installed `oagent` package so the engine matches
 * this library's version, instead of whatever `oagent` is first on PATH.
 */
function resolveCommand(binary: string | undefined): Command {
	if (binary !== undefined) return { file: binary, prefixArgs: [] };
	try {
		const packageJson = createRequire(import.meta.url).resolve(
			'oagent/package.json',
		);
		return {
			file: process.execPath,
			prefixArgs: [join(dirname(packageJson), 'bin', 'oagent.mjs')],
		};
	} catch {
		return { file: 'oagent', prefixArgs: [] };
	}
}

export function runServiceEnsure(url: string, options: AutoStartOptions) {
	const command = resolveCommand(options.binary);
	const args = [
		...command.prefixArgs,
		'service',
		'ensure',
		'--engine-url',
		url,
	];
	if (options.idleExit !== undefined)
		args.push('--idle-exit', options.idleExit);

	return Effect.tryPromise({
		try: (signal) =>
			new Promise<void>((resolve, reject) => {
				const child = spawn(command.file, args, {
					stdio: ['ignore', 'ignore', 'pipe'],
					signal,
				});
				let stderr = '';
				child.stderr.on('data', (chunk: Buffer) => {
					stderr += chunk.toString();
				});
				child.on('error', reject);
				child.on('close', (code) => {
					if (code === 0) {
						resolve();
						return;
					}
					reject(
						new Error(
							stderr.trim() ||
								`${command.file} service ensure exited with ${code}`,
						),
					);
				});
			}),
		catch: (cause) =>
			new OagentUnavailableError({
				url,
				message: `Could not start the oagent engine at ${url}: ${
					cause instanceof Error ? cause.message : String(cause)
				}`,
				cause,
			}),
	});
}
