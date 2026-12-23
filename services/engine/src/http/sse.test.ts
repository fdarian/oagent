import { describe, expect, test } from 'bun:test';
import { Effect, Exit, Scope } from 'effect';
import { Agents } from '../agents.ts';
import { Db } from '../db/client.ts';
import * as schema from '../db/schema.ts';
import type { Harness } from '../harness.ts';
import { HarnessRegistry } from '../harness-registry.ts';
import { Jobs } from '../jobs.ts';
import { PermissionRequests } from '../permission-requests.ts';
import { Settings } from '../settings.ts';
import {
	createTestDatabase,
	createTestPermissionRequests,
} from '../test-database.ts';
import { createOrphanedJob } from '../test-orphaned-job.ts';
import { Worktrees } from '../worktree.ts';
import { handleJobEvents, resolveResumeAfter } from './sse.ts';

type Frame = { sequence: number | undefined; data: unknown };

type ChunkEvent = {
	sessionUpdate: 'agent_message_chunk';
	messageId: string;
	content: { type: 'text'; text: string };
};

const chunk = (index: number): ChunkEvent => ({
	sessionUpdate: 'agent_message_chunk',
	messageId: `msg_${index}`,
	content: { type: 'text', text: `chunk ${index}` },
});

async function createFixture() {
	const database = createTestDatabase();
	let emit: (event: ChunkEvent) => void = () => {
		throw new Error('turn has not started');
	};
	let finishTurn: () => void = () => {
		throw new Error('turn has not started');
	};
	const turnDone = new Promise<void>((resolve) => {
		finishTurn = resolve;
	});
	const harness = {
		backend: 'opencode' as const,
		runTurn: (input: { onEvent: (event: ChunkEvent) => void }) =>
			Effect.promise(async () => {
				emit = input.onEvent;
				await turnDone;
				return { sessionId: 'ses_test', text: 'done', stopReason: 'end_turn' };
			}),
	} as unknown as Harness;
	const registry: HarnessRegistry['Service'] = {
		builtin: () => harness,
		resolve: () => Effect.succeed(harness),
		resolveForSession: () => Effect.succeed(harness),
		supportsModelSwitch: () => harness.supportsModelSwitch,
		supportsNativeAgents: () => harness.supportsNativeAgents === true,
		list: () => Effect.succeed([harness]),
		listAgentTargets: () => Effect.succeed([]),
	};
	const dbService = {
		db: database.db,
		sqlite: database.sqlite,
	} as unknown as Db['Service'];
	const scope = Effect.runSync(Scope.make());
	const jobs = await Effect.runPromise(
		Jobs.make.pipe(
			Effect.provideService(Scope.Scope, scope),
			Effect.provideService(Db, dbService),
			Effect.provideService(
				PermissionRequests,
				createTestPermissionRequests(dbService),
			),
			Effect.provideService(HarnessRegistry, registry),
			Effect.provideService(Settings, {
				getSetting: () => undefined,
			} as unknown as Settings['Service']),
			Effect.provideService(Agents, {} as Agents['Service']),
			Effect.provideService(Worktrees, {} as Worktrees['Service']),
		),
	);
	const session = database.db
		.insert(schema.sessions)
		.values({
			uuid: 'sse-session',
			title: 'SSE',
			backend: 'opencode',
			cwd: '/tmp',
			origin_cwd: '/tmp',
		})
		.returning()
		.get();
	if (session === undefined) throw new Error('Expected inserted session');
	const started = await Effect.runPromise(
		jobs.start({ session, prompt: 'run', model: 'opencode:test' }),
	);
	await Bun.sleep(10);
	return {
		database,
		jobs,
		jobId: started.jobId,
		emit: (event: ChunkEvent) => emit(event),
		finishTurn,
		shutdown: () => Effect.runPromise(Scope.close(scope, Exit.void)),
		wait: () =>
			Effect.runPromise(jobs.wait({ jobId: started.jobId, timeoutMs: 1_000 })),
	};
}

function parseFrames(text: string): Frame[] {
	return text
		.split('\n\n')
		.filter((block) => block.startsWith('id: ') || block.startsWith('data: '))
		.map((block) => {
			const id = block.match(/^id: (\d+)$/m)?.[1];
			const data = block.match(/^data: (.*)$/m)?.[1];
			if (data === undefined) throw new Error(`Frame without data: ${block}`);
			return {
				sequence: id === undefined ? undefined : Number(id),
				data: JSON.parse(data),
			};
		});
}

async function readToEnd(response: Response): Promise<Frame[]> {
	if (response.body === null) throw new Error('Response has no body');
	const reader = response.body.getReader();
	let text = '';
	while (true) {
		const next = await reader.read();
		if (next.done) break;
		text += next.value;
	}
	return parseFrames(text);
}

const sequences = (frames: Frame[]) =>
	frames.flatMap((frame) =>
		frame.sequence === undefined ? [] : [frame.sequence],
	);

describe('handleJobEvents resume', () => {
	test('replays only events after the given sequence', async () => {
		const fixture = await createFixture();
		for (let index = 0; index < 5; index++) fixture.emit(chunk(index));
		const all = fixture.jobs
			.readEventsPage(fixture.jobId, 0, 100)
			.events.map((item) => item.sequence);
		expect(all).toHaveLength(5);
		fixture.finishTurn();
		await fixture.wait();

		const frames = await readToEnd(
			handleJobEvents(
				fixture.jobs,
				fixture.jobId,
				new AbortController().signal,
				all[2] as number,
			),
		);

		expect(sequences(frames)).toEqual(all.slice(3));
		expect(frames.at(-1)).toEqual({
			sequence: undefined,
			data: '__terminal__',
		});
		fixture.database.sqlite.close();
	});

	test('a finished job resumed at its last event gets only the terminal frame', async () => {
		const fixture = await createFixture();
		for (let index = 0; index < 3; index++) fixture.emit(chunk(index));
		const last = fixture.jobs
			.readEventsPage(fixture.jobId, 0, 100)
			.events.at(-1)?.sequence;
		if (last === undefined) throw new Error('Expected events');
		fixture.finishTurn();
		await fixture.wait();

		const frames = await readToEnd(
			handleJobEvents(
				fixture.jobs,
				fixture.jobId,
				new AbortController().signal,
				last,
			),
		);

		expect(frames).toEqual([{ sequence: undefined, data: '__terminal__' }]);
		fixture.database.sqlite.close();
	});

	test('events published during replay arrive exactly once and in order', async () => {
		const fixture = await createFixture();
		const historyCount = 250;
		for (let index = 0; index < historyCount; index++)
			fixture.emit(chunk(index));
		const resumeAfter = fixture.jobs.readEventsPage(fixture.jobId, 0, 1)
			.events[0]?.sequence;
		if (resumeAfter === undefined) throw new Error('Expected events');

		const response = handleJobEvents(
			fixture.jobs,
			fixture.jobId,
			new AbortController().signal,
			resumeAfter,
		);
		// Replay yields between 100-row pages, so these land while it is still running.
		let next = historyCount;
		for (let round = 0; round < 3; round++) {
			for (let count = 0; count < 10; count++) fixture.emit(chunk(next++));
			await new Promise<void>((resolve) => setImmediate(resolve));
		}
		for (let count = 0; count < 10; count++) fixture.emit(chunk(next++));
		fixture.finishTurn();
		await fixture.wait();

		const frames = await readToEnd(response);

		const expected = fixture.jobs
			.readEventsPage(fixture.jobId, resumeAfter, 1_000)
			.events.map((item) => item.sequence);
		expect(expected).toHaveLength(next - 1);
		expect(sequences(frames)).toEqual(expected);
		expect(frames.at(-1)).toEqual({
			sequence: undefined,
			data: '__terminal__',
		});
		fixture.database.sqlite.close();
	});

	test('shutdown while replay is in progress ends the stream without a terminal frame', async () => {
		const fixture = await createFixture();
		for (let index = 0; index < 250; index++) fixture.emit(chunk(index));
		const response = handleJobEvents(
			fixture.jobs,
			fixture.jobId,
			new AbortController().signal,
			0,
		);
		await fixture.shutdown();

		const frames = await readToEnd(response);

		expect(sequences(frames).length).toBeLessThan(250);
		expect(frames.some((frame) => frame.data === '__terminal__')).toBe(false);
		fixture.database.sqlite.close();
	});
});

describe('handleJobEvents on an orphaned running job', () => {
	const staleSoon = {
		heartbeatInterval: 60_000,
		staleAfter: 300,
		reconcileInterval: 40,
	};
	const idleHarness = {
		backend: 'opencode',
		runTurn: () => Effect.never,
	} as unknown as Harness;

	test('ends with a terminal frame when recovery gives up', async () => {
		const orphan = await createOrphanedJob({
			resumeCount: 3,
			timings: staleSoon,
			harness: idleHarness,
		});
		const response = handleJobEvents(
			orphan.jobs,
			orphan.jobId,
			new AbortController().signal,
			0,
		);

		const frames = await readToEnd(response);

		expect(frames).toEqual([{ sequence: undefined, data: '__terminal__' }]);
		expect(orphan.row()?.status).toBe('error');
		await orphan.close();
	});

	test('streams the resumed turn then ends with a terminal frame', async () => {
		const orphan = await createOrphanedJob({
			resumeCount: 0,
			timings: staleSoon,
			harness: {
				backend: 'opencode',
				runTurn: (input: { onEvent: (event: ChunkEvent) => void }) =>
					Effect.sync(() => {
						input.onEvent(chunk(1));
						input.onEvent(chunk(2));
						return {
							sessionId: 'ses_orphan',
							text: 'resumed',
							stopReason: 'end_turn',
						};
					}),
			} as unknown as Harness,
		});
		const response = handleJobEvents(
			orphan.jobs,
			orphan.jobId,
			new AbortController().signal,
			0,
		);

		const frames = await readToEnd(response);

		const persisted = orphan.jobs
			.readEventsPage(orphan.jobId, 0, 100)
			.events.map((item) => item.sequence);
		expect(persisted).toHaveLength(2);
		expect(sequences(frames)).toEqual(persisted);
		expect(frames.at(-1)).toEqual({
			sequence: undefined,
			data: '__terminal__',
		});
		expect(orphan.row()?.status).toBe('done');
		await orphan.close();
	});

	test('cancelling the job ends an open stream', async () => {
		const orphan = await createOrphanedJob({
			resumeCount: 0,
			timings: {
				heartbeatInterval: 60_000,
				staleAfter: 60_000,
				reconcileInterval: 60_000,
			},
			harness: idleHarness,
		});
		const response = handleJobEvents(
			orphan.jobs,
			orphan.jobId,
			new AbortController().signal,
			0,
		);
		await Bun.sleep(20);

		await Effect.runPromise(orphan.jobs.cancel({ jobId: orphan.jobId }));

		expect(await readToEnd(response)).toEqual([
			{ sequence: undefined, data: '__terminal__' },
		]);
		await orphan.close();
	});

	test('replays events another engine persisted before the terminal frame', async () => {
		const orphan = await createOrphanedJob({
			resumeCount: 0,
			timings: {
				heartbeatInterval: 60_000,
				staleAfter: 60_000,
				reconcileInterval: 40,
			},
			harness: idleHarness,
		});
		const response = handleJobEvents(
			orphan.jobs,
			orphan.jobId,
			new AbortController().signal,
			0,
		);
		await Bun.sleep(20);
		const first = orphan.insertForeignEvent('plan');
		const second = orphan.insertForeignEvent('build');
		orphan.finishForeignJob();

		const frames = await readToEnd(response);

		expect(sequences(frames)).toEqual([first, second]);
		expect(frames.at(-1)).toEqual({
			sequence: undefined,
			data: '__terminal__',
		});
		await orphan.close();
	});

	test('subscribing to a finished or unknown job is a no-op', async () => {
		const orphan = await createOrphanedJob({
			resumeCount: 0,
			timings: {
				heartbeatInterval: 60_000,
				staleAfter: 60_000,
				reconcileInterval: 60_000,
			},
			harness: idleHarness,
		});
		await Effect.runPromise(orphan.jobs.cancel({ jobId: orphan.jobId }));
		let notified = false;
		orphan.jobs.subscribe(orphan.jobId, () => {
			notified = true;
		})();
		orphan.jobs.subscribe('no-such-job', () => {
			notified = true;
		})();

		expect(notified).toBe(false);
		await orphan.close();
	});
});

describe('resolveResumeAfter', () => {
	const resolve = (path: string, headers: Record<string, string> = {}) =>
		resolveResumeAfter(new Request(`http://127.0.0.1${path}`, { headers }));

	test('defaults to 0 when neither is given', () => {
		expect(resolve('/jobs/j/events')).toBe(0);
	});

	test('reads ?after=', () => {
		expect(resolve('/jobs/j/events?after=42')).toBe(42);
	});

	test('reads Last-Event-ID', () => {
		expect(resolve('/jobs/j/events', { 'Last-Event-ID': '17' })).toBe(17);
	});

	test('the header wins over ?after=', () => {
		expect(resolve('/jobs/j/events?after=42', { 'Last-Event-ID': '17' })).toBe(
			17,
		);
	});

	test('an empty Last-Event-ID is treated as absent', () => {
		expect(resolve('/jobs/j/events', { 'Last-Event-ID': '' })).toBe(0);
		expect(resolve('/jobs/j/events?after=42', { 'Last-Event-ID': '' })).toBe(
			42,
		);
	});

	test.each(['abc', '-1', '1.5', '', '1e3', '99999999999999999999'])(
		'rejects %p with 400',
		(value) => {
			const fromQuery = resolve(`/jobs/j/events?after=${value}`);
			expect(fromQuery).toBeInstanceOf(Response);
			expect((fromQuery as Response).status).toBe(400);
			if (value === '') return;
			const fromHeader = resolve('/jobs/j/events', {
				'Last-Event-ID': value,
			});
			expect(fromHeader).toBeInstanceOf(Response);
			expect((fromHeader as Response).status).toBe(400);
		},
	);
});
