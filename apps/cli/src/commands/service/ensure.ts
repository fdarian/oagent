import { parseIdleDuration } from '@oagent/engine';
import { Effect } from 'effect';
import { Command, Flag } from 'effect/cli';
import { engineUrlFlag, writeStdout } from '#/lib/engine-cli.ts';
import { ensureEngine } from '#/lib/engine-spawn.ts';
import { errorMessage } from '#/lib/misc.ts';

export const ensure = Command.make(
	'ensure',
	{
		engineUrl: engineUrlFlag,
		idleExit: Flag.String('idle-exit').pipe(
			Flag.withDefault('10m'),
			Flag.withDescription(
				'Idle duration after which an engine spawned by this command exits',
			),
		),
	},
	(params) =>
		Effect.gen(function* () {
			yield* parseIdleDuration(params.idleExit);
			yield* ensureEngine(params.engineUrl, params.idleExit);
			writeStdout(params.engineUrl);
		}).pipe(
			Effect.catch((cause) =>
				Effect.sync(() => {
					process.stderr.write(`${errorMessage(cause)}\n`);
					process.exitCode = 1;
				}),
			),
		),
).pipe(
	Command.withDescription(
		'Make sure an engine is reachable, starting a local one on demand',
	),
);
