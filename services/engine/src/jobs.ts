/// <reference types="bun" />

import { EventEmitter } from 'node:events';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { randomUUIDv7 } from 'bun';
import { and, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import {
	Cause,
	Context,
	Effect,
	Exit,
	Fiber,
	Layer,
	Option,
	Schema,
} from 'effect';
import {
	type AgentNotMappedForBackend,
	Agents,
	type AgentTypeNotFound,
	resolveInlineAgent,
} from './agents.ts';
import { assembleEvent } from './db/assembleEvent.ts';
import { Db } from './db/client.ts';
import { toPatchColumn } from './db/patch-column.ts';
import * as schema from './db/schema.ts';
import { EVENT_DEDUPE_META_KEY, eventDedupeKey } from './event-key.ts';
import {
	BACKENDS,
	type HarnessId,
	INLINE_ACP_HARNESS_ID,
	isBackend,
} from './harness.ts';
import { HarnessRegistry } from './harness-registry.ts';
import {
	continuationPrompt,
	isRunnerAlive,
	isRunnerLive,
	RecoveryTimings,
	recoveryDecision,
} from './job-recovery.ts';
import type { JobUpdate } from './job-update.ts';
import { ModelResolutionError, parseModelInput } from './model-input.ts';
import { PermissionRequests } from './permission-requests.ts';
import {
	type WorktreeError,
	type WorktreeRequest,
	Worktrees,
} from './worktree.ts';

export { ModelResolutionError } from './model-input.ts';

export class JobNotFound extends Schema.TaggedError<JobNotFound>()(
	'JobNotFound',
	{
		jobId: Schema.String,
	},
) {
	override get message() {
		return `Job not found: ${this.jobId}`;
	}
}

export class JobSteerError extends Schema.TaggedError<JobSteerError>()(
	'JobSteerError',
	{
		code: Schema.Literals([
			'NOT_RUNNING',
			'UNSUPPORTED_BACKEND',
			'UNSUPPORTED_VERSION',
			'VERSION_CHECK_FAILED',
			'SESSION_NOT_READY',
			'DELIVERY_FAILED',
		]),
		message: Schema.String,
	},
) {}

export class JobStartError extends Schema.TaggedError<JobStartError>()(
	'JobStartError',
	{
		code: Schema.Literals([
			'SIDE_CHAT_TURN_IN_PROGRESS',
			'SESSION_TURN_IN_PROGRESS',
			'SESSION_BACKEND_MISMATCH',
			'PERSISTENCE_FAILED',
			'SHUTTING_DOWN',
			'HARNESS_UNAVAILABLE',
		]),
		message: Schema.String,
		cause: Schema.Defect(),
	},
) {}

type JobOk = {
	readonly sessionId: string;
	readonly text: string;
	readonly stopReason: string | undefined;
};

type JobReservation = {
	readonly internalId: number;
	readonly jobId: string;
	readonly prompt: string;
	readonly cwd: string;
	readonly backend: HarnessId;
	/** Undefined only for an inline ACP session that defers to the adapter's default model. */
	readonly model: string | undefined;
	readonly reasoningEffort: string | undefined;
	readonly agentTarget: string | undefined;
	readonly session: typeof schema.sessions.$inferSelect;
};

type ReserveJobInput = {
	session: typeof schema.sessions.$inferSelect;
	prompt: string;
	model?: string;
	reasoningEffort?: string;
	agentType?: string;
	agentTarget?: string;
	agent?: import('./agents.ts').AgentDefinition;
	sideChatId?: number;
};

type WaitResult =
	| { readonly status: 'running' }
	| {
			readonly status: 'done';
			readonly sessionId: string;
			readonly text: string;
			readonly stopReason: string | undefined;
	  }
	| {
			readonly status: 'error';
			readonly message: string;
			readonly sessionId?: string;
	  }
	| { readonly status: 'cancelled'; readonly sessionId?: string };

type EventPage = {
	events: { event: JobUpdate; sequence: number; createdAt: number }[];
	nextCursor: number | null;
};

type JobOrigin = (typeof schema.jobs.$inferSelect)['origin'];

/** A job the engine did not prompt (a turn a person drove outside oagent), fed by whoever observes it. */
export type ExternalJobHandle = {
	readonly jobId: string;
	/** False once the job finished, failed, was cancelled or the engine shut down; every call then does nothing. */
	readonly isOpen: () => boolean;
	readonly publish: (update: SessionUpdate) => void;
	readonly appendPrompt: (text: string) => void;
	readonly finish: (result: {
		text: string;
		stopReason: string | undefined;
	}) => void;
	readonly fail: (message: string) => void;
};

type ExternalJob = {
	readonly internalId: number;
	readonly jobId: string;
	readonly sessionInternalId: number;
};

export type JobsChange = {
	type: 'created' | 'status' | 'updated';
	jobId: string;
	status?: string;
};

/** Sentinel event type emitted to SSE subscribers when a job reaches terminal status. */
const TERMINAL_EVENT = '__terminal__';
/**
 * Compile-time guard: a new SDK `SessionUpdate` variant leaves `event` non-`never`
 * here and fails the build until it is persisted. `cursor_extension` is not an SDK
 * variant (cursor.ts casts it in) and is stored as a base `events` row only.
 */
function assertAllVariantsPersisted(event: never): void {
	if (
		(event as { sessionUpdate: string }).sessionUpdate === 'cursor_extension'
	) {
		return;
	}
	throw new Error(
		`Unpersisted session update: ${(event as { sessionUpdate: string }).sessionUpdate}`,
	);
}

export const SHUTDOWN_EVENT = '__shutdown__';

function isRunningSideChatTurnConflict(cause: unknown): boolean {
	if (cause === null || typeof cause !== 'object' || !('message' in cause)) {
		return false;
	}
	if (typeof cause.message !== 'string') return false;
	return (
		cause.message.includes('UNIQUE constraint failed') &&
		(cause.message.includes('jobs.side_chat_id') ||
			cause.message.includes('jobs_side_chat_running_uq'))
	);
}

function isRunningSessionTurnConflict(cause: unknown): boolean {
	if (cause === null || typeof cause !== 'object' || !('message' in cause)) {
		return false;
	}
	if (typeof cause.message !== 'string') return false;
	return (
		cause.message.includes('UNIQUE constraint failed') &&
		(cause.message.includes('jobs.session_id') ||
			cause.message.includes('jobs_session_running_uq'))
	);
}

function toJobInsertError(
	cause: unknown,
	session: { uuid: string },
	sideChatId: number | undefined,
): JobStartError {
	if (
		sideChatId !== undefined &&
		(isRunningSideChatTurnConflict(cause) ||
			isRunningSessionTurnConflict(cause))
	) {
		return new JobStartError({
			code: 'SIDE_CHAT_TURN_IN_PROGRESS',
			message: 'This side chat already has a turn in progress.',
			cause,
		});
	}
	if (isRunningSessionTurnConflict(cause)) {
		return new JobStartError({
			code: 'SESSION_TURN_IN_PROGRESS',
			message: `Session ${session.uuid} already has a turn in progress.`,
			cause,
		});
	}
	return new JobStartError({
		code: 'PERSISTENCE_FAILED',
		message: 'Could not persist the job.',
		cause,
	});
}

export class Jobs extends Context.Service<Jobs>()('oagent/Jobs', {
	make: Effect.gen(function* () {
		const harnessRegistry = yield* HarnessRegistry;
		const worktrees = yield* Worktrees;
		const agents = yield* Agents;
		const permissionRequests = yield* PermissionRequests;
		const dbService = yield* Db;
		const timings = yield* RecoveryTimings;
		const engineStartedAt = Date.now();
		const db = dbService.db;

		const unsupportedSuffixBackends: ReadonlySet<HarnessId> = new Set([
			'cursor',
			'grok',
		]);
		const ensureKnownHarness = (harnessId: HarnessId) =>
			harnessRegistry.resolve(harnessId).pipe(
				Effect.asVoid,
				Effect.mapError(
					() =>
						new ModelResolutionError({
							code: 'UNKNOWN_BACKEND',
							message: `Unknown backend "${harnessId}". Valid backends: ${BACKENDS.join(', ')}, or a saved custom harness id.`,
						}),
				),
			);
		const resolveModelName = (
			parsed: Effect.Success<ReturnType<typeof parseModelInput>>,
		): Effect.Effect<
			{
				backend: HarnessId;
				modelId: string;
				reasoningEffort: string | undefined;
			},
			ModelResolutionError,
			never
		> =>
			Effect.gen(function* () {
				const modelName = parsed.name;
				if (parsed.explicit !== undefined) {
					yield* ensureKnownHarness(parsed.explicit.backend);
					return { ...parsed.explicit, reasoningEffort: undefined };
				}

				const alias = db
					.select()
					.from(schema.modelAliases)
					.where(eq(schema.modelAliases.name, modelName))
					.limit(1)
					.get();

				if (alias === undefined) {
					return yield* new ModelResolutionError({
						code: 'UNKNOWN_ALIAS',
						message: `Model "${modelName}" is not a defined alias. Pass <backend>:<modelId> or define an alias first.`,
					});
				}
				yield* ensureKnownHarness(alias.backend).pipe(
					Effect.mapError(
						() =>
							new ModelResolutionError({
								code: 'UNKNOWN_BACKEND',
								message: `Model alias "${modelName}" references unknown backend "${alias.backend}".`,
							}),
					),
				);
				return {
					backend: alias.backend,
					modelId: alias.model_id,
					reasoningEffort: alias.reasoning_effort ?? undefined,
				};
			});

		const resolveModel = (model: string) =>
			Effect.gen(function* () {
				const parsed = yield* parseModelInput(model);
				const suffixEffort = parsed.suffixEffort;
				const resolved = yield* resolveModelName(parsed);
				if (
					suffixEffort !== undefined &&
					(unsupportedSuffixBackends.has(resolved.backend) ||
						!isBackend(resolved.backend))
				) {
					return yield* new ModelResolutionError({
						code: 'INVALID_FORMAT',
						message: `${resolved.backend} does not support reasoning-effort suffixes.`,
					});
				}
				return {
					...resolved,
					reasoningEffort: suffixEffort ?? resolved.reasoningEffort,
				};
			});

		const resolveBackend = (model: string | undefined) => {
			if (model === undefined) {
				return Effect.fail(
					new ModelResolutionError({
						code: 'MISSING',
						message:
							'model is required: specify `<backend>:<modelId>` or an alias name',
					}),
				);
			}
			return Effect.map(resolveModel(model), (resolved) => resolved.backend);
		};

		/**
		 * Whether `model` starts with a builtin or saved-harness prefix. Alias
		 * names are deliberately not checked: an inline session's bare model id
		 * may coincide with one.
		 */
		const hasHarnessPrefix = (model: string) =>
			parseModelInput(model).pipe(
				Effect.flatMap((parsed) =>
					parsed.explicit === undefined
						? Effect.succeed(false)
						: ensureKnownHarness(parsed.explicit.backend).pipe(Effect.as(true)),
				),
				Effect.catchTag('ModelResolutionError', () => Effect.succeed(false)),
			);

		const resolveAgentType = (agentType: string, backend: HarnessId) =>
			agents
				.resolve(agentType, backend)
				.pipe(
					Effect.catchTag('AgentTypeNotFound', (error) =>
						harnessRegistry.supportsNativeAgents(backend)
							? Effect.succeed(agentType)
							: Effect.fail(error),
					),
				);

		const resolveAgentTarget = (
			input: {
				agentTarget?: string;
				agent?: import('./agents.ts').AgentDefinition;
				agentType?: string;
			},
			backend: HarnessId,
		) => {
			if (input.agentTarget !== undefined)
				return Effect.succeed(input.agentTarget);
			if (input.agent !== undefined)
				return resolveInlineAgent(input.agent, backend);
			return input.agentType === undefined
				? Effect.succeed(undefined)
				: resolveAgentType(input.agentType, backend);
		};
		const validateStart = (input: {
			model: string;
			backend: HarnessId;
			agentType?: string;
			agentTarget?: string;
			agent?: import('./agents.ts').AgentDefinition;
		}) =>
			Effect.gen(function* () {
				const resolved = yield* resolveModel(input.model);
				if (resolved.backend !== input.backend) {
					return yield* new JobStartError({
						code: 'SESSION_BACKEND_MISMATCH',
						message: `The selected model belongs to ${resolved.backend}, not ${input.backend}.`,
						cause: new Error('Session backend does not match model backend'),
					});
				}
				return yield* resolveAgentTarget(input, input.backend);
			});

		const liveEmitters = new Map<string, EventEmitter>();
		const liveFibers = new Map<string, Fiber.Fiber<JobOk, unknown>>();
		const closingJobs = new Set<string>();
		// Jobs whose `liveEmitters` entry was created by `subscribe` for a running
		// job with no local fiber; `runReserved` adopts it on resume.
		const watchedJobs = new Set<string>();
		// Rows this engine reserved or claimed that have no `liveFibers` entry yet
		// (worktree creation, harness resolution). Recovery must not claim them,
		// and the heartbeat keeps them fresh meanwhile.
		const reservedJobs = new Set<string>();
		const shutdownJobs = new Set<string>();
		// Open jobs of `openExternal`: they have no fiber, so these entries are what
		// makes them owned (heartbeat, no recovery) until they close.
		const externalJobs = new Map<string, ExternalJob>();
		const lifecycle = { shuttingDown: false };
		const jobsEmitter = new EventEmitter();
		jobsEmitter.setMaxListeners(0);

		const insertEvent = (
			jobId: number,
			event: JobUpdate,
		): { id: number; inserted: boolean } => {
			return db.transaction((tx) => {
				const sourceMeta =
					'_meta' in event && event._meta !== undefined && event._meta !== null
						? (event._meta as Record<string, unknown>)
						: null;
				const key = eventDedupeKey(event);
				const existing = tx
					.select({ id: schema.events.id, meta: schema.events.meta })
					.from(schema.events)
					.where(eq(schema.events.job_id, jobId))
					.all()
					.find((row) => row.meta?.[EVENT_DEDUPE_META_KEY] === key);
				if (existing !== undefined) {
					return { id: existing.id, inserted: false };
				}
				const meta = {
					...(sourceMeta ?? {}),
					[EVENT_DEDUPE_META_KEY]: key,
				};

				const eventRow = tx
					.insert(schema.events)
					.values({
						job_id: jobId,
						type: event.sessionUpdate,
						meta,
					})
					.returning({ id: schema.events.id })
					.get();
				if (eventRow === undefined) {
					throw new Error('Failed to insert event');
				}
				const eventId = eventRow.id;

				switch (event.sessionUpdate) {
					case 'user_message_chunk':
					case 'agent_message_chunk':
					case 'agent_thought_chunk': {
						tx.insert(schema.chunkEvents)
							.values({
								event_id: eventId,
								message_id: event.messageId ?? null,
								content: event.content,
							})
							.run();
						break;
					}
					case 'tool_call':
					case 'tool_call_update': {
						tx.insert(schema.toolCallEvents)
							.values({
								event_id: eventId,
								tool_call_id: event.toolCallId,
								name: event.name ?? null,
								title: event.title ?? null,
								status: event.status ?? null,
								kind: event.kind ?? null,
								content: event.content ?? null,
								locations: event.locations ?? null,
								raw_input: event.rawInput ?? null,
								raw_output: event.rawOutput ?? null,
							})
							.run();
						break;
					}
					case 'plan': {
						tx.insert(schema.planEvents)
							.values({
								event_id: eventId,
								entries: event.entries,
							})
							.run();
						break;
					}
					case 'available_commands_update': {
						tx.insert(schema.availableCommandsEvents)
							.values({
								event_id: eventId,
								available_commands: event.availableCommands,
							})
							.run();
						break;
					}
					case 'current_mode_update': {
						tx.insert(schema.currentModeEvents)
							.values({
								event_id: eventId,
								current_mode_id: event.currentModeId,
							})
							.run();
						break;
					}
					case 'config_option_update': {
						tx.insert(schema.configOptionEvents)
							.values({
								event_id: eventId,
								config_options: event.configOptions,
							})
							.run();
						break;
					}
					case 'session_info_update': {
						tx.insert(schema.sessionInfoEvents)
							.values({
								event_id: eventId,
								title: event.title ?? null,
								updated_at: event.updatedAt ?? null,
							})
							.run();
						break;
					}
					case 'usage_update': {
						tx.insert(schema.usageEvents)
							.values({
								event_id: eventId,
								size: event.size,
								used: event.used,
								cost_amount: event.cost?.amount ?? null,
								cost_currency: event.cost?.currency ?? null,
							})
							.run();
						break;
					}
					case 'plan_update': {
						const plan = event.plan;
						tx.insert(schema.planUpdateEvents)
							.values({
								event_id: eventId,
								plan_id: plan.planId,
								plan_type: plan.type,
								entries: plan.type === 'items' ? plan.entries : null,
								uri: plan.type === 'file' ? plan.uri : null,
								markdown: plan.type === 'markdown' ? plan.content : null,
							})
							.run();
						break;
					}
					case 'plan_removed': {
						tx.insert(schema.planRemovedEvents)
							.values({ event_id: eventId, plan_id: event.planId })
							.run();
						break;
					}
					case 'compaction_update': {
						tx.insert(schema.compactionUpdateEvents)
							.values({
								event_id: eventId,
								compaction_id: event.compactionId,
								status: event.status,
								summary: toPatchColumn(event.summary),
								error: toPatchColumn(event.error),
							})
							.run();
						break;
					}
					case 'compaction_summary_chunk': {
						tx.insert(schema.compactionSummaryChunkEvents)
							.values({
								event_id: eventId,
								compaction_id: event.compactionId,
								content: event.content,
							})
							.run();
						break;
					}
					case 'notice': {
						tx.insert(schema.noticeEvents)
							.values({
								event_id: eventId,
								severity: event.severity,
								title: event.title,
								description: toPatchColumn(event.description),
							})
							.run();
						break;
					}
					case 'subagent_update': {
						tx.insert(schema.subagentUpdateEvents)
							.values({
								event_id: eventId,
								child_session_id: event.sessionId,
								title: toPatchColumn(event.title),
								description: toPatchColumn(event.description),
								capabilities: toPatchColumn(event.capabilities),
								state: toPatchColumn(event.state),
							})
							.run();
						break;
					}
					case 'session_message': {
						tx.insert(schema.sessionMessageEvents)
							.values({
								event_id: eventId,
								message_id: event.messageId,
								sender_session_id: toPatchColumn(event.senderSessionId),
								recipient_session_id: toPatchColumn(event.recipientSessionId),
								content: toPatchColumn(event.content),
							})
							.run();
						break;
					}
					case 'session_message_chunk': {
						tx.insert(schema.sessionMessageChunkEvents)
							.values({
								event_id: eventId,
								message_id: event.messageId,
								sender_session_id: toPatchColumn(event.senderSessionId),
								recipient_session_id: toPatchColumn(event.recipientSessionId),
								content: event.content,
							})
							.run();
						break;
					}
					case 'permission_request': {
						tx.insert(schema.permissionRequestEvents)
							.values({
								event_id: eventId,
								request_id: event.requestId,
								tool_call: event.toolCall,
								options: event.options,
							})
							.run();
						break;
					}
					case 'permission_resolved': {
						tx.insert(schema.permissionResolvedEvents)
							.values({
								event_id: eventId,
								request_id: event.requestId,
								outcome: event.outcome,
								option_id: event.optionId ?? null,
							})
							.run();
						break;
					}
					default:
						assertAllVariantsPersisted(event);
				}

				return { id: eventId, inserted: true };
			});
		};

		const publishEvent = (
			internalJobId: number,
			jobId: string,
			event: JobUpdate,
		): void => {
			const inserted = insertEvent(internalJobId, event);
			if (!inserted.inserted) return;
			const emitter = liveEmitters.get(jobId);
			if (emitter !== undefined) {
				emitter.emit('event', { event, sequence: inserted.id });
			}
		};

		const readEventsPage = (
			jobId: number,
			sinceId: number,
			limit: number,
		): EventPage => {
			const rows = db
				.select()
				.from(schema.events)
				.leftJoin(
					schema.chunkEvents,
					eq(schema.events.id, schema.chunkEvents.event_id),
				)
				.leftJoin(
					schema.toolCallEvents,
					eq(schema.events.id, schema.toolCallEvents.event_id),
				)
				.leftJoin(
					schema.planEvents,
					eq(schema.events.id, schema.planEvents.event_id),
				)
				.leftJoin(
					schema.availableCommandsEvents,
					eq(schema.events.id, schema.availableCommandsEvents.event_id),
				)
				.leftJoin(
					schema.currentModeEvents,
					eq(schema.events.id, schema.currentModeEvents.event_id),
				)
				.leftJoin(
					schema.configOptionEvents,
					eq(schema.events.id, schema.configOptionEvents.event_id),
				)
				.leftJoin(
					schema.sessionInfoEvents,
					eq(schema.events.id, schema.sessionInfoEvents.event_id),
				)
				.leftJoin(
					schema.usageEvents,
					eq(schema.events.id, schema.usageEvents.event_id),
				)
				.leftJoin(
					schema.planUpdateEvents,
					eq(schema.events.id, schema.planUpdateEvents.event_id),
				)
				.leftJoin(
					schema.planRemovedEvents,
					eq(schema.events.id, schema.planRemovedEvents.event_id),
				)
				.leftJoin(
					schema.compactionUpdateEvents,
					eq(schema.events.id, schema.compactionUpdateEvents.event_id),
				)
				.leftJoin(
					schema.compactionSummaryChunkEvents,
					eq(schema.events.id, schema.compactionSummaryChunkEvents.event_id),
				)
				.leftJoin(
					schema.noticeEvents,
					eq(schema.events.id, schema.noticeEvents.event_id),
				)
				.leftJoin(
					schema.subagentUpdateEvents,
					eq(schema.events.id, schema.subagentUpdateEvents.event_id),
				)
				.leftJoin(
					schema.sessionMessageEvents,
					eq(schema.events.id, schema.sessionMessageEvents.event_id),
				)
				.leftJoin(
					schema.sessionMessageChunkEvents,
					eq(schema.events.id, schema.sessionMessageChunkEvents.event_id),
				)
				.leftJoin(
					schema.permissionRequestEvents,
					eq(schema.events.id, schema.permissionRequestEvents.event_id),
				)
				.leftJoin(
					schema.permissionResolvedEvents,
					eq(schema.events.id, schema.permissionResolvedEvents.event_id),
				)
				.where(
					and(eq(schema.events.job_id, jobId), gt(schema.events.id, sinceId)),
				)
				.orderBy(schema.events.id)
				.limit(limit + 1)
				.all();

			const hasMore = rows.length === limit + 1;
			const pageRows = hasMore ? rows.slice(0, limit) : rows;

			const events = pageRows.map((row) => {
				const event = assembleEvent(
					{
						id: row.events.id,
						job_id: row.events.job_id,
						created_at: row.events.created_at,
						type: row.events.type,
						meta: row.events.meta,
					},
					{
						message_id: row.chunk_events?.message_id ?? null,
						content: row.chunk_events?.content ?? null,
						tool_call_id: row.tool_call_events?.tool_call_id ?? null,
						tool_content: row.tool_call_events?.content ?? null,
						title: row.tool_call_events?.title ?? null,
						status: row.tool_call_events?.status ?? null,
						kind: row.tool_call_events?.kind ?? null,
						locations: row.tool_call_events?.locations ?? null,
						raw_input: row.tool_call_events?.raw_input ?? null,
						raw_output: row.tool_call_events?.raw_output ?? null,
						entries: row.plan_events?.entries ?? null,
						available_commands:
							row.available_commands_events?.available_commands ?? null,
						current_mode_id: row.current_mode_events?.current_mode_id ?? null,
						config_options: row.config_option_events?.config_options ?? null,
						updated_at: row.session_info_events?.updated_at ?? null,
						size: row.usage_events?.size ?? null,
						used: row.usage_events?.used ?? null,
						cost_amount: row.usage_events?.cost_amount ?? null,
						cost_currency: row.usage_events?.cost_currency ?? null,
						name: row.tool_call_events?.name ?? null,
						plan_update_events: row.plan_update_events,
						plan_removed_events: row.plan_removed_events,
						compaction_update_events: row.compaction_update_events,
						compaction_summary_chunk_events:
							row.compaction_summary_chunk_events,
						notice_events: row.notice_events,
						subagent_update_events: row.subagent_update_events,
						session_message_events: row.session_message_events,
						session_message_chunk_events: row.session_message_chunk_events,
						permission_request_events: row.permission_request_events,
						permission_resolved_events: row.permission_resolved_events,
					},
				);
				return {
					event,
					sequence: row.events.id,
					createdAt: row.events.created_at.getTime(),
				};
			});

			const nextCursor = (() => {
				if (!hasMore) return null;
				const last = pageRows[pageRows.length - 1];
				if (last === undefined) return null;
				return last.events.id;
			})();

			return { events, nextCursor };
		};

		const reserve = (
			input: ReserveJobInput,
		): Effect.Effect<
			JobReservation,
			| ModelResolutionError
			| AgentTypeNotFound
			| AgentNotMappedForBackend
			| JobStartError,
			never
		> =>
			Effect.gen(function* () {
				const model = input.model;
				if (lifecycle.shuttingDown) {
					return yield* new JobStartError({
						code: 'SHUTTING_DOWN',
						message: 'Engine is shutting down; no new jobs are accepted.',
						cause: new Error('Engine shutting down'),
					});
				}
				const resolvedModel =
					input.session.backend === INLINE_ACP_HARNESS_ID
						? {
								backend: INLINE_ACP_HARNESS_ID,
								modelId: model,
								reasoningEffort: undefined,
							}
						: yield* model === undefined
								? new ModelResolutionError({
										code: 'MISSING',
										message:
											'model is required: specify `<backend>:<modelId>` or an alias name',
									})
								: resolveModel(model);
				const backend = resolvedModel.backend;
				const rest = resolvedModel.modelId;
				if (input.session.backend !== backend) {
					return yield* new JobStartError({
						code: 'SESSION_BACKEND_MISMATCH',
						message: `Session ${input.session.uuid} belongs to ${input.session.backend}, not ${backend}.`,
						cause: new Error('Session backend does not match model backend'),
					});
				}
				const reasoningEffort =
					input.reasoningEffort ?? resolvedModel.reasoningEffort;
				const agentTarget = yield* resolveAgentTarget(input, backend);
				const uuid = randomUUIDv7();

				const jobRow = yield* Effect.try({
					try: () =>
						db.transaction((tx) =>
							tx
								.insert(schema.jobs)
								.values({
									uuid,
									status: 'running',
									runner_pid: process.pid,
									heartbeat_at: new Date(),
									prompt: input.prompt,
									model: rest,
									reasoning_effort: reasoningEffort,
									agent_type: input.agent?.name ?? input.agentType,
									// A native agent stays pinned: registering or remapping its
									// name later must not change a session already using it.
									agent_target:
										input.agent !== undefined ||
										input.agentTarget !== undefined ||
										harnessRegistry.supportsNativeAgents(backend)
											? agentTarget
											: undefined,
									session_id: input.session.id,
									side_chat_id: input.sideChatId,
								})
								.returning({ id: schema.jobs.id })
								.get(),
						),
					catch: (cause) =>
						toJobInsertError(cause, input.session, input.sideChatId),
				});
				if (jobRow === undefined) {
					return yield* new JobStartError({
						code: 'PERSISTENCE_FAILED',
						message: 'Could not persist the job.',
						cause: new Error('Job insert returned no row'),
					});
				}
				const internalId = jobRow.id;
				reservedJobs.add(uuid);
				jobsEmitter.emit('change', { type: 'created', jobId: uuid });
				return {
					internalId,
					jobId: uuid,
					prompt: input.prompt,
					cwd: input.session.cwd,
					backend,
					model: rest,
					reasoningEffort,
					agentTarget,
					session: input.session,
				};
			});

		// Ends streams on an emitter that no local fiber owns (a watcher emitter, or
		// one `runReserved` registered before a failure ahead of the fork);
		// fiber-owned emitters settle through `closeResources`.
		const settleWatchers = (jobId: string): void => {
			if (liveFibers.has(jobId)) return;
			watchedJobs.delete(jobId);
			const emitter = liveEmitters.get(jobId);
			if (emitter === undefined) return;
			liveEmitters.delete(jobId);
			emitter.emit(TERMINAL_EVENT);
		};

		/** False when the job was no longer running. */
		const markJobFailed = (
			job: { internalId: number; jobId: string },
			message: string,
		): boolean => {
			reservedJobs.delete(job.jobId);
			const failed = db
				.update(schema.jobs)
				.set({
					status: 'error',
					error_message: message,
					terminated_at: new Date(),
				})
				.where(
					and(
						eq(schema.jobs.id, job.internalId),
						eq(schema.jobs.status, 'running'),
					),
				)
				.returning({ id: schema.jobs.id })
				.get();
			if (failed !== undefined) {
				settleWatchers(job.jobId);
				jobsEmitter.emit('change', {
					type: 'status',
					jobId: job.jobId,
					status: 'error',
				});
			}
			return failed !== undefined;
		};

		const recordJobFailure = (
			reservation: JobReservation,
			message: string,
		): Effect.Effect<boolean, JobStartError, never> =>
			Effect.try({
				try: () => markJobFailed(reservation, message),
				catch: (cause) =>
					new JobStartError({
						code: 'PERSISTENCE_FAILED',
						message: 'Could not record the job failure.',
						cause,
					}),
			});

		const failReserved = (
			reservation: JobReservation,
			error: unknown,
		): Effect.Effect<void, JobStartError, never> =>
			recordJobFailure(reservation, formatJobError(error)).pipe(Effect.asVoid);

		// A turn that dies or is interrupted outside cancel and shutdown never
		// reaches `failReserved`; without this its row stays running until recovery
		// reaps it with a misleading restart message.
		const failUntypedExit = (
			reservation: JobReservation,
			cause: Cause.Cause<unknown>,
		): Effect.Effect<void> =>
			recordJobFailure(reservation, formatUntypedFailure(cause)).pipe(
				Effect.flatMap((failed) =>
					failed
						? Effect.logError(
								`Job ${reservation.jobId} failed without a typed error`,
								cause,
							)
						: Effect.void,
				),
				Effect.catchCause((recordCause) =>
					Effect.logError(
						`Could not record the failure of job ${reservation.jobId}`,
						Cause.combine(cause, recordCause),
					),
				),
				Effect.annotateLogs({ jobId: reservation.jobId }),
			);

		/** Records a successful turn; false when the job was no longer running. */
		const markJobDone = (
			job: { internalId: number; jobId: string; sessionInternalId: number },
			result: {
				harnessSessionId: string | undefined;
				messageId: string | undefined;
				text: string;
				stopReason: string | undefined;
			},
		): boolean => {
			const completed = db.transaction((tx) => {
				if (result.harnessSessionId !== undefined) {
					tx.update(schema.sessions)
						.set({ harness_session_id: result.harnessSessionId })
						.where(eq(schema.sessions.id, job.sessionInternalId))
						.run();
				}
				return tx
					.update(schema.jobs)
					.set({
						status: 'done',
						harness_last_message_id: result.messageId ?? null,
						text: result.text,
						stop_reason: result.stopReason ?? null,
						terminated_at: new Date(),
					})
					.where(
						and(
							eq(schema.jobs.id, job.internalId),
							eq(schema.jobs.status, 'running'),
						),
					)
					.returning({ id: schema.jobs.id })
					.get();
			});
			if (completed === undefined) return false;
			jobsEmitter.emit('change', {
				type: 'status',
				jobId: job.jobId,
				status: 'done',
			});
			return true;
		};

		const writeHarnessMetadata = (
			job: { sessionInternalId: number; jobId: string },
			metadata: unknown,
		): void => {
			db.update(schema.sessions)
				.set({ harness_metadata: metadata })
				.where(eq(schema.sessions.id, job.sessionInternalId))
				.run();
			jobsEmitter.emit('change', { type: 'updated', jobId: job.jobId });
		};

		const runReserved = (input: {
			reservation: JobReservation;
			agentPrompt?: string;
			harnessSessionId?: string;
			onPromptDispatch?: () => void;
		}): Effect.Effect<{ jobId: string }, JobStartError, never> => {
			const harnessSessionId =
				input.harnessSessionId === undefined
					? (input.reservation.session.harness_session_id ?? undefined)
					: input.harnessSessionId;
			const agentPrompt =
				input.agentPrompt === undefined
					? input.reservation.prompt
					: input.agentPrompt;

			return Effect.gen(function* () {
				if (lifecycle.shuttingDown) {
					return yield* new JobStartError({
						code: 'SHUTTING_DOWN',
						message: 'Engine is shutting down; no new turns are accepted.',
						cause: new Error('Engine shutting down'),
					});
				}
				if (
					harnessSessionId !== undefined &&
					harnessSessionId !== input.reservation.session.harness_session_id
				) {
					yield* Effect.try({
						try: () =>
							db
								.update(schema.sessions)
								.set({ harness_session_id: harnessSessionId })
								.where(eq(schema.sessions.id, input.reservation.session.id))
								.returning({ id: schema.sessions.id })
								.get(),
						catch: (cause) =>
							new JobStartError({
								code: 'PERSISTENCE_FAILED',
								message: 'Could not prepare the reserved job.',
								cause,
							}),
					}).pipe(
						Effect.flatMap((updated) =>
							updated === undefined
								? new JobStartError({
										code: 'PERSISTENCE_FAILED',
										message: 'Session row is no longer available.',
										cause: new Error('Session row is no longer available'),
									})
								: Effect.void,
						),
					);
				}

				const current = db
					.select({ status: schema.jobs.status })
					.from(schema.jobs)
					.where(eq(schema.jobs.id, input.reservation.internalId))
					.get();
				if (current?.status !== 'running') {
					reservedJobs.delete(input.reservation.jobId);
					return { jobId: input.reservation.jobId };
				}

				const harness = yield* harnessRegistry
					.resolveForSession(input.reservation.session)
					.pipe(
						Effect.mapError(
							(error) =>
								new JobStartError({
									code: 'HARNESS_UNAVAILABLE',
									message: error.message,
									cause: error,
								}),
						),
					);

				const emitter =
					liveEmitters.get(input.reservation.jobId) ?? new EventEmitter();
				emitter.setMaxListeners(0);
				liveEmitters.set(input.reservation.jobId, emitter);
				watchedJobs.delete(input.reservation.jobId);

				const onEvent = (event: SessionUpdate): void => {
					publishEvent(
						input.reservation.internalId,
						input.reservation.jobId,
						event,
					);
				};

				const closeResources = Effect.gen(function* () {
					// Resolved before the sentinel so stream consumers see the resolution.
					yield* permissionRequests
						.cancelJob(input.reservation.jobId)
						.pipe(
							Effect.catchCause((cause) =>
								Effect.logError(
									`Could not cancel the permission requests of job ${input.reservation.jobId}`,
									cause,
								),
							),
						);
					closingJobs.delete(input.reservation.jobId);
					liveEmitters.delete(input.reservation.jobId);
					liveFibers.delete(input.reservation.jobId);
					if (!shutdownJobs.has(input.reservation.jobId))
						emitter.emit(TERMINAL_EVENT);
				});

				const captureLastMessageId = Effect.gen(function* () {
					const getLatestMessageId = harness.getLatestMessageId;
					if (getLatestMessageId === undefined) return;
					const session = db
						.select({ harness_session_id: schema.sessions.harness_session_id })
						.from(schema.sessions)
						.where(eq(schema.sessions.id, input.reservation.session.id))
						.limit(1)
						.get();
					if (session === undefined || session.harness_session_id === null) {
						return;
					}
					const messageId = yield* getLatestMessageId(
						session.harness_session_id,
					).pipe(
						Effect.tapError((error) =>
							Effect.logWarning(
								`Could not capture the latest OpenCode message for job ${input.reservation.jobId}: ${error.message}`,
							),
						),
						Effect.catch(() => Effect.succeed(undefined)),
					);
					return messageId;
				});

				const onSessionId = (sessionId: string): void => {
					db.update(schema.sessions)
						.set({ harness_session_id: sessionId })
						.where(eq(schema.sessions.id, input.reservation.session.id))
						.run();
					jobsEmitter.emit('change', {
						type: 'updated',
						jobId: input.reservation.jobId,
					});
				};

				const onHarnessMetadata = (metadata: unknown): void =>
					writeHarnessMetadata(
						{
							sessionInternalId: input.reservation.session.id,
							jobId: input.reservation.jobId,
						},
						metadata,
					);

				// Recovery refuses to resume a job without a model, so an inline
				// session that took the adapter's default records it here.
				const onSessionModel =
					input.reservation.model === undefined
						? (model: string): void => {
								db.update(schema.jobs)
									.set({ model })
									.where(
										and(
											eq(schema.jobs.id, input.reservation.internalId),
											isNull(schema.jobs.model),
										),
									)
									.run();
							}
						: undefined;

				const runTurnEffect = harness.runTurn({
					prompt: agentPrompt,
					model: input.reservation.model,
					onSessionModel,
					reasoningEffort: input.reservation.reasoningEffort,
					...(harness.supportsNativeAgents === true
						? {
								agent: input.reservation.agentTarget,
								mode: input.reservation.session.mode ?? undefined,
							}
						: {
								mode:
									input.reservation.session.mode ??
									input.reservation.agentTarget,
							}),
					sessionId: harnessSessionId,
					cwd: input.reservation.cwd,
					onSessionId,
					harnessMetadata: input.reservation.session.harness_metadata,
					onHarnessMetadata,
					onEvent,
					onPromptDispatch: input.onPromptDispatch,
					requestPermission:
						input.reservation.session.permission_mode === 'ask'
							? (params, signal) =>
									Effect.runPromise(
										permissionRequests.ask({
											jobId: input.reservation.jobId,
											params,
											signal,
											publish: (event) =>
												publishEvent(
													input.reservation.internalId,
													input.reservation.jobId,
													event,
												),
										}),
									)
							: undefined,
				});

				const fiber = yield* Effect.forkDetach(
					runTurnEffect.pipe(
						Effect.tap((result) =>
							Effect.gen(function* () {
								if (shutdownJobs.has(input.reservation.jobId)) return;
								closingJobs.add(input.reservation.jobId);
								const messageId = yield* captureLastMessageId;
								yield* Effect.try({
									try: () =>
										markJobDone(
											{
												internalId: input.reservation.internalId,
												jobId: input.reservation.jobId,
												sessionInternalId: input.reservation.session.id,
											},
											{
												harnessSessionId: result.sessionId,
												messageId,
												text: result.text,
												stopReason: result.stopReason,
											},
										),
									catch: (cause) =>
										new JobStartError({
											code: 'PERSISTENCE_FAILED',
											message: 'Could not record the completed job.',
											cause,
										}),
								});
							}),
						),
						Effect.tapError((error) =>
							shutdownJobs.has(input.reservation.jobId)
								? Effect.void
								: failReserved(input.reservation, error),
						),
						Effect.onExit((exit) =>
							Exit.isFailure(exit) &&
							!Cause.hasFails(exit.cause) &&
							!shutdownJobs.has(input.reservation.jobId)
								? failUntypedExit(input.reservation, exit.cause)
								: Effect.void,
						),
						Effect.onExit((exit) =>
							Exit.isFailure(exit)
								? (shutdownJobs.has(input.reservation.jobId)
										? captureLastMessageId.pipe(
												Effect.timeoutOption(1_000),
												Effect.map(Option.getOrUndefined),
											)
										: captureLastMessageId
									).pipe(
										Effect.flatMap((messageId) =>
											messageId === undefined
												? Effect.void
												: Effect.sync(() => {
														db.update(schema.jobs)
															.set({ harness_last_message_id: messageId })
															.where(
																eq(
																	schema.jobs.id,
																	input.reservation.internalId,
																),
															)
															.run();
													}),
										),
									)
								: Effect.void,
						),
						Effect.ensuring(
							Effect.sync(() => {
								if (shutdownJobs.has(input.reservation.jobId)) {
									db.update(schema.jobs)
										.set({ interrupted_at: new Date() })
										.where(
											and(
												eq(schema.jobs.id, input.reservation.internalId),
												eq(schema.jobs.status, 'running'),
											),
										)
										.run();
								}
							}),
						),
						Effect.ensuring(closeResources),
					),
					// The handoff can be masked, but the detached turn must stay interruptible.
					{ uninterruptible: false },
				);

				liveFibers.set(input.reservation.jobId, fiber);
				reservedJobs.delete(input.reservation.jobId);
				return { jobId: input.reservation.jobId };
			}).pipe(
				Effect.uninterruptible,
				Effect.catchTag('JobStartError', (error) =>
					failReserved(input.reservation, error).pipe(
						Effect.andThen(Effect.fail(error)),
					),
				),
				// Defects skip `failReserved`; without this the heartbeat would keep a
				// runner-less row fresh forever.
				Effect.onError(() =>
					Effect.sync(() => {
						reservedJobs.delete(input.reservation.jobId);
					}),
				),
			);
		};

		const resolveJobWorktree = (
			input: ReserveJobInput & { worktree?: WorktreeRequest },
			reservation: JobReservation,
		): Effect.Effect<
			{ path: string; branch: string | undefined } | undefined,
			WorktreeError
		> =>
			Effect.gen(function* () {
				if (input.session.worktree_path !== null) {
					return {
						path: input.session.worktree_path,
						branch: input.session.worktree_branch ?? undefined,
					};
				}
				if (input.worktree === undefined) return undefined;

				const branch =
					input.worktree.branch ?? `oagent/${reservation.jobId.slice(-8)}`;
				const path = yield* worktrees.create(
					input.session.cwd,
					branch,
					input.worktree.base,
				);
				return { path, branch };
			});

		const start = (
			input: ReserveJobInput & {
				worktree?: WorktreeRequest;
				agentPrompt?: string;
				onPromptDispatch?: () => void;
			},
		): Effect.Effect<
			{ jobId: string; worktreePath?: string; worktreeBranch?: string },
			| ModelResolutionError
			| AgentTypeNotFound
			| AgentNotMappedForBackend
			| JobStartError
			| WorktreeError,
			never
		> =>
			Effect.gen(function* () {
				const reservation = yield* reserve(input);
				return yield* Effect.gen(function* () {
					const worktree = yield* resolveJobWorktree(input, reservation);
					if (worktree !== undefined) {
						yield* Effect.try({
							try: () =>
								db
									.update(schema.sessions)
									.set({
										cwd: worktree.path,
										worktree_path: worktree.path,
										worktree_branch: worktree.branch,
									})
									.where(eq(schema.sessions.id, reservation.session.id))
									.run(),
							catch: (cause) =>
								new JobStartError({
									code: 'PERSISTENCE_FAILED',
									message: 'Could not persist the worktree path.',
									cause,
								}),
						});
					}
					const started = yield* runReserved({
						reservation: {
							...reservation,
							cwd: worktree === undefined ? reservation.cwd : worktree.path,
						},
						agentPrompt: input.agentPrompt,
						onPromptDispatch: input.onPromptDispatch,
					});
					return {
						...started,
						worktreePath: worktree?.path,
						worktreeBranch: worktree?.branch,
					};
				}).pipe(
					Effect.onExit((exit) =>
						Exit.isFailure(exit)
							? failReserved(reservation, exit.cause)
							: Effect.void,
					),
				);
			});

		const openExternal = (input: {
			session: typeof schema.sessions.$inferSelect;
			prompt: string;
			origin: JobOrigin;
		}): Effect.Effect<ExternalJobHandle, JobStartError, never> =>
			Effect.gen(function* () {
				if (lifecycle.shuttingDown) {
					return yield* new JobStartError({
						code: 'SHUTTING_DOWN',
						message: 'Engine is shutting down; no new jobs are accepted.',
						cause: new Error('Engine shutting down'),
					});
				}
				// The next oagent turn inherits its model and agent from the session's
				// latest job, so an external job carries them forward.
				const previous = db
					.select()
					.from(schema.jobs)
					.where(
						and(
							eq(schema.jobs.session_id, input.session.id),
							isNull(schema.jobs.side_chat_id),
						),
					)
					.orderBy(desc(schema.jobs.created_at), desc(schema.jobs.id))
					.limit(1)
					.get();
				const uuid = randomUUIDv7();
				const row = yield* Effect.try({
					try: () =>
						db
							.insert(schema.jobs)
							.values({
								uuid,
								status: 'running',
								origin: input.origin,
								runner_pid: process.pid,
								heartbeat_at: new Date(),
								prompt: input.prompt,
								model: previous?.model,
								reasoning_effort: previous?.reasoning_effort,
								agent_type: previous?.agent_type,
								agent_target: previous?.agent_target,
								session_id: input.session.id,
							})
							.returning({ id: schema.jobs.id })
							.get(),
					catch: (cause) => toJobInsertError(cause, input.session, undefined),
				});
				if (row === undefined) {
					return yield* new JobStartError({
						code: 'PERSISTENCE_FAILED',
						message: 'Could not persist the job.',
						cause: new Error('Job insert returned no row'),
					});
				}
				const job: ExternalJob = {
					internalId: row.id,
					jobId: uuid,
					sessionInternalId: input.session.id,
				};
				externalJobs.set(uuid, job);
				const emitter = liveEmitters.get(uuid) ?? new EventEmitter();
				emitter.setMaxListeners(0);
				liveEmitters.set(uuid, emitter);
				watchedJobs.delete(uuid);
				jobsEmitter.emit('change', { type: 'created', jobId: uuid });

				const isOpen = () => externalJobs.get(uuid) === job;
				return {
					jobId: uuid,
					isOpen,
					publish: (update) => {
						if (isOpen()) publishEvent(job.internalId, uuid, update);
					},
					appendPrompt: (text) => {
						if (!isOpen()) return;
						db.update(schema.jobs)
							.set({ prompt: sql`${schema.jobs.prompt} || ${text}` })
							.where(eq(schema.jobs.id, job.internalId))
							.run();
						jobsEmitter.emit('change', { type: 'updated', jobId: uuid });
					},
					// A failed write still closes the handle, so nothing keeps feeding a
					// job the database can't take; recovery then treats the row as an
					// orphan. The caller sees the write error.
					finish: (result) => {
						if (!isOpen()) return;
						try {
							markJobDone(job, {
								harnessSessionId: undefined,
								messageId: undefined,
								text: result.text,
								stopReason: result.stopReason,
							});
						} finally {
							externalJobs.delete(uuid);
						}
						settleWatchers(uuid);
					},
					fail: (message) => {
						if (!isOpen()) return;
						try {
							markJobFailed(job, message);
						} finally {
							externalJobs.delete(uuid);
						}
					},
				};
			});

		const cancel = (input: {
			jobId: string;
		}): Effect.Effect<void, JobNotFound, never> =>
			Effect.gen(function* () {
				const job = db
					.select()
					.from(schema.jobs)
					.where(eq(schema.jobs.uuid, input.jobId))
					.limit(1)
					.get();

				if (job === undefined) {
					return yield* Effect.fail(new JobNotFound({ jobId: input.jobId }));
				}

				if (job.status !== 'running') {
					return;
				}
				// The remote turn cannot be stopped; later updates from it are dropped.
				externalJobs.delete(input.jobId);
				db.update(schema.jobs)
					.set({ status: 'cancelled', terminated_at: new Date() })
					.where(eq(schema.jobs.id, job.id))
					.run();
				jobsEmitter.emit('change', {
					type: 'status',
					jobId: input.jobId,
					status: 'cancelled',
				});

				const fiber = liveFibers.get(input.jobId);
				if (fiber !== undefined) {
					yield* Fiber.interrupt(fiber);
				} else {
					settleWatchers(input.jobId);
				}
			});

		const steer = (
			jobId: string,
			text: string,
		): Effect.Effect<void, JobNotFound | JobSteerError, never> =>
			Effect.gen(function* () {
				const row = db
					.select({ job: schema.jobs, session: schema.sessions })
					.from(schema.jobs)
					.innerJoin(
						schema.sessions,
						eq(schema.jobs.session_id, schema.sessions.id),
					)
					.where(eq(schema.jobs.uuid, jobId))
					.limit(1)
					.get();

				if (row === undefined) {
					return yield* new JobNotFound({ jobId });
				}
				const job = row.job;
				const session = row.session;

				if (job.status !== 'running') {
					return yield* new JobSteerError({
						code: 'NOT_RUNNING',
						message: `Job ${jobId} cannot be steered because it is ${job.status}; only running jobs can be steered.`,
					});
				}
				if (job.origin === 'remote') {
					return yield* new JobSteerError({
						code: 'NOT_RUNNING',
						message: `Job ${jobId} is a turn driven outside oagent and cannot be steered; wait for it to finish.`,
					});
				}
				if (closingJobs.has(jobId)) {
					return yield* new JobSteerError({
						code: 'NOT_RUNNING',
						message: `Job ${jobId} has finished its harness turn.`,
					});
				}

				const backend = session.backend;
				const harness = yield* harnessRegistry.resolveForSession(session).pipe(
					Effect.mapError(
						(error) =>
							new JobSteerError({
								code: 'UNSUPPORTED_BACKEND',
								message: error.message,
							}),
					),
				);
				const steer = harness.steer;
				if (steer === undefined) {
					return yield* new JobSteerError({
						code: 'UNSUPPORTED_BACKEND',
						message: `Steering is not supported for backend "${backend}".`,
					});
				}

				if (session.harness_session_id === null) {
					return yield* new JobSteerError({
						code: 'SESSION_NOT_READY',
						message: `Job ${jobId} cannot be steered yet because its harness session ID has not been recorded. Try again after the session starts.`,
					});
				}

				const result = yield* steer({
					sessionId: session.harness_session_id,
					text,
				}).pipe(
					Effect.mapError(
						(error) =>
							new JobSteerError({
								code: error.code,
								message: error.message,
							}),
					),
				);
				const current = db
					.select({ status: schema.jobs.status })
					.from(schema.jobs)
					.where(eq(schema.jobs.id, job.id))
					.get();
				if (current?.status !== 'running' || closingJobs.has(jobId)) {
					return yield* new JobSteerError({
						code: 'NOT_RUNNING',
						message: `Job ${jobId} finished while steering; start a new turn instead.`,
					});
				}

				publishEvent(job.id, jobId, {
					sessionUpdate: 'user_message_chunk',
					messageId: result.messageId,
					content: { type: 'text', text: result.text },
					_meta: { 'oagent/steer': true },
				});
			});

		const wait = (input: {
			jobId: string;
			timeoutMs?: number;
		}): Effect.Effect<WaitResult, JobNotFound, never> =>
			Effect.gen(function* () {
				const findJob = () =>
					db
						.select({ job: schema.jobs, session: schema.sessions })
						.from(schema.jobs)
						.innerJoin(
							schema.sessions,
							eq(schema.jobs.session_id, schema.sessions.id),
						)
						.where(eq(schema.jobs.uuid, input.jobId))
						.limit(1)
						.get();
				const row = findJob();

				if (row === undefined) {
					return yield* Effect.fail(new JobNotFound({ jobId: input.jobId }));
				}

				if (row.job.status !== 'running') {
					return toWaitResult(row.job, row.session.uuid);
				}

				const fiber = liveFibers.get(input.jobId);

				if (fiber !== undefined) {
					const joined = Fiber.join(fiber).pipe(Effect.exit);
					if (input.timeoutMs === undefined) yield* joined;
					else yield* joined.pipe(Effect.timeoutOption(input.timeoutMs));

					const updated = findJob();
					if (updated === undefined) {
						return yield* Effect.fail(new JobNotFound({ jobId: input.jobId }));
					}
					return toWaitResult(updated.job, updated.session.uuid);
				}

				// Defensive fallback: poll the row at 500ms cadence
				const deadline =
					input.timeoutMs === undefined
						? undefined
						: Date.now() + input.timeoutMs;
				while (deadline === undefined || Date.now() < deadline) {
					const latest = findJob();
					if (latest === undefined) {
						return yield* Effect.fail(new JobNotFound({ jobId: input.jobId }));
					}
					if (latest.job.status !== 'running') {
						return toWaitResult(latest.job, latest.session.uuid);
					}
					yield* Effect.sleep(500);
				}
				return { status: 'running' };
			});

		type JobSummary = {
			id: string;
			title: string;
			status: 'running' | 'done' | 'error' | 'cancelled';
			origin: JobOrigin;
			createdAt: number;
			terminatedAt?: number;
			prompt: string;
			cwd: string;
			backend: HarnessId;
			model?: string;
			agentType?: string;
			sessionId: string;
			harnessSessionId?: string;
			worktreePath?: string;
			worktreeBranch?: string;
		};

		const toJobSummary = (row: {
			job: typeof schema.jobs.$inferSelect;
			session: typeof schema.sessions.$inferSelect;
		}): JobSummary => ({
			id: row.job.uuid,
			title: row.session.title,
			status: row.job.status,
			origin: row.job.origin,
			createdAt: row.job.created_at.getTime(),
			terminatedAt: row.job.terminated_at?.getTime(),
			prompt: row.job.prompt,
			cwd: row.session.cwd,
			backend: row.session.backend,
			model: row.job.model ?? undefined,
			agentType: row.job.agent_type ?? undefined,
			sessionId: row.session.uuid,
			harnessSessionId: row.session.harness_session_id ?? undefined,
			worktreePath: row.session.worktree_path ?? undefined,
			worktreeBranch: row.session.worktree_branch ?? undefined,
		});

		const list = (): JobSummary[] => {
			const rows = db
				.select({ job: schema.jobs, session: schema.sessions })
				.from(schema.jobs)
				.innerJoin(
					schema.sessions,
					eq(schema.jobs.session_id, schema.sessions.id),
				)
				.where(isNull(schema.jobs.side_chat_id))
				.orderBy(
					sql`(${schema.jobs.status} = 'running') DESC`,
					desc(schema.jobs.created_at),
				)
				.all();

			return rows.map(toJobSummary);
		};

		const listForSession = (sessionId: number): JobSummary[] =>
			db
				.select({ job: schema.jobs, session: schema.sessions })
				.from(schema.jobs)
				.innerJoin(
					schema.sessions,
					eq(schema.jobs.session_id, schema.sessions.id),
				)
				.where(
					and(
						eq(schema.jobs.session_id, sessionId),
						isNull(schema.jobs.side_chat_id),
					),
				)
				.orderBy(schema.jobs.created_at, schema.jobs.id)
				.all()
				.map(toJobSummary);

		const getJobMetadata = (jobId: string): JobSummary | undefined => {
			const job = db
				.select({ job: schema.jobs, session: schema.sessions })
				.from(schema.jobs)
				.innerJoin(
					schema.sessions,
					eq(schema.jobs.session_id, schema.sessions.id),
				)
				.where(eq(schema.jobs.uuid, jobId))
				.limit(1)
				.get();
			if (job === undefined) return undefined;

			return toJobSummary(job);
		};

		const getRootJobMetadata = (jobId: string): JobSummary | undefined => {
			const job = db
				.select({ job: schema.jobs, session: schema.sessions })
				.from(schema.jobs)
				.innerJoin(
					schema.sessions,
					eq(schema.jobs.session_id, schema.sessions.id),
				)
				.where(
					and(eq(schema.jobs.uuid, jobId), isNull(schema.jobs.side_chat_id)),
				)
				.limit(1)
				.get();
			if (job === undefined) return undefined;

			return toJobSummary(job);
		};

		const subscribe = (
			jobId: string,
			listener: (
				payload:
					| { type: 'event'; event: JobUpdate; sequence: number }
					| { type: 'terminal' }
					| { type: 'shutdown' },
			) => void,
		): (() => void) => {
			let emitter = liveEmitters.get(jobId);
			if (emitter === undefined) {
				if (lifecycle.shuttingDown) {
					listener({ type: 'shutdown' });
					return () => {};
				}
				const row = db
					.select({ status: schema.jobs.status })
					.from(schema.jobs)
					.where(eq(schema.jobs.uuid, jobId))
					.limit(1)
					.get();
				if (row?.status !== 'running') return () => {};
				emitter = new EventEmitter();
				emitter.setMaxListeners(0);
				liveEmitters.set(jobId, emitter);
				watchedJobs.add(jobId);
			}
			const subscribed = emitter;

			const onEvent = (payload: { event: JobUpdate; sequence: number }) =>
				listener({
					type: 'event',
					event: payload.event,
					sequence: payload.sequence,
				});
			const onTerminal = () => listener({ type: 'terminal' });
			const onShutdown = () => listener({ type: 'shutdown' });

			subscribed.on('event', onEvent);
			subscribed.once(TERMINAL_EVENT, onTerminal);
			subscribed.once(SHUTDOWN_EVENT, onShutdown);
			if (lifecycle.shuttingDown) onShutdown();

			return () => {
				subscribed.off('event', onEvent);
				subscribed.off(TERMINAL_EVENT, onTerminal);
				subscribed.off(SHUTDOWN_EVENT, onShutdown);
				if (
					watchedJobs.has(jobId) &&
					liveEmitters.get(jobId) === subscribed &&
					subscribed.listenerCount('event') === 0
				) {
					watchedJobs.delete(jobId);
					liveEmitters.delete(jobId);
				}
			};
		};

		const subscribeJobs = (
			listener: (change: JobsChange) => void,
		): (() => void) => {
			jobsEmitter.on('change', listener);
			return () => {
				jobsEmitter.off('change', listener);
			};
		};

		const listAliases = () => {
			return db
				.select()
				.from(schema.modelAliases)
				.orderBy(schema.modelAliases.name)
				.all();
		};

		const saveAlias = (input: {
			name: string;
			backend: string;
			model_id: string;
			reasoning_effort?: string | null;
			description?: string | null;
		}) => {
			const now = new Date();
			db.insert(schema.modelAliases)
				.values({
					name: input.name,
					backend: input.backend,
					model_id: input.model_id,
					reasoning_effort: input.reasoning_effort ?? null,
					description: input.description ?? null,
					created_at: now,
					updated_at: now,
				})
				.onConflictDoUpdate({
					target: schema.modelAliases.name,
					set: {
						backend: input.backend,
						model_id: input.model_id,
						reasoning_effort: input.reasoning_effort ?? null,
						description: input.description ?? null,
						updated_at: now,
					},
				})
				.run();
			return {
				name: input.name,
				backend: input.backend,
				model_id: input.model_id,
				reasoning_effort: input.reasoning_effort ?? undefined,
				description: input.description ?? undefined,
			};
		};

		const deleteAlias = (name: string): boolean => {
			const existing = db
				.select()
				.from(schema.modelAliases)
				.where(eq(schema.modelAliases.name, name))
				.limit(1)
				.get();
			if (existing === undefined) {
				return false;
			}
			db.delete(schema.modelAliases)
				.where(eq(schema.modelAliases.name, name))
				.run();
			return true;
		};

		const shutdown = yield* Effect.cached(
			Effect.gen(function* () {
				lifecycle.shuttingDown = true;
				const running = Array.from(liveFibers.entries());
				const external = Array.from(externalJobs.values());
				for (const entry of running) shutdownJobs.add(entry[0]);
				for (const job of external) shutdownJobs.add(job.jobId);
				for (const job of external)
					liveEmitters.get(job.jobId)?.emit(SHUTDOWN_EVENT);
				for (const entry of running)
					liveEmitters.get(entry[0])?.emit(SHUTDOWN_EVENT);
				for (const jobId of watchedJobs)
					liveEmitters.get(jobId)?.emit(SHUTDOWN_EVENT);
				yield* Effect.forEach(running, (entry) => Fiber.interrupt(entry[1]), {
					concurrency: 'unbounded',
					discard: true,
				});
				// No fiber winds these down: leave the rows running and interrupted, which
				// startup recovery then ends.
				for (const job of external) {
					externalJobs.delete(job.jobId);
					liveEmitters.delete(job.jobId);
					db.update(schema.jobs)
						.set({ interrupted_at: new Date() })
						.where(
							and(
								eq(schema.jobs.id, job.internalId),
								eq(schema.jobs.status, 'running'),
							),
						)
						.run();
				}
			}),
		);
		yield* Effect.addFinalizer(() => shutdown);

		const isOwnedLocally = (jobId: string): boolean =>
			liveFibers.has(jobId) ||
			closingJobs.has(jobId) ||
			reservedJobs.has(jobId) ||
			externalJobs.has(jobId);

		/** Row is still running under the runner and heartbeat the snapshot saw. */
		const unchangedSince = (job: typeof schema.jobs.$inferSelect) =>
			and(
				eq(schema.jobs.status, 'running'),
				job.heartbeat_at === null
					? isNull(schema.jobs.heartbeat_at)
					: eq(schema.jobs.heartbeat_at, job.heartbeat_at),
				job.runner_pid === null
					? isNull(schema.jobs.runner_pid)
					: eq(schema.jobs.runner_pid, job.runner_pid),
			);

		const recoverRow = (row: {
			job: typeof schema.jobs.$inferSelect;
			session: typeof schema.sessions.$inferSelect;
		}) =>
			Effect.gen(function* () {
				const pidAlive =
					row.job.runner_pid === null || row.job.runner_pid === process.pid
						? false
						: yield* isRunnerAlive(row.job.runner_pid).pipe(Effect.orDie);
				const alive = isRunnerLive({
					runnerPid: row.job.runner_pid,
					heartbeatAt: row.job.heartbeat_at,
					now: Date.now(),
					engineStartedAt,
					ownPid: process.pid,
					staleAfter: timings.staleAfter,
					pidAlive,
				});
				// A crash loses the in-memory requests; a resumed turn asks anew, and
				// a job being ended must not leave them pending. Published (not just
				// stored) so streams see the resolution before any terminal.
				if (!alive && !isOwnedLocally(row.job.uuid)) {
					for (const request of permissionRequests.pending(row.job.uuid)) {
						publishEvent(row.job.id, row.job.uuid, {
							sessionUpdate: 'permission_resolved',
							requestId: request.requestId,
							outcome: 'cancelled',
						});
					}
				}
				const decision = recoveryDecision({
					runnerAlive: alive,
					origin: row.job.origin,
					resumeCount: row.job.resume_count,
					backend: row.session.backend,
					interruptedAt: row.job.interrupted_at,
					harnessSessionId: row.session.harness_session_id,
					model: row.job.model,
				});
				if (decision === 'skip') return;
				// The liveness probe above is async, so the job may have been
				// reserved or started here since the snapshot was read.
				if (isOwnedLocally(row.job.uuid)) return;
				if (decision !== 'resume') {
					const gaveUp = db
						.update(schema.jobs)
						.set({
							status: 'error',
							error_message: decision.error,
							terminated_at: new Date(),
						})
						.where(and(eq(schema.jobs.id, row.job.id), unchangedSince(row.job)))
						.returning({ id: schema.jobs.id })
						.get();
					if (gaveUp !== undefined) {
						settleWatchers(row.job.uuid);
						jobsEmitter.emit('change', {
							type: 'status',
							jobId: row.job.uuid,
							status: 'error',
						});
					}
					return;
				}
				if (row.job.model === null) return;
				const backend = row.session.backend;
				const reservation: JobReservation = {
					internalId: row.job.id,
					jobId: row.job.uuid,
					prompt: continuationPrompt,
					cwd: row.session.cwd,
					backend,
					model: row.job.model,
					reasoningEffort: row.job.reasoning_effort ?? undefined,
					agentTarget: undefined,
					session: row.session,
				};
				yield* Effect.gen(function* () {
					const agentTarget =
						row.job.agent_target !== null
							? row.job.agent_target
							: row.job.agent_type === null
								? undefined
								: yield* resolveAgentType(row.job.agent_type, backend);
					const claimed = db
						.update(schema.jobs)
						.set({
							runner_pid: process.pid,
							heartbeat_at: new Date(),
							interrupted_at: null,
							resume_count: row.job.resume_count + 1,
						})
						.where(
							and(
								eq(schema.jobs.id, row.job.id),
								eq(schema.jobs.resume_count, row.job.resume_count),
								unchangedSince(row.job),
							),
						)
						.returning({ id: schema.jobs.id })
						.get();
					if (claimed !== undefined) {
						reservedJobs.add(row.job.uuid);
						yield* runReserved({
							reservation: { ...reservation, agentTarget },
						});
					}
				}).pipe(
					Effect.catch((error) => failReserved(reservation, error)),
					Effect.orDie,
				);
			});

		const recoverStranded = (
			onRowFailure: (cause: Cause.Cause<never>) => Effect.Effect<void>,
		) =>
			Effect.gen(function* () {
				const stranded = db
					.select({ job: schema.jobs, session: schema.sessions })
					.from(schema.jobs)
					.innerJoin(
						schema.sessions,
						eq(schema.jobs.session_id, schema.sessions.id),
					)
					.where(eq(schema.jobs.status, 'running'))
					.all();
				for (const row of stranded) {
					if (lifecycle.shuttingDown) return;
					if (isOwnedLocally(row.job.uuid)) continue;
					yield* recoverRow(row).pipe(Effect.catchCause(onRowFailure));
				}
			});

		yield* recoverStranded((cause) => Effect.failCause(cause));

		const settleFinishedWatchers = Effect.sync(() => {
			for (const jobId of Array.from(watchedJobs)) {
				const row = db
					.select({ status: schema.jobs.status })
					.from(schema.jobs)
					.where(eq(schema.jobs.uuid, jobId))
					.limit(1)
					.get();
				if (row?.status !== 'running') settleWatchers(jobId);
			}
		});

		const heartbeat = Effect.sync(() => {
			const ids = Array.from(
				new Set([
					...liveFibers.keys(),
					...reservedJobs,
					...externalJobs.keys(),
				]),
			);
			if (ids.length === 0) return;
			db.update(schema.jobs)
				.set({ heartbeat_at: new Date() })
				.where(
					and(
						inArray(schema.jobs.uuid, ids),
						eq(schema.jobs.status, 'running'),
					),
				)
				.run();
		});
		const everyInterval = (interval: number, run: Effect.Effect<void>) =>
			Effect.forever(
				Effect.sleep(interval).pipe(
					Effect.andThen(
						run.pipe(
							Effect.catchCause((cause) =>
								Effect.logError('background job maintenance failed', cause),
							),
						),
					),
				),
			);
		yield* Effect.forkScoped(
			everyInterval(timings.heartbeatInterval, heartbeat),
		);
		yield* Effect.forkScoped(
			everyInterval(
				timings.reconcileInterval,
				recoverStranded((cause) =>
					Effect.logError('recovering a stranded job failed', cause),
				).pipe(Effect.andThen(settleFinishedWatchers)),
			),
		);

		return {
			start,
			shutdown,
			reserve,
			hasRunning: () =>
				db
					.select({ id: schema.jobs.id })
					.from(schema.jobs)
					.where(eq(schema.jobs.status, 'running'))
					.limit(1)
					.get() !== undefined,
			resolveBackend,
			hasHarnessPrefix,
			validateStart,
			runReserved,
			failReserved,
			openExternal,
			writeHarnessMetadata,
			cancel,
			steer,
			wait,
			list,
			listForSession,
			getJobMetadata,
			getRootJobMetadata,
			subscribe,
			subscribeJobs,
			listAliases,
			saveAlias,
			deleteAlias,
			readAllEvents: (jobId: string): JobUpdate[] => {
				const job = db
					.select({ id: schema.jobs.id })
					.from(schema.jobs)
					.where(eq(schema.jobs.uuid, jobId))
					.limit(1)
					.get();
				if (job === undefined) return [];
				const events: JobUpdate[] = [];
				let cursor = 0;
				for (;;) {
					const page = readEventsPage(job.id, cursor, 500);
					for (const entry of page.events) events.push(entry.event);
					if (page.nextCursor === null) return events;
					cursor = page.nextCursor;
				}
			},
			toolCallCountsByKind: (
				jobIds: readonly string[],
			): Map<string, Record<string, number>> => {
				const counts = new Map<string, Record<string, number>>();
				if (jobIds.length === 0) return counts;
				const rows = db
					.select({
						jobId: schema.jobs.uuid,
						toolCallId: schema.toolCallEvents.tool_call_id,
						kind: schema.toolCallEvents.kind,
					})
					.from(schema.events)
					.innerJoin(schema.jobs, eq(schema.events.job_id, schema.jobs.id))
					.innerJoin(
						schema.toolCallEvents,
						eq(schema.events.id, schema.toolCallEvents.event_id),
					)
					.where(
						and(
							inArray(schema.jobs.uuid, [...jobIds]),
							eq(schema.events.type, 'tool_call'),
						),
					)
					.orderBy(schema.events.id)
					.all();
				const kindsByJob = new Map<string, Map<string, string | null>>();
				for (const row of rows) {
					const kinds = kindsByJob.get(row.jobId) ?? new Map();
					kinds.set(
						row.toolCallId,
						row.kind ?? kinds.get(row.toolCallId) ?? null,
					);
					kindsByJob.set(row.jobId, kinds);
				}
				for (const jobId of jobIds) {
					const jobCounts: Record<string, number> = {};
					for (const kind of kindsByJob.get(jobId)?.values() ?? []) {
						const name = kind ?? 'other';
						jobCounts[name] = (jobCounts[name] ?? 0) + 1;
					}
					counts.set(jobId, jobCounts);
				}
				return counts;
			},
			readEventsPage: (jobId: string, sinceId: number, limit: number) => {
				const job = db
					.select()
					.from(schema.jobs)
					.where(eq(schema.jobs.uuid, jobId))
					.limit(1)
					.get();
				if (job === undefined) return { events: [], nextCursor: null };
				return readEventsPage(job.id, sinceId, limit);
			},
		};
	}),
}) {
	static readonly layer = Layer.effect(Jobs, Jobs.make).pipe(
		Layer.provide(HarnessRegistry.layer),
		Layer.provide(Agents.layer),
		Layer.provide(Db.layer),
		Layer.provide(Worktrees.layer),
		Layer.provide(PermissionRequests.layer),
	);
}

function toWaitResult(
	job: {
		uuid: string;
		status: 'running' | 'done' | 'error' | 'cancelled';
		text: string | null;
		stop_reason: string | null;
		error_message: string | null;
	},
	sessionId: string,
): WaitResult {
	if (job.status === 'running') return { status: 'running' };
	if (job.status === 'cancelled') {
		return { status: 'cancelled', sessionId };
	}
	if (job.status === 'done') {
		if (job.text === null) {
			throw new Error(`Invariant violated: done job ${job.uuid} missing text`);
		}
		return {
			status: 'done',
			sessionId,
			text: job.text,
			stopReason: job.stop_reason ?? undefined,
		};
	}
	if (job.error_message === null) {
		throw new Error(
			`Invariant violated: error job ${job.uuid} missing error_message`,
		);
	}
	return {
		status: 'error',
		message: job.error_message,
		sessionId,
	};
}

function formatUntypedFailure(cause: Cause.Cause<unknown>): string {
	return Cause.hasDies(cause)
		? formatJobError(Cause.squash(cause))
		: 'The turn was interrupted before it finished.';
}

function formatJobError(error: unknown): string {
	if (error !== null && typeof error === 'object') {
		const tag =
			'_tag' in error && typeof error._tag === 'string' ? error._tag : 'Error';
		const message =
			'message' in error && typeof error.message === 'string'
				? error.message
				: String(error);
		const code =
			'code' in error && typeof error.code === 'string'
				? `(${error.code})`
				: '';
		return `${tag}${code}: ${message}`;
	}
	return String(error);
}
