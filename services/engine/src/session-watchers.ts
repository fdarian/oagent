import { eq } from 'drizzle-orm';
import {
	Cause,
	Context,
	Duration,
	Effect,
	Exit,
	Layer,
	Option,
	Queue,
	Scope,
} from 'effect';
import { Db } from './db/client.ts';
import * as schema from './db/schema.ts';
import type { HarnessWatchSession, UnsolicitedTurnHandler } from './harness.ts';
import { HarnessRegistry } from './harness-registry.ts';
import { IdleExit } from './idle.ts';
import { type ExternalJobHandle, Jobs, type JobsChange } from './jobs.ts';

/** How long a watcher outlives the last turn activity on its session. */
export const REMOTE_CONTROL_WATCH_TTL = Duration.minutes(60);

/**
 * How long a Remote Control turn may go without a single update before it is
 * failed: the adapter's closing `usage_update` may never come.
 */
export const REMOTE_TURN_INACTIVITY_TIMEOUT = Duration.minutes(30);

export const SessionWatcherTimings = Context.Reference(
	'oagent/SessionWatcherTimings',
	{
		defaultValue: () => ({
			ttl: REMOTE_CONTROL_WATCH_TTL,
			remoteTurnInactivity: REMOTE_TURN_INACTIVITY_TIMEOUT,
		}),
	},
);

const CONNECTION_CLOSED_MESSAGE =
	'Claude connection closed before the Remote Control turn finished';
const TURN_INACTIVE_MESSAGE =
	'No activity from Claude for 30 minutes during the Remote Control turn';

type Watcher = {
	lastActivity: number;
	/** Job the session's metadata changes are announced under. */
	lastJobId: string;
	/** Open remote turns with the time of their last update. */
	readonly handles: Map<ExternalJobHandle, number>;
};

const noopSink: ReturnType<UnsolicitedTurnHandler> = {
	isOpen: () => false,
	appendPrompt: () => {},
	event: () => {},
	end: () => {},
};

/**
 * Keeps a session's harness process alive and recording after an oagent turn
 * ends, so turns a person drives outside oagent (Claude Remote Control) show
 * up as jobs. A watcher exists per session, from an oagent turn's end until
 * the harness connection closes or the session has been quiet for the TTL.
 */
export class SessionWatchers extends Context.Service<SessionWatchers>()(
	'oagent/SessionWatchers',
	{
		make: Effect.gen(function* () {
			const jobs = yield* Jobs;
			const harnessRegistry = yield* HarnessRegistry;
			const db = (yield* Db).db;
			const timings = yield* SessionWatcherTimings;
			const watchers = new Map<number, Watcher>();

			const watchSession = (input: {
				session: typeof schema.sessions.$inferSelect;
				harness: HarnessWatchSession;
				harnessSessionId: string;
				watcher: Watcher;
				idle: IdleExit['Service'];
			}) =>
				Effect.gen(function* () {
					const runSync = Effect.runSyncWith(yield* Effect.context<never>());
					const touch = () => {
						input.watcher.lastActivity = Date.now();
					};
					// The harness calls these synchronously from its connection handler, so
					// a failure here is logged rather than thrown into it.
					const guarded = (action: string, run: () => void) =>
						runSync(
							Effect.try({ try: run, catch: (cause) => cause }).pipe(
								Effect.catch((cause) =>
									Effect.logError(
										`Could not ${action} for session ${input.session.uuid}`,
										Cause.die(cause),
									),
								),
							),
						);

					const onTurn: UnsolicitedTurnHandler = (start) => {
						touch();
						const opened = runSync(
							jobs
								.openExternal({
									session: input.session,
									prompt: start.prompt,
									origin: 'remote',
								})
								.pipe(
									Effect.map(Option.some),
									Effect.catch((error) =>
										Effect.logWarning(
											`Not recording a Remote Control turn on session ${input.session.uuid}: ${error.message}`,
										).pipe(Effect.as(Option.none())),
									),
								),
						);
						if (Option.isNone(opened)) return noopSink;
						const handle = opened.value;
						input.watcher.handles.set(handle, Date.now());
						input.watcher.lastJobId = handle.jobId;
						const touchTurn = () => {
							touch();
							if (input.watcher.handles.has(handle)) {
								input.watcher.handles.set(handle, Date.now());
							}
						};
						return {
							isOpen: () => handle.isOpen(),
							appendPrompt: (text) =>
								guarded('record the Remote Control prompt', () => {
									touchTurn();
									handle.appendPrompt(text);
								}),
							event: (update) =>
								guarded('record a Remote Control event', () => {
									touchTurn();
									handle.publish(update);
								}),
							end: (result) =>
								guarded('finish the Remote Control turn', () => {
									touchTurn();
									handle.finish({
										text: result.text,
										stopReason: result.stopReason,
									});
									input.watcher.handles.delete(handle);
								}),
						};
					};

					const hasOpenTurn = () => {
						for (const handle of input.watcher.handles.keys()) {
							if (handle.isOpen()) return true;
							input.watcher.handles.delete(handle);
						}
						return false;
					};
					const inactivityMs = Duration.toMillis(timings.remoteTurnInactivity);
					const failInactiveTurns = Effect.forever(
						Effect.gen(function* () {
							yield* Effect.sleep(Math.min(inactivityMs / 2, 5_000));
							for (const [handle, lastCall] of input.watcher.handles) {
								if (!handle.isOpen()) {
									input.watcher.handles.delete(handle);
								} else if (Date.now() - lastCall >= inactivityMs) {
									input.watcher.handles.delete(handle);
									guarded('fail the inactive Remote Control turn', () =>
										handle.fail(TURN_INACTIVE_MESSAGE),
									);
								}
							}
						}),
					);
					const ttlMs = Duration.toMillis(timings.ttl);
					const quiet = Effect.gen(function* () {
						for (;;) {
							const remaining = input.watcher.lastActivity + ttlMs - Date.now();
							if (remaining > 0) yield* Effect.sleep(remaining);
							else if (hasOpenTurn())
								yield* Effect.sleep(Math.min(ttlMs, 5_000));
							else return;
						}
					});

					yield* input.idle.hold;
					yield* Effect.forkScoped(failInactiveTurns);
					yield* Effect.raceFirst(
						input.harness({
							harnessSessionId: input.harnessSessionId,
							readHarnessMetadata: () =>
								db
									.select({ metadata: schema.sessions.harness_metadata })
									.from(schema.sessions)
									.where(eq(schema.sessions.id, input.session.id))
									.get()?.metadata,
							onHarnessMetadata: (metadata) =>
								guarded('save the harness metadata', () =>
									jobs.writeHarnessMetadata(
										{
											sessionInternalId: input.session.id,
											jobId: input.watcher.lastJobId,
										},
										metadata,
									),
								),
							onTurn,
						}),
						quiet,
					);
				}).pipe(Effect.scoped);

			const runWatcher = (input: {
				session: typeof schema.sessions.$inferSelect;
				harness: HarnessWatchSession;
				harnessSessionId: string;
				watcher: Watcher;
				idle: IdleExit['Service'];
			}) =>
				watchSession(input).pipe(
					Effect.catchTag('HarnessWatchError', (error) =>
						Effect.logWarning(
							`Not watching session ${input.session.uuid}: ${error.message}`,
						),
					),
					Effect.onExit((exit) =>
						Effect.sync(() => {
							if (watchers.get(input.session.id) === input.watcher) {
								watchers.delete(input.session.id);
							}
						}).pipe(
							Effect.andThen(
								// Interruption means the engine is shutting down, where `Jobs`
								// marks the open turns interrupted instead.
								Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)
									? Effect.void
									: Effect.forEach(
											Array.from(input.watcher.handles.keys()),
											(handle) =>
												Effect.try({
													try: () => handle.fail(CONNECTION_CLOSED_MESSAGE),
													catch: (cause) => cause,
												}).pipe(
													Effect.catch((cause) =>
														Effect.logError(
															`Could not fail the Remote Control turn ${handle.jobId}`,
															Cause.die(cause),
														),
													),
												),
											{ discard: true },
										),
							),
						),
					),
					Effect.catchCause((cause) =>
						Cause.hasInterruptsOnly(cause)
							? Effect.failCause(cause)
							: Effect.logError(
									`Watching session ${input.session.uuid} failed`,
									cause,
								),
					),
				);

			const handleChange = (
				change: JobsChange,
				idle: IdleExit['Service'],
				scope: Scope.Scope,
			) =>
				Effect.gen(function* () {
					if (change.type === 'updated') return;
					const row = db
						.select({ job: schema.jobs, session: schema.sessions })
						.from(schema.jobs)
						.innerJoin(
							schema.sessions,
							eq(schema.jobs.session_id, schema.sessions.id),
						)
						.where(eq(schema.jobs.uuid, change.jobId))
						.limit(1)
						.get();
					if (row === undefined || row.job.side_chat_id !== null) return;

					const existing = watchers.get(row.session.id);
					if (existing !== undefined) {
						existing.lastActivity = Date.now();
						existing.lastJobId = row.job.uuid;
						return;
					}
					// Only an oagent turn that finished cleanly starts watching: a remote
					// turn that ends because the connection closed must not reopen it, and
					// after an error the adapter may be gone, so a watch would respawn one
					// that has no session loaded.
					if (
						(row.job.status !== 'done' && row.job.status !== 'cancelled') ||
						row.job.origin !== 'oagent'
					)
						return;
					const harnessSessionId = row.session.harness_session_id;
					if (harnessSessionId === null) return;
					const harness = yield* harnessRegistry
						.resolveForSession(row.session)
						.pipe(Effect.option);
					if (Option.isNone(harness)) return;
					const watch = harness.value.watchSession;
					if (watch === undefined) return;

					const watcher: Watcher = {
						lastActivity: Date.now(),
						lastJobId: row.job.uuid,
						handles: new Map(),
					};
					watchers.set(row.session.id, watcher);
					yield* Effect.forkIn(
						runWatcher({
							session: row.session,
							harness: watch,
							harnessSessionId,
							watcher,
							idle,
						}),
						scope,
					);
				});

			/**
			 * Starts reacting to finished jobs until the scope closes. Needs the
			 * engine's `IdleExit`, which only exists once the server is starting.
			 */
			const start = Effect.gen(function* () {
				const idle = yield* IdleExit;
				const scope = yield* Scope.Scope;
				const changes = yield* Queue.unbounded<JobsChange>();
				yield* Effect.acquireRelease(
					Effect.sync(() =>
						jobs.subscribeJobs((change) => Queue.offerUnsafe(changes, change)),
					),
					(unsubscribe) => Effect.sync(unsubscribe),
				);
				yield* Effect.forkScoped(
					Effect.forever(
						Queue.take(changes).pipe(
							Effect.flatMap((change) => handleChange(change, idle, scope)),
							Effect.catchCause((cause) =>
								Effect.logError('handling a job change failed', cause),
							),
						),
					),
				);
			});

			return { start };
		}),
	},
) {
	static readonly layer = Layer.effect(
		SessionWatchers,
		SessionWatchers.make,
	).pipe(
		Layer.provide(Jobs.layer),
		Layer.provide(HarnessRegistry.layer),
		Layer.provide(Db.layer),
	);
}
