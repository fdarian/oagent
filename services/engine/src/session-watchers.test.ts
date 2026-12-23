import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { eq } from 'drizzle-orm';
import { Duration, Effect, Layer } from 'effect';
import { Agents } from './agents.ts';
import { Claude } from './claude.ts';
import { Db } from './db/client.ts';
import * as schema from './db/schema.ts';
import {
	type Harness,
	HarnessWatchError,
	type HarnessWatchSession,
} from './harness.ts';
import { HarnessRegistry } from './harness-registry.ts';
import { createIdleTracker, IdleExit } from './idle.ts';
import { Jobs } from './jobs.ts';
import { PermissionRequests } from './permission-requests.ts';
import {
	REMOTE_TURN_INACTIVITY_TIMEOUT,
	SessionWatchers,
	SessionWatcherTimings,
} from './session-watchers.ts';
import { Settings } from './settings.ts';
import {
	createTestDatabase,
	createTestPermissionRequests,
} from './test-database.ts';
import { Worktrees } from './worktree.ts';

const agentScript = fileURLToPath(
	new URL('./test-acp-agent.ts', import.meta.url),
);

const previousEnv = {
	OAGENT_CLAUDE_BIN: process.env.OAGENT_CLAUDE_BIN,
	TEST_ACP_FORK: process.env.TEST_ACP_FORK,
};

beforeAll(() => {
	const directory = mkdtempSync(join(tmpdir(), 'session-watchers-'));
	const binary = join(directory, 'claude-agent-acp');
	writeFileSync(
		binary,
		`#!/bin/sh\nexec "${process.execPath}" "${agentScript}" "$@"\n`,
	);
	chmodSync(binary, 0o755);
	process.env.OAGENT_CLAUDE_BIN = binary;
	process.env.TEST_ACP_FORK = '1';
});

afterAll(() => {
	for (const [key, value] of Object.entries(previousEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

const settings = {
	getHarnessEnv: () => ({}),
} as unknown as Settings['Service'];

const setup = (backend: string, harnessMetadata: unknown) => {
	const database = createTestDatabase();
	const session = database.db
		.insert(schema.sessions)
		.values({
			uuid: 'watched-session',
			title: 'Watched',
			backend,
			cwd: process.cwd(),
			origin_cwd: process.cwd(),
			harness_metadata: harnessMetadata,
		})
		.returning()
		.get();
	const jobRows = () =>
		database.db
			.select()
			.from(schema.jobs)
			.where(eq(schema.jobs.session_id, session.id))
			.orderBy(schema.jobs.id)
			.all();
	const reloadSession = () => {
		const reloaded = database.db
			.select()
			.from(schema.sessions)
			.where(eq(schema.sessions.id, session.id))
			.get();
		if (reloaded === undefined) throw new Error('Session disappeared');
		return reloaded;
	};
	return { database, session, jobRows, reloadSession };
};

/** Builds `Jobs` and `SessionWatchers` over `harness` and starts the watchers. */
const startEngine = (input: {
	database: ReturnType<typeof createTestDatabase>;
	harness: Harness;
	ttl?: Duration.Duration;
	remoteTurnInactivity?: Duration.Duration;
	tracker?: ReturnType<typeof createIdleTracker>;
}) =>
	Effect.gen(function* () {
		const registry: HarnessRegistry['Service'] = {
			builtin: () => input.harness,
			resolve: () => Effect.succeed(input.harness),
			resolveForSession: () => Effect.succeed(input.harness),
			supportsModelSwitch: () => input.harness.supportsModelSwitch,
			supportsNativeAgents: () => input.harness.supportsNativeAgents === true,
			list: () => Effect.succeed([input.harness]),
			listAgentTargets: () => Effect.succeed([]),
		};
		const jobs = yield* Jobs.make.pipe(
			Effect.provideService(Db, input.database),
			Effect.provideService(
				PermissionRequests,
				createTestPermissionRequests(input.database),
			),
			Effect.provideService(HarnessRegistry, registry),
			Effect.provideService(Agents, {} as Agents['Service']),
			Effect.provideService(Worktrees, {} as Worktrees['Service']),
		);
		const watchers = yield* SessionWatchers.make.pipe(
			Effect.provideService(Jobs, jobs),
			Effect.provideService(Db, input.database),
			Effect.provideService(HarnessRegistry, registry),
			Effect.provideService(SessionWatcherTimings, {
				ttl: input.ttl ?? Duration.minutes(60),
				remoteTurnInactivity:
					input.remoteTurnInactivity ?? REMOTE_TURN_INACTIVITY_TIMEOUT,
			}),
		);
		yield* watchers.start.pipe(
			Effect.provideService(IdleExit, IdleExit.fromTracker(input.tracker)),
		);
		return jobs;
	});

const pollUntil = (condition: () => boolean, timeoutMs = 5_000) =>
	Effect.gen(function* () {
		const deadline = Date.now() + timeoutMs;
		while (!condition()) {
			if (Date.now() > deadline) throw new Error('Condition not met in time');
			yield* Effect.sleep(20);
		}
	});

const finished = (job: { status: string }) => job.status !== 'running';

describe('against the Claude harness', () => {
	test('records a turn typed on claude.ai after an oagent turn', async () => {
		const environment = setup('claude', { remoteControl: true });
		const result = await Effect.runPromise(
			Effect.gen(function* () {
				const claude = yield* Claude;
				const jobs = yield* startEngine({
					database: environment.database,
					harness: claude,
				});
				const first = yield* jobs.start({
					session: environment.session,
					prompt: 'hello',
					model: 'claude:test',
				});
				yield* jobs.wait({ jobId: first.jobId });
				// Gives the watcher time to attach before the agent speaks unprompted.
				yield* Effect.sleep(300);
				const second = yield* jobs.start({
					session: environment.reloadSession(),
					prompt: 'unsolicited-turn',
					model: 'claude:test',
				});
				yield* jobs.wait({ jobId: second.jobId });
				yield* pollUntil(
					() =>
						environment.jobRows().length === 3 &&
						environment.jobRows().every((job) => finished(job)),
				);
				const remote = environment.jobRows()[2];
				if (remote === undefined) throw new Error('Expected a remote job');
				return {
					remote,
					events: jobs.readAllEvents(remote.uuid).map((e) => e.sessionUpdate),
					summary: jobs.getJobMetadata(remote.uuid),
				};
			}).pipe(
				Effect.scoped,
				Effect.provide(
					Claude.layerWithoutSettings.pipe(
						Layer.provide(Layer.succeed(Settings, settings)),
					),
				),
			),
		);

		expect(result.remote).toMatchObject({
			origin: 'remote',
			status: 'done',
			prompt: 'typed on claude.ai',
			text: 'answered remotely',
			stop_reason: 'end_turn',
			model: 'test',
		});
		expect(result.events).toEqual(['agent_message_chunk', 'usage_update']);
		expect(result.summary?.origin).toBe('remote');
		expect(
			environment.jobRows().map((job) => [job.origin, job.status]),
		).toEqual([
			['oagent', 'done'],
			['oagent', 'done'],
			['remote', 'done'],
		]);
		environment.database.sqlite.close();
	});

	test('does not watch a session without Remote Control', async () => {
		const environment = setup('claude', { remoteControl: false });
		const held = await Effect.runPromise(
			Effect.gen(function* () {
				const claude = yield* Claude;
				const tracker = createIdleTracker();
				const jobs = yield* startEngine({
					database: environment.database,
					harness: claude,
					tracker,
				});
				const first = yield* jobs.start({
					session: environment.session,
					prompt: 'unsolicited-turn',
					model: 'claude:test',
				});
				yield* jobs.wait({ jobId: first.jobId });
				yield* Effect.sleep(400);
				return !tracker.shouldExit(0, false);
			}).pipe(
				Effect.scoped,
				Effect.provide(
					Claude.layerWithoutSettings.pipe(
						Layer.provide(Layer.succeed(Settings, settings)),
					),
				),
			),
		);

		expect(held).toBe(false);
		expect(environment.jobRows()).toHaveLength(1);
		environment.database.sqlite.close();
	});
});

describe('watcher lifetime', () => {
	const stubHarness = (watchSession: HarnessWatchSession) =>
		({
			backend: 'claude',
			supportsModelSwitch: false,
			runTurn: () =>
				Effect.succeed({
					sessionId: 'ses_watched',
					text: 'hello',
					stopReason: 'end_turn',
				}),
			watchSession,
		}) as unknown as Harness;
	const chunk: SessionUpdate = {
		sessionUpdate: 'agent_message_chunk',
		messageId: 'm1',
		content: { type: 'text', text: 'partial' },
	};
	const runOagentTurn = (
		jobs: Jobs['Service'],
		session: typeof schema.sessions.$inferSelect,
	) =>
		Effect.gen(function* () {
			const started = yield* jobs.start({
				session,
				prompt: 'hello',
				model: 'claude:test',
			});
			yield* jobs.wait({ jobId: started.jobId });
		});

	test('holds idle exit while watching and releases it after the TTL', async () => {
		const environment = setup('claude', null);
		const tracker = createIdleTracker();
		const observed = await Effect.runPromise(
			Effect.gen(function* () {
				const jobs = yield* startEngine({
					database: environment.database,
					harness: stubHarness(() => Effect.never),
					ttl: Duration.millis(300),
					tracker,
				});
				yield* runOagentTurn(jobs, environment.reloadSession());
				yield* Effect.sleep(100);
				const whileWatching = tracker.shouldExit(0, false);
				yield* pollUntil(() => tracker.shouldExit(0, false));
				return whileWatching;
			}).pipe(Effect.scoped),
		);

		expect(observed).toBe(false);
		environment.database.sqlite.close();
	});

	test('does not expire while a remote turn is open, and fails it when the connection closes', async () => {
		const environment = setup('claude', null);
		const tracker = createIdleTracker();
		await Effect.runPromise(
			Effect.gen(function* () {
				const jobs = yield* startEngine({
					database: environment.database,
					harness: stubHarness((input) =>
						Effect.gen(function* () {
							const sink = input.onTurn({ prompt: 'typed' });
							sink.event(chunk);
							input.onHarnessMetadata({
								remoteControl: true,
								remoteControlUrl: 'https://claude.ai/code/session_1',
							});
							yield* Effect.sleep(700);
						}),
					),
					ttl: Duration.millis(100),
					tracker,
				});
				yield* runOagentTurn(jobs, environment.reloadSession());
				yield* pollUntil(() => environment.jobRows().length === 2);
				yield* Effect.sleep(400);
				const open = environment.jobRows()[1];
				expect(open).toMatchObject({ origin: 'remote', status: 'running' });
				expect(tracker.shouldExit(0, false)).toBe(false);

				yield* pollUntil(() => environment.jobRows()[1]?.status === 'error');
			}).pipe(Effect.scoped),
		);

		expect(environment.jobRows()[1]).toMatchObject({
			status: 'error',
			error_message:
				'Claude connection closed before the Remote Control turn finished',
		});
		const session = environment.database.db
			.select()
			.from(schema.sessions)
			.get();
		expect(session?.harness_metadata).toEqual({
			remoteControl: true,
			remoteControlUrl: 'https://claude.ai/code/session_1',
		});
		environment.database.sqlite.close();
	});

	test('survives a watch failure and starts again after the next oagent turn', async () => {
		const environment = setup('claude', null);
		let attempts = 0;
		await Effect.runPromise(
			Effect.gen(function* () {
				const jobs = yield* startEngine({
					database: environment.database,
					harness: stubHarness(() => {
						attempts += 1;
						return new HarnessWatchError({
							code: 'CONNECTION_FAILED',
							message: 'adapter did not start',
							cause: new Error('adapter did not start'),
						});
					}),
				});
				yield* runOagentTurn(jobs, environment.reloadSession());
				yield* pollUntil(() => attempts === 1);
				yield* Effect.sleep(50);
				yield* runOagentTurn(jobs, environment.reloadSession());
				yield* pollUntil(() => attempts === 2);
			}).pipe(Effect.scoped),
		);

		expect(environment.jobRows().map((job) => job.origin)).toEqual([
			'oagent',
			'oagent',
		]);
		environment.database.sqlite.close();
	});
	test('fails a remote turn that goes quiet, and reports its sink closed', async () => {
		const environment = setup('claude', null);
		const closedAfter: Array<boolean> = [];
		await Effect.runPromise(
			Effect.gen(function* () {
				const jobs = yield* startEngine({
					database: environment.database,
					harness: stubHarness((input) =>
						Effect.gen(function* () {
							const sink = input.onTurn({ prompt: 'typed' });
							sink.event(chunk);
							yield* Effect.sleep(600);
							closedAfter.push(!sink.isOpen());
						}),
					),
					remoteTurnInactivity: Duration.millis(150),
				});
				yield* runOagentTurn(jobs, environment.reloadSession());
				yield* pollUntil(() => environment.jobRows()[1]?.status === 'error');
				yield* pollUntil(() => closedAfter.length === 1);
			}).pipe(Effect.scoped),
		);

		expect(environment.jobRows()[1]).toMatchObject({
			origin: 'remote',
			status: 'error',
			error_message:
				'No activity from Claude for 30 minutes during the Remote Control turn',
		});
		expect(closedAfter).toEqual([true]);
		environment.database.sqlite.close();
	});

	test('reports the sink of a cancelled remote job closed', async () => {
		const environment = setup('claude', null);
		const closedAfter: Array<boolean> = [];
		await Effect.runPromise(
			Effect.gen(function* () {
				const jobs = yield* startEngine({
					database: environment.database,
					harness: stubHarness((input) =>
						Effect.gen(function* () {
							const sink = input.onTurn({ prompt: 'typed' });
							yield* Effect.sleep(300);
							closedAfter.push(!sink.isOpen());
						}),
					),
				});
				yield* runOagentTurn(jobs, environment.reloadSession());
				yield* pollUntil(() => environment.jobRows().length === 2);
				const remote = environment.jobRows()[1];
				if (remote === undefined) throw new Error('Expected a remote job');
				yield* jobs.cancel({ jobId: remote.uuid });
				yield* pollUntil(() => closedAfter.length === 1);
			}).pipe(Effect.scoped),
		);

		expect(closedAfter).toEqual([true]);
		environment.database.sqlite.close();
	});

	test('does not start watching after a failed oagent turn', async () => {
		const environment = setup('claude', null);
		let attempts = 0;
		await Effect.runPromise(
			Effect.gen(function* () {
				const harness = stubHarness(() => {
					attempts += 1;
					return Effect.never;
				});
				const jobs = yield* startEngine({
					database: environment.database,
					harness: {
						...harness,
						runTurn: () => Effect.fail(new Error('adapter crashed')),
					} as unknown as Harness,
				});
				const started = yield* jobs.start({
					session: environment.reloadSession(),
					prompt: 'hello',
					model: 'claude:test',
				});
				yield* jobs.wait({ jobId: started.jobId });
				yield* Effect.sleep(200);
			}).pipe(Effect.scoped),
		);

		expect(environment.jobRows().map((job) => job.status)).toEqual(['error']);
		expect(attempts).toBe(0);
		environment.database.sqlite.close();
	});

	test('lets the harness read the session metadata as it is now', async () => {
		const environment = setup('claude', { remoteControl: true });
		const reads: Array<unknown> = [];
		await Effect.runPromise(
			Effect.gen(function* () {
				const jobs = yield* startEngine({
					database: environment.database,
					harness: stubHarness((input) =>
						Effect.sync(() => {
							reads.push(input.readHarnessMetadata());
							input.onHarnessMetadata({
								remoteControl: true,
								remoteControlUrl: 'https://claude.ai/code/session_2',
							});
							reads.push(input.readHarnessMetadata());
						}),
					),
				});
				yield* runOagentTurn(jobs, environment.reloadSession());
				yield* pollUntil(() => reads.length === 2);
			}).pipe(Effect.scoped),
		);

		expect(reads).toEqual([
			{ remoteControl: true },
			{
				remoteControl: true,
				remoteControlUrl: 'https://claude.ai/code/session_2',
			},
		]);
		environment.database.sqlite.close();
	});
});
