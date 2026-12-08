import { spawn } from 'node:child_process';
import { Effect, Schema } from 'effect';
import { OagentUnavailableError } from './errors.ts';

export type AutoStartOptions = {
	/** Executable to run `service ensure` with. Defaults to `oagent` on PATH. */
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

export function runServiceEnsure(url: string, options: AutoStartOptions) {
	const binary = options.binary ?? 'oagent';
	const args = ['service', 'ensure', '--engine-url', url];
	if (options.idleExit !== undefined)
		args.push('--idle-exit', options.idleExit);

	return Effect.tryPromise({
		try: (signal) =>
			new Promise<void>((resolve, reject) => {
				const child = spawn(binary, args, {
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
							stderr.trim() || `${binary} service ensure exited with ${code}`,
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
