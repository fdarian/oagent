import fs from 'node:fs';
import { Effect, Semaphore } from 'effect';
import { refreshPath } from './binary-path.ts';

/**
 * Detects a harness version once per installed binary. Keyed by the real path,
 * so an upgrade behind a `latest` symlink or a different install is detected.
 */
export function makeVersionLookup<A, E>(options: {
	resolveBinary: () => string | undefined;
	detect: () => Effect.Effect<A, E>;
}) {
	const lock = Semaphore.makeUnsafe(1);
	const state = {
		detected: undefined as { key: string | undefined; value: A } | undefined,
	};
	return () =>
		lock.withPermit(
			Effect.gen(function* () {
				yield* refreshPath;
				const binary = options.resolveBinary();
				const key = binary === undefined ? undefined : fs.realpathSync(binary);
				if (state.detected !== undefined && state.detected.key === key) {
					return state.detected.value;
				}
				const value = yield* options.detect();
				state.detected = { key, value };
				return value;
			}),
		);
}
