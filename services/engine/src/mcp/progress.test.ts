import { expect, test } from 'bun:test';
import type { ServerContext } from '@modelcontextprotocol/server';
import { Effect } from 'effect';
import { formatTurnResult } from '../format/turn-result.ts';
import type { Harness } from '../harness.ts';
import type { Jobs } from '../jobs.ts';
import { createOrphanedJob } from '../test-orphaned-job.ts';
import { progressMessage, waitWithProgress } from './progress.ts';

test('shutdown resolves a normal restarting result without waiting for the job', async () => {
	const state = {
		listener: undefined as
			| Parameters<Jobs['Service']['subscribe']>[1]
			| undefined,
		unsubscribed: false,
	};
	const jobs = {
		subscribe: (
			_jobId: string,
			listener: NonNullable<typeof state.listener>,
		) => {
			state.listener = listener;
			return () => {
				state.unsubscribed = true;
			};
		},
		getJobMetadata: () => ({ status: 'running' }),
		wait: () => Effect.die(new Error('Shutdown must not join the job')),
	} as unknown as Jobs['Service'];
	const ctx = {
		mcpReq: { signal: new AbortController().signal },
	} as ServerContext;
	const pending = Effect.runPromise(waitWithProgress(jobs, 'job-1', ctx));
	await new Promise<void>((resolve) => setImmediate(resolve));
	if (state.listener === undefined) throw new Error('Missing listener');
	state.listener({ type: 'shutdown' });
	const result = await pending;
	expect(result).toEqual({ status: 'restarting' });
	expect(state.unsubscribed).toBe(true);
	expect(
		formatTurnResult({ sessionId: 'session-1', jobId: 'job-1', result }),
	).toBe(
		'Session ID: session-1\nJob ID: job-1\nStatus: restarting\n---\noagent is restarting. Job `job-1` is still running and will resume automatically after the restart. Call `result` with sessionId `session-1` and `wait: true` in about 30 seconds; if the call fails because the server is still starting, wait a bit and retry.',
	);
});

test('replays job events, streams ordered progress, and waits for terminal', async () => {
	const updates: Array<{ progress: number; message: string }> = [];
	let listener: Parameters<Jobs['Service']['subscribe']>[1] | undefined;
	let running = true;
	let unsubscribed = false;
	const ctx = {
		mcpReq: {
			_meta: { progressToken: 'turn-1' },
			signal: new AbortController().signal,
			notify: async (notification: {
				params: { progress: number; message: string };
			}) => {
				updates.push({
					progress: notification.params.progress,
					message: notification.params.message,
				});
			},
		},
	} as unknown as ServerContext;
	const jobs = {
		subscribe: (_jobId: string, next: typeof listener) => {
			listener = next;
			return () => {
				unsubscribed = true;
			};
		},
		readEventsPage: () => ({
			events: [{ sequence: 1, event: { sessionUpdate: 'plan', entries: [] } }],
			nextCursor: null,
		}),
		getJobMetadata: () => ({ status: running ? 'running' : 'done' }),
		wait: () => Effect.succeed({ status: 'done' as const, text: 'OK' }),
	} as unknown as Jobs['Service'];
	const awaited = Effect.runPromise(waitWithProgress(jobs, 'job-1', ctx));
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(updates).toEqual([
		{ progress: 1, message: 'Agent is working' },
		{ progress: 2, message: 'Updated plan' },
	]);
	if (listener === undefined) throw new Error('Missing job listener');
	listener({
		type: 'event',
		sequence: 2,
		event: {
			sessionUpdate: 'tool_call',
			toolCallId: 't1',
			title: 'Inspect files',
			status: 'in_progress',
		},
	});
	listener({
		type: 'event',
		sequence: 3,
		event: {
			sessionUpdate: 'tool_call_update',
			toolCallId: 't1',
			title: 'Inspect files',
			status: 'completed',
		},
	});
	running = false;
	listener({ type: 'terminal' });
	expect(await awaited).toMatchObject({ status: 'done', text: 'OK' });
	expect(updates).toEqual([
		{ progress: 1, message: 'Agent is working' },
		{ progress: 2, message: 'Updated plan' },
		{ progress: 3, message: 'Running Inspect files' },
		{ progress: 4, message: 'Finished Inspect files' },
	]);
	expect(unsubscribed).toBe(true);
});

test('aborting a wait unsubscribes without cancelling the job', async () => {
	const controller = new AbortController();
	let unsubscribed = false;
	const ctx = {
		mcpReq: { signal: controller.signal },
	} as ServerContext;
	const jobs = {
		subscribe: () => () => {
			unsubscribed = true;
		},
		getJobMetadata: () => ({ status: 'running' }),
		wait: () =>
			Effect.die(new Error('An aborted request must not wait for the job')),
	} as unknown as Jobs['Service'];
	const awaited = Effect.runPromise(waitWithProgress(jobs, 'job-1', ctx));
	await new Promise<void>((resolve) => setImmediate(resolve));
	controller.abort();
	await expect(awaited).rejects.toMatchObject({ name: 'AbortError' });
	expect(unsubscribed).toBe(true);
});

test('a waiter subscribing after shutdown begins still returns restarting', async () => {
	const jobs = {
		subscribe: (
			_jobId: string,
			listener: Parameters<Jobs['Service']['subscribe']>[1],
		) => {
			listener({ type: 'shutdown' });
			return () => {};
		},
		getJobMetadata: () => ({ status: 'running' }),
		wait: () => Effect.die(new Error('Shutdown must not join the job')),
	} as unknown as Jobs['Service'];
	const ctx = {
		mcpReq: { signal: new AbortController().signal },
	} as ServerContext;
	expect(await Effect.runPromise(waitWithProgress(jobs, 'job-1', ctx))).toEqual(
		{ status: 'restarting' },
	);
});

test('a wait on an orphaned running job settles when recovery gives up', async () => {
	const orphan = await createOrphanedJob({
		resumeCount: 3,
		timings: {
			heartbeatInterval: 60_000,
			staleAfter: 300,
			reconcileInterval: 40,
		},
		harness: {
			backend: 'opencode',
			runTurn: () => Effect.never,
		} as unknown as Harness,
	});
	const ctx = {
		mcpReq: { signal: new AbortController().signal },
	} as ServerContext;

	const result = await Effect.runPromise(
		waitWithProgress(orphan.jobs, orphan.jobId, ctx),
	);

	expect(result.status).toBe('error');
	await orphan.close();
});

test('a wait on a job run by another engine reports the events it persisted', async () => {
	const orphan = await createOrphanedJob({
		resumeCount: 0,
		timings: {
			heartbeatInterval: 60_000,
			staleAfter: 60_000,
			reconcileInterval: 40,
		},
		harness: {
			backend: 'opencode',
			runTurn: () => Effect.never,
		} as unknown as Harness,
	});
	const messages: string[] = [];
	const ctx = {
		mcpReq: {
			signal: new AbortController().signal,
			_meta: { progressToken: 'token' },
			notify: async (notification: { params: { message: string } }) => {
				messages.push(notification.params.message);
			},
		},
	} as unknown as ServerContext;

	const pending = Effect.runPromise(
		waitWithProgress(orphan.jobs, orphan.jobId, ctx),
	);
	await new Promise<void>((resolve) => setTimeout(resolve, 20));
	orphan.insertForeignEvent('plan');
	orphan.finishForeignJob();
	const result = await pending;

	expect(result.status).toBe('done');
	expect(messages).toEqual(['Agent is working', 'Switched to plan']);
	await orphan.close();
});

test('progress messages describe permission requests and resolutions', () => {
	expect(
		progressMessage({
			sessionUpdate: 'permission_request',
			requestId: 'r1',
			toolCall: { toolCallId: 't1', title: 'Run rm' },
			options: [],
		}),
	).toBe('Permission requested: Run rm (r1)');
	expect(
		progressMessage({
			sessionUpdate: 'permission_request',
			requestId: 'r2',
			toolCall: { toolCallId: 't2' },
			options: [],
		}),
	).toBe('Permission requested: tool call (r2)');
	expect(
		progressMessage({
			sessionUpdate: 'permission_resolved',
			requestId: 'r1',
			outcome: 'selected',
			optionId: 'allow',
		}),
	).toBe('Permission selected: allow');
	expect(
		progressMessage({
			sessionUpdate: 'permission_resolved',
			requestId: 'r1',
			outcome: 'cancelled',
		}),
	).toBe('Permission cancelled');
});
