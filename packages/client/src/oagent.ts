import { ORPCError } from '@orpc/client';
import {
	Clock,
	Config,
	Context,
	Effect,
	Layer,
	Ref,
	Semaphore,
	Stream,
} from 'effect';
import { FetchHttpClient, HttpClient } from 'effect/http';
import {
	type AutoStartOptions,
	ConnectionRefused,
	isConnectionRefused,
	isLocalUrl,
	runServiceEnsure,
} from './connection.ts';
import {
	type OagentError,
	OagentRequestError,
	OagentUnavailableError,
} from './errors.ts';
import { createRpcClient } from './rpc.ts';
import { decodeSseBody, jobChangeStream, resumableJobEvents } from './sse.ts';
import type {
	JobChange,
	JobEvent,
	JobEventsOptions,
	PermissionOutcome,
	SessionResult,
	SessionResultOptions,
	SessionStartInput,
	WaitResult,
} from './types.ts';

export type OagentOptions = {
	/** Engine base URL. Defaults to `http://localhost:$OPENCODE_MCP_PORT` (17777). */
	readonly url?: string;
	/**
	 * Start a local engine through `oagent service ensure` when a localhost
	 * engine refuses connections. Enabled by default; `false` disables it.
	 */
	readonly autoStart?: false | AutoStartOptions;
};

export type FinishedWaitResult = Exclude<WaitResult, { status: 'running' }>;

const WAIT_CHUNK_MS = 60_000;

const defaultUrl = Config.String('OPENCODE_MCP_PORT').pipe(
	Config.withDefault('17777'),
	Config.map((port) => `http://localhost:${port}`),
);

function makeOagent(options: OagentOptions = {}) {
	return Effect.gen(function* () {
		const url =
			options.url ??
			(yield* Effect.gen(function* () {
				return yield* defaultUrl;
			}).pipe(Effect.orDie));
		const autoStart =
			options.autoStart === false ? undefined : (options.autoStart ?? {});
		const canAutoStart = autoStart !== undefined && isLocalUrl(url);
		const rpc = createRpcClient(url);
		const http = yield* HttpClient.HttpClient.pipe(
			Effect.provide(FetchHttpClient.layer),
		);

		const ensureLock = yield* Semaphore.make(1);
		const lastEnsuredAt = yield* Ref.make(0);

		const unavailable = (cause: unknown) =>
			new OagentUnavailableError({
				url,
				message: `Request to the oagent engine at ${url} failed: ${
					cause instanceof Error ? cause.message : String(cause)
				}`,
				cause,
			});

		const toTransportError = (cause: unknown) => {
			if (isConnectionRefused(cause)) return new ConnectionRefused({ cause });
			if (cause instanceof ORPCError) {
				return new OagentRequestError({
					code: cause.code,
					message: cause.message,
				});
			}
			return unavailable(cause);
		};

		const refusedToUnavailable = (error: ConnectionRefused) =>
			Effect.fail(
				new OagentUnavailableError({
					url,
					message: canAutoStart
						? `Could not reach the oagent engine at ${url} even after starting it`
						: `The oagent engine at ${url} refused the connection`,
					cause: error.cause,
				}),
			);

		// Callers that were refused while another caller was starting the engine
		// skip the spawn: the engine came up after their attempt began.
		const ensureOnce = (attemptStartedAt: number) =>
			ensureLock.withPermits(1)(
				Effect.gen(function* () {
					if ((yield* Ref.get(lastEnsuredAt)) >= attemptStartedAt) return;
					yield* runServiceEnsure(url, autoStart ?? {});
					yield* Ref.set(lastEnsuredAt, yield* Clock.currentTimeMillis);
				}),
			);

		const withAutoStart = <A>(
			attempt: Effect.Effect<A, OagentError | ConnectionRefused>,
		): Effect.Effect<A, OagentError> =>
			Effect.gen(function* () {
				const startedAt = yield* Clock.currentTimeMillis;
				return yield* attempt.pipe(
					Effect.catchTag('ConnectionRefused', (refused) =>
						canAutoStart
							? ensureOnce(startedAt).pipe(
									Effect.andThen(attempt),
									Effect.catchTag('ConnectionRefused', refusedToUnavailable),
								)
							: refusedToUnavailable(refused),
					),
				);
			});

		const call = <A>(run: (signal: AbortSignal) => Promise<A>) =>
			withAutoStart(Effect.tryPromise({ try: run, catch: toTransportError }));

		const httpFailure = (status: number, body: string) =>
			status === 503
				? // The engine answers 503 while it restarts, so a retry can succeed.
					unavailable(new Error(body.trim() || 'HTTP 503'))
				: new OagentRequestError({
						code: `HTTP_${status}`,
						message: body.trim() || `Engine responded with HTTP ${status}`,
						status,
					});

		const openEventStream = (
			path: string,
			headers: Readonly<Record<string, string>> = {},
		) =>
			withAutoStart(
				http
					.get(`${url}${path}`, {
						headers: { accept: 'text/event-stream', ...headers },
					})
					.pipe(
						Effect.mapError(toTransportError),
						Effect.flatMap((response) => {
							if (response.status >= 200 && response.status < 300) {
								return Effect.succeed(response);
							}
							return response.text.pipe(
								Effect.mapError(toTransportError),
								Effect.flatMap((body) =>
									Effect.fail(httpFailure(response.status, body)),
								),
							);
						}),
					),
			);

		const connectBody = (path: string, headers?: Record<string, string>) =>
			openEventStream(path, headers).pipe(
				Effect.map((response) => response.stream),
			);

		const eventFrames = (path: string) =>
			Stream.unwrap(
				connectBody(path).pipe(Effect.map((body) => decodeSseBody(body, url))),
			);

		const waitForJob = (
			jobId: string,
		): Effect.Effect<FinishedWaitResult, OagentError> =>
			call((signal) =>
				rpc.jobs.wait({ jobId, timeoutMs: WAIT_CHUNK_MS }, { signal }),
			).pipe(
				Effect.flatMap((result) =>
					result.status === 'running'
						? waitForJob(jobId)
						: Effect.succeed(result),
				),
			);

		const readResult = (sessionId: string) =>
			call((signal) => rpc.sessions.result({ sessionId }, { signal }));

		// Never sends `wait` to the engine: a single request held for a whole
		// turn would hit client fetch timeouts, so wait through chunked job polls.
		const fetchResult = (
			sessionId: string,
			wait: boolean,
		): Effect.Effect<SessionResult, OagentError> =>
			readResult(sessionId).pipe(
				Effect.flatMap((result) =>
					wait && result.status === 'running'
						? waitForJob(result.jobId).pipe(
								Effect.andThen(readResult(sessionId)),
							)
						: Effect.succeed(result),
				),
			);

		return {
			sessions: {
				start: (input: SessionStartInput) =>
					call((signal) => rpc.sessions.start(input, { signal })),
				send: (sessionId: string, prompt: string) =>
					call((signal) =>
						rpc.sessions.sendMessage({ sessionId, prompt }, { signal }),
					),
				cancel: (sessionId: string) =>
					call((signal) => rpc.sessions.cancel({ sessionId }, { signal })),
				get: (sessionId: string) =>
					call((signal) => rpc.sessions.get({ sessionId }, { signal })),
				result: (sessionId: string, resultOptions?: SessionResultOptions) =>
					fetchResult(sessionId, resultOptions?.wait === true),
			},
			jobs: {
				get: (jobId: string) =>
					call((signal) => rpc.jobs.get({ jobId }, { signal })),
				wait: waitForJob,
				/**
				 * The stream reconnects internally from the last delivered event; a
				 * caller that re-subscribes itself (e.g. after the stream fails) must
				 * pass `{ after: lastHandledSequence }` to avoid replay.
				 */
				events: (
					jobId: string,
					eventsOptions?: JobEventsOptions,
				): Stream.Stream<JobEvent, OagentError> =>
					resumableJobEvents({
						connect: (lastSequence) =>
							connectBody(
								`/jobs/${encodeURIComponent(jobId)}/events`,
								lastSequence === undefined
									? undefined
									: { 'last-event-id': String(lastSequence) },
							),
						url,
						after: eventsOptions?.after,
					}),
				changes: (): Stream.Stream<JobChange, OagentError> =>
					jobChangeStream(eventFrames('/jobs/events'), url),
			},
			permissions: {
				respond: (requestId: string, outcome: PermissionOutcome) =>
					call((signal) =>
						rpc.permissions.respond({ requestId, outcome }, { signal }),
					),
			},
		};
	});
}

export class Oagent extends Context.Service<Oagent>()('oagent/Client', {
	make: makeOagent,
}) {
	static readonly layer = (options?: OagentOptions) =>
		Layer.effect(Oagent, makeOagent(options));
}
