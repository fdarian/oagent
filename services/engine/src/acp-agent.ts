/// <reference types="bun" />
import {
	type Client,
	ClientSideConnection,
	ndJsonStream,
	PROTOCOL_VERSION,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	type SessionConfigOption,
	type SessionConfigSelectGroup,
	type SessionConfigSelectOption,
	type SessionUpdate,
} from '@agentclientprotocol/sdk';
import { Context, Duration, Effect, Layer, RcRef, Schema } from 'effect';
import type { Scope } from 'effect/Scope';
import {
	NativeSubagentRouter,
	rewriteNativeSubagentMessage,
	SUBAGENT_META_KEY,
} from './acp-native-subagents.ts';
import {
	type AcpPermissionHandler,
	type AcpTurnEnvironment,
	AcpTurnFailed,
	type AcpTurnRecovery,
	createAcpTurnRecovery,
} from './acp-turn-recovery.ts';
import type { HarnessCheckResult, HarnessId } from './harness.ts';

type AcpEnv =
	| Record<string, string | undefined>
	| (() => Record<string, string | undefined>);

const killProcessGroup = (pid: number) =>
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

export type AcpAgentConfig = {
	binary: string;
	args: readonly string[];
	clientInfoName: string;
	env?: AcpEnv;
	extensionHandlers?: Record<string, (params: unknown) => Promise<unknown>>;
	/** Advertises native subagent sessions, which the adapter reports per child. */
	nativeSubagents?: boolean;
};

export type { AcpTurnRecovery, TurnCompletion } from './acp-turn-recovery.ts';
export { AcpTurnFailed } from './acp-turn-recovery.ts';

export class AcpSessionError extends Schema.TaggedError<AcpSessionError>()(
	'AcpSessionError',
	{ cause: Schema.Defect() },
) {
	override get message() {
		return String(this.cause);
	}
}

type AcpConnection = {
	conn: ClientSideConnection;
	registerListener: (
		sessionId: string,
		fn: (e: SessionUpdate) => void,
		requestPermission?: AcpPermissionHandler,
	) => () => void;
	/** Receives a session's updates only while no turn listener is registered for it. */
	registerIdleListener: (
		sessionId: string,
		fn: (e: SessionUpdate) => void,
	) => () => void;
	extNotificationHandlers: Map<
		string,
		(method: string, params: unknown) => void
	>;
	agentInfo:
		| Exclude<
				Awaited<ReturnType<ClientSideConnection['initialize']>>['agentInfo'],
				null
		  >
		| undefined;
	agentCapabilities: Awaited<
		ReturnType<ClientSideConnection['initialize']>
	>['agentCapabilities'];
	/** Whether the adapter advertised the `_session/steering` extension. */
	steeringSupported: boolean;
	processExited: Promise<number>;
	close: () => void;
	cancelPermissions: (sessionId: string) => void;
	hasInFlightPermissions: (sessionId: string) => boolean;
};

export class AcpSteerError extends Schema.TaggedError<AcpSteerError>()(
	'AcpSteerError',
	{
		code: Schema.Literals([
			'NOT_RUNNING',
			'UNSUPPORTED_VERSION',
			'DELIVERY_FAILED',
		]),
		message: Schema.String,
		cause: Schema.Defect(),
	},
) {}

export class AcpForkNotSupportedError extends Schema.TaggedError<AcpForkNotSupportedError>()(
	'AcpForkNotSupportedError',
	{},
) {
	override get message() {
		return 'The ACP agent does not advertise session/fork support.';
	}
}

function getRpcMessage(cause: unknown): string | undefined {
	if (typeof cause !== 'object' || cause === null) return undefined;
	const error = cause as Record<string, unknown>;
	if (typeof error.data === 'object' && error.data !== null) {
		const data = error.data as Record<string, unknown>;
		if (typeof data.message === 'string') return data.message;
	}
	return typeof error.message === 'string' ? error.message : undefined;
}

function isSelectGroup(
	opt: SessionConfigSelectOption | SessionConfigSelectGroup,
): opt is SessionConfigSelectGroup {
	return 'group' in opt;
}

function extractModelIds(
	opts: Array<SessionConfigSelectOption> | Array<SessionConfigSelectGroup>,
): Array<{ id: string }> {
	const ids: Array<{ id: string }> = [];
	for (const item of opts) {
		if (isSelectGroup(item)) {
			for (const o of item.options) {
				ids.push({ id: o.value });
			}
		} else {
			ids.push({ id: item.value });
		}
	}
	return ids;
}

export function extractSelectOptions(
	configOptions: ReadonlyArray<SessionConfigOption> | null | undefined,
	configId: string,
): ReadonlyArray<{ value: string; label: string }> {
	if (configOptions === undefined || configOptions === null) return [];
	const option = configOptions.find((entry) => entry.id === configId);
	if (option === undefined || option.type !== 'select') return [];

	const choices: Array<{ value: string; label: string }> = [];
	for (const item of option.options) {
		if (isSelectGroup(item)) {
			for (const grouped of item.options) {
				choices.push({ value: grouped.value, label: grouped.name });
			}
			continue;
		}
		choices.push({ value: item.value, label: item.name });
	}
	return choices;
}

function findModelSelectOption(
	configOptions: ReadonlyArray<SessionConfigOption> | null | undefined,
) {
	const modelOption =
		configOptions?.find((option) => option.category === 'model') ??
		configOptions?.find((option) => option.id === 'model');
	return modelOption === undefined || modelOption.type !== 'select'
		? undefined
		: modelOption;
}

function extractSessionModelIds(
	configOptions: ReadonlyArray<SessionConfigOption> | null | undefined,
): ReadonlyArray<string> | undefined {
	const modelOption = findModelSelectOption(configOptions);
	if (modelOption === undefined) return undefined;
	return extractModelIds(modelOption.options).map((model) => model.id);
}

/** The id the adapter gave its model option, which need not be `model`. */
function extractSessionModelConfigId(
	configOptions: ReadonlyArray<SessionConfigOption> | null | undefined,
): string | undefined {
	return findModelSelectOption(configOptions)?.id;
}

function extractSessionCurrentModel(
	configOptions: ReadonlyArray<SessionConfigOption> | null | undefined,
): string | undefined {
	return findModelSelectOption(configOptions)?.currentValue;
}

const AGENT_CONFIG_ID = 'agent';

function extractCurrentAgent(
	configOptions: ReadonlyArray<SessionConfigOption> | null | undefined,
): string | undefined {
	const option = configOptions?.find((entry) => entry.id === AGENT_CONFIG_ID);
	return option?.type === 'select' ? option.currentValue : undefined;
}

export type AcpModeOption = {
	readonly id: string;
	readonly name: string;
	readonly description?: string;
};

export type AcpSessionCatalog = {
	readonly models: ReadonlyArray<{ id: string }>;
	readonly modes: ReadonlyArray<AcpModeOption>;
};

export type AcpConfigOption = {
	configId: string;
	value: string;
};

type AcpTurnSessionResult = {
	readonly sessionId: string;
	readonly availableModels: ReadonlyArray<string> | undefined;
	readonly currentModel: string | undefined;
	/** Undefined when the adapter reports no model option. */
	readonly modelConfigId: string | undefined;
	readonly availableModes: ReadonlyArray<AcpModeOption>;
	readonly currentAgent: string | undefined;
	readonly availableAgents: ReadonlyArray<string>;
};

function extractModeOptions(
	configOptions: ReadonlyArray<SessionConfigOption> | null | undefined,
): ReadonlyArray<AcpModeOption> {
	if (configOptions === undefined || configOptions === null) return [];
	const modeOption = configOptions.find((option) => option.id === 'mode');
	if (modeOption === undefined || modeOption.type !== 'select') return [];

	const modes: Array<AcpModeOption> = [];
	for (const item of modeOption.options) {
		const options = isSelectGroup(item) ? item.options : [item];
		for (const option of options) {
			modes.push({
				id: option.value,
				name: option.name,
				...(option.description === undefined || option.description === null
					? {}
					: { description: option.description }),
			});
		}
	}
	return modes;
}

function getConfigOptionHint(
	configOption: AcpConfigOption,
	sessionResult: AcpTurnSessionResult,
): string | undefined {
	if (configOption.configId === 'mode') {
		if (sessionResult.availableModes.length === 0) return undefined;
		return ` — available modes: ${sessionResult.availableModes
			.slice(0, 10)
			.map((mode) => mode.id)
			.join(', ')}`;
	}

	if (configOption.configId === 'model') {
		if (
			sessionResult.availableModels === undefined ||
			sessionResult.availableModels.length === 0
		) {
			return undefined;
		}
		return ` — available models: ${sessionResult.availableModels.slice(0, 10).join(', ')}`;
	}

	return undefined;
}

function isSteeringSupported(initializeResponse: {
	_meta?: { [key: string]: unknown } | null;
}): boolean {
	const steering = initializeResponse._meta?.steering;
	return (
		typeof steering === 'object' &&
		steering !== null &&
		'supported' in steering &&
		steering.supported === true
	);
}

const STEERING_METHOD = '_session/steering';

export function createAcpConnection(
	config: AcpAgentConfig,
): Effect.Effect<AcpConnection, AcpSessionError, Scope> {
	return Effect.gen(function* () {
		const subprocess = yield* Effect.acquireRelease(
			Effect.try({
				try: () => {
					const transport = {
						controller: undefined as
							| TransformStreamDefaultController<Uint8Array>
							| undefined,
					};
					const transform = new TransformStream<Uint8Array, Uint8Array>({
						start: (controller) => {
							transport.controller = controller;
						},
					});
					const configuredEnv =
						config.env === undefined
							? undefined
							: typeof config.env === 'function'
								? config.env()
								: config.env;
					const env =
						configuredEnv === undefined
							? undefined
							: { ...process.env, ...configuredEnv };
					const proc = Bun.spawn([config.binary, ...config.args], {
						stdin: transform.readable,
						stdout: 'pipe',
						stderr: 'inherit',
						cwd: process.cwd(),
						env,
						detached: true,
					});
					return { transform, proc, transport };
				},
				catch: (cause) =>
					new AcpSessionError({
						cause: new Error(
							`Could not start ACP adapter \`${config.binary}\`: ${cause instanceof Error ? cause.message : String(cause)}`,
							{ cause },
						),
					}),
			}),
			(resources) =>
				Effect.gen(function* () {
					yield* Effect.sync(() => resources.transport.controller?.terminate());
					yield* Effect.tryPromise({
						try: () => resources.proc.exited,
						catch: (cause) => cause,
					}).pipe(
						Effect.timeoutOption(3_000),
						Effect.catch((cause) =>
							Effect.logWarning('ACP exit wait failed', cause),
						),
					);
					yield* killProcessGroup(resources.proc.pid);
				}),
		);

		const wireStream = ndJsonStream(
			subprocess.transform.writable,
			subprocess.proc.stdout,
		);
		const stream =
			config.nativeSubagents === true
				? {
						writable: wireStream.writable,
						readable: wireStream.readable.pipeThrough(
							new TransformStream({
								transform: (message, controller) => {
									controller.enqueue(rewriteNativeSubagentMessage(message));
								},
							}),
						),
					}
				: wireStream;

		const listeners = new Map<string, (e: SessionUpdate) => void>();
		const idleListeners = new Map<string, (e: SessionUpdate) => void>();
		const cancelledSessions = new Set<string>();
		/**
		 * Updates of a root session that reached neither a turn nor an idle
		 * listener, held for the idle listener that registers next: a watcher
		 * attaches asynchronously after a turn ends, and a message typed on
		 * claude.ai in that gap must not be lost.
		 */
		const unclaimedUpdates = new Map<string, Array<SessionUpdate>>();
		const UNCLAIMED_UPDATES_CAP = 500;
		/**
		 * Root sessions a turn listener has registered for on this connection, so
		 * their updates are kept after the turn instead of dropped.
		 */
		const knownSessions = new Set<string>();
		/** One per registering turn, so a finished turn never touches the next one's. */
		type PermissionRegistration = {
			handler: AcpPermissionHandler;
			inFlight: Set<() => void>;
		};
		const permissionRegistrations = new Map<string, PermissionRegistration>();
		/**
		 * Root sessions whose latest turn answers permissions itself. Kept after
		 * the turn ends so a native subagent outliving it is refused, not
		 * auto-approved.
		 */
		const askSessions = new Set<string>();
		const subagents = new NativeSubagentRouter(
			(sessionId) =>
				listeners.has(sessionId) ||
				idleListeners.has(sessionId) ||
				knownSessions.has(sessionId),
		);
		const extNotificationHandlers = new Map<
			string,
			(method: string, params: unknown) => void
		>();

		/**
		 * The agent awaits each permission answer before its prompt can finish, so
		 * a cancel or an ended turn must answer the pending ones itself.
		 */
		const cancelInFlightPermissions = (
			registration: PermissionRegistration,
		) => {
			const cancellers = [...registration.inFlight];
			registration.inFlight.clear();
			for (const cancel of cancellers) cancel();
		};

		const delegatePermission = (
			registration: PermissionRegistration,
			params: RequestPermissionRequest,
		) =>
			new Promise<RequestPermissionResponse>((resolve, reject) => {
				const controller = new AbortController();
				const cancel = () => {
					controller.abort();
					resolve({ outcome: { outcome: 'cancelled' } });
				};
				registration.inFlight.add(cancel);
				registration
					.handler(params, controller.signal)
					.then(resolve, reject)
					.finally(() => registration.inFlight.delete(cancel));
			});

		const registerListener = (
			sessionId: string,
			fn: (e: SessionUpdate) => void,
			requestPermission?: AcpPermissionHandler,
		) => {
			listeners.set(sessionId, fn);
			cancelledSessions.delete(sessionId);
			knownSessions.add(sessionId);
			unclaimedUpdates.delete(sessionId);
			const registration: PermissionRegistration | undefined =
				requestPermission === undefined
					? undefined
					: { handler: requestPermission, inFlight: new Set() };
			if (registration === undefined) {
				permissionRegistrations.delete(sessionId);
				askSessions.delete(sessionId);
			} else {
				permissionRegistrations.set(sessionId, registration);
				askSessions.add(sessionId);
			}
			return () => {
				if (listeners.get(sessionId) === fn) {
					listeners.delete(sessionId);
					// A cancel only applies to its own turn; later turns on the session
					// (ones nobody prompted included) must still get permission prompts.
					cancelledSessions.delete(sessionId);
				}
				if (registration === undefined) return;
				if (permissionRegistrations.get(sessionId) === registration) {
					permissionRegistrations.delete(sessionId);
				}
				cancelInFlightPermissions(registration);
			};
		};

		const registerIdleListener = (
			sessionId: string,
			fn: (e: SessionUpdate) => void,
		) => {
			idleListeners.set(sessionId, fn);
			const unclaimed = unclaimedUpdates.get(sessionId);
			unclaimedUpdates.delete(sessionId);
			if (unclaimed !== undefined) for (const update of unclaimed) fn(update);
			return () => {
				if (idleListeners.get(sessionId) === fn)
					idleListeners.delete(sessionId);
			};
		};

		const conn = new ClientSideConnection(
			(): Client => ({
				sessionUpdate: async (params) => {
					const routed = subagents.route(params.sessionId, params.update);
					if (routed === undefined) return;
					const listener =
						listeners.get(routed.rootSessionId) ??
						idleListeners.get(routed.rootSessionId);
					if (listener !== undefined) {
						listener(routed.update);
						return;
					}
					const held = unclaimedUpdates.get(routed.rootSessionId) ?? [];
					held.push(routed.update);
					if (held.length > UNCLAIMED_UPDATES_CAP) held.shift();
					unclaimedUpdates.set(routed.rootSessionId, held);
				},
				requestPermission: async (params) => {
					const rootSessionId = subagents.rootOf(params.sessionId);
					if (cancelledSessions.has(rootSessionId))
						return { outcome: { outcome: 'cancelled' } };
					const registration = permissionRegistrations.get(rootSessionId);
					if (registration !== undefined)
						return delegatePermission(registration, params);
					if (askSessions.has(rootSessionId))
						return { outcome: { outcome: 'cancelled' } };
					const allowAlways = params.options.find(
						(opt) => opt.kind === 'allow_always',
					);
					if (allowAlways !== undefined) {
						return {
							outcome: {
								outcome: 'selected',
								optionId: allowAlways.optionId,
							},
						};
					}
					const allowOnce = params.options.find(
						(opt) => opt.kind === 'allow_once',
					);
					if (allowOnce !== undefined) {
						return {
							outcome: {
								outcome: 'selected',
								optionId: allowOnce.optionId,
							},
						};
					}
					return { outcome: { outcome: 'cancelled' } };
				},

				extMethod: async (method, params) => {
					const handler = config.extensionHandlers?.[method];
					if (handler !== undefined) {
						return (await handler(params)) as Record<string, unknown>;
					}
					throw new Error(`Unhandled extension method: ${method}`);
				},
				extNotification: async (method, params) => {
					const sid =
						typeof params === 'object' && params !== null
							? (params as Record<string, unknown>).sessionId
							: undefined;
					if (typeof sid === 'string') {
						const h = extNotificationHandlers.get(subagents.rootOf(sid));
						if (h !== undefined) {
							h(method, params);
							return;
						}
					}
					if (extNotificationHandlers.size === 1) {
						const h = extNotificationHandlers.values().next().value;
						if (h !== undefined) {
							h(method, params);
						}
					}
				},
			}),
			stream,
		);

		const initializeResponse = yield* Effect.tryPromise({
			try: () =>
				conn.initialize({
					protocolVersion: PROTOCOL_VERSION,
					clientCapabilities: {
						terminal: false,
						...(config.nativeSubagents === true ? { subagents: {} } : {}),
					},
					clientInfo: { name: config.clientInfoName, version: '0.1.0' },
				}),
			catch: (cause) => new AcpSessionError({ cause }),
		});
		const agentInfo =
			initializeResponse.agentInfo === null
				? undefined
				: initializeResponse.agentInfo;

		return {
			conn,
			registerListener,
			registerIdleListener,
			extNotificationHandlers,
			agentInfo,
			agentCapabilities: initializeResponse.agentCapabilities,
			steeringSupported: isSteeringSupported(initializeResponse),
			processExited: subprocess.proc.exited,
			close: () => {
				Effect.runSync(killProcessGroup(subprocess.proc.pid));
			},
			cancelPermissions: (sessionId: string) => {
				cancelledSessions.add(sessionId);
				const registration = permissionRegistrations.get(sessionId);
				if (registration !== undefined) cancelInFlightPermissions(registration);
			},
			hasInFlightPermissions: (sessionId: string) => {
				const registration = permissionRegistrations.get(sessionId);
				return registration !== undefined && registration.inFlight.size > 0;
			},
		};
	});
}

export type AcpProbeInfo = {
	agentName?: string;
	agentVersion?: string;
};

/** Performs the ACP handshake and disposes the subprocess when it completes. */
export function probeAcpConnection(
	config: AcpAgentConfig,
	timeoutMs = 15_000,
): Effect.Effect<AcpProbeInfo, AcpSessionError, never> {
	return Effect.scoped(
		Effect.gen(function* () {
			const connection = yield* createAcpConnection(config).pipe(
				Effect.timeout(timeoutMs),
				Effect.mapError((cause) =>
					cause instanceof AcpSessionError
						? cause
						: new AcpSessionError({ cause }),
				),
			);
			const agentInfo = connection.agentInfo;
			return {
				agentName:
					agentInfo === undefined || agentInfo === null
						? undefined
						: agentInfo.name,
				agentVersion:
					agentInfo === undefined || agentInfo === null
						? undefined
						: agentInfo.version,
			};
		}),
	);
}

export function checkAcpConnection(
	backend: HarnessId,
	config: AcpAgentConfig,
): Effect.Effect<HarnessCheckResult, never, never> {
	return probeAcpConnection(config).pipe(
		Effect.map((info) => ({ backend, ok: true as const, ...info })),
		Effect.catchTag('AcpSessionError', (error) =>
			Effect.succeed({
				backend,
				ok: false as const,
				message: error.message,
			}),
		),
	);
}

/**
 * The text of an ACP turn's final answer: agent text after the last tool call,
 * leaving out subagent output.
 */
export function createTurnTextBuffer() {
	let buffer = '';
	let afterToolCall = false;
	return {
		observe: (update: SessionUpdate) => {
			if (isSubagentUpdate(update)) return;
			if (update.sessionUpdate === 'tool_call') afterToolCall = true;
			if (
				update.sessionUpdate === 'agent_message_chunk' &&
				update.content.type === 'text'
			) {
				if (afterToolCall) {
					buffer = '';
					afterToolCall = false;
				}
				buffer += update.content.text;
			}
		},
		text: () => buffer,
	};
}

/** Whether the update came from a subagent, by native session or by its tool call. */
function isSubagentUpdate(update: SessionUpdate): boolean {
	const meta = update._meta;
	if (meta === undefined || meta === null) return false;
	if (SUBAGENT_META_KEY in meta) return true;
	const claudeCode = meta.claudeCode;
	if (typeof claudeCode !== 'object' || claudeCode === null) return false;
	const parentToolUseId = (claudeCode as Record<string, unknown>)
		.parentToolUseId;
	if (typeof parentToolUseId !== 'string') return false;
	return !('toolCallId' in update) || update.toolCallId !== parentToolUseId;
}

export function runAcpTurn(
	env: AcpTurnEnvironment,
	input: {
		prompt: string;
		model?: string;
		reasoningEffort?: string;
		mode?: string;
		/** The agent `sessionMeta` selects; the turn fails unless the session reports it as current. */
		agent?: string;
		setUnlistedMode?: (input: {
			sessionId: string;
			mode: string;
		}) => Effect.Effect<void, AcpTurnFailed>;
		beforePrompt?: (sessionId: string) => Effect.Effect<void, AcpTurnFailed>;
		sessionId?: string;
		cwd: string;
		onSessionId?: (sessionId: string) => void;
		/** Reports the model the adapter's `session/new` or `session/load` says is current, when it reports one. */
		onSessionModel?: (model: string) => void;
		onEvent?: (event: SessionUpdate) => void;
		onExtensionEvent?: (method: string, params: unknown) => void;
		/** Answers permission requests; without it the turn auto-approves them. */
		requestPermission?: AcpPermissionHandler;
		onPromptDispatch?: () => void;
		/**
		 * Called once the turn's ACP session exists. `currentConnection` follows
		 * mid-turn reconnects; the returned function is called when the turn ends.
		 */
		onTurnActive?: (
			sessionId: string,
			currentConnection: () => AcpTurnEnvironment,
		) => () => void;
		skipModelSet?: boolean;
		configOptions?: ReadonlyArray<AcpConfigOption>;
		sessionMeta?: Record<string, unknown>;
		recovery?: AcpTurnRecovery;
	},
) {
	return Effect.scoped(
		Effect.gen(function* () {
			const turnText = createTurnTextBuffer();
			const recoveryController = yield* createAcpTurnRecovery({
				env,
				cwd: input.cwd,
				sessionMeta: input.sessionMeta,
				initialSessionLoad: input.sessionId !== undefined,
				recovery: input.recovery,
				onEvent: (update) => {
					if (input.onEvent !== undefined) input.onEvent(update);
					turnText.observe(update);
				},
				onExtensionEvent: input.onExtensionEvent,
				requestPermission: input.requestPermission,
			});

			const turn = Effect.gen(function* () {
				const sessionResult: AcpTurnSessionResult = yield* (() => {
					if (input.sessionId !== undefined) {
						const sid = input.sessionId;
						return recoveryController.loadSession(sid).pipe(
							Effect.map((res) => ({
								sessionId: sid,
								availableModels: extractSessionModelIds(res.configOptions),
								currentModel: extractSessionCurrentModel(res.configOptions),
								modelConfigId: extractSessionModelConfigId(res.configOptions),
								availableModes: extractModeOptions(res.configOptions),
								currentAgent: extractCurrentAgent(res.configOptions),
								availableAgents: extractSelectOptions(
									res.configOptions,
									AGENT_CONFIG_ID,
								).map((option) => option.value),
							})),
						);
					}
					return Effect.tryPromise({
						try: () =>
							env.conn.newSession({
								cwd: input.cwd,
								mcpServers: [],
								_meta: input.sessionMeta,
							}),
						catch: (cause) => new AcpSessionError({ cause }),
					})
						.pipe(
							Effect.map((res) => ({
								sessionId: res.sessionId,
								availableModels: extractSessionModelIds(res.configOptions),
								currentModel: extractSessionCurrentModel(res.configOptions),
								modelConfigId: extractSessionModelConfigId(res.configOptions),
								availableModes: extractModeOptions(res.configOptions),
								currentAgent: extractCurrentAgent(res.configOptions),
								availableAgents: extractSelectOptions(
									res.configOptions,
									AGENT_CONFIG_ID,
								).map((option) => option.value),
							})),
						)
						.pipe(
							Effect.tap((res) =>
								Effect.sync(() => recoveryController.attach(res.sessionId)),
							),
						);
				})();

				// The Claude adapter silently runs its default agent for a name it
				// can't resolve. Checked before `onSessionId` so a new session that
				// failed here isn't kept for later turns.
				if (
					input.agent !== undefined &&
					sessionResult.currentAgent !== input.agent
				) {
					// Left open, the adapter keeps this session's process running and
					// answers later loads with the same stale agent list.
					yield* Effect.tryPromise(() =>
						env.conn.closeSession({ sessionId: sessionResult.sessionId }),
					).pipe(
						Effect.catch((cause) =>
							Effect.logWarning(
								`Could not close session ${sessionResult.sessionId} after its agent was unavailable`,
								cause,
							),
						),
					);
					const available =
						sessionResult.availableAgents.length === 0
							? 'none'
							: sessionResult.availableAgents.join(', ');
					return yield* new AcpTurnFailed({
						code: 'AGENT_NOT_AVAILABLE',
						message: `Agent "${input.agent}" is not available in ${input.cwd}. Available agents: ${available}.`,
						cause: new Error(
							`The session reported agent ${sessionResult.currentAgent}`,
						),
					});
				}

				const onSessionId = input.onSessionId;
				if (onSessionId !== undefined) {
					yield* Effect.sync(() => onSessionId(sessionResult.sessionId));
				}
				if (
					input.onSessionModel !== undefined &&
					sessionResult.currentModel !== undefined
				) {
					input.onSessionModel(sessionResult.currentModel);
				}
				const onTurnActive = input.onTurnActive;
				if (onTurnActive !== undefined) {
					const unregister = onTurnActive(
						sessionResult.sessionId,
						recoveryController.currentConnection,
					);
					yield* Effect.addFinalizer(() => Effect.sync(unregister));
				}
				if (input.beforePrompt !== undefined) {
					yield* input.beforePrompt(sessionResult.sessionId);
				}

				const configOptions: ReadonlyArray<AcpConfigOption> =
					input.skipModelSet === true
						? []
						: input.configOptions !== undefined
							? input.configOptions
							: [
									...(input.model !== undefined
										? [{ configId: 'model', value: input.model }]
										: []),
									...(input.reasoningEffort !== undefined
										? [
												{
													configId: 'reasoning_effort',
													value: input.reasoningEffort,
												},
											]
										: []),
								];
				const requestedMode =
					configOptions.find((option) => option.configId === 'mode')?.value ??
					input.mode;
				// Callers address the model option as `model`; the adapter may have
				// named it differently.
				const adapterConfigId = (configOption: AcpConfigOption) =>
					configOption.configId === 'model' &&
					sessionResult.modelConfigId !== undefined
						? sessionResult.modelConfigId
						: configOption.configId;
				const setConfigOption = (configOption: AcpConfigOption) =>
					Effect.tryPromise({
						try: () =>
							recoveryController
								.currentConnection()
								.conn.setSessionConfigOption({
									sessionId: sessionResult.sessionId,
									configId: adapterConfigId(configOption),
									value: configOption.value,
								}),
						catch: (cause) => {
							const rpcMessage = getRpcMessage(cause);

							const optionHint = getConfigOptionHint(
								configOption,
								sessionResult,
							);

							const detail =
								rpcMessage !== undefined
									? rpcMessage
									: 'setConfigOption failed';
							const message =
								optionHint === undefined ? detail : `${detail}${optionHint}`;

							return new AcpTurnFailed({
								code: 'SET_CONFIG_OPTION',
								message,
								cause,
							});
						},
					});
				for (const configOption of configOptions) {
					if (configOption.configId === 'mode') continue;
					yield* setConfigOption(configOption);
				}
				if (requestedMode !== undefined) {
					const modeIsListed = sessionResult.availableModes.some(
						(mode) => mode.id === requestedMode,
					);
					if (
						sessionResult.availableModes.length > 0 &&
						!modeIsListed &&
						input.setUnlistedMode !== undefined
					) {
						yield* input.setUnlistedMode({
							sessionId: sessionResult.sessionId,
							mode: requestedMode,
						});
					} else {
						yield* setConfigOption({ configId: 'mode', value: requestedMode });
					}
				}

				const response = yield* recoveryController.runPrompt(
					input.prompt,
					input.onPromptDispatch,
				);
				return { sessionResult, response };
			}).pipe(Effect.ensuring(recoveryController.cleanup));

			const completed = yield* turn;
			return {
				sessionId: completed.sessionResult.sessionId,
				text: turnText.text(),
				stopReason: completed.response.stopReason,
			};
		}),
	);
}

export function forkAcpSession(
	env: {
		conn: ClientSideConnection;
		agentCapabilities:
			| Awaited<
					ReturnType<ClientSideConnection['initialize']>
			  >['agentCapabilities']
			| undefined;
	},
	input: { sessionId: string; cwd: string },
): Effect.Effect<
	{ sessionId: string },
	AcpForkNotSupportedError | AcpSessionError,
	never
> {
	return Effect.gen(function* () {
		const sessionCapabilities = env.agentCapabilities?.sessionCapabilities;
		const forkCapability = sessionCapabilities?.fork;
		if (forkCapability === undefined || forkCapability === null) {
			return yield* new AcpForkNotSupportedError({});
		}
		return yield* Effect.tryPromise({
			try: () =>
				env.conn
					.unstable_forkSession({
						sessionId: input.sessionId,
						cwd: input.cwd,
						mcpServers: [],
					})
					.then((response) => ({ sessionId: response.sessionId })),
			catch: (cause) => new AcpSessionError({ cause }),
		});
	});
}

/** How long a backend's ACP subprocess stays alive after its last turn finishes. */
const IDLE_TIME_TO_LIVE = Duration.minutes(5);
const SESSION_CATALOG_TIMEOUT_MS = 15_000;
const MODEL_CONFIG_CHOICES_TIMEOUT_MS = 15_000;

export function makeAcpAgent(config: AcpAgentConfig) {
	return Effect.gen(function* () {
		// Non-spawning: RcRef only records how to acquire the connection.
		// The subprocess is spawned on the first `RcRef.get`, and killed
		// once the ref count drops to zero and stays there for
		// `IDLE_TIME_TO_LIVE`.
		const cached = { connection: undefined as AcpConnection | undefined };
		const connectionRef: RcRef.RcRef<AcpConnection, AcpSessionError> =
			yield* RcRef.make({
				acquire: Effect.gen(function* () {
					const connection = yield* createAcpConnection(config);
					cached.connection = connection;
					// A harness that dies between turns would otherwise stay cached
					// and fail every later turn. The identity check keeps a stale
					// watcher (e.g. after a mid-turn reconnect) from evicting a
					// newer connection.
					yield* Effect.promise(() => connection.conn.closed).pipe(
						Effect.andThen(
							Effect.suspend(() =>
								cached.connection === connection
									? RcRef.invalidate(connectionRef)
									: Effect.void,
							),
						),
						Effect.forkScoped,
					);
					return connection;
				}),
				idleTimeToLive: IDLE_TIME_TO_LIVE,
			});

		const activeTurns = new Map<string, () => AcpTurnEnvironment>();

		const runTurn = (input: {
			prompt: string;
			model?: string;
			reasoningEffort?: string;
			mode?: string;
			agent?: string;
			setUnlistedMode?: (input: {
				sessionId: string;
				mode: string;
			}) => Effect.Effect<void, AcpTurnFailed>;
			beforePrompt?: (sessionId: string) => Effect.Effect<void, AcpTurnFailed>;
			sessionId?: string;
			cwd: string;
			onSessionId?: (sessionId: string) => void;
			onSessionModel?: (model: string) => void;
			onEvent?: (event: SessionUpdate) => void;
			onExtensionEvent?: (method: string, params: unknown) => void;
			requestPermission?: AcpPermissionHandler;
			onPromptDispatch?: () => void;
			configOptions?: ReadonlyArray<AcpConfigOption>;
			sessionMeta?: Record<string, unknown>;
			recovery?: AcpTurnRecovery;
			/** The session's stored `harness_metadata`; only the owning harness knows its shape. */
			harnessMetadata?: unknown;
			/** Persists a new `harness_metadata` for the session. */
			onHarnessMetadata?: (metadata: unknown) => void;
		}) =>
			Effect.scoped(
				Effect.gen(function* () {
					const env = yield* RcRef.get(connectionRef);
					return yield* runAcpTurn(
						{
							...env,
							createConnection: () => createAcpConnection(config),
							onReconnect: () => RcRef.invalidate(connectionRef),
						},
						{
							...input,
							onTurnActive: (sessionId, currentConnection) => {
								activeTurns.set(sessionId, currentConnection);
								return () => {
									// A newer turn may have taken over the id before this one unwinds.
									if (activeTurns.get(sessionId) === currentConnection) {
										activeTurns.delete(sessionId);
									}
								};
							},
						},
					);
				}),
			);

		/**
		 * Delivers updates of a session between turns, and keeps the adapter
		 * process alive while the caller's scope is open. A running turn's listener
		 * takes precedence; this one is the fallback. The session must already be
		 * loaded on the current connection (a turn just ran on it): a respawned
		 * adapter forwards nothing for a session it has not loaded. Completes when
		 * the connection closes.
		 */
		const watchSession = (input: {
			sessionId: string;
			onUpdate: (update: SessionUpdate) => void;
		}): Effect.Effect<void, AcpSessionError, Scope> =>
			Effect.gen(function* () {
				const env = yield* RcRef.get(connectionRef);
				const unregister = env.registerIdleListener(
					input.sessionId,
					input.onUpdate,
				);
				yield* Effect.addFinalizer(() => Effect.sync(unregister));
				yield* Effect.promise(() => env.conn.closed);
			});

		const steer = (input: { sessionId: string; text: string }) =>
			Effect.gen(function* () {
				const currentConnection = activeTurns.get(input.sessionId);
				if (currentConnection === undefined) {
					return yield* new AcpSteerError({
						code: 'NOT_RUNNING',
						message: `No turn is running for ACP session ${input.sessionId}.`,
						cause: new Error('No active ACP turn'),
					});
				}
				const connection = currentConnection();
				if (connection.steeringSupported !== true) {
					const info = connection.agentInfo;
					const agent =
						info === undefined
							? config.clientInfoName
							: `${info.name} ${info.version}`;
					return yield* new AcpSteerError({
						code: 'UNSUPPORTED_VERSION',
						message: `The ${agent} ACP adapter does not support steering; upgrade it.`,
						cause: new Error('ACP adapter did not advertise steering'),
					});
				}
				const result = yield* Effect.tryPromise({
					try: () =>
						connection.conn.extMethod(STEERING_METHOD, {
							sessionId: input.sessionId,
							prompt: [{ type: 'text', text: input.text }],
							// Without the opt-in an idle session would start a detached turn.
							_meta: { steering: { idleBehavior: 'promptRequired' } },
						}),
					catch: (cause) =>
						new AcpSteerError({
							code: 'DELIVERY_FAILED',
							message: getRpcMessage(cause) ?? 'Steering request failed.',
							cause,
						}),
				});
				if (result.outcome === 'promptRequired') {
					return yield* new AcpSteerError({
						code: 'NOT_RUNNING',
						message: `No turn is running for ACP session ${input.sessionId}.`,
						cause: new Error('Adapter reported promptRequired'),
					});
				}
				if (result.outcome !== 'injected') {
					return yield* new AcpSteerError({
						code: 'DELIVERY_FAILED',
						message: `Unexpected steering outcome: ${JSON.stringify(result.outcome)}`,
						cause: new Error('Unexpected steering outcome'),
					});
				}
				return { messageId: crypto.randomUUID(), text: input.text };
			});

		const forkSession = (input: { sessionId: string; cwd: string }) =>
			Effect.scoped(
				Effect.gen(function* () {
					const env = yield* RcRef.get(connectionRef);
					return yield* forkAcpSession(env, input);
				}),
			);

		// Catalog listing does NOT go through the shared, ref-counted
		// connection: it spins up its own throwaway connection (scoped to
		// this call only, killed right after) so that discovery
		// never spawns/holds the persistent backend harness.
		const listSessionCatalog = (): Effect.Effect<
			AcpSessionCatalog,
			AcpSessionError,
			never
		> =>
			Effect.scoped(
				Effect.gen(function* () {
					const env = yield* createAcpConnection(config);
					const res = yield* Effect.tryPromise({
						try: () =>
							env.conn.newSession({ cwd: process.cwd(), mcpServers: [] }),
						catch: (cause) => new AcpSessionError({ cause }),
					});

					const modelIds = extractSessionModelIds(res.configOptions);
					const models =
						modelIds === undefined ? [] : modelIds.map((id) => ({ id }));

					return {
						models,
						modes: extractModeOptions(res.configOptions),
					};
				}),
			).pipe(
				Effect.timeout(SESSION_CATALOG_TIMEOUT_MS),
				Effect.mapError((cause) =>
					cause instanceof AcpSessionError
						? cause
						: new AcpSessionError({ cause }),
				),
			);

		const listModels = () =>
			listSessionCatalog().pipe(Effect.map((catalog) => catalog.models));

		// Config options such as reasoning effort can depend on the selected model,
		// so the choices are read from the session's response to selecting it.
		const listModelConfigChoices = (input: {
			model: string;
			configId: string;
		}): Effect.Effect<
			ReadonlyArray<{ value: string; label: string }>,
			AcpSessionError,
			never
		> =>
			Effect.scoped(
				Effect.gen(function* () {
					const env = yield* createAcpConnection(config);
					const session = yield* Effect.tryPromise({
						try: () =>
							env.conn.newSession({ cwd: process.cwd(), mcpServers: [] }),
						catch: (cause) => new AcpSessionError({ cause }),
					});
					const response = yield* Effect.tryPromise({
						try: () =>
							env.conn.setSessionConfigOption({
								sessionId: session.sessionId,
								configId:
									extractSessionModelConfigId(session.configOptions) ?? 'model',
								value: input.model,
							}),
						catch: (cause) => new AcpSessionError({ cause }),
					});
					return extractSelectOptions(response.configOptions, input.configId);
				}),
			).pipe(
				Effect.timeout(MODEL_CONFIG_CHOICES_TIMEOUT_MS),
				Effect.mapError((cause) =>
					cause instanceof AcpSessionError
						? cause
						: new AcpSessionError({ cause }),
				),
			);

		return {
			runTurn,
			watchSession,
			steer,
			forkSession,
			listModels,
			listSessionCatalog,
			listModelConfigChoices,
		};
	});
}

export class AcpAgent extends Context.Service<AcpAgent>()('oagent/AcpAgent', {
	make: makeAcpAgent,
}) {
	static readonly layer = (config: AcpAgentConfig) =>
		Layer.effect(AcpAgent, makeAcpAgent(config));
}
