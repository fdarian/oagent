import { Effect } from 'effect';

export const killProcessGroup = (pid: number) =>
	Effect.try({
		try: () => process.kill(-pid, 'SIGKILL'),
		catch: (cause) => cause,
	}).pipe(
		Effect.catch((cause) =>
			typeof cause === 'object' &&
			cause !== null &&
			'code' in cause &&
			cause.code === 'ESRCH'
				? Effect.void
				: Effect.logWarning('Could not kill ACP process group', cause),
		),
		Effect.asVoid,
	);
