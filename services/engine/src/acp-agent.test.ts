import { describe, expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import type {
	ClientSideConnection,
	SessionConfigOption,
	SessionUpdate,
} from '@agentclientprotocol/sdk';
import { Effect, Exit, Fiber, Schedule, Scope } from 'effect';
import {
	AcpForkNotSupportedError,
	AcpSessionError,
	createAcpConnection,
	forkAcpSession,
	makeAcpAgent,
	runAcpTurn,
} from './acp-agent.ts';

const SESSION_MODE_CONFIG_OPTIONS: Array<SessionConfigOption> = [
	{
		id: 'mode',
		name: 'Session Mode',
		category: 'mode',
		type: 'select',
		currentValue: 'build',
		options: [
			{ value: 'build', name: 'Build' },
			{ value: 'plan', name: 'Plan' },
		],
	},
];

test('returns only assistant text after the last tool call', async () => {
	type NewSessionResult = Awaited<
		ReturnType<ClientSideConnection['newSession']>
	>;
	type PromptResult = Awaited<ReturnType<ClientSideConnection['prompt']>>;
	const state = {
		listener: undefined as ((update: SessionUpdate) => void) | undefined,
	};
	const conn = {
		newSession: async (): Promise<NewSessionResult> =>
			({ sessionId: 'ses_test' }) as NewSessionResult,
		prompt: async (): Promise<PromptResult> => {
			const listener = state.listener;
			if (listener === undefined)
				throw new Error('session listener was not set');
			listener({
				sessionUpdate: 'agent_message_chunk',
				content: { type: 'text', text: 'I will inspect the change.' },
			});
			listener({
				sessionUpdate: 'tool_call',
				toolCallId: 'tool-1',
				title: 'Inspect change',
			});
			listener({
				sessionUpdate: 'agent_message_chunk',
				content: { type: 'text', text: 'The final answer' },
			});
			return { stopReason: 'end_turn' } as PromptResult;
		},
	} as unknown as ClientSideConnection;

	const result = await Effect.runPromise(
		runAcpTurn(
			{
				conn,
				registerListener: (_sessionId, listener) => {
					state.listener = listener;
					return () => {};
				},
				extNotificationHandlers: new Map(),
			},
			{ prompt: 'continue', cwd: '/tmp' },
		),
	);

	expect(result.text).toBe('The final answer');
});

test('ignores subagent output when collecting the result text and forwards sessionMeta to newSession', async () => {
	type NewSessionResult = Awaited<
		ReturnType<ClientSideConnection['newSession']>
	>;
	type PromptResult = Awaited<ReturnType<ClientSideConnection['prompt']>>;
	const state = {
		listener: undefined as ((update: SessionUpdate) => void) | undefined,
		newSessionMeta: undefined as unknown,
	};
	const subagentMeta = { claudeCode: { parentToolUseId: 'agent-1' } };
	const conn = {
		newSession: async (
			input: Parameters<ClientSideConnection['newSession']>[0],
		): Promise<NewSessionResult> => {
			state.newSessionMeta = input._meta;
			return { sessionId: 'ses_test' } as NewSessionResult;
		},
		prompt: async (): Promise<PromptResult> => {
			const listener = state.listener;
			if (listener === undefined)
				throw new Error('session listener was not set');
			listener({
				sessionUpdate: 'tool_call',
				toolCallId: 'agent-1',
				title: 'Task',
			});
			listener({
				sessionUpdate: 'agent_message_chunk',
				content: { type: 'text', text: 'subagent text' },
				_meta: subagentMeta,
			});
			listener({
				sessionUpdate: 'tool_call',
				toolCallId: 'inner-1',
				title: 'Read',
				_meta: subagentMeta,
			});
			listener({
				sessionUpdate: 'tool_call_update',
				toolCallId: 'agent-1',
				_meta: subagentMeta,
			});
			listener({
				sessionUpdate: 'agent_message_chunk',
				content: { type: 'text', text: 'The final answer' },
			});
			return { stopReason: 'end_turn' } as PromptResult;
		},
	} as unknown as ClientSideConnection;

	const sessionMeta = {
		claudeCode: { options: { forwardSubagentText: true } },
	};
	const result = await Effect.runPromise(
		runAcpTurn(
			{
				conn,
				registerListener: (_sessionId, listener) => {
					state.listener = listener;
					return () => {};
				},
				extNotificationHandlers: new Map(),
			},
			{ prompt: 'continue', cwd: '/tmp', sessionMeta },
		),
	);

	expect(result.text).toBe('The final answer');
	expect(state.newSessionMeta).toEqual(sessionMeta);
});

test('keeps the last text segment when a tool call ends the turn', async () => {
	type NewSessionResult = Awaited<
		ReturnType<ClientSideConnection['newSession']>
	>;
	type PromptResult = Awaited<ReturnType<ClientSideConnection['prompt']>>;
	const state = {
		listener: undefined as ((update: SessionUpdate) => void) | undefined,
	};
	const conn = {
		newSession: async (): Promise<NewSessionResult> =>
			({ sessionId: 'ses_test' }) as NewSessionResult,
		prompt: async (): Promise<PromptResult> => {
			const listener = state.listener;
			if (listener === undefined)
				throw new Error('session listener was not set');
			listener({
				sessionUpdate: 'agent_message_chunk',
				content: { type: 'text', text: 'The final answer' },
			});
			listener({
				sessionUpdate: 'tool_call',
				toolCallId: 'tool-1',
				title: 'Update todo',
			});
			return { stopReason: 'end_turn' } as PromptResult;
		},
	} as unknown as ClientSideConnection;
	const result = await Effect.runPromise(
		runAcpTurn(
			{
				conn,
				registerListener: (_sessionId, listener) => {
					state.listener = listener;
					return () => {};
				},
				extNotificationHandlers: new Map(),
			},
			{ prompt: 'continue', cwd: '/tmp' },
		),
	);
	expect(result.text).toBe('The final answer');
});

describe('ACP pre-prompt ordering', () => {
	test('uses the model config option to list available models', async () => {
		type NewSessionResult = Awaited<
			ReturnType<ClientSideConnection['newSession']>
		>;
		const conn = {
			newSession: async (): Promise<NewSessionResult> =>
				({
					sessionId: 'ses_test',
					configOptions: [
						{
							id: 'model',
							name: 'Model',
							category: 'model',
							type: 'select',
							currentValue: 'model-a',
							options: [
								{ value: 'model-a', name: 'Model A' },
								{ value: 'model-b', name: 'Model B' },
							],
						},
					],
				}) as NewSessionResult,
			setSessionConfigOption: async () => {
				throw new Error('model is unavailable');
			},
			prompt: async () => {
				throw new Error('prompt must not run after setup fails');
			},
		} as unknown as ClientSideConnection;

		await expect(
			Effect.runPromise(
				runAcpTurn(
					{
						conn,
						registerListener: () => () => {},
						extNotificationHandlers: new Map(),
					},
					{
						prompt: 'continue',
						cwd: '/tmp',
						model: 'missing-model',
					},
				),
			),
		).rejects.toMatchObject({
			code: 'SET_CONFIG_OPTION',
			message: expect.stringContaining('available models: model-a, model-b'),
		});
	});

	test('finds the model config option by category when its id differs', async () => {
		type NewSessionResult = Awaited<
			ReturnType<ClientSideConnection['newSession']>
		>;
		const conn = {
			newSession: async (): Promise<NewSessionResult> =>
				({
					sessionId: 'ses_test',
					configOptions: [
						{
							id: 'model_selector',
							name: 'Model',
							category: 'model',
							type: 'select',
							currentValue: 'model-a',
							options: [
								{ value: 'model-a', name: 'Model A' },
								{ value: 'model-b', name: 'Model B' },
							],
						},
					],
				}) as NewSessionResult,
			setSessionConfigOption: async () => {
				throw new Error('model is unavailable');
			},
			prompt: async () => {
				throw new Error('prompt must not run after setup fails');
			},
		} as unknown as ClientSideConnection;

		await expect(
			Effect.runPromise(
				runAcpTurn(
					{
						conn,
						registerListener: () => () => {},
						extNotificationHandlers: new Map(),
					},
					{
						prompt: 'continue',
						cwd: '/tmp',
						model: 'missing-model',
					},
				),
			),
		).rejects.toMatchObject({
			code: 'SET_CONFIG_OPTION',
			message: expect.stringContaining('available models: model-a, model-b'),
		});
	});

	test('creates, persists, and configures a session before the prompt', async () => {
		const order: string[] = [];
		type NewSessionResult = Awaited<
			ReturnType<ClientSideConnection['newSession']>
		>;
		type PromptResult = Awaited<ReturnType<ClientSideConnection['prompt']>>;
		type SetConfigResult = Awaited<
			ReturnType<ClientSideConnection['setSessionConfigOption']>
		>;

		const conn = {
			newSession: async (): Promise<NewSessionResult> => {
				order.push('new-session');
				return {
					sessionId: 'ses_test',
					configOptions: SESSION_MODE_CONFIG_OPTIONS,
				} as NewSessionResult;
			},
			setSessionConfigOption: async (
				input: Parameters<ClientSideConnection['setSessionConfigOption']>[0],
			): Promise<SetConfigResult> => {
				expect(input).toEqual({
					sessionId: 'ses_test',
					configId: 'mode',
					value: 'plan',
				});
				expect(order).toEqual(['new-session', 'persist-session', 'setup']);
				order.push('set-mode');
				return {} as SetConfigResult;
			},
			prompt: async (): Promise<PromptResult> => {
				expect(order).toEqual([
					'new-session',
					'persist-session',
					'setup',
					'set-mode',
				]);
				order.push('prompt');
				return { stopReason: 'end_turn' } as PromptResult;
			},
		} as unknown as ClientSideConnection;

		const result = await Effect.runPromise(
			runAcpTurn(
				{
					conn,
					registerListener: () => () => {},
					extNotificationHandlers: new Map(),
				},
				{
					prompt: 'continue',
					cwd: '/tmp',
					mode: 'plan',
					onSessionId: () => order.push('persist-session'),
					beforePrompt: (sessionId) =>
						Effect.sync(() => {
							expect(sessionId).toBe('ses_test');
							order.push('setup');
						}),
				},
			),
		);

		expect(result.sessionId).toBe('ses_test');
		expect(order).toEqual([
			'new-session',
			'persist-session',
			'setup',
			'set-mode',
			'prompt',
		]);
	});

	test('loads, persists, and configures a session before the prompt', async () => {
		const order: string[] = [];
		type LoadSessionResult = Awaited<
			ReturnType<ClientSideConnection['loadSession']>
		>;
		type PromptResult = Awaited<ReturnType<ClientSideConnection['prompt']>>;
		type SetConfigResult = Awaited<
			ReturnType<ClientSideConnection['setSessionConfigOption']>
		>;

		const conn = {
			loadSession: async (): Promise<LoadSessionResult> => {
				order.push('load-session');
				return {} as LoadSessionResult;
			},
			setSessionConfigOption: async (
				input: Parameters<ClientSideConnection['setSessionConfigOption']>[0],
			): Promise<SetConfigResult> => {
				expect(input).toEqual({
					sessionId: 'ses_existing',
					configId: 'mode',
					value: 'build',
				});
				expect(order).toEqual(['load-session', 'persist-session', 'setup']);
				order.push('set-mode');
				return {} as SetConfigResult;
			},
			prompt: async (): Promise<PromptResult> => {
				expect(order).toEqual([
					'load-session',
					'persist-session',
					'setup',
					'set-mode',
				]);
				order.push('prompt');
				return { stopReason: 'end_turn' } as PromptResult;
			},
		} as unknown as ClientSideConnection;

		const result = await Effect.runPromise(
			runAcpTurn(
				{
					conn,
					registerListener: () => () => {},
					extNotificationHandlers: new Map(),
				},
				{
					prompt: 'continue',
					cwd: '/tmp',
					sessionId: 'ses_existing',
					mode: 'build',
					onSessionId: (sessionId) => {
						expect(sessionId).toBe('ses_existing');
						order.push('persist-session');
					},
					beforePrompt: (sessionId) =>
						Effect.sync(() => {
							expect(sessionId).toBe('ses_existing');
							order.push('setup');
						}),
				},
			),
		);

		expect(result.sessionId).toBe('ses_existing');
		expect(order).toEqual([
			'load-session',
			'persist-session',
			'setup',
			'set-mode',
			'prompt',
		]);
	});

	test('uses the unlisted-mode fallback before the prompt', async () => {
		const order: string[] = [];
		type NewSessionResult = Awaited<
			ReturnType<ClientSideConnection['newSession']>
		>;
		type PromptResult = Awaited<ReturnType<ClientSideConnection['prompt']>>;

		const conn = {
			newSession: async (): Promise<NewSessionResult> => {
				order.push('new-session');
				return {
					sessionId: 'ses_test',
					configOptions: SESSION_MODE_CONFIG_OPTIONS,
				} as NewSessionResult;
			},
			setSessionConfigOption: async () => {
				throw new Error('ACP mode selection should not run');
			},
			prompt: async (): Promise<PromptResult> => {
				expect(order).toEqual([
					'new-session',
					'persist-session',
					'set-unlisted-mode',
				]);
				order.push('prompt');
				return { stopReason: 'end_turn' } as PromptResult;
			},
		} as unknown as ClientSideConnection;

		const result = await Effect.runPromise(
			runAcpTurn(
				{
					conn,
					registerListener: () => () => {},
					extNotificationHandlers: new Map(),
				},
				{
					prompt: 'continue',
					cwd: '/tmp',
					mode: 'oracle',
					onSessionId: () => order.push('persist-session'),
					setUnlistedMode: (input) =>
						Effect.sync(() => {
							expect(input).toEqual({
								sessionId: 'ses_test',
								mode: 'oracle',
							});
							order.push('set-unlisted-mode');
						}),
				},
			),
		);

		expect(result.sessionId).toBe('ses_test');
		expect(order).toEqual([
			'new-session',
			'persist-session',
			'set-unlisted-mode',
			'prompt',
		]);
	});

	test('marks prompt dispatch after the ACP prompt invocation', async () => {
		const order: string[] = [];
		type LoadSessionResult = Awaited<
			ReturnType<ClientSideConnection['loadSession']>
		>;
		type PromptResult = Awaited<ReturnType<ClientSideConnection['prompt']>>;

		const conn = {
			loadSession: async (): Promise<LoadSessionResult> => {
				order.push('load-session');
				return {} as LoadSessionResult;
			},
			setSessionConfigOption: async () => {
				order.push('set-config');
			},
			prompt: async (): Promise<PromptResult> => {
				expect(order).toEqual(['load-session', 'set-config']);
				order.push('prompt');
				return { stopReason: 'end_turn' } as PromptResult;
			},
		} as unknown as ClientSideConnection;

		await Effect.runPromise(
			runAcpTurn(
				{
					conn,
					registerListener: () => () => {},
					extNotificationHandlers: new Map(),
				},
				{
					prompt: 'continue',
					cwd: '/tmp',
					sessionId: 'ses_existing',
					model: 'provider/model',
					onPromptDispatch: () => order.push('prompt-dispatch'),
				},
			),
		);

		expect(order).toEqual([
			'load-session',
			'set-config',
			'prompt',
			'prompt-dispatch',
		]);
	});

	test('does not mark prompt dispatch when setup fails', async () => {
		let promptDispatched = false;
		type LoadSessionResult = Awaited<
			ReturnType<ClientSideConnection['loadSession']>
		>;
		const conn = {
			loadSession: async (): Promise<LoadSessionResult> =>
				({}) as LoadSessionResult,
			setSessionConfigOption: async () => {
				throw new Error('model is unavailable');
			},
			prompt: async () => {
				throw new Error('prompt must not be called');
			},
		} as unknown as ClientSideConnection;

		await expect(
			Effect.runPromise(
				runAcpTurn(
					{
						conn,
						registerListener: () => () => {},
						extNotificationHandlers: new Map(),
					},
					{
						prompt: 'continue',
						cwd: '/tmp',
						sessionId: 'ses_existing',
						model: 'provider/model',
						onPromptDispatch: () => {
							promptDispatched = true;
						},
					},
				),
			),
		).rejects.toMatchObject({ code: 'SET_CONFIG_OPTION' });
		expect(promptDispatched).toBe(false);
	});

	test('leaves prompt dispatch unmarked when prompt invocation throws', async () => {
		let promptDispatched = false;
		type LoadSessionResult = Awaited<
			ReturnType<ClientSideConnection['loadSession']>
		>;
		const conn = {
			loadSession: async (): Promise<LoadSessionResult> =>
				({}) as LoadSessionResult,
			prompt: () => {
				throw new Error('connection is closed');
			},
		} as unknown as ClientSideConnection;

		await expect(
			Effect.runPromise(
				runAcpTurn(
					{
						conn,
						registerListener: () => () => {},
						extNotificationHandlers: new Map(),
					},
					{
						prompt: 'continue',
						cwd: '/tmp',
						sessionId: 'ses_existing',
						skipModelSet: true,
						onPromptDispatch: () => {
							promptDispatched = true;
						},
					},
				),
			),
		).rejects.toMatchObject({ code: 'PROMPT_REJECTED' });
		expect(promptDispatched).toBe(false);
	});

	test('treats a rejected prompt request returned from ACP as dispatched', async () => {
		let promptDispatched = false;
		type LoadSessionResult = Awaited<
			ReturnType<ClientSideConnection['loadSession']>
		>;
		type PromptResult = Awaited<ReturnType<ClientSideConnection['prompt']>>;
		const conn = {
			loadSession: async (): Promise<LoadSessionResult> =>
				({}) as LoadSessionResult,
			prompt: (): Promise<PromptResult> =>
				Promise.reject(new Error('request rejected')),
		} as unknown as ClientSideConnection;

		await expect(
			Effect.runPromise(
				runAcpTurn(
					{
						conn,
						registerListener: () => () => {},
						extNotificationHandlers: new Map(),
					},
					{
						prompt: 'continue',
						cwd: '/tmp',
						sessionId: 'ses_existing',
						skipModelSet: true,
						onPromptDispatch: () => {
							promptDispatched = true;
						},
					},
				),
			),
		).rejects.toMatchObject({ code: 'PROMPT_REJECTED' });
		expect(promptDispatched).toBe(true);
	});
});

describe('ACP session fork', () => {
	test('calls session/fork only when the agent advertises support', async () => {
		type ForkSessionResult = Awaited<
			ReturnType<ClientSideConnection['unstable_forkSession']>
		>;
		let request:
			| Parameters<ClientSideConnection['unstable_forkSession']>[0]
			| undefined;
		const conn = {
			unstable_forkSession: async (
				input: Parameters<ClientSideConnection['unstable_forkSession']>[0],
			): Promise<ForkSessionResult> => {
				request = input;
				return { sessionId: 'ses_forked' } as ForkSessionResult;
			},
		} as unknown as ClientSideConnection;

		const result = await Effect.runPromise(
			forkAcpSession(
				{
					conn,
					agentCapabilities: { sessionCapabilities: { fork: {} } },
				},
				{ sessionId: 'ses_source', cwd: '/workspace' },
			),
		);

		expect(result).toEqual({ sessionId: 'ses_forked' });
		expect(request).toEqual({
			sessionId: 'ses_source',
			cwd: '/workspace',
			mcpServers: [],
		});
	});

	test('rejects an unadvertised session/fork capability', async () => {
		const conn = {
			unstable_forkSession: async () => {
				throw new Error('session/fork should not be called');
			},
		} as unknown as ClientSideConnection;

		await expect(
			Effect.runPromise(
				forkAcpSession(
					{ conn, agentCapabilities: undefined },
					{ sessionId: 'ses_source', cwd: '/workspace' },
				),
			),
		).rejects.toBeInstanceOf(AcpForkNotSupportedError);
	});
});

describe('shared ACP connection', () => {
	test('fails with AcpSessionError when the adapter cannot be spawned', async () => {
		const binary = '/nonexistent/oagent-acp-adapter';
		const error = await Effect.runPromise(
			Effect.scoped(
				createAcpConnection({
					binary,
					args: [],
					clientInfoName: 'oagent-test',
				}),
			).pipe(Effect.flip),
		);

		expect(error).toBeInstanceOf(AcpSessionError);
		expect(error.message).toContain(
			`Could not start ACP adapter \`${binary}\`: `,
		);
	});

	test('respawns the harness when the cached process dies between turns', async () => {
		const runTurn = (agent: Effect.Success<ReturnType<typeof makeAcpAgent>>) =>
			agent
				.runTurn({ prompt: 'pid?', cwd: process.cwd() })
				.pipe(Effect.map((result) => Number(result.text)));

		const pids = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const agent = yield* makeAcpAgent({
						binary: process.execPath,
						args: [
							fileURLToPath(new URL('./test-acp-agent.ts', import.meta.url)),
						],
						clientInfoName: 'oagent-test',
					});
					const first = yield* runTurn(agent);
					process.kill(first, 'SIGKILL');
					yield* Effect.sleep('200 millis');
					const second = yield* runTurn(agent);
					return { first, second };
				}),
			),
		);

		expect(pids.second).not.toBe(pids.first);
	});
});

describe('ACP session watching', () => {
	const makeAgent = () =>
		makeAcpAgent({
			binary: process.execPath,
			args: [fileURLToPath(new URL('./test-acp-agent.ts', import.meta.url))],
			clientInfoName: 'oagent-test',
			env: { TEST_ACP_FORK: '1' },
		});
	const startSession = (agent: Effect.Success<ReturnType<typeof makeAgent>>) =>
		agent
			.runTurn({ prompt: 'hello', cwd: process.cwd() })
			.pipe(Effect.map((result) => result.sessionId));
	const unsolicitedTurnSettled = Effect.sleep('400 millis');

	test('delivers a turn nobody prompted after the prompting turn ended', async () => {
		const updates = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const agent = yield* makeAgent();
					const sessionId = yield* startSession(agent);
					const received: Array<SessionUpdate> = [];
					yield* Effect.forkScoped(
						agent.watchSession({
							sessionId,
							onUpdate: (update) => received.push(update),
						}),
					);
					yield* agent.runTurn({
						prompt: 'unsolicited-turn',
						sessionId,
						cwd: process.cwd(),
					});
					yield* unsolicitedTurnSettled;
					return received;
				}),
			),
		);

		expect(updates.map((update) => update.sessionUpdate)).toEqual([
			'user_message_chunk',
			'agent_message_chunk',
			'usage_update',
		]);
		expect(updates[2]).toMatchObject({
			cost: { amount: 0.01, currency: 'USD' },
			_meta: { '_claude/origin': { kind: 'human' } },
		});
	});

	test('a running turn takes the updates, and the watcher resumes after it', async () => {
		const result = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const agent = yield* makeAgent();
					const sessionId = yield* startSession(agent);
					const watched: Array<SessionUpdate> = [];
					yield* Effect.forkScoped(
						agent.watchSession({
							sessionId,
							onUpdate: (update) => watched.push(update),
						}),
					);
					const turnEvents: Array<SessionUpdate> = [];
					yield* agent.runTurn({
						prompt: 'during the turn',
						sessionId,
						cwd: process.cwd(),
						onEvent: (event) => turnEvents.push(event),
					});
					const watchedDuringTurn = watched.length;
					yield* agent.runTurn({
						prompt: 'unsolicited-turn',
						sessionId,
						cwd: process.cwd(),
					});
					yield* unsolicitedTurnSettled;
					return { turnEvents, watchedDuringTurn, watched };
				}),
			),
		);

		expect(result.turnEvents).toHaveLength(1);
		expect(result.watchedDuringTurn).toBe(0);
		expect(result.watched).toHaveLength(3);
	});

	test('stops delivering once the watching scope closes', async () => {
		const updates = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const agent = yield* makeAgent();
					const sessionId = yield* startSession(agent);
					const received: Array<SessionUpdate> = [];
					const scope = yield* Scope.make();
					yield* Effect.forkScoped(
						agent
							.watchSession({
								sessionId,
								onUpdate: (update) => received.push(update),
							})
							.pipe(Scope.provide(scope)),
					);
					yield* Effect.sleep('100 millis');
					yield* Scope.close(scope, Exit.void);
					yield* agent.runTurn({
						prompt: 'unsolicited-turn',
						sessionId,
						cwd: process.cwd(),
					});
					yield* unsolicitedTurnSettled;
					return received;
				}),
			),
		);

		expect(updates).toEqual([]);
	});

	test('keeps the adapter process alive while watching and completes when it dies', async () => {
		const outcome = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const agent = yield* makeAgent();
					const pid = yield* agent
						.runTurn({ prompt: 'pid?', cwd: process.cwd() })
						.pipe(Effect.map((result) => Number(result.text)));
					const sessionId = yield* startSession(agent);
					const watching = yield* Effect.forkScoped(
						Effect.scoped(
							agent.watchSession({ sessionId, onUpdate: () => {} }),
						),
					);
					yield* Effect.sleep('100 millis');
					process.kill(pid, 'SIGKILL');
					yield* Fiber.join(watching);
					return 'completed';
				}),
			),
		);

		expect(outcome).toBe('completed');
	});
});

describe('ACP steering', () => {
	const agentScript = fileURLToPath(
		new URL('./test-acp-agent.ts', import.meta.url),
	);
	const makeAgent = (env?: Record<string, string>) =>
		makeAcpAgent({
			binary: process.execPath,
			args: [agentScript],
			clientInfoName: 'oagent-test',
			...(env === undefined ? {} : { env }),
		});

	test('injects a message into the running turn, which then completes', async () => {
		const result = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const agent = yield* makeAgent();
					const sessionId = Promise.withResolvers<string>();
					const events: Array<SessionUpdate> = [];
					const turn = yield* agent
						.runTurn({
							prompt: 'wait-for-steer',
							cwd: process.cwd(),
							onSessionId: sessionId.resolve,
							onEvent: (event) => events.push(event),
						})
						.pipe(Effect.forkChild);
					const id = yield* Effect.promise(() => sessionId.promise);
					// onSessionId fires before the turn is registered as steerable.
					const steered = yield* agent
						.steer({ sessionId: id, text: 'also this' })
						.pipe(
							Effect.retry({
								while: (error) => error.code === 'NOT_RUNNING',
								times: 20,
								schedule: Schedule.spaced('50 millis'),
							}),
						);
					const completed = yield* Fiber.join(turn);
					return { steered, completed, events };
				}),
			),
		);

		expect(result.steered.text).toBe('also this');
		expect(result.completed.stopReason).toBe('end_turn');
		expect(result.completed.text).toBe('steered:also this');
	});

	test('fails NOT_RUNNING when no turn is active for the session', async () => {
		const error = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const agent = yield* makeAgent();
					return yield* agent
						.steer({ sessionId: 'ses_idle', text: 'hello' })
						.pipe(Effect.flip);
				}),
			),
		);
		expect(error).toMatchObject({
			_tag: 'AcpSteerError',
			code: 'NOT_RUNNING',
		});
	});

	test('fails UNSUPPORTED_VERSION when the adapter does not advertise steering', async () => {
		const error = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const agent = yield* makeAgent({ TEST_ACP_NO_STEERING: '1' });
					const sessionId = Promise.withResolvers<string>();
					const turn = yield* agent
						.runTurn({
							prompt: 'wait-for-steer',
							cwd: process.cwd(),
							onSessionId: sessionId.resolve,
						})
						.pipe(Effect.forkChild);
					const id = yield* Effect.promise(() => sessionId.promise);
					const failure = yield* agent
						.steer({ sessionId: id, text: 'hello' })
						.pipe(
							Effect.retry({
								while: (error) => error.code === 'NOT_RUNNING',
								times: 20,
								schedule: Schedule.spaced('50 millis'),
							}),
							Effect.flip,
						);
					yield* Fiber.interrupt(turn);
					return failure;
				}),
			),
		);
		expect(error).toMatchObject({
			_tag: 'AcpSteerError',
			code: 'UNSUPPORTED_VERSION',
		});
	});
});

describe('native subagent sessions', () => {
	const agentScript = fileURLToPath(
		new URL('./test-native-subagent-acp-agent.ts', import.meta.url),
	);
	const connect = (nativeSubagents: boolean) =>
		createAcpConnection({
			binary: process.execPath,
			args: [agentScript],
			clientInfoName: 'oagent-test',
			nativeSubagents,
		});
	const prompt = (
		connection: Effect.Success<ReturnType<typeof connect>>,
		text: string,
	) =>
		Effect.promise(async () => {
			const session = await connection.conn.newSession({
				cwd: '/tmp',
				mcpServers: [],
			});
			return connection.conn.prompt({
				sessionId: session.sessionId,
				prompt: [{ type: 'text', text }],
			});
		});

	test('routes child session updates to the root listener with subagent meta', async () => {
		const events = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const connection = yield* connect(true);
					const received: Array<SessionUpdate> = [];
					connection.registerListener('root', (update) =>
						received.push(update),
					);
					yield* prompt(connection, 'go');
					return received;
				}),
			),
		);

		const [capabilities, spawned, childText, nested, grandchildText, ...rest] =
			events;
		expect(
			JSON.parse((capabilities as { content: { text: string } }).content.text),
		).toMatchObject({ subagents: {} });

		expect(spawned).toMatchObject({
			sessionUpdate: 'subagent_update',
			sessionId: 'child',
			title: 'Explore repo',
			description: 'Explore repo',
			state: { state: 'running' },
			_meta: {
				'oagent/subagent': { sessionId: 'child', parentSessionId: null },
			},
		});
		expect(childText).toMatchObject({
			sessionUpdate: 'agent_message_chunk',
			content: { text: 'child text' },
			_meta: {
				claudeCode: { parentToolUseId: 'toolu_1' },
				'oagent/subagent': { sessionId: 'child', parentSessionId: null },
			},
		});
		expect(nested).toMatchObject({
			sessionUpdate: 'subagent_update',
			sessionId: 'grandchild',
			_meta: {
				'oagent/subagent': {
					sessionId: 'grandchild',
					parentSessionId: 'child',
				},
			},
		});
		expect(grandchildText).toMatchObject({
			content: { text: 'grandchild text' },
			_meta: {
				'oagent/subagent': {
					sessionId: 'grandchild',
					parentSessionId: 'child',
				},
			},
		});
		expect(rest).toMatchObject([
			{
				sessionUpdate: 'subagent_update',
				sessionId: 'grandchild',
				state: { state: 'completed' },
				_meta: {
					'oagent/subagent': {
						sessionId: 'grandchild',
						parentSessionId: 'child',
					},
				},
			},
			{
				sessionUpdate: 'subagent_update',
				sessionId: 'child',
				state: { state: 'failed' },
				_meta: {
					'oagent/subagent': { sessionId: 'child', parentSessionId: null },
				},
			},
		]);
	});

	test('routes child session updates to an idle listener of the root', async () => {
		const events = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const connection = yield* connect(true);
					const received: Array<SessionUpdate> = [];
					connection.registerIdleListener('root', (update) =>
						received.push(update),
					);
					yield* prompt(connection, 'go');
					return received;
				}),
			),
		);

		expect(events).toContainEqual(
			expect.objectContaining({
				content: { type: 'text', text: 'child text' },
				_meta: expect.objectContaining({
					'oagent/subagent': { sessionId: 'child', parentSessionId: null },
				}),
			}),
		);
	});

	test('does not advertise native subagents unless configured', async () => {
		const events = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const connection = yield* connect(false);
					const received: Array<SessionUpdate> = [];
					connection.registerListener('root', (update) =>
						received.push(update),
					);
					yield* prompt(connection, 'go');
					return received;
				}),
			),
		);

		const first = events[0] as { content: { text: string } };
		expect(JSON.parse(first.content.text)).not.toHaveProperty('subagents');
	});

	test('keeps subagent output out of the turn result text', async () => {
		const result = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const connection = yield* connect(true);
					return yield* runAcpTurn(connection, { prompt: 'go', cwd: '/tmp' });
				}),
			),
		);

		expect(JSON.parse(result.text)).toMatchObject({ subagents: {} });
	});

	test('resolves a child session permission request to the root turn', async () => {
		const permissionOutcomes = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const connection = yield* connect(true);
					const received: Array<SessionUpdate> = [];
					connection.registerListener('root', (update) =>
						received.push(update),
					);
					yield* prompt(connection, 'go');
					yield* prompt(connection, 'permission');
					connection.cancelPermissions('root');
					yield* prompt(connection, 'permission');
					return received.slice(-2).map((update) => {
						if (update.sessionUpdate !== 'agent_message_chunk') {
							throw new Error('expected a message chunk');
						}
						if (update.content.type !== 'text') {
							throw new Error('expected text content');
						}
						return JSON.parse(update.content.text);
					});
				}),
			),
		);

		expect(permissionOutcomes).toEqual([
			{ outcome: 'selected', optionId: 'allow' },
			{ outcome: 'cancelled' },
		]);
	});

	test('a cancelled turn does not cancel permission requests of later turns', async () => {
		const permissionOutcome = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const connection = yield* connect(true);
					const unregister = connection.registerListener('root', () => {});
					yield* prompt(connection, 'go');
					connection.cancelPermissions('root');
					unregister();
					const received: Array<SessionUpdate> = [];
					connection.registerIdleListener('root', (update) =>
						received.push(update),
					);
					yield* prompt(connection, 'permission');
					const last = received.at(-1);
					if (
						last === undefined ||
						last.sessionUpdate !== 'agent_message_chunk' ||
						last.content.type !== 'text'
					) {
						throw new Error('expected the permission outcome message');
					}
					return JSON.parse(last.content.text);
				}),
			),
		);

		expect(permissionOutcome).toEqual({
			outcome: 'selected',
			optionId: 'allow',
		});
	});

	describe('updates between listeners', () => {
		const heldUpdates = (afterTurn: (connection: AcpConnectionLike) => void) =>
			Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const connection = yield* connect(true);
						connection.registerListener('root', () => {})();
						yield* prompt(connection, 'go');
						afterTurn(connection);
						const received: Array<SessionUpdate> = [];
						connection.registerIdleListener('root', (update) =>
							received.push(update),
						);
						return received;
					}),
				),
			);
		type AcpConnectionLike = Effect.Success<ReturnType<typeof connect>>;

		test('delivers what reached no listener to the idle listener that registers next', async () => {
			const received = await heldUpdates(() => {});
			expect(received.map((update) => update.sessionUpdate)).toContain(
				'subagent_update',
			);
			expect(received).toContainEqual(
				expect.objectContaining({
					content: { type: 'text', text: 'child text' },
					_meta: expect.objectContaining({
						'oagent/subagent': { sessionId: 'child', parentSessionId: null },
					}),
				}),
			);
		});

		test('drops them when a turn listener registers first', async () => {
			const received = await heldUpdates((connection) => {
				connection.registerListener('root', () => {});
			});
			expect(received).toEqual([]);
		});
	});

	describe('ask-mode permission handlers', () => {
		const allow = async () =>
			({
				outcome: { outcome: 'selected', optionId: 'allow' },
			}) as const;

		/** Runs a child-session permission prompt and returns the outcome the agent saw. */
		const askOutcome = (
			connection: Effect.Success<ReturnType<typeof connect>>,
		) =>
			prompt(connection, 'permission').pipe(
				Effect.map((response) => {
					const meta = response._meta;
					if (meta === undefined || meta === null) {
						throw new Error('expected the permission outcome in _meta');
					}
					return meta.permissionOutcome;
				}),
			);

		test('aborts the handler signal when the ACP side cancels the request', async () => {
			const result = await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const connection = yield* connect(true);
						const received: Array<SessionUpdate> = [];
						let signal: AbortSignal | undefined;
						connection.registerListener(
							'root',
							(update) => received.push(update),
							(_params, requestSignal) => {
								signal = requestSignal;
								return new Promise(() => {});
							},
						);
						yield* prompt(connection, 'go');
						const outcome = yield* Effect.all(
							[
								askOutcome(connection),
								Effect.promise(async () => {
									while (signal === undefined) await Bun.sleep(5);
									const before = {
										aborted: signal.aborted,
										inFlight: connection.hasInFlightPermissions('root'),
									};
									connection.cancelPermissions('root');
									return {
										...before,
										abortedAfter: signal.aborted,
										inFlightAfter: connection.hasInFlightPermissions('root'),
									};
								}),
							],
							{ concurrency: 'unbounded' },
						);
						return outcome;
					}),
				),
			);

			expect(result[0]).toEqual({ outcome: 'cancelled' });
			expect(result[1]).toEqual({
				aborted: false,
				inFlight: true,
				abortedAfter: true,
				inFlightAfter: false,
			});
		});

		test('cancels instead of auto-approving once the ask turn has unregistered', async () => {
			const outcomes = await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const connection = yield* connect(true);
						const received: Array<SessionUpdate> = [];
						const listener = (update: SessionUpdate) => received.push(update);
						const unregister = connection.registerListener(
							'root',
							listener,
							allow,
						);
						yield* prompt(connection, 'go');
						const asked = yield* askOutcome(connection);
						unregister();
						connection.registerListener('root', listener, allow)();
						const orphaned = yield* askOutcome(connection);
						// A turn registering without a handler is auto-approve again.
						connection.registerListener('root', listener);
						const auto = yield* askOutcome(connection);
						return [asked, orphaned, auto];
					}),
				),
			);

			expect(outcomes).toEqual([
				{ outcome: 'selected', optionId: 'allow' },
				{ outcome: 'cancelled' },
				{ outcome: 'selected', optionId: 'allow' },
			]);
		});

		test('an old turn unregistering leaves the next turn handler and listener in place', async () => {
			const outcomes = await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const connection = yield* connect(true);
						const first: Array<SessionUpdate> = [];
						const second: Array<SessionUpdate> = [];
						const unregisterFirst = connection.registerListener(
							'root',
							(update) => first.push(update),
							async () => ({ outcome: { outcome: 'cancelled' } }),
						);
						connection.registerListener(
							'root',
							(update) => second.push(update),
							async () => ({
								outcome: { outcome: 'selected', optionId: 'allow' },
							}),
						);
						yield* prompt(connection, 'go');
						unregisterFirst();
						const outcome = yield* askOutcome(connection);
						return { outcome, firstCount: first.length };
					}),
				),
			);

			expect(outcomes.outcome).toEqual({
				outcome: 'selected',
				optionId: 'allow',
			});
			expect(outcomes.firstCount).toBe(0);
		});
	});
});
