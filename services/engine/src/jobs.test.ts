import { describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { Effect, Fiber, Scope } from 'effect';
import { Agents } from './agents.ts';
import { Db } from './db/client.ts';
import * as schema from './db/schema.ts';
import { type Harness, UnknownHarness } from './harness.ts';
import { HarnessRegistry } from './harness-registry.ts';
import { RecoveryTimings } from './job-recovery.ts';
import { Jobs } from './jobs.ts';
import { PermissionRequests } from './permission-requests.ts';
import { Settings } from './settings.ts';
import {
	createTestDatabase,
	createTestPermissionRequests,
} from './test-database.ts';
import { Worktrees } from './worktree.ts';

function createDatabase() {
	return createTestDatabase();
}

function insertSession(
	database: ReturnType<typeof createDatabase>,
	input: { uuid: string; title: string; cwd: string; backend?: string },
) {
	const session = database.db
		.insert(schema.sessions)
		.values({
			uuid: input.uuid,
			title: input.title,
			backend: input.backend ?? 'opencode',
			cwd: input.cwd,
			origin_cwd: input.cwd,
		})
		.returning()
		.get();
	if (session === undefined) throw new Error('Expected inserted session');
	return session;
}

function createHarnessRegistry(harness: Harness): HarnessRegistry['Service'] {
	return {
		builtin: () => harness,
		resolve: () => Effect.succeed(harness),
		resolveForSession: () => Effect.succeed(harness),
		supportsModelSwitch: () => harness.supportsModelSwitch,
		supportsNativeAgents: () => harness.supportsNativeAgents === true,
		list: () => Effect.succeed([harness]),
		listAgentTargets: () => Effect.succeed([]),
	};
}

test.each([null, process.pid])(
	'scope shutdown preserves the running row and recovery finishes the same job with runner_pid=%s',
	async (runnerPid) => {
		const database = createDatabase();
		const shutdownEvents: string[] = [];
		const session = insertSession(database, {
			uuid: 'shutdown-session',
			title: 'Shutdown',
			cwd: '/tmp',
		});
		database.db
			.update(schema.sessions)
			.set({ harness_session_id: 'ses_shutdown' })
			.where(eq(schema.sessions.id, session.id))
			.run();
		const make = (harness: Harness) =>
			Jobs.make.pipe(
				Effect.provideService(Db, database),
				Effect.provideService(
					PermissionRequests,
					createTestPermissionRequests(database),
				),
				Effect.provideService(HarnessRegistry, createHarnessRegistry(harness)),
				Effect.provideService(Agents, {} as Agents['Service']),
				Effect.provideService(Worktrees, {} as Worktrees['Service']),
			);
		const jobId = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const jobs = yield* make({
						backend: 'opencode',
						runTurn: () => Effect.never,
					} as unknown as Harness);
					const started = yield* jobs.start({
						session,
						prompt: 'original',
						model: 'opencode:test#high',
					});
					jobs.subscribe(started.jobId, (payload) => {
						shutdownEvents.push(payload.type);
					});
					yield* Effect.sleep(10);
					return started.jobId;
				}),
			),
		);
		const interrupted = database.db
			.select()
			.from(schema.jobs)
			.where(eq(schema.jobs.uuid, jobId))
			.get();
		expect(interrupted?.status).toBe('running');
		expect(interrupted?.interrupted_at).toBeInstanceOf(Date);
		expect(interrupted?.terminated_at).toBeNull();
		expect(shutdownEvents).toEqual(['shutdown']);
		database.db
			.update(schema.jobs)
			.set({ runner_pid: runnerPid })
			.where(eq(schema.jobs.uuid, jobId))
			.run();
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const jobs = yield* make({
						backend: 'opencode',
						runTurn: (input: {
							model?: string;
							reasoningEffort?: string;
							sessionId?: string;
						}) => {
							expect(input.model).toBe('test');
							expect(input.reasoningEffort).toBe('high');
							expect(input.sessionId).toBe('ses_shutdown');
							return Effect.succeed({
								sessionId: 'ses_shutdown',
								text: 'resumed',
								stopReason: 'end_turn',
							});
						},
					} as unknown as Harness);
					expect((yield* jobs.wait({ jobId, timeoutMs: 1_000 })).status).toBe(
						'done',
					);
				}),
			),
		);
		expect(database.db.select().from(schema.jobs).get()?.resume_count).toBe(1);
		database.sqlite.close();
	},
);

describe('turns that exit without a typed error', () => {
	const timings = {
		heartbeatInterval: 60_000,
		staleAfter: 45_000,
		reconcileInterval: 60_000,
	};

	const run = async (
		harness: Harness,
		body: (input: {
			jobs: Jobs['Service'];
			jobId: string;
			database: ReturnType<typeof createDatabase>;
		}) => Effect.Effect<void, unknown>,
	) => {
		const database = createDatabase();
		const session = insertSession(database, {
			uuid: 'untyped-session',
			title: 'Untyped',
			cwd: '/tmp',
		});
		try {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const jobs = yield* Jobs.make.pipe(
							Effect.provideService(Db, database),
							Effect.provideService(
								PermissionRequests,
								createTestPermissionRequests(database),
							),
							Effect.provideService(RecoveryTimings, timings),
							Effect.provideService(
								HarnessRegistry,
								createHarnessRegistry(harness),
							),
							Effect.provideService(Agents, {} as Agents['Service']),
							Effect.provideService(Worktrees, {} as Worktrees['Service']),
						);
						const started = yield* jobs.start({
							session,
							prompt: 'go',
							model: 'opencode:test',
						});
						yield* body({ jobs, jobId: started.jobId, database });
					}),
				),
			);
		} finally {
			database.sqlite.close();
		}
	};

	test('a turn that dies fails the job with the defect, not the recovery message', async () => {
		await run(
			{
				backend: 'opencode',
				runTurn: () =>
					Effect.die(
						Object.assign(new Error('spawn opencode ENOENT'), {
							code: 'ENOENT',
						}),
					),
			} as unknown as Harness,
			(input) =>
				Effect.gen(function* () {
					const result = yield* input.jobs.wait({
						jobId: input.jobId,
						timeoutMs: 2_000,
					});
					expect(result).toMatchObject({
						status: 'error',
						message: 'Error(ENOENT): spawn opencode ENOENT',
					});
					const row = input.database.db
						.select()
						.from(schema.jobs)
						.where(eq(schema.jobs.uuid, input.jobId))
						.get();
					expect(row?.status).toBe('error');
					expect(row?.resume_count).toBe(0);
				}),
		);
	});

	test('cancelling a live turn still ends the job cancelled', async () => {
		await run(
			{
				backend: 'opencode',
				runTurn: () => Effect.never,
			} as unknown as Harness,
			(input) =>
				Effect.gen(function* () {
					yield* Effect.sleep(10);
					yield* input.jobs.cancel({ jobId: input.jobId });
					const result = yield* input.jobs.wait({
						jobId: input.jobId,
						timeoutMs: 2_000,
					});
					expect(result.status).toBe('cancelled');
					yield* Effect.sleep(20);
					const row = input.database.db
						.select()
						.from(schema.jobs)
						.where(eq(schema.jobs.uuid, input.jobId))
						.get();
					expect(row?.status).toBe('cancelled');
				}),
		);
	});
});

describe('stranded job reconciliation', () => {
	const setup = (heartbeatAgeMs: number, runnerPid: number) => {
		const database = createDatabase();
		const session = insertSession(database, {
			uuid: 'stranded-session',
			title: 'Stranded',
			cwd: '/tmp',
		});
		database.db
			.update(schema.sessions)
			.set({ harness_session_id: 'ses_stranded' })
			.where(eq(schema.sessions.id, session.id))
			.run();
		const job = database.db
			.insert(schema.jobs)
			.values({
				uuid: 'stranded-job',
				status: 'running',
				prompt: 'original',
				model: 'test',
				session_id: session.id,
				runner_pid: runnerPid,
				heartbeat_at: new Date(Date.now() - heartbeatAgeMs),
			})
			.returning()
			.get();
		const make = (
			timings: typeof RecoveryTimings.defaultValue extends () => infer T
				? T
				: never,
		) =>
			Jobs.make.pipe(
				Effect.provideService(Db, database),
				Effect.provideService(
					PermissionRequests,
					createTestPermissionRequests(database),
				),
				Effect.provideService(RecoveryTimings, timings),
				Effect.provideService(
					HarnessRegistry,
					createHarnessRegistry({
						backend: 'opencode',
						runTurn: () =>
							Effect.succeed({
								sessionId: 'ses_stranded',
								text: 'resumed',
								stopReason: 'end_turn',
							}),
					} as unknown as Harness),
				),
				Effect.provideService(Agents, {} as Agents['Service']),
				Effect.provideService(Worktrees, {} as Worktrees['Service']),
			);
		const row = () =>
			database.db
				.select()
				.from(schema.jobs)
				.where(eq(schema.jobs.id, job.id))
				.get();
		return { database, make, row };
	};

	test('a stale heartbeat on a live foreign pid is recovered at startup', async () => {
		const runner = Bun.spawn(['sleep', '30']);
		try {
			const state = setup(120_000, runner.pid);
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const jobs = yield* state.make({
							heartbeatInterval: 60_000,
							staleAfter: 45_000,
							reconcileInterval: 60_000,
						});
						expect(
							(yield* jobs.wait({ jobId: 'stranded-job', timeoutMs: 1_000 }))
								.status,
						).toBe('done');
					}),
				),
			);
			expect(state.row()?.resume_count).toBe(1);
			expect(state.row()?.runner_pid).toBe(process.pid);
			state.database.sqlite.close();
		} finally {
			runner.kill();
		}
	});

	test('a fresh heartbeat on a live foreign pid is skipped, then recovered once stale', async () => {
		const runner = Bun.spawn(['sleep', '30']);
		try {
			const state = setup(0, runner.pid);
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						yield* state.make({
							heartbeatInterval: 60_000,
							staleAfter: 300,
							reconcileInterval: 40,
						});
						expect(state.row()?.status).toBe('running');
						expect(state.row()?.resume_count).toBe(0);
						for (let attempt = 0; attempt < 100; attempt++) {
							if (state.row()?.status === 'done') break;
							yield* Effect.sleep(20);
						}
					}),
				),
			);
			expect(state.row()?.status).toBe('done');
			expect(state.row()?.resume_count).toBe(1);
			state.database.sqlite.close();
		} finally {
			runner.kill();
		}
	});

	test('live fibers keep their heartbeat fresh and are not reconciled', async () => {
		const database = createDatabase();
		const session = insertSession(database, {
			uuid: 'beating-session',
			title: 'Beating',
			cwd: '/tmp',
		});
		database.db
			.update(schema.sessions)
			.set({ harness_session_id: 'ses_beating' })
			.where(eq(schema.sessions.id, session.id))
			.run();
		let turns = 0;
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const jobs = yield* Jobs.make.pipe(
						Effect.provideService(Db, database),
						Effect.provideService(
							PermissionRequests,
							createTestPermissionRequests(database),
						),
						Effect.provideService(RecoveryTimings, {
							heartbeatInterval: 20,
							staleAfter: 100,
							reconcileInterval: 20,
						}),
						Effect.provideService(
							HarnessRegistry,
							createHarnessRegistry({
								backend: 'opencode',
								runTurn: () => {
									turns++;
									return Effect.never;
								},
							} as unknown as Harness),
						),
						Effect.provideService(Agents, {} as Agents['Service']),
						Effect.provideService(Worktrees, {} as Worktrees['Service']),
					);
					const started = yield* jobs.start({
						session,
						prompt: 'original',
						model: 'opencode:test',
					});
					yield* Effect.sleep(400);
					const row = database.db
						.select()
						.from(schema.jobs)
						.where(eq(schema.jobs.uuid, started.jobId))
						.get();
					expect(row?.resume_count).toBe(0);
					expect(Date.now() - (row?.heartbeat_at?.getTime() ?? 0)).toBeLessThan(
						100,
					);
				}),
			),
		);
		expect(turns).toBe(1);
		database.sqlite.close();
	});
});

describe('recovery guards', () => {
	const timings = {
		heartbeatInterval: 20,
		staleAfter: 100,
		reconcileInterval: 20,
	};
	const resumingHarness = {
		backend: 'opencode',
		runTurn: () =>
			Effect.succeed({
				sessionId: 'ses_guard',
				text: 'resumed',
				stopReason: 'end_turn',
			}),
	} as unknown as Harness;

	const insertRunningJob = (
		database: ReturnType<typeof createDatabase>,
		input: {
			uuid: string;
			runnerPid: number;
			heartbeatAgeMs: number;
			resumeCount?: number;
			agentType?: string;
		},
	) => {
		const session = insertSession(database, {
			uuid: `${input.uuid}-session`,
			title: input.uuid,
			cwd: '/tmp',
		});
		database.db
			.update(schema.sessions)
			.set({ harness_session_id: 'ses_guard' })
			.where(eq(schema.sessions.id, session.id))
			.run();
		const job = database.db
			.insert(schema.jobs)
			.values({
				uuid: input.uuid,
				status: 'running',
				prompt: 'original',
				model: 'test',
				agent_type: input.agentType,
				session_id: session.id,
				runner_pid: input.runnerPid,
				heartbeat_at: new Date(Date.now() - input.heartbeatAgeMs),
				resume_count: input.resumeCount ?? 0,
			})
			.returning()
			.get();
		if (job === undefined) throw new Error('Expected inserted job');
		return job;
	};

	const rowOf = (database: ReturnType<typeof createDatabase>, id: number) =>
		database.db.select().from(schema.jobs).where(eq(schema.jobs.id, id)).get();

	/**
	 * Startup recovery handles the slow job first and parks on its agent
	 * lookup, so the second row is judged against a snapshot that has gone stale
	 * by the time it is reached. `changeSecond` mutates the second row meanwhile.
	 */
	const recoverWithStaleSnapshot = async (input: {
		secondResumeCount: number;
		changeSecond: (
			database: ReturnType<typeof createDatabase>,
			job: typeof schema.jobs.$inferSelect,
		) => void;
	}) => {
		const database = createDatabase();
		const runner = Bun.spawn(['sleep', '30']);
		try {
			insertRunningJob(database, {
				uuid: 'slow-job',
				runnerPid: runner.pid,
				heartbeatAgeMs: 120_000,
				agentType: 'slow',
			});
			const second = insertRunningJob(database, {
				uuid: 'second-job',
				runnerPid: runner.pid,
				heartbeatAgeMs: 120_000,
				resumeCount: input.secondResumeCount,
			});
			const resolving = Promise.withResolvers<void>();
			const entered = Promise.withResolvers<void>();
			const starting = Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const jobs = yield* Jobs.make.pipe(
							Effect.provideService(Db, database),
							Effect.provideService(
								PermissionRequests,
								createTestPermissionRequests(database),
							),
							Effect.provideService(RecoveryTimings, {
								heartbeatInterval: 60_000,
								staleAfter: 45_000,
								reconcileInterval: 60_000,
							}),
							Effect.provideService(
								HarnessRegistry,
								createHarnessRegistry(resumingHarness),
							),
							Effect.provideService(Agents, {
								resolve: () =>
									Effect.promise(async () => {
										entered.resolve();
										await resolving.promise;
										return undefined;
									}),
							} as unknown as Agents['Service']),
							Effect.provideService(Worktrees, {} as Worktrees['Service']),
						);
						yield* jobs.wait({ jobId: 'slow-job', timeoutMs: 1_000 });
					}),
				),
			);
			await entered.promise;
			input.changeSecond(database, second);
			resolving.resolve();
			await starting;
			return rowOf(database, second.id);
		} finally {
			runner.kill();
			database.sqlite.close();
		}
	};

	test('the claim fails when a runner refreshed the heartbeat after the snapshot', async () => {
		const second = await recoverWithStaleSnapshot({
			secondResumeCount: 0,
			changeSecond: (database, job) =>
				database.db
					.update(schema.jobs)
					.set({ heartbeat_at: new Date() })
					.where(eq(schema.jobs.id, job.id))
					.run(),
		});

		expect(second?.status).toBe('running');
		expect(second?.resume_count).toBe(0);
	});

	test('giving up never overwrites a row that finished after the snapshot', async () => {
		const second = await recoverWithStaleSnapshot({
			secondResumeCount: 3,
			changeSecond: (database, job) =>
				database.db
					.update(schema.jobs)
					.set({ status: 'done', text: 'finished', terminated_at: new Date() })
					.where(eq(schema.jobs.id, job.id))
					.run(),
		});

		expect(second?.status).toBe('done');
		expect(second?.error_message).toBeNull();
	});

	test('giving up never overwrites a row whose heartbeat was refreshed after the snapshot', async () => {
		const second = await recoverWithStaleSnapshot({
			secondResumeCount: 3,
			changeSecond: (database, job) =>
				database.db
					.update(schema.jobs)
					.set({ heartbeat_at: new Date() })
					.where(eq(schema.jobs.id, job.id))
					.run(),
		});

		expect(second?.status).toBe('running');
	});

	test('a job still starting locally is not resumed by the reconciler', async () => {
		const database = createDatabase();
		const session = insertSession(database, {
			uuid: 'starting-session',
			title: 'Starting',
			cwd: '/repo',
		});
		database.db
			.update(schema.sessions)
			.set({ harness_session_id: 'ses_guard' })
			.where(eq(schema.sessions.id, session.id))
			.run();
		const releaseWorktree = Promise.withResolvers<string>();
		let turns = 0;
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const jobs = yield* Jobs.make.pipe(
						Effect.provideService(Db, database),
						Effect.provideService(
							PermissionRequests,
							createTestPermissionRequests(database),
						),
						Effect.provideService(RecoveryTimings, timings),
						Effect.provideService(
							HarnessRegistry,
							createHarnessRegistry({
								backend: 'opencode',
								runTurn: () => {
									turns++;
									return Effect.never;
								},
							} as unknown as Harness),
						),
						Effect.provideService(Agents, {} as Agents['Service']),
						Effect.provideService(Worktrees, {
							create: () => Effect.promise(() => releaseWorktree.promise),
						} as unknown as Worktrees['Service']),
					);
					const starting = yield* Effect.forkChild(
						jobs.start({
							session,
							prompt: 'first',
							model: 'opencode:test',
							worktree: {},
						}),
					);
					yield* Effect.sleep(500);
					const during = database.db.select().from(schema.jobs).get();
					expect(during?.status).toBe('running');
					expect(during?.resume_count).toBe(0);
					expect(turns).toBe(0);
					releaseWorktree.resolve('/repo-worktree');
					yield* Fiber.join(starting);
					yield* Effect.sleep(200);
				}),
			),
		);
		expect(turns).toBe(1);
		expect(database.db.select().from(schema.jobs).get()?.resume_count).toBe(0);
		database.sqlite.close();
	});

	test('a reservation that fails before the fork still ends open streams once', async () => {
		const database = createDatabase();
		const session = insertSession(database, {
			uuid: 'prefork-session',
			title: 'Prefork',
			cwd: '/tmp',
		});
		const received: string[] = [];
		const exit = await Effect.runPromiseExit(
			Effect.scoped(
				Effect.gen(function* () {
					const jobs = yield* Jobs.make.pipe(
						Effect.provideService(Db, database),
						Effect.provideService(
							PermissionRequests,
							createTestPermissionRequests(database),
						),
						Effect.provideService(RecoveryTimings, {
							heartbeatInterval: 60_000,
							staleAfter: 60_000,
							reconcileInterval: 60_000,
						}),
						Effect.provideService(
							HarnessRegistry,
							createHarnessRegistry({
								backend: 'opencode',
								runTurn: () => {
									throw new Error('harness exploded before the fork');
								},
							} as unknown as Harness),
						),
						Effect.provideService(Agents, {} as Agents['Service']),
						Effect.provideService(Worktrees, {} as Worktrees['Service']),
					);
					jobs.subscribeJobs((change) => {
						if (change.type !== 'created') return;
						jobs.subscribe(change.jobId, (payload) => {
							received.push(payload.type);
						});
					});
					yield* jobs.start({
						session,
						prompt: 'first',
						model: 'opencode:test',
					});
				}),
			),
		);

		expect(exit._tag).toBe('Failure');
		expect(received).toEqual(['terminal']);
		expect(database.db.select().from(schema.jobs).get()?.status).toBe('error');
		database.sqlite.close();
	});
});

describe('start model reasoning effort', () => {
	const cases = [
		{
			model: 'pi:provider/model#off',
			expectedModel: 'provider/model',
			expectedEffort: 'off',
			backend: 'pi' as const,
		},
		{ model: 'opencode:test', expectedModel: 'test', expectedEffort: null },
		{
			model: 'opencode:test#medium',
			expectedModel: 'test',
			expectedEffort: 'medium',
		},
		{ model: 'general#high', expectedModel: 'test', expectedEffort: 'high' },
		{ model: 'general', expectedModel: 'test', expectedEffort: 'low' },
		{
			model: 'general#high',
			explicitEffort: 'maximum',
			expectedModel: 'test',
			expectedEffort: 'maximum',
		},
	];

	for (const entry of cases) {
		test(`resolves ${entry.model}`, async () => {
			const database = createDatabase();
			database.db
				.insert(schema.modelAliases)
				.values({
					name: 'general',
					backend: 'opencode',
					model_id: 'test',
					reasoning_effort: 'low',
				})
				.run();
			const efforts: Array<string | undefined> = [];
			const harness = {
				backend: entry.backend ?? 'opencode',
				runTurn: (input: { reasoningEffort?: string }) =>
					Effect.sync(() => {
						efforts.push(input.reasoningEffort);
						return {
							sessionId: 'ses_model',
							text: 'done',
							stopReason: 'end_turn',
						};
					}),
			} as unknown as Harness;
			const jobs = await Effect.runPromise(
				Jobs.make.pipe(
					Effect.provideService(Scope.Scope, Effect.runSync(Scope.make())),
					Effect.provideService(Db, {
						db: database.db,
						sqlite: database.sqlite,
					} as unknown as Db['Service']),
					Effect.provideService(
						PermissionRequests,
						createTestPermissionRequests(database),
					),
					Effect.provideService(
						HarnessRegistry,
						createHarnessRegistry(harness),
					),
					Effect.provideService(Agents, {} as Agents['Service']),
					Effect.provideService(Worktrees, {} as Worktrees['Service']),
				),
			);
			const session = insertSession(database, {
				uuid: 'session-model',
				backend: entry.backend,
				title: 'Model session',
				cwd: '/tmp',
			});
			const started = await Effect.runPromise(
				jobs.start({
					session,
					prompt: 'run',
					model: entry.model,
					reasoningEffort: entry.explicitEffort,
				}),
			);
			await Effect.runPromise(
				jobs.wait({ jobId: started.jobId, timeoutMs: 1_000 }),
			);
			const job = database.db
				.select()
				.from(schema.jobs)
				.where(eq(schema.jobs.uuid, started.jobId))
				.get();
			expect(job?.model).toBe(entry.expectedModel);
			expect(job?.reasoning_effort).toBe(entry.expectedEffort);
			expect(efforts).toEqual([
				entry.expectedEffort === null ? undefined : entry.expectedEffort,
			]);
			database.sqlite.close();
		});
	}

	for (const model of [
		'opencode:test#',
		'general#',
		'cursor:test#high',
		'grok:test#high',
		'unsupported#high',
	]) {
		test(`rejects ${model}`, async () => {
			const database = createDatabase();
			database.db
				.insert(schema.modelAliases)
				.values({
					name: 'unsupported',
					backend: 'cursor',
					model_id: 'test',
				})
				.run();
			const harness = { backend: 'opencode' } as Harness;
			const jobs = await Effect.runPromise(
				Jobs.make.pipe(
					Effect.provideService(Scope.Scope, Effect.runSync(Scope.make())),
					Effect.provideService(Db, {
						db: database.db,
						sqlite: database.sqlite,
					} as unknown as Db['Service']),
					Effect.provideService(
						PermissionRequests,
						createTestPermissionRequests(database),
					),
					Effect.provideService(
						HarnessRegistry,
						createHarnessRegistry(harness),
					),
					Effect.provideService(Agents, {} as Agents['Service']),
					Effect.provideService(Worktrees, {} as Worktrees['Service']),
				),
			);
			const session = insertSession(database, {
				uuid: 'session-model',
				title: 'Model session',
				cwd: '/tmp',
			});
			const exit = await Effect.runPromiseExit(
				jobs.start({ session, prompt: 'run', model }),
			);
			expect(exit._tag).toBe('Failure');
			if (exit._tag === 'Failure')
				expect(String(exit.cause)).toContain('ModelResolutionError');
			database.sqlite.close();
		});
	}
});

describe('job event persistence', () => {
	test('does not persist the same replayed ACP update twice', async () => {
		const database = createDatabase();
		const event = {
			sessionUpdate: 'agent_message_chunk' as const,
			messageId: 'msg_replayed',
			content: { type: 'text' as const, text: 'same update' },
		};
		const metadataEvent = {
			...event,
			_meta: { source: 'different-update' },
		};
		const steerMetadataEvent = {
			...event,
			_meta: { 'oagent/steer': true },
		};
		const harness = {
			backend: 'opencode' as const,
			runTurn: (input: { onEvent?: (value: typeof event) => void }) =>
				Effect.sync(() => {
					input.onEvent?.(event);
					input.onEvent?.(event);
					input.onEvent?.(steerMetadataEvent as typeof event);
					input.onEvent?.(metadataEvent as typeof event);
					return {
						sessionId: 'ses_test',
						text: 'same update',
						stopReason: 'end_turn',
					};
				}),
		} as unknown as Harness;
		const dbService = {
			db: database.db,
			sqlite: database.sqlite,
		} as unknown as Db['Service'];
		const jobs = await Effect.runPromise(
			Jobs.make.pipe(
				Effect.provideService(Scope.Scope, Effect.runSync(Scope.make())),
				Effect.provideService(Db, dbService),
				Effect.provideService(
					PermissionRequests,
					createTestPermissionRequests(dbService),
				),
				Effect.provideService(HarnessRegistry, createHarnessRegistry(harness)),
				Effect.provideService(Settings, {
					getSetting: () => undefined,
				} as unknown as Settings['Service']),
				Effect.provideService(Agents, {} as Agents['Service']),
				Effect.provideService(Worktrees, {} as Worktrees['Service']),
			),
		);
		const session = insertSession(database, {
			uuid: 'session-events',
			title: 'Event session',
			cwd: '/tmp',
		});

		const started = await Effect.runPromise(
			jobs.start({
				session,
				prompt: 'run',
				model: 'opencode:test',
			}),
		);
		await Effect.runPromise(
			jobs.wait({ jobId: started.jobId, timeoutMs: 1_000 }),
		);

		const page = jobs.readEventsPage(started.jobId, 0, 100);
		expect(page.events).toHaveLength(2);
		expect(page.events[0]?.event).toMatchObject(event);
		expect(page.events[1]?.event).toMatchObject(metadataEvent);
		database.sqlite.close();
	});

	test('round-trips every SessionUpdate variant added after ACP 0.22 and the permission job events', async () => {
		const database = createDatabase();
		const text = { type: 'text' as const, text: 'hello' };
		const events = [
			{
				sessionUpdate: 'tool_call',
				toolCallId: 'tc1',
				name: 'bash',
				title: 'Run',
			},
			{ sessionUpdate: 'tool_call', toolCallId: 'tc2', title: 'No name' },
			{
				sessionUpdate: 'plan_update',
				plan: {
					type: 'items',
					planId: 'p1',
					entries: [{ content: 'a', priority: 'high', status: 'pending' }],
				},
			},
			{
				sessionUpdate: 'plan_update',
				plan: { type: 'file', planId: 'p2', uri: 'file:///plan.md' },
			},
			{
				sessionUpdate: 'plan_update',
				plan: { type: 'markdown', planId: 'p3', content: '# plan' },
			},
			{ sessionUpdate: 'plan_removed', planId: 'p1' },
			{
				sessionUpdate: 'compaction_update',
				compactionId: 'c1',
				status: 'completed',
				summary: [text],
			},
			{
				sessionUpdate: 'compaction_update',
				compactionId: 'c2',
				status: 'failed',
				error: 'boom',
			},
			{
				sessionUpdate: 'compaction_summary_chunk',
				compactionId: 'c1',
				content: text,
			},
			{
				sessionUpdate: 'notice',
				severity: 'warning',
				title: 'Heads up',
				description: 'details',
			},
			{
				sessionUpdate: 'subagent_update',
				sessionId: 'child',
				title: 'Child',
				description: 'does things',
				capabilities: { cancel: {} },
				state: {
					state: 'idle',
					stopReason: 'end_turn',
					usage: { totalTokens: 3, inputTokens: 1, outputTokens: 2 },
				},
			},
			{
				sessionUpdate: 'subagent_update',
				sessionId: 'child',
				state: { state: 'custom_state', detail: 'x' },
			},
			{
				sessionUpdate: 'session_message',
				messageId: 'm1',
				senderSessionId: 's1',
				recipientSessionId: 's2',
				content: [text],
			},
			{
				sessionUpdate: 'session_message_chunk',
				messageId: 'm1',
				senderSessionId: 's1',
				content: text,
			},
			{
				sessionUpdate: 'compaction_update',
				compactionId: 'c3',
				status: 'completed',
				summary: null,
				error: null,
			},
			{
				sessionUpdate: 'notice',
				severity: 'info',
				title: 'Cleared',
				description: null,
			},
			{
				sessionUpdate: 'subagent_update',
				sessionId: 'child',
				title: null,
				description: null,
				capabilities: null,
				state: null,
			},
			{
				sessionUpdate: 'session_message',
				messageId: 'm2',
				senderSessionId: null,
				recipientSessionId: null,
				content: null,
			},
			{
				sessionUpdate: 'session_message_chunk',
				messageId: 'm2',
				senderSessionId: null,
				recipientSessionId: null,
				content: text,
			},
			{
				sessionUpdate: 'permission_request',
				requestId: 'req-1',
				toolCall: { toolCallId: 'tc9', title: 'Run rm', kind: 'execute' },
				options: [
					{ optionId: 'allow', name: 'Allow', kind: 'allow_once' },
					{ optionId: 'deny', name: 'Deny', kind: 'reject_once' },
				],
			},
			{
				sessionUpdate: 'permission_resolved',
				requestId: 'req-1',
				outcome: 'rejected',
				optionId: 'deny',
			},
			{
				sessionUpdate: 'permission_resolved',
				requestId: 'req-2',
				outcome: 'cancelled',
			},
		] as const;
		const harness = {
			backend: 'opencode' as const,
			runTurn: (input: { onEvent?: (value: unknown) => void }) =>
				Effect.sync(() => {
					for (const event of events) input.onEvent?.(event);
					return { sessionId: 'ses_test', text: '', stopReason: 'end_turn' };
				}),
		} as unknown as Harness;
		const dbService = {
			db: database.db,
			sqlite: database.sqlite,
		} as unknown as Db['Service'];
		const jobs = await Effect.runPromise(
			Jobs.make.pipe(
				Effect.provideService(Scope.Scope, Effect.runSync(Scope.make())),
				Effect.provideService(Db, dbService),
				Effect.provideService(
					PermissionRequests,
					createTestPermissionRequests(dbService),
				),
				Effect.provideService(HarnessRegistry, createHarnessRegistry(harness)),
				Effect.provideService(Settings, {
					getSetting: () => undefined,
				} as unknown as Settings['Service']),
				Effect.provideService(Agents, {} as Agents['Service']),
				Effect.provideService(Worktrees, {} as Worktrees['Service']),
			),
		);
		const session = insertSession(database, {
			uuid: 'session-new-variants',
			title: 'New variants',
			cwd: '/tmp',
		});
		const started = await Effect.runPromise(
			jobs.start({ session, prompt: 'run', model: 'opencode:test' }),
		);
		await Effect.runPromise(
			jobs.wait({ jobId: started.jobId, timeoutMs: 1_000 }),
		);

		const page = jobs.readEventsPage(started.jobId, 0, 100);
		expect(page.events.map((entry) => entry.event)).toEqual(
			events.map((event) => expect.objectContaining(event)),
		);
		expect(page.events[1]?.event).not.toHaveProperty('name', expect.anything());

		const byIndex = (index: number) =>
			page.events[index]?.event as unknown as Record<string, unknown>;
		// omitted stays omitted (undefined), explicit null stays null
		expect(byIndex(7).summary).toBeUndefined();
		expect(byIndex(7).error).toBe('boom');
		expect(byIndex(14).summary).toBeNull();
		expect(byIndex(14).error).toBeNull();
		expect(byIndex(9).description).toBe('details');
		expect(byIndex(15).description).toBeNull();
		expect(byIndex(11).title).toBeUndefined();
		expect(byIndex(11).capabilities).toBeUndefined();
		expect(byIndex(16).title).toBeNull();
		expect(byIndex(16).state).toBeNull();
		expect(byIndex(16).capabilities).toBeNull();
		expect(byIndex(13).recipientSessionId).toBeUndefined();
		expect(byIndex(17).content).toBeNull();
		expect(byIndex(17).senderSessionId).toBeNull();
		expect(byIndex(18).recipientSessionId).toBeNull();
		expect(byIndex(21)).not.toHaveProperty('optionId');
		database.sqlite.close();
	});
});

test('starts in a worktree and resumes the session in the same path', async () => {
	const database = createDatabase();
	const cwdValues: string[] = [];
	const branches: string[] = [];
	const bases: Array<string | undefined> = [];
	const harness = {
		backend: 'opencode' as const,
		runTurn: (input: { cwd: string }) =>
			Effect.sync(() => {
				cwdValues.push(input.cwd);
				return {
					sessionId: 'ses_worktree',
					text: 'done',
					stopReason: 'end_turn',
				};
			}),
	} as unknown as Harness;
	const jobs = await Effect.runPromise(
		Jobs.make.pipe(
			Effect.provideService(Scope.Scope, Effect.runSync(Scope.make())),
			Effect.provideService(Db, {
				db: database.db,
				sqlite: database.sqlite,
			} as unknown as Db['Service']),
			Effect.provideService(
				PermissionRequests,
				createTestPermissionRequests(database),
			),
			Effect.provideService(HarnessRegistry, createHarnessRegistry(harness)),
			Effect.provideService(Settings, {
				getSetting: () => undefined,
			} as unknown as Settings['Service']),
			Effect.provideService(Agents, {} as Agents['Service']),
			Effect.provideService(Worktrees, {
				ensureEnabled: () => Effect.void,
				create: (_cwd: string, branch: string, base?: string) => {
					branches.push(branch);
					bases.push(base);
					return Effect.succeed('/repo-worktree/apps/web');
				},
			} as Worktrees['Service']),
		),
	);
	const session = insertSession(database, {
		uuid: 'session-worktree',
		title: 'Worktree session',
		cwd: '/repo/apps/web',
	});
	const first = await Effect.runPromise(
		jobs.start({
			session,
			prompt: 'first',
			model: 'opencode:test',
			worktree: { branch: 'feature/x', base: 'develop' },
		}),
	);
	await Effect.runPromise(jobs.wait({ jobId: first.jobId, timeoutMs: 1_000 }));
	const resumedSession = database.db
		.select()
		.from(schema.sessions)
		.where(eq(schema.sessions.uuid, 'session-worktree'))
		.get();
	if (resumedSession === undefined) throw new Error('Expected resumed session');
	const second = await Effect.runPromise(
		jobs.start({
			session: resumedSession,
			prompt: 'continue',
			model: 'opencode:test',
			worktree: {},
		}),
	);
	await Effect.runPromise(jobs.wait({ jobId: second.jobId, timeoutMs: 1_000 }));
	expect(branches).toEqual(['feature/x']);
	expect(bases).toEqual(['develop']);
	expect(cwdValues).toEqual([
		'/repo-worktree/apps/web',
		'/repo-worktree/apps/web',
	]);
	expect(second.worktreePath).toBe(first.worktreePath);
	expect(second.worktreeBranch).toBe('feature/x');
	expect(jobs.getJobMetadata(second.jobId)).toMatchObject({
		cwd: '/repo-worktree/apps/web',
		worktreePath: '/repo-worktree/apps/web',
		worktreeBranch: 'feature/x',
	});
	database.sqlite.close();
});

test('cancel during worktree creation never starts the reserved turn', async () => {
	const database = createDatabase();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<string>();
	let runs = 0;
	const harness = {
		backend: 'opencode' as const,
		runTurn: () =>
			Effect.sync(() => {
				runs += 1;
				return {
					sessionId: 'ses_cancelled',
					text: 'done',
					stopReason: 'end_turn',
				};
			}),
	} as unknown as Harness;
	const jobs = await Effect.runPromise(
		Jobs.make.pipe(
			Effect.provideService(Scope.Scope, Effect.runSync(Scope.make())),
			Effect.provideService(Db, {
				db: database.db,
				sqlite: database.sqlite,
			} as unknown as Db['Service']),
			Effect.provideService(
				PermissionRequests,
				createTestPermissionRequests(database),
			),
			Effect.provideService(HarnessRegistry, createHarnessRegistry(harness)),
			Effect.provideService(Settings, {
				getSetting: () => undefined,
			} as unknown as Settings['Service']),
			Effect.provideService(Agents, {} as Agents['Service']),
			Effect.provideService(Worktrees, {
				create: () =>
					Effect.promise(() => {
						entered.resolve();
						return release.promise;
					}),
			} as unknown as Worktrees['Service']),
		),
	);
	const session = insertSession(database, {
		uuid: 'session-cancel-window',
		title: 'Cancel window',
		cwd: '/repo',
	});
	const starting = Effect.runPromise(
		jobs.start({
			session,
			prompt: 'first',
			model: 'opencode:test',
			worktree: {},
		}),
	);
	await entered.promise;
	const reserved = database.db.select().from(schema.jobs).get();
	if (reserved === undefined) throw new Error('Expected reserved job');
	await Effect.runPromise(jobs.cancel({ jobId: reserved.uuid }));
	release.resolve('/repo-worktree');
	await starting;
	expect(runs).toBe(0);
	expect(database.db.select().from(schema.jobs).get()?.status).toBe(
		'cancelled',
	);
	database.sqlite.close();
});

test('interrupted worktree creation releases the running reservation', async () => {
	const database = createDatabase();
	const entered = Promise.withResolvers<void>();
	const harness = { backend: 'opencode' as const } as unknown as Harness;
	const jobs = await Effect.runPromise(
		Jobs.make.pipe(
			Effect.provideService(Scope.Scope, Effect.runSync(Scope.make())),
			Effect.provideService(Db, {
				db: database.db,
				sqlite: database.sqlite,
			} as unknown as Db['Service']),
			Effect.provideService(
				PermissionRequests,
				createTestPermissionRequests(database),
			),
			Effect.provideService(HarnessRegistry, createHarnessRegistry(harness)),
			Effect.provideService(Settings, {
				getSetting: () => undefined,
			} as unknown as Settings['Service']),
			Effect.provideService(Agents, {} as Agents['Service']),
			Effect.provideService(Worktrees, {
				create: () =>
					Effect.sync(() => entered.resolve()).pipe(
						Effect.andThen(Effect.never),
					),
			} as unknown as Worktrees['Service']),
		),
	);
	const session = insertSession(database, {
		uuid: 'session-interrupted',
		title: 'Interrupted session',
		cwd: '/repo',
	});
	const starting = Effect.runFork(
		jobs.start({
			session,
			prompt: 'first',
			model: 'opencode:test',
			worktree: {},
		}),
	);
	await entered.promise;
	await Effect.runPromise(Fiber.interrupt(starting));
	expect(database.db.select().from(schema.jobs).get()?.status).toBe('error');
	database.sqlite.close();
});

test('keeps the session busy until its completion checkpoint is saved', async () => {
	const database = createDatabase();
	const capturing = Promise.withResolvers<void>();
	const release = Promise.withResolvers<string>();
	const harness = {
		backend: 'opencode' as const,
		runTurn: (input: { onSessionId?: (sessionId: string) => void }) =>
			Effect.sync(() => {
				input.onSessionId?.('ses_checkpoint');
				return {
					sessionId: 'ses_checkpoint',
					text: 'done',
					stopReason: 'end_turn',
				};
			}),
		getLatestMessageId: () =>
			Effect.promise(() => {
				capturing.resolve();
				return release.promise;
			}),
	} as unknown as Harness;
	const jobs = await Effect.runPromise(
		Jobs.make.pipe(
			Effect.provideService(Scope.Scope, Effect.runSync(Scope.make())),
			Effect.provideService(Db, {
				db: database.db,
				sqlite: database.sqlite,
			} as unknown as Db['Service']),
			Effect.provideService(
				PermissionRequests,
				createTestPermissionRequests(database),
			),
			Effect.provideService(HarnessRegistry, createHarnessRegistry(harness)),
			Effect.provideService(Settings, {
				getSetting: () => undefined,
			} as unknown as Settings['Service']),
			Effect.provideService(Agents, {} as Agents['Service']),
			Effect.provideService(Worktrees, {} as Worktrees['Service']),
		),
	);
	const session = insertSession(database, {
		uuid: 'session-checkpoint',
		title: 'Checkpoint session',
		cwd: '/repo',
	});
	const started = await Effect.runPromise(
		jobs.start({ session, prompt: 'first', model: 'opencode:test' }),
	);
	await capturing.promise;
	expect(database.db.select().from(schema.jobs).get()?.status).toBe('running');
	await expect(
		Effect.runPromise(
			jobs.start({ session, prompt: 'second', model: 'opencode:test' }),
		),
	).rejects.toMatchObject({ code: 'SESSION_TURN_IN_PROGRESS' });
	release.resolve('msg_last');
	await Effect.runPromise(jobs.wait({ jobId: started.jobId, timeoutMs: 1000 }));
	expect(database.db.select().from(schema.jobs).get()).toMatchObject({
		status: 'done',
		harness_last_message_id: 'msg_last',
	});
	expect(jobs.getRootJobMetadata(started.jobId)).toMatchObject({
		title: 'Checkpoint session',
		sessionId: session.uuid,
		harnessSessionId: 'ses_checkpoint',
	});
	database.sqlite.close();
});

describe('custom harness model prefixes', () => {
	const customHarness = {
		backend: 'my-agent',
		supportsModelSwitch: false,
		runTurn: (input: { model?: string }) =>
			Effect.succeed({
				sessionId: 'ses_custom',
				text: `ran:${input.model}`,
				stopReason: 'end_turn',
			}),
	} as unknown as Harness;

	const resolve = (harnessId: string) =>
		harnessId === 'my-agent'
			? Effect.succeed(customHarness)
			: Effect.fail(new UnknownHarness({ harnessId }));
	const makeJobs = (database: ReturnType<typeof createDatabase>) =>
		Jobs.make.pipe(
			Effect.provideService(Scope.Scope, Effect.runSync(Scope.make())),
			Effect.provideService(Db, database),
			Effect.provideService(
				PermissionRequests,
				createTestPermissionRequests(database),
			),
			Effect.provideService(HarnessRegistry, {
				builtin: () => customHarness,
				resolve,
				resolveForSession: (session: { backend: string }) =>
					resolve(session.backend),
				supportsNativeAgents: () => false,
				list: () => Effect.succeed([customHarness]),
				listAgentTargets: () => Effect.succeed([]),
			} as unknown as HarnessRegistry['Service']),
			Effect.provideService(Agents, {} as Agents['Service']),
			Effect.provideService(Worktrees, {} as Worktrees['Service']),
		);

	test('resolves a saved custom id used as the model prefix', async () => {
		const jobs = await Effect.runPromise(makeJobs(createDatabase()));
		expect(await Effect.runPromise(jobs.resolveBackend('my-agent:m1'))).toBe(
			'my-agent',
		);
	});

	test('rejects a prefix that is neither builtin nor a saved harness', async () => {
		const jobs = await Effect.runPromise(makeJobs(createDatabase()));
		const error = await Effect.runPromise(
			jobs.resolveBackend('ghost:m1').pipe(Effect.flip),
		);
		expect(error).toMatchObject({
			_tag: 'ModelResolutionError',
			code: 'UNKNOWN_BACKEND',
		});
	});

	test('rejects an effort suffix on a custom harness', async () => {
		const jobs = await Effect.runPromise(makeJobs(createDatabase()));
		const error = await Effect.runPromise(
			jobs.resolveBackend('my-agent:m1#high').pipe(Effect.flip),
		);
		expect(error).toMatchObject({
			_tag: 'ModelResolutionError',
			code: 'INVALID_FORMAT',
		});
	});

	test('runs a turn on a session stored under the custom id', async () => {
		const database = createDatabase();
		const session = insertSession(database, {
			uuid: 'custom-session',
			title: 'Custom',
			cwd: '/tmp',
			backend: 'my-agent',
		});
		const jobs = await Effect.runPromise(makeJobs(database));
		const started = await Effect.runPromise(
			jobs.start({ session, prompt: 'hi', model: 'my-agent:m1' }),
		);
		const done = await Effect.runPromise(jobs.wait({ jobId: started.jobId }));
		expect(done).toMatchObject({ status: 'done', text: 'ran:m1' });
	});
});

describe('permission requests at startup', () => {
	const insertRequestEvent = (
		database: ReturnType<typeof createDatabase>,
		jobId: number,
		requestId: string,
	) => {
		const event = database.db
			.insert(schema.events)
			.values({ job_id: jobId, type: 'permission_request' })
			.returning()
			.get();
		database.db
			.insert(schema.permissionRequestEvents)
			.values({
				event_id: event.id,
				request_id: requestId,
				tool_call: { toolCallId: 'tool-1', title: 'Run ls' },
				options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
			})
			.run();
	};

	test('a request left unresolved by a crash is cancelled before the job resumes', async () => {
		const database = createDatabase();
		const session = insertSession(database, {
			uuid: 'crash-session',
			title: 'Crash',
			cwd: '/tmp',
		});
		database.db
			.update(schema.sessions)
			.set({ harness_session_id: 'ses_crash', permission_mode: 'ask' })
			.where(eq(schema.sessions.id, session.id))
			.run();
		const job = database.db
			.insert(schema.jobs)
			.values({
				uuid: 'crash-job',
				status: 'running',
				runner_pid: null,
				prompt: 'original',
				model: 'test',
				session_id: session.id,
			})
			.returning()
			.get();
		insertRequestEvent(database, job.id, 'req-open');
		insertRequestEvent(database, job.id, 'req-answered');
		const answered = database.db
			.insert(schema.events)
			.values({ job_id: job.id, type: 'permission_resolved' })
			.returning()
			.get();
		database.db
			.insert(schema.permissionResolvedEvents)
			.values({
				event_id: answered.id,
				request_id: 'req-answered',
				outcome: 'selected',
				option_id: 'allow',
			})
			.run();

		const permissionRequests = createTestPermissionRequests(database);
		const harness = {
			backend: 'opencode',
			runTurn: () => Effect.never,
		} as unknown as Harness;
		await Effect.runPromise(
			Effect.scoped(
				Jobs.make.pipe(
					Effect.provideService(PermissionRequests, permissionRequests),
					Effect.provideService(Db, database),
					Effect.provideService(
						HarnessRegistry,
						createHarnessRegistry(harness),
					),
					Effect.provideService(Agents, {} as Agents['Service']),
					Effect.provideService(Worktrees, {} as Worktrees['Service']),
				),
			),
		);

		const resolved = database.db
			.select()
			.from(schema.permissionResolvedEvents)
			.all()
			.filter((row) => row.request_id === 'req-open');
		expect(resolved).toHaveLength(1);
		expect(resolved[0]).toMatchObject({
			outcome: 'cancelled',
			option_id: null,
		});
		expect(permissionRequests.pending('crash-job')).toEqual([]);
		database.sqlite.close();
	});

	test('a request on a job recovery gives up on is cancelled before the job errors', async () => {
		const database = createDatabase();
		const session = insertSession(database, {
			uuid: 'given-up-session',
			title: 'Given up',
			cwd: '/tmp',
		});
		database.db
			.update(schema.sessions)
			.set({ harness_session_id: 'ses_given_up', permission_mode: 'ask' })
			.where(eq(schema.sessions.id, session.id))
			.run();
		const job = database.db
			.insert(schema.jobs)
			.values({
				uuid: 'given-up-job',
				status: 'running',
				runner_pid: null,
				resume_count: 3,
				prompt: 'original',
				model: 'test',
				session_id: session.id,
			})
			.returning()
			.get();
		insertRequestEvent(database, job.id, 'req-open');

		const permissionRequests = createTestPermissionRequests(database);
		await Effect.runPromise(
			Effect.scoped(
				Jobs.make.pipe(
					Effect.provideService(PermissionRequests, permissionRequests),
					Effect.provideService(Db, database),
					Effect.provideService(
						HarnessRegistry,
						createHarnessRegistry({
							backend: 'opencode',
							runTurn: () => Effect.never,
						} as unknown as Harness),
					),
					Effect.provideService(Agents, {} as Agents['Service']),
					Effect.provideService(Worktrees, {} as Worktrees['Service']),
				),
			),
		);

		expect(
			database.db
				.select()
				.from(schema.jobs)
				.where(eq(schema.jobs.id, job.id))
				.get()?.status,
		).toBe('error');
		expect(
			database.db
				.select()
				.from(schema.permissionResolvedEvents)
				.all()
				.filter((row) => row.request_id === 'req-open'),
		).toHaveLength(1);
		expect(permissionRequests.pending('given-up-job')).toEqual([]);
		database.sqlite.close();
	});
});

describe('external jobs', () => {
	const setup = () => {
		const database = createDatabase();
		const session = insertSession(database, {
			uuid: 'external-session',
			title: 'External',
			cwd: '/tmp',
		});
		const make = (
			runTurn: Harness['runTurn'] = () => Effect.never,
			timings?: typeof RecoveryTimings.Service,
		) =>
			Jobs.make.pipe(
				Effect.provideService(Db, database),
				Effect.provideService(
					PermissionRequests,
					createTestPermissionRequests(database),
				),
				Effect.provideService(
					RecoveryTimings,
					timings ?? {
						heartbeatInterval: 10_000,
						staleAfter: 45_000,
						reconcileInterval: 15_000,
					},
				),
				Effect.provideService(
					HarnessRegistry,
					createHarnessRegistry({
						backend: 'opencode',
						runTurn,
					} as unknown as Harness),
				),
				Effect.provideService(Agents, {} as Agents['Service']),
				Effect.provideService(Worktrees, {} as Worktrees['Service']),
			);
		const row = (jobId: string) =>
			database.db
				.select()
				.from(schema.jobs)
				.where(eq(schema.jobs.uuid, jobId))
				.get();
		return { database, session, make, row };
	};
	const chunk = (text: string) => ({
		sessionUpdate: 'agent_message_chunk' as const,
		messageId: `msg_${text}`,
		content: { type: 'text' as const, text },
	});

	test('records a turn from open to finish and serves its waiters', async () => {
		const environment = setup();
		const changes: string[] = [];
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const jobs = yield* environment.make();
					jobs.subscribeJobs((change) =>
						changes.push(`${change.type}:${change.status ?? ''}`),
					);
					const handle = yield* jobs.openExternal({
						session: environment.session,
						prompt: 'typed ',
						origin: 'remote',
					});
					const seen: string[] = [];
					jobs.subscribe(handle.jobId, (payload) => seen.push(payload.type));
					const waiting = yield* Effect.forkChild(
						jobs.wait({ jobId: handle.jobId }),
					);
					handle.appendPrompt('on claude.ai');
					handle.publish(chunk('answer'));
					handle.finish({ text: 'answer', stopReason: 'end_turn' });
					expect(handle.isOpen()).toBe(false);
					expect(yield* Fiber.join(waiting)).toEqual({
						status: 'done',
						sessionId: 'external-session',
						text: 'answer',
						stopReason: 'end_turn',
					});
					expect(seen).toEqual(['event', 'terminal']);

					const row = environment.row(handle.jobId);
					expect(row).toMatchObject({
						origin: 'remote',
						status: 'done',
						prompt: 'typed on claude.ai',
					});
					expect(jobs.readAllEvents(handle.jobId)).toEqual([chunk('answer')]);
					expect(jobs.getJobMetadata(handle.jobId)?.origin).toBe('remote');
				}),
			),
		);
		expect(changes).toEqual(['created:', 'updated:', 'status:done']);
		environment.database.sqlite.close();
	});

	test('copies the session model from its latest job', async () => {
		const environment = setup();
		environment.database.db
			.insert(schema.jobs)
			.values({
				uuid: 'earlier',
				status: 'done',
				prompt: 'first',
				model: 'test-model',
				reasoning_effort: 'high',
				agent_type: 'reviewer',
				session_id: environment.session.id,
				text: 'ok',
			})
			.run();
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const jobs = yield* environment.make();
					const handle = yield* jobs.openExternal({
						session: environment.session,
						prompt: 'typed',
						origin: 'remote',
					});
					expect(environment.row(handle.jobId)).toMatchObject({
						model: 'test-model',
						reasoning_effort: 'high',
						agent_type: 'reviewer',
					});
				}),
			),
		);
		environment.database.sqlite.close();
	});

	test('fails a job with the given message', async () => {
		const environment = setup();
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const jobs = yield* environment.make();
					const handle = yield* jobs.openExternal({
						session: environment.session,
						prompt: 'typed',
						origin: 'remote',
					});
					handle.fail('connection closed');
					expect(yield* jobs.wait({ jobId: handle.jobId })).toEqual({
						status: 'error',
						message: 'connection closed',
						sessionId: 'external-session',
					});
					handle.finish({ text: 'late', stopReason: undefined });
					expect(environment.row(handle.jobId)?.status).toBe('error');
				}),
			),
		);
		environment.database.sqlite.close();
	});

	test('cancel marks the job cancelled and drops later updates', async () => {
		const environment = setup();
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const jobs = yield* environment.make();
					const handle = yield* jobs.openExternal({
						session: environment.session,
						prompt: 'typed',
						origin: 'remote',
					});
					const seen: string[] = [];
					jobs.subscribe(handle.jobId, (payload) => seen.push(payload.type));
					yield* jobs.cancel({ jobId: handle.jobId });
					expect(handle.isOpen()).toBe(false);
					handle.publish(chunk('late'));
					handle.finish({ text: 'late', stopReason: 'end_turn' });
					expect(environment.row(handle.jobId)?.status).toBe('cancelled');
					expect(jobs.readAllEvents(handle.jobId)).toEqual([]);
					expect(seen).toEqual(['terminal']);
					// The session is free again for the next turn.
					const next = yield* jobs.openExternal({
						session: environment.session,
						prompt: 'again',
						origin: 'remote',
					});
					expect(next.isOpen()).toBe(true);
				}),
			),
		);
		environment.database.sqlite.close();
	});

	test('conflicts with a running turn in either direction', async () => {
		const environment = setup();
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const jobs = yield* environment.make();
					const started = yield* jobs.start({
						session: environment.session,
						prompt: 'busy',
						model: 'opencode:test',
					});
					const conflict = yield* jobs
						.openExternal({
							session: environment.session,
							prompt: 'typed',
							origin: 'remote',
						})
						.pipe(Effect.flip);
					expect(conflict.code).toBe('SESSION_TURN_IN_PROGRESS');
					yield* jobs.cancel({ jobId: started.jobId });

					const handle = yield* jobs.openExternal({
						session: environment.session,
						prompt: 'typed',
						origin: 'remote',
					});
					const blocked = yield* jobs
						.start({
							session: environment.session,
							prompt: 'busy again',
							model: 'opencode:test',
						})
						.pipe(Effect.flip);
					expect(blocked).toMatchObject({
						_tag: 'JobStartError',
						code: 'SESSION_TURN_IN_PROGRESS',
					});
					const steer = yield* jobs
						.steer(handle.jobId, 'hello')
						.pipe(Effect.flip);
					expect(steer).toMatchObject({
						_tag: 'JobSteerError',
						code: 'NOT_RUNNING',
					});
				}),
			),
		);
		environment.database.sqlite.close();
	});

	test('an open job stays owned: its heartbeat is refreshed and recovery leaves it', async () => {
		const environment = setup();
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const jobs = yield* environment.make(() => Effect.never, {
						heartbeatInterval: 20,
						staleAfter: 60,
						reconcileInterval: 20,
					});
					const handle = yield* jobs.openExternal({
						session: environment.session,
						prompt: 'typed',
						origin: 'remote',
					});
					yield* Effect.sleep(300);
					expect(environment.row(handle.jobId)?.status).toBe('running');
					handle.finish({ text: 'done', stopReason: 'end_turn' });
				}),
			),
		);
		environment.database.sqlite.close();
	});

	test('startup ends a remote turn left running by a previous engine', async () => {
		const environment = setup();
		environment.database.db
			.insert(schema.jobs)
			.values({
				uuid: 'orphaned-remote',
				origin: 'remote',
				status: 'running',
				prompt: 'typed',
				model: 'test',
				session_id: environment.session.id,
				runner_pid: 999_999_999,
				heartbeat_at: new Date(Date.now() - 3_600_000),
			})
			.run();
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const jobs = yield* environment.make();
					expect(yield* jobs.wait({ jobId: 'orphaned-remote' })).toEqual({
						status: 'error',
						message: 'engine restarted during a Remote Control turn',
						sessionId: 'external-session',
					});
				}),
			),
		);
		expect(environment.row('orphaned-remote')?.resume_count).toBe(0);
		environment.database.sqlite.close();
	});

	test('scope shutdown leaves an open turn running and interrupted', async () => {
		const environment = setup();
		const events: string[] = [];
		const handle = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const jobs = yield* environment.make();
					const opened = yield* jobs.openExternal({
						session: environment.session,
						prompt: 'typed',
						origin: 'remote',
					});
					jobs.subscribe(opened.jobId, (payload) => events.push(payload.type));
					return opened;
				}),
			),
		);
		const row = environment.row(handle.jobId);
		expect(row?.status).toBe('running');
		expect(row?.interrupted_at).toBeInstanceOf(Date);
		expect(events).toEqual(['shutdown']);
		expect(handle.isOpen()).toBe(false);
		environment.database.sqlite.close();
	});

	test('announces an appended prompt as a job change', async () => {
		const environment = setup();
		const changes: string[] = [];
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const jobs = yield* environment.make();
					const handle = yield* jobs.openExternal({
						session: environment.session,
						prompt: 'typed ',
						origin: 'remote',
					});
					jobs.subscribeJobs((change) => changes.push(change.type));
					handle.appendPrompt('more');
				}),
			),
		);
		expect(changes).toEqual(['updated']);
		environment.database.sqlite.close();
	});

	test('closes the handle even when recording the end fails', async () => {
		const environment = setup();
		const outcome = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const jobs = yield* environment.make();
					const handle = yield* jobs.openExternal({
						session: environment.session,
						prompt: 'typed',
						origin: 'remote',
					});
					environment.database.sqlite.close();
					let thrown = false;
					try {
						handle.finish({ text: 'done', stopReason: 'end_turn' });
					} catch {
						thrown = true;
					}
					return { thrown, open: handle.isOpen() };
				}),
			),
		);
		expect(outcome).toEqual({ thrown: true, open: false });
	});
});
