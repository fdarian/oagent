/**
 * Minimal ACP agent subprocess for tests; each prompt replies with its pid.
 * A prompt with the text `wait-for-steer` stays in flight until a
 * `_session/steering` request arrives, then answers the steered text.
 * Set `TEST_ACP_NO_STEERING=1` to omit the steering capability.
 * Set `TEST_ACP_MODELS=a,b` to report a model config option (first is the
 * default) and append the session's model to each reply as `<pid>:<model>`.
 * Set `TEST_ACP_MODEL_CONFIG_ID=x` to name that option `x` instead of `model`;
 * setting `model` then fails like an adapter rejecting an unknown option.
 * Selecting the model `unavailable-model` always fails.
 * Set `TEST_ACP_FORK=1` to advertise `session/fork` and `session/load`.
 * A prompt with the text `request-permission` asks the client for permission
 * (options `allow` as allow_once, `reject` as reject_once) and replies
 * `permission: selected <optionId>` or `permission: cancelled`.
 * A prompt with the text `report-meta` replies with the JSON of the `_meta`
 * the session's newSession or loadSession request carried.
 * Set `TEST_ACP_AGENTS_FILE` to a file holding `a,b` to report an `agent` config
 * option. Like the Claude adapter, it falls back to `default` when `_meta` names
 * an unlisted agent, and a session keeps its agents until `session/close`.
 * A prompt with the text `report-mode` replies with the mode set on the session.
 * A prompt with the text `announce-remote-control` first sends the Claude
 * adapter's Remote Control announcement, naming the URL in
 * `TEST_ACP_REMOTE_CONTROL_URL`.
 * A prompt with the text `fail-remote-control` first sends the adapter's
 * "Could not start Remote Control" message, `fail-remote-control-no-url` its
 * "connected" message without a URL.
 * A prompt with the text `remote-human-message` first sends the announcement,
 * then a live `user_message_chunk` as if typed on claude.ai, then model text.
 * A prompt with the text `unsolicited-turn` replies, then 100ms later runs a
 * turn nobody prompted on the same session, as the Claude adapter does for a
 * message typed on claude.ai: a live `user_message_chunk`, an
 * `agent_message_chunk` and the closing `usage_update` with `cost` and
 * `_meta['_claude/origin']`.
 */
import { readFileSync } from 'node:fs';
import {
	AgentSideConnection,
	ndJsonStream,
	PROTOCOL_VERSION,
} from '@agentclientprotocol/sdk';

const output = new WritableStream<Uint8Array>({
	write: (chunk) => {
		process.stdout.write(chunk);
	},
});

const models = (process.env.TEST_ACP_MODELS ?? '')
	.split(',')
	.filter((model) => model !== '');
const modelConfigId = process.env.TEST_ACP_MODEL_CONFIG_ID ?? 'model';
const sessionModels = new Map<string, string>();

const agentsFile = process.env.TEST_ACP_AGENTS_FILE;
const sessionAgentNames = new Map<string, ReadonlyArray<string>>();
const agentNamesOf = (sessionId: string): ReadonlyArray<string> => {
	const known = sessionAgentNames.get(sessionId);
	if (known !== undefined) return known;
	const names =
		agentsFile === undefined ? [] : readFileSync(agentsFile, 'utf8').split(',');
	sessionAgentNames.set(sessionId, names);
	return names;
};
const sessionModes = new Map<string, string>();
const sessionMetas = new Map<string, unknown>();

const currentAgent = (sessionId: string) => {
	const meta = sessionMetas.get(sessionId) as
		| { claudeCode?: { options?: { agent?: string } } }
		| undefined;
	const requested = meta?.claudeCode?.options?.agent;
	return requested !== undefined && agentNamesOf(sessionId).includes(requested)
		? requested
		: 'default';
};

const agentOptionsFor = (sessionId: string) =>
	agentNamesOf(sessionId).length === 0
		? []
		: [
				{
					id: 'agent',
					name: 'Agent',
					type: 'select' as const,
					currentValue: currentAgent(sessionId),
					options: ['default', ...agentNamesOf(sessionId)].map((agent) => ({
						value: agent,
						name: agent,
					})),
				},
			];

const modelOptionsFor = (sessionId: string) =>
	models.length === 0
		? []
		: [
				{
					id: modelConfigId,
					name: 'Model',
					category: 'model',
					type: 'select' as const,
					currentValue: sessionModels.get(sessionId) ?? models[0] ?? '',
					options: models.map((model) => ({ value: model, name: model })),
				},
			];

const configOptionsFor = (sessionId: string) => {
	const options = [
		...modelOptionsFor(sessionId),
		...agentOptionsFor(sessionId),
	];
	return options.length === 0 ? undefined : options;
};

const inFlight = new Map<string, (steeredText: string) => Promise<void>>();
const cancelInFlight = new Map<string, () => void>();

new AgentSideConnection(
	(conn) => ({
		initialize: async () => ({
			protocolVersion: PROTOCOL_VERSION,
			agentCapabilities:
				process.env.TEST_ACP_FORK === '1'
					? { loadSession: true, sessionCapabilities: { fork: {} } }
					: {},
			...(process.env.TEST_ACP_NO_STEERING === '1'
				? {}
				: { _meta: { steering: { supported: true } } }),
		}),
		newSession: async (params) => {
			const sessionId = crypto.randomUUID();
			sessionMetas.set(sessionId, params._meta);
			return { sessionId, configOptions: configOptionsFor(sessionId) };
		},
		loadSession: async (params) => {
			sessionMetas.set(params.sessionId, params._meta);
			return { configOptions: configOptionsFor(params.sessionId) };
		},
		closeSession: async (params) => {
			sessionAgentNames.delete(params.sessionId);
			return {};
		},
		unstable_forkSession: async (params) => {
			const sessionId = crypto.randomUUID();
			const model = sessionModels.get(params.sessionId);
			if (model !== undefined) sessionModels.set(sessionId, model);
			return { sessionId };
		},
		setSessionConfigOption: async (params) => {
			if (params.value === 'unavailable-model') {
				throw new Error('Model is not supported in this version');
			}
			if (params.configId === modelConfigId) {
				sessionModels.set(params.sessionId, String(params.value));
			} else if (params.configId === 'model') {
				throw new Error('Unknown config option: model');
			} else if (params.configId === 'mode') {
				sessionModes.set(params.sessionId, String(params.value));
			}
			return { configOptions: configOptionsFor(params.sessionId) ?? [] };
		},
		authenticate: async () => ({}),
		cancel: async (params) => {
			cancelInFlight.get(params.sessionId)?.();
		},
		extMethod: async (method, params) => {
			if (method !== '_session/steering') {
				throw new Error(`Unhandled extension method: ${method}`);
			}
			const sessionId = String(params.sessionId);
			const prompt = params.prompt as Array<{ text: string }>;
			const answer = inFlight.get(sessionId);
			if (answer === undefined) {
				return { outcome: 'promptRequired', reason: 'noRunningTurn' };
			}
			await answer(prompt.map((block) => block.text).join(''));
			return { outcome: 'injected' };
		},
		prompt: async (params) => {
			const first = params.prompt[0];
			if (first?.type === 'text' && first.text === 'wait-for-steer') {
				const steered = Promise.withResolvers<void>();
				inFlight.set(params.sessionId, async (steeredText) => {
					await conn.sessionUpdate({
						sessionId: params.sessionId,
						update: {
							sessionUpdate: 'agent_message_chunk',
							content: { type: 'text', text: `steered:${steeredText}` },
						},
					});
					steered.resolve();
				});
				cancelInFlight.set(params.sessionId, steered.resolve);
				await steered.promise;
				inFlight.delete(params.sessionId);
				cancelInFlight.delete(params.sessionId);
				return { stopReason: 'end_turn' };
			}
			if (first?.type === 'text' && first.text === 'unsolicited-turn') {
				setTimeout(async () => {
					await conn.sessionUpdate({
						sessionId: params.sessionId,
						update: {
							sessionUpdate: 'user_message_chunk',
							messageId: crypto.randomUUID(),
							content: { type: 'text', text: 'typed on claude.ai' },
						},
					});
					await conn.sessionUpdate({
						sessionId: params.sessionId,
						update: {
							sessionUpdate: 'agent_message_chunk',
							messageId: crypto.randomUUID(),
							content: { type: 'text', text: 'answered remotely' },
						},
					});
					await conn.sessionUpdate({
						sessionId: params.sessionId,
						update: {
							sessionUpdate: 'usage_update',
							used: 10,
							size: 100,
							cost: { amount: 0.01, currency: 'USD' },
							_meta: { '_claude/origin': { kind: 'human' } },
						},
					});
				}, 100);
				return { stopReason: 'end_turn' };
			}
			if (first?.type === 'text' && first.text === 'report-mode') {
				await conn.sessionUpdate({
					sessionId: params.sessionId,
					update: {
						sessionUpdate: 'agent_message_chunk',
						content: {
							type: 'text',
							text: String(sessionModes.get(params.sessionId)),
						},
					},
				});
				return { stopReason: 'end_turn' };
			}
			if (first?.type === 'text' && first.text === 'report-meta') {
				await conn.sessionUpdate({
					sessionId: params.sessionId,
					update: {
						sessionUpdate: 'agent_message_chunk',
						content: {
							type: 'text',
							text: JSON.stringify(sessionMetas.get(params.sessionId) ?? null),
						},
					},
				});
				return { stopReason: 'end_turn' };
			}
			if (
				first?.type === 'text' &&
				(first.text === 'fail-remote-control' ||
					first.text === 'fail-remote-control-no-url')
			) {
				await conn.sessionUpdate({
					sessionId: params.sessionId,
					update: {
						sessionUpdate: 'agent_message_chunk',
						content: {
							type: 'text',
							text:
								first.text === 'fail-remote-control'
									? "\n\n> **Could not start Remote Control:** Remote Control requires a claude.ai subscription. Run 'claude auth login' to sign in.\n\n"
									: '\n\n> **Remote Control connected:** Claude Code did not return a session URL.\n\n',
						},
					},
				});
				await conn.sessionUpdate({
					sessionId: params.sessionId,
					update: {
						sessionUpdate: 'agent_message_chunk',
						messageId: crypto.randomUUID(),
						content: { type: 'text', text: 'done' },
					},
				});
				return { stopReason: 'end_turn' };
			}
			if (
				first?.type === 'text' &&
				(first.text === 'announce-remote-control' ||
					first.text === 'remote-human-message')
			) {
				await conn.sessionUpdate({
					sessionId: params.sessionId,
					update: {
						sessionUpdate: 'agent_message_chunk',
						content: {
							type: 'text',
							text: `\n\n> **Remote Control connected:** Continue this session from claude.ai/code or the Claude mobile app: ${process.env.TEST_ACP_REMOTE_CONTROL_URL}\n> Run /remote-control off to disconnect.\n\n`,
						},
					},
				});
				if (first.text === 'remote-human-message') {
					await conn.sessionUpdate({
						sessionId: params.sessionId,
						update: {
							sessionUpdate: 'user_message_chunk',
							messageId: crypto.randomUUID(),
							content: { type: 'text', text: 'typed on claude.ai' },
						},
					});
				}
				await conn.sessionUpdate({
					sessionId: params.sessionId,
					update: {
						sessionUpdate: 'agent_message_chunk',
						messageId: crypto.randomUUID(),
						content: { type: 'text', text: 'done' },
					},
				});
				return { stopReason: 'end_turn' };
			}
			if (first?.type === 'text' && first.text === 'request-permission') {
				const response = await conn.requestPermission({
					sessionId: params.sessionId,
					toolCall: { toolCallId: 'tool-1', title: 'Run ls', kind: 'execute' },
					options: [
						{ optionId: 'allow', name: 'Allow', kind: 'allow_once' },
						{ optionId: 'reject', name: 'Reject', kind: 'reject_once' },
					],
				});
				await conn.sessionUpdate({
					sessionId: params.sessionId,
					update: {
						sessionUpdate: 'agent_message_chunk',
						content: {
							type: 'text',
							text:
								response.outcome.outcome === 'selected'
									? `permission: selected ${response.outcome.optionId}`
									: 'permission: cancelled',
						},
					},
				});
				return { stopReason: 'end_turn' };
			}
			await conn.sessionUpdate({
				sessionId: params.sessionId,
				update: {
					sessionUpdate: 'agent_message_chunk',
					content: {
						type: 'text',
						text:
							models.length === 0
								? String(process.pid)
								: `${process.pid}:${sessionModels.get(params.sessionId) ?? models[0]}`,
					},
				},
			});
			return { stopReason: 'end_turn' };
		},
	}),
	ndJsonStream(output, Bun.stdin.stream()),
);
