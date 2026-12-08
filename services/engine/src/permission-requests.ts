import type {
	PermissionOption,
	RequestPermissionRequest,
	RequestPermissionResponse,
	ToolCallUpdate,
} from '@agentclientprotocol/sdk';
import { randomUUIDv7 } from 'bun';
import { eq } from 'drizzle-orm';
import { Context, Deferred, Effect, Layer, Schema } from 'effect';
import { Db } from './db/client.ts';
import * as schema from './db/schema.ts';
import type { JobUpdate, PermissionResolvedUpdate } from './job-update.ts';

export class PermissionNotPending extends Schema.TaggedError<PermissionNotPending>()(
	'PermissionNotPending',
	{ requestId: Schema.String },
) {
	override get message() {
		return `Permission request ${this.requestId} is not pending: it is unknown, already resolved, or was lost to a restart.`;
	}
}

export class PermissionOptionNotOffered extends Schema.TaggedError<PermissionOptionNotOffered>()(
	'PermissionOptionNotOffered',
	{ requestId: Schema.String, optionId: Schema.String },
) {
	override get message() {
		return `Option ${this.optionId} is not offered by permission request ${this.requestId}.`;
	}
}

export type PermissionOutcome =
	| { type: 'selected'; optionId: string }
	| { type: 'rejected' };

export type PendingPermission = {
	requestId: string;
	toolCall: ToolCallUpdate;
	options: PermissionOption[];
	createdAt: number;
};

type PendingEntry = {
	jobId: string;
	options: ReadonlyArray<PermissionOption>;
	deferred: Deferred.Deferred<RequestPermissionResponse>;
	publish: (event: JobUpdate) => void;
};

const CANCELLED: RequestPermissionResponse = {
	outcome: { outcome: 'cancelled' },
};

export class PermissionRequests extends Context.Service<PermissionRequests>()(
	'oagent/PermissionRequests',
	{
		make: Effect.gen(function* () {
			const db = (yield* Db).db;
			const entries = new Map<string, PendingEntry>();

			const settle = (
				requestId: string,
				entry: PendingEntry,
				resolved: Omit<PermissionResolvedUpdate, 'sessionUpdate' | 'requestId'>,
				response: RequestPermissionResponse,
			) =>
				Effect.sync(() => {
					entries.delete(requestId);
					// Written before the answer is delivered so consumers never see the
					// turn continue while the request still looks pending.
					entry.publish({
						sessionUpdate: 'permission_resolved',
						requestId,
						...resolved,
					});
				}).pipe(
					// The agent awaits the answer, so a failed publish must not strand it.
					Effect.ensuring(Deferred.succeed(entry.deferred, response)),
				);

			const ask = (input: {
				jobId: string;
				params: RequestPermissionRequest;
				publish: (event: JobUpdate) => void;
				/** Aborting settles the request as cancelled: the agent no longer awaits an answer. */
				signal?: AbortSignal;
			}) =>
				Effect.gen(function* () {
					const requestId = randomUUIDv7();
					const deferred = yield* Deferred.make<RequestPermissionResponse>();
					const entry: PendingEntry = {
						jobId: input.jobId,
						options: input.params.options,
						deferred,
						publish: input.publish,
					};
					entries.set(requestId, entry);
					yield* Effect.sync(() =>
						input.publish({
							sessionUpdate: 'permission_request',
							requestId,
							toolCall: input.params.toolCall,
							options: input.params.options,
						}),
					);
					const signal = input.signal;
					if (signal === undefined) return yield* Deferred.await(deferred);
					const cancelOnAbort = Effect.callback<void>((resume) => {
						if (signal.aborted) {
							resume(Effect.void);
							return;
						}
						const onAbort = () => resume(Effect.void);
						signal.addEventListener('abort', onAbort, { once: true });
						return Effect.sync(() =>
							signal.removeEventListener('abort', onAbort),
						);
					}).pipe(
						Effect.andThen(
							Effect.suspend(() =>
								entries.get(requestId) === entry
									? settle(
											requestId,
											entry,
											{ outcome: 'cancelled' },
											CANCELLED,
										)
									: Effect.void,
							),
						),
						Effect.andThen(Deferred.await(deferred)),
					);
					return yield* Effect.raceFirst(
						Deferred.await(deferred),
						cancelOnAbort,
					);
				});

			const respond = (input: {
				requestId: string;
				outcome: PermissionOutcome;
			}) =>
				Effect.gen(function* () {
					const entry = entries.get(input.requestId);
					if (entry === undefined) {
						return yield* new PermissionNotPending({
							requestId: input.requestId,
						});
					}
					if (input.outcome.type === 'selected') {
						const optionId = input.outcome.optionId;
						if (!entry.options.some((option) => option.optionId === optionId)) {
							return yield* new PermissionOptionNotOffered({
								requestId: input.requestId,
								optionId,
							});
						}
						return yield* settle(
							input.requestId,
							entry,
							{ outcome: 'selected', optionId },
							{ outcome: { outcome: 'selected', optionId } },
						);
					}
					const reject =
						entry.options.find((option) => option.kind === 'reject_once') ??
						entry.options.find((option) => option.kind === 'reject_always');
					if (reject === undefined) {
						return yield* settle(
							input.requestId,
							entry,
							{ outcome: 'rejected' },
							CANCELLED,
						);
					}
					return yield* settle(
						input.requestId,
						entry,
						{ outcome: 'rejected', optionId: reject.optionId },
						{ outcome: { outcome: 'selected', optionId: reject.optionId } },
					);
				});

			const cancelJob = (jobId: string) =>
				Effect.forEach(
					[...entries].filter((entry) => entry[1].jobId === jobId),
					(entry) =>
						settle(
							entry[0],
							entry[1],
							{ outcome: 'cancelled' },
							CANCELLED,
						).pipe(
							Effect.catchCause((cause) =>
								Effect.logError(
									`Could not record the cancelled permission request ${entry[0]}`,
									cause,
								),
							),
						),
					{ discard: true },
				);

			const pending = (jobId: string): PendingPermission[] => {
				const requests = db
					.select({
						requestId: schema.permissionRequestEvents.request_id,
						toolCall: schema.permissionRequestEvents.tool_call,
						options: schema.permissionRequestEvents.options,
						createdAt: schema.events.created_at,
					})
					.from(schema.permissionRequestEvents)
					.innerJoin(
						schema.events,
						eq(schema.events.id, schema.permissionRequestEvents.event_id),
					)
					.innerJoin(schema.jobs, eq(schema.jobs.id, schema.events.job_id))
					.where(eq(schema.jobs.uuid, jobId))
					.orderBy(schema.events.id)
					.all();
				if (requests.length === 0) return [];
				const resolved = new Set(
					db
						.select({ requestId: schema.permissionResolvedEvents.request_id })
						.from(schema.permissionResolvedEvents)
						.innerJoin(
							schema.events,
							eq(schema.events.id, schema.permissionResolvedEvents.event_id),
						)
						.innerJoin(schema.jobs, eq(schema.jobs.id, schema.events.job_id))
						.where(eq(schema.jobs.uuid, jobId))
						.all()
						.map((row) => row.requestId),
				);
				return requests
					.filter((request) => !resolved.has(request.requestId))
					.map((request) => ({
						requestId: request.requestId,
						toolCall: request.toolCall,
						options: request.options,
						createdAt: request.createdAt.getTime(),
					}));
			};

			return { ask, respond, cancelJob, pending };
		}),
	},
) {
	static readonly layer = Layer.effect(
		PermissionRequests,
		PermissionRequests.make,
	).pipe(Layer.provide(Db.layer));
}
