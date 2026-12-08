import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { Clock, Effect, Ref, Schema, Stream } from 'effect';
import { Sse } from 'effect/encoding';
import {
	type OagentError,
	OagentRequestError,
	OagentUnavailableError,
} from './errors.ts';
import type { JobEvent } from './types.ts';

const TERMINAL_SENTINEL = '__terminal__';

const JsonData = Schema.fromJsonString(Schema.Unknown);

const JobChangeSchema = Schema.Struct({
	type: Schema.Literals(['created', 'status', 'updated']),
	jobId: Schema.String,
	status: Schema.optional(Schema.String),
});

const invalidFrame = (message: string) =>
	new OagentRequestError({ code: 'INVALID_EVENT', message });

const parseJson = (data: string) =>
	Schema.decodeUnknownEffect(JsonData)(data).pipe(
		Effect.mapError(() => invalidFrame(`Malformed event data: ${data}`)),
	);

type JobFrame =
	| { readonly kind: 'event'; readonly event: JobEvent }
	| { readonly kind: 'terminal' }
	| { readonly kind: 'eof' };

function parseJobFrame(frame: Sse.Event) {
	return Effect.gen(function* () {
		const data = yield* parseJson(frame.data);
		if (data === TERMINAL_SENTINEL) return { kind: 'terminal' } as const;
		// `Number('')` is 0, so an empty id must be rejected before conversion.
		const sequence = Number(frame.id);
		if (
			frame.id === undefined ||
			frame.id === '' ||
			!Number.isInteger(sequence)
		) {
			return yield* invalidFrame('Job event without a numeric id');
		}
		if (
			typeof data !== 'object' ||
			data === null ||
			!('sessionUpdate' in data)
		) {
			return yield* invalidFrame('Job event is not a session update');
		}
		return {
			kind: 'event',
			// The engine only writes SessionUpdate payloads on this stream.
			event: { sequence, update: data as SessionUpdate },
		} as const;
	});
}

export function decodeSseBody<E>(
	body: Stream.Stream<Uint8Array, E>,
	url: string,
) {
	return body.pipe(
		Stream.decodeText(),
		Stream.pipeThroughChannel(Sse.decode()),
		Stream.mapError(
			(cause) =>
				new OagentUnavailableError({
					url,
					message: `Event stream from ${url} failed`,
					cause,
				}),
		),
	);
}

/** Emits events until the terminal sentinel; fails if the server closes before it. */
function jobEventStream<E>(frames: Stream.Stream<Sse.Event, E>, url: string) {
	const frameToStream = (frame: JobFrame) => {
		switch (frame.kind) {
			case 'event':
				return Stream.succeed(frame.event);
			case 'terminal':
				return Stream.empty;
			case 'eof':
				return Stream.fail(
					new OagentUnavailableError({
						url,
						message:
							'Engine closed the event stream before the job finished (it may have shut down)',
					}),
				);
		}
	};
	return frames.pipe(
		Stream.mapEffect(parseJobFrame),
		Stream.concat(Stream.succeed<JobFrame>({ kind: 'eof' })),
		Stream.takeUntil((frame) => frame.kind !== 'event'),
		Stream.flatMap(frameToStream),
	);
}

type ReconnectPolicy = {
	readonly initialDelayMs: number;
	readonly maxDelayMs: number;
	/** How long the outage may last before the stream gives up. */
	readonly budgetMs: number;
};

const DEFAULT_RECONNECT_POLICY: ReconnectPolicy = {
	initialDelayMs: 500,
	maxDelayMs: 5_000,
	budgetMs: 120_000,
};

type ReconnectState = {
	readonly lastSequence: number | undefined;
	readonly delayMs: number;
	readonly outageSince: number | undefined;
};

/**
 * Job events that survive dropped connections. `connect` is called again with
 * the last delivered sequence after a transport failure or an EOF before the
 * terminal sentinel; any other error ends the stream.
 *
 * A hand-rolled loop instead of `Stream.retry`: that only resets its schedule
 * once an element arrives, so a connection that stays open on an idle job
 * and then drops would inherit the stale outage clock.
 */
export function resumableJobEvents(options: {
	readonly connect: (
		lastSequence: number | undefined,
	) => Effect.Effect<
		Stream.Stream<Sse.Event, OagentUnavailableError>,
		OagentError
	>;
	readonly url: string;
	readonly after: number | undefined;
	readonly policy?: ReconnectPolicy;
}): Stream.Stream<JobEvent, OagentError> {
	const policy = options.policy ?? DEFAULT_RECONNECT_POLICY;
	const fresh: ReconnectState = {
		lastSequence: options.after,
		delayMs: policy.initialDelayMs,
		outageSince: undefined,
	};

	return Stream.unwrap(
		Effect.gen(function* () {
			const state = yield* Ref.make(fresh);

			const connected = Ref.update(state, (current) => ({
				lastSequence: current.lastSequence,
				delayMs: policy.initialDelayMs,
				outageSince: undefined,
			}));

			const backOff = (error: OagentUnavailableError) =>
				Effect.gen(function* () {
					const now = yield* Clock.currentTimeMillis;
					const current = yield* Ref.get(state);
					const outageSince = current.outageSince ?? now;
					const remaining = policy.budgetMs - (now - outageSince);
					if (remaining <= 0) return yield* error;
					yield* Ref.set(state, {
						lastSequence: current.lastSequence,
						delayMs: Math.min(current.delayMs * 2, policy.maxDelayMs),
						outageSince,
					});
					yield* Effect.sleep(Math.min(current.delayMs, remaining));
				});

			const deliverNew = (event: JobEvent) =>
				Ref.modify(state, (current) =>
					current.lastSequence !== undefined &&
					event.sequence <= current.lastSequence
						? ([false, current] as const)
						: ([true, { ...current, lastSequence: event.sequence }] as const),
				);

			const attempt = (): Stream.Stream<JobEvent, OagentError> =>
				Stream.unwrap(
					Effect.gen(function* () {
						const lastSequence = (yield* Ref.get(state)).lastSequence;
						const frames = yield* options.connect(lastSequence);
						yield* connected;
						return jobEventStream(frames, options.url).pipe(
							Stream.filterEffect(deliverNew),
						);
					}),
				).pipe(
					Stream.catchTag('OagentUnavailableError', (error) =>
						Stream.unwrap(backOff(error).pipe(Effect.map(attempt))),
					),
				);

			return attempt();
		}),
	);
}

/** Emits job changes forever; fails if the server closes the connection. */
export function jobChangeStream<E>(
	frames: Stream.Stream<Sse.Event, E>,
	url: string,
) {
	return frames.pipe(
		Stream.mapEffect((frame) =>
			parseJson(frame.data).pipe(
				Effect.flatMap(Schema.decodeUnknownEffect(JobChangeSchema)),
				Effect.mapError(() =>
					invalidFrame(`Invalid job change: ${frame.data}`),
				),
			),
		),
		Stream.concat(
			Stream.fail(
				new OagentUnavailableError({
					url,
					message: 'Engine closed the job change stream',
				}),
			),
		),
	);
}
