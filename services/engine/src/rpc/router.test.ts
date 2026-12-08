import { describe, expect, test } from 'bun:test';
import type {
	PermissionOption,
	ToolCallUpdate,
} from '@agentclientprotocol/sdk';
import { createProcedureClient } from '@orpc/server';
import { Context, Effect } from 'effect';
import * as schema from '../db/schema.ts';
import type { IdleExit } from '../idle.ts';
import { Jobs } from '../jobs.ts';
import { PermissionRequests } from '../permission-requests.ts';
import { Sessions } from '../sessions.ts';
import type { Settings } from '../settings.ts';
import {
	createTestDatabase,
	createTestPermissionRequests,
} from '../test-database.ts';
import { createEngineHandler } from './handler.ts';
import {
	createHarnessEnvProcedures,
	type EngineServices,
	router,
} from './router.ts';

describe('settings.setHarnessEnv', () => {
	test('accepts the Pi backend', async () => {
		const procedures = await Effect.runPromise(
			createHarnessEnvProcedures({
				getHarnessEnv: (backend) => {
					expect(backend).toBe('pi');
					return { PI_TEST: 'enabled' };
				},
				setHarnessEnv: () => {},
			}),
		);
		const getHarnessEnv = createProcedureClient(procedures.getHarnessEnv);
		await expect(getHarnessEnv({ backend: 'pi' })).resolves.toEqual({
			env: [{ key: 'PI_TEST', value: 'enabled' }],
		});
	});
	test('accepts the Claude backend', async () => {
		const settings: Pick<
			Settings['Service'],
			'getHarnessEnv' | 'setHarnessEnv'
		> = {
			getHarnessEnv: (backend) => {
				expect(backend).toBe('claude');
				return { CLAUDE_TEST: 'enabled' };
			},
			setHarnessEnv: () => {},
		};
		const procedures = await Effect.runPromise(
			createHarnessEnvProcedures(settings),
		);
		const getHarnessEnv = createProcedureClient(procedures.getHarnessEnv);

		await expect(getHarnessEnv({ backend: 'claude' })).resolves.toEqual({
			env: [{ key: 'CLAUDE_TEST', value: 'enabled' }],
		});
	});

	test('rejects duplicate keys before writing the record', async () => {
		let writes = 0;
		const settings: Pick<
			Settings['Service'],
			'getHarnessEnv' | 'setHarnessEnv'
		> = {
			getHarnessEnv: () => ({}),
			setHarnessEnv: () => {
				writes += 1;
			},
		};
		const procedures = await Effect.runPromise(
			createHarnessEnvProcedures(settings),
		);
		const setHarnessEnv = createProcedureClient(procedures.setHarnessEnv);

		await expect(
			setHarnessEnv({
				backend: 'opencode',
				env: [
					{ key: 'DUPLICATE_KEY', value: 'first' },
					{ key: 'DUPLICATE_KEY', value: 'second' },
				],
			}),
		).rejects.toMatchObject({ code: 'BAD_REQUEST' });
		expect(writes).toBe(0);
	});
});

describe('sessions.history', () => {
	test('rejects limits outside 1-50 instead of clamping', async () => {
		const history = createProcedureClient(router.sessions.history, {
			context: {} as never,
		});
		for (const limit of [0, 51, -1, 1.5]) {
			await expect(
				history({ sessionId: 'session-1', limit }),
			).rejects.toMatchObject({ code: 'BAD_REQUEST' });
		}
	});
});

const toolCall: ToolCallUpdate = { toolCallId: 'call-1', title: 'Run ls' };
const options: PermissionOption[] = [
	{ optionId: 'allow', name: 'Allow', kind: 'allow_once' },
	{ optionId: 'reject', name: 'Reject', kind: 'reject_once' },
];

function createPermissionEnvironment() {
	const database = createTestDatabase();
	const permissionRequests = createTestPermissionRequests(database);
	const session = database.db
		.insert(schema.sessions)
		.values({
			uuid: 'session-1',
			title: 'S',
			backend: 'opencode',
			cwd: '/tmp',
			origin_cwd: '/tmp',
		})
		.returning()
		.get();
	const job = database.db
		.insert(schema.jobs)
		.values({
			uuid: 'job-1',
			status: 'running',
			prompt: 'p',
			session_id: session.id,
		})
		.returning()
		.get();

	const jobSummary = {
		id: 'job-1',
		title: 'S',
		status: 'running' as const,
		createdAt: 0,
		prompt: 'p',
		cwd: '/tmp',
		backend: 'opencode',
		sessionId: 'session-1',
	};
	const doneJob = { ...jobSummary, id: 'job-0', status: 'done' as const };
	// The running job sits before a finished one on purpose: `sessions.get`
	// must not assume the running job is last.
	const sessionJobs = [jobSummary, doneJob];

	const services = Context.make(PermissionRequests, permissionRequests).pipe(
		Context.add(Jobs, {
			getRootJobMetadata: (jobId: string) =>
				jobId === 'job-1' ? jobSummary : undefined,
		} as unknown as Jobs['Service']),
		Context.add(Sessions, {
			get: () =>
				Effect.succeed({
					id: 'session-1',
					jobs: sessionJobs,
				}),
		} as unknown as Sessions['Service']),
	);

	/** Opens a request the way `Jobs` does: the event row is written on publish. */
	const ask = () => {
		void Effect.runPromise(
			permissionRequests.ask({
				jobId: 'job-1',
				params: {
					sessionId: 'harness-session',
					toolCall,
					options,
				},
				publish: (event) => {
					if (event.sessionUpdate !== 'permission_request') return;
					const row = database.db
						.insert(schema.events)
						.values({ job_id: job.id, type: 'permission_request' })
						.returning()
						.get();
					database.db
						.insert(schema.permissionRequestEvents)
						.values({
							event_id: row.id,
							request_id: event.requestId,
							tool_call: event.toolCall,
							options: event.options,
						})
						.run();
				},
			}),
		);
		const pending = permissionRequests.pending('job-1')[0];
		if (pending === undefined) throw new Error('Expected a pending request');
		return pending.requestId;
	};

	// Only the services these procedures read are real; the rest are absent.
	const context = services as unknown as Context.Context<EngineServices>;
	const handlerReady = Effect.runPromise(
		createEngineHandler.pipe(
			Effect.provide(
				context as Context.Context<Exclude<EngineServices, IdleExit>>,
			),
		),
	);

	const call = async (path: string, input: unknown) => {
		const handler = await handlerReady;
		const result = await handler.handle(
			new Request(`http://localhost/rpc/${path}`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ json: input }),
			}),
			{
				prefix: '/rpc',
				context: { 'effect/context': context },
			},
		);
		if (!result.matched) throw new Error(`No route for ${path}`);
		return {
			status: result.response.status,
			body: (await result.response.json()) as {
				json: { code?: string; data?: unknown } & Record<string, unknown>;
			},
		};
	};

	return { ask, call };
}

describe('permissions.respond', () => {
	test('accepts an offered option', async () => {
		const environment = createPermissionEnvironment();
		const requestId = environment.ask();
		const response = await environment.call('permissions/respond', {
			requestId,
			outcome: { type: 'selected', optionId: 'allow' },
		});
		expect(response.status).toBe(200);
		expect(response.body.json).toEqual({ ok: true });
	});

	test('maps an unknown request to NOT_FOUND', async () => {
		const environment = createPermissionEnvironment();
		const response = await environment.call('permissions/respond', {
			requestId: 'missing',
			outcome: { type: 'rejected' },
		});
		expect(response.status).toBe(404);
		expect(response.body.json.code).toBe('NOT_FOUND');
	});

	test('maps an option the request did not offer to BAD_REQUEST', async () => {
		const environment = createPermissionEnvironment();
		const requestId = environment.ask();
		const response = await environment.call('permissions/respond', {
			requestId,
			outcome: { type: 'selected', optionId: 'nope' },
		});
		expect(response.status).toBe(400);
		expect(response.body.json.code).toBe('BAD_REQUEST');
	});
});

describe('pendingPermissions', () => {
	test('jobs.get lists an open request', async () => {
		const environment = createPermissionEnvironment();
		const empty = await environment.call('jobs/get', { jobId: 'job-1' });
		expect(empty.body.json.pendingPermissions).toEqual([]);

		const requestId = environment.ask();
		const open = await environment.call('jobs/get', { jobId: 'job-1' });
		expect(open.body.json.pendingPermissions).toMatchObject([
			{ requestId, toolCall, options },
		]);
	});

	test('sessions.get reads the running job even when it is not last', async () => {
		const environment = createPermissionEnvironment();
		const empty = await environment.call('sessions/get', {
			sessionId: 'session-1',
		});
		expect(empty.body.json.pendingPermissions).toEqual([]);

		const requestId = environment.ask();
		const open = await environment.call('sessions/get', {
			sessionId: 'session-1',
		});
		expect(open.body.json.pendingPermissions).toMatchObject([
			{ requestId, toolCall, options },
		]);
	});
});
