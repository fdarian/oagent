import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { Effect, Schema, Stream } from 'effect';
import { Sse } from 'effect/encoding';
import { OagentRequestError, OagentUnavailableError } from './errors.ts';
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
		const sequence = Number(frame.id);
		if (frame.id === undefined || !Number.isInteger(sequence)) {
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
export function jobEventStream<E>(
	frames: Stream.Stream<Sse.Event, E>,
	url: string,
) {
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
