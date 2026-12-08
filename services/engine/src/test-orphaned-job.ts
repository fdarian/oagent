import { eq } from 'drizzle-orm';
import { Effect, Exit, Scope } from 'effect';
import { Agents } from './agents.ts';
import { Db } from './db/client.ts';
import * as schema from './db/schema.ts';
import type { Harness } from './harness.ts';
import { HarnessRegistry } from './harness-registry.ts';
import { RecoveryTimings } from './job-recovery.ts';
import { Jobs } from './jobs.ts';
import { createTestDatabase } from './test-database.ts';
import { Worktrees } from './worktree.ts';

/**
 * A running job whose runner is a live foreign process with a fresh heartbeat,
 * so startup recovery skips it. It becomes recoverable once `staleAfter` passes.
 */
export async function createOrphanedJob(input: {
	resumeCount: number;
	timings: typeof RecoveryTimings.Service;
	harness: Harness;
}) {
	const database = createTestDatabase();
	const runner = Bun.spawn(['sleep', '30']);
	const session = database.db
		.insert(schema.sessions)
		.values({
			uuid: 'orphan-session',
			title: 'Orphan',
			backend: 'opencode',
			cwd: '/tmp',
			origin_cwd: '/tmp',
			harness_session_id: 'ses_orphan',
		})
		.returning()
		.get();
	if (session === undefined) throw new Error('Expected inserted session');
	const job = database.db
		.insert(schema.jobs)
		.values({
			uuid: 'orphan-job',
			status: 'running',
			prompt: 'original',
			model: 'test',
			session_id: session.id,
			runner_pid: runner.pid,
			heartbeat_at: new Date(),
			resume_count: input.resumeCount,
		})
		.returning()
		.get();
	if (job === undefined) throw new Error('Expected inserted job');
	const registry: HarnessRegistry['Service'] = {
		builtin: () => input.harness,
		resolve: () => Effect.succeed(input.harness),
		resolveForSession: () => Effect.succeed(input.harness),
		supportsModelSwitch: () => input.harness.supportsModelSwitch,
		list: () => Effect.succeed([input.harness]),
		listAgentTargets: () => Effect.succeed([]),
	};
	const scope = Effect.runSync(Scope.make());
	const jobs = await Effect.runPromise(
		Jobs.make.pipe(
			Effect.provideService(Scope.Scope, scope),
			Effect.provideService(Db, database),
			Effect.provideService(RecoveryTimings, input.timings),
			Effect.provideService(HarnessRegistry, registry),
			Effect.provideService(Agents, {} as Agents['Service']),
			Effect.provideService(Worktrees, {} as Worktrees['Service']),
		),
	);
	return {
		jobs,
		jobId: job.uuid,
		row: () =>
			database.db
				.select()
				.from(schema.jobs)
				.where(eq(schema.jobs.id, job.id))
				.get(),
		close: async () => {
			await Effect.runPromise(Scope.close(scope, Exit.void));
			runner.kill();
			database.sqlite.close();
		},
	};
}
