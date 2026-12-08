import { afterEach, expect, test } from 'bun:test';
import { Effect, Stream } from 'effect';
import type { Sse } from 'effect/encoding';
import { OagentRequestError, OagentUnavailableError } from './errors.ts';
import { Oagent } from './oagent.ts';
import { resumableJobEvents } from './sse.ts';

type SeenRequest = {
	readonly path: string;
	readonly lastEventId: string | null;
};

type Script = (
	attempt: number,
	controller: ReadableStreamDefaultController<Uint8Array>,
) => void;

const encoder = new TextEncoder();

const eventFrame = (sequence: number) =>
	`id: ${sequence}\ndata: ${JSON.stringify({
		sessionUpdate: 'agent_message_chunk',
		content: { type: 'text', text: `chunk ${sequence}` },
	})}\n\n`;

const TERMINAL_FRAME = 'data: "__terminal__"\n\n';

const servers: Array<ReturnType<typeof Bun.serve>> = [];

afterEach(() => {
	for (const server of servers.splice(0)) void server.stop(true);
});

function stubEngine(script: Script | number) {
	const requests: Array<SeenRequest> = [];
	const server = Bun.serve({
		port: 0,
		fetch: (request) => {
			const attempt = requests.length;
			requests.push({
				path: new URL(request.url).pathname + new URL(request.url).search,
				lastEventId: request.headers.get('last-event-id'),
			});
			if (typeof script === 'number') {
				return new Response('no such job', { status: script });
			}
			return new Response(
				new ReadableStream<Uint8Array>({
					start: (controller) => script(attempt, controller),
				}),
				{ headers: { 'content-type': 'text/event-stream' } },
			);
		},
	});
	servers.push(server);
	return { requests, url: `http://localhost:${server.port}` };
}

const send = (
	controller: ReadableStreamDefaultController<Uint8Array>,
	...chunks: Array<string>
) => {
	for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
};

const collect = (url: string, after?: number) =>
	Effect.gen(function* () {
		const oagent = yield* Oagent;
		return yield* oagent.jobs
			.events('job-1', after === undefined ? undefined : { after })
			.pipe(Stream.runCollect);
	}).pipe(Effect.provide(Oagent.layer({ url, autoStart: false })));

const sequences = (events: ReadonlyArray<{ readonly sequence: number }>) =>
	events.map((event) => event.sequence);

test('reconnects after a mid-stream cut, resuming from the last delivered sequence', async () => {
	const engine = stubEngine((attempt, controller) => {
		if (attempt === 0) {
			send(controller, eventFrame(1), eventFrame(2));
			controller.close();
			return;
		}
		send(controller, eventFrame(3), TERMINAL_FRAME);
		controller.close();
	});

	const events = await Effect.runPromise(collect(engine.url));

	expect(sequences(events)).toEqual([1, 2, 3]);
	expect(engine.requests.map((request) => request.lastEventId)).toEqual([
		null,
		'2',
	]);
});

test('reconnects after the connection errors mid-stream', async () => {
	const engine = stubEngine((attempt, controller) => {
		if (attempt === 0) {
			send(controller, eventFrame(7));
			setTimeout(() => controller.error(new Error('connection reset')), 20);
			return;
		}
		send(controller, eventFrame(8), TERMINAL_FRAME);
		controller.close();
	});

	const events = await Effect.runPromise(collect(engine.url));

	expect(sequences(events)).toEqual([7, 8]);
	expect(engine.requests[1]?.lastEventId).toBe('7');
});

test('drops overlapping events a reconnect re-sends', async () => {
	const engine = stubEngine((attempt, controller) => {
		if (attempt === 0) {
			send(controller, eventFrame(1), eventFrame(2), eventFrame(3));
			controller.close();
			return;
		}
		send(
			controller,
			eventFrame(2),
			eventFrame(3),
			eventFrame(3),
			eventFrame(4),
			TERMINAL_FRAME,
		);
		controller.close();
	});

	const events = await Effect.runPromise(collect(engine.url));

	expect(sequences(events)).toEqual([1, 2, 3, 4]);
});

test('sends the after option as Last-Event-ID on the first request', async () => {
	const engine = stubEngine((_attempt, controller) => {
		send(controller, eventFrame(5), eventFrame(6), TERMINAL_FRAME);
		controller.close();
	});

	const events = await Effect.runPromise(collect(engine.url, 4));

	expect(engine.requests).toEqual([
		{ path: '/jobs/job-1/events', lastEventId: '4' },
	]);
	expect(sequences(events)).toEqual([5, 6]);
});

test('omits Last-Event-ID when there is no resume point', async () => {
	const engine = stubEngine((_attempt, controller) => {
		send(controller, TERMINAL_FRAME);
		controller.close();
	});

	const events = await Effect.runPromise(collect(engine.url));

	expect(events).toEqual([]);
	expect(engine.requests[0]?.lastEventId).toBeNull();
});

test('the terminal sentinel ends the stream without reconnecting', async () => {
	const engine = stubEngine((_attempt, controller) => {
		send(controller, eventFrame(1), TERMINAL_FRAME, eventFrame(2));
		controller.close();
	});

	const events = await Effect.runPromise(collect(engine.url));

	expect(sequences(events)).toEqual([1]);
	expect(engine.requests).toHaveLength(1);
});

test('an HTTP 404 fails the stream without retrying', async () => {
	const engine = stubEngine(404);

	const error = await Effect.runPromise(collect(engine.url).pipe(Effect.flip));

	expect(error).toBeInstanceOf(OagentRequestError);
	expect((error as OagentRequestError).status).toBe(404);
	expect(engine.requests).toHaveLength(1);
});

test('an HTTP 503 from a restarting engine is retried', async () => {
	let attempts = 0;
	const server = Bun.serve({
		port: 0,
		fetch: () => {
			attempts += 1;
			if (attempts === 1) {
				return new Response('oagent is restarting', { status: 503 });
			}
			return new Response(`${eventFrame(1)}${TERMINAL_FRAME}`, {
				headers: { 'content-type': 'text/event-stream' },
			});
		},
	});
	servers.push(server);

	const events = await Effect.runPromise(
		collect(`http://localhost:${server.port}`),
	);

	expect(sequences(events)).toEqual([1]);
	expect(attempts).toBe(2);
});

test('a frame with an empty id fails the stream without retrying', async () => {
	const engine = stubEngine((_attempt, controller) => {
		send(
			controller,
			`id:\ndata: ${JSON.stringify({ sessionUpdate: 'plan', entries: [] })}\n\n`,
		);
		controller.close();
	});

	const error = await Effect.runPromise(collect(engine.url).pipe(Effect.flip));

	expect(error).toBeInstanceOf(OagentRequestError);
	expect((error as OagentRequestError).code).toBe('INVALID_EVENT');
	expect(engine.requests).toHaveLength(1);
});

const unavailable = () =>
	new OagentUnavailableError({ url: 'http://stub', message: 'down' });

const frames = (...chunks: Array<Sse.Event>) =>
	Stream.fromIterable(chunks) as Stream.Stream<
		Sse.Event,
		OagentUnavailableError
	>;

const terminal: Sse.Event = {
	_tag: 'Event',
	event: 'message',
	id: undefined,
	data: '"__terminal__"',
};

const fastPolicy = { initialDelayMs: 1, maxDelayMs: 4, budgetMs: 60 };

test('gives up with the last unavailable error once the outage budget is spent', async () => {
	let attempts = 0;
	const stream = resumableJobEvents({
		url: 'http://stub',
		after: undefined,
		policy: fastPolicy,
		connect: () => {
			attempts += 1;
			return Effect.fail(unavailable());
		},
	});

	const error = await Effect.runPromise(
		stream.pipe(Stream.runCollect, Effect.flip),
	);

	expect(error).toBeInstanceOf(OagentUnavailableError);
	expect(attempts).toBeGreaterThan(3);
});

test('a successful connection resets the outage budget', async () => {
	let attempts = 0;
	const policy = { initialDelayMs: 20, maxDelayMs: 20, budgetMs: 50 };
	const stream = resumableJobEvents({
		url: 'http://stub',
		after: undefined,
		policy,
		connect: () => {
			attempts += 1;
			// Each failure alone fits the budget; together they would not.
			if (attempts % 2 === 1 && attempts < 9) return Effect.fail(unavailable());
			if (attempts < 9) return Effect.succeed(frames());
			return Effect.succeed(frames(terminal));
		},
	});

	await Effect.runPromise(Stream.runCollect(stream));

	expect(attempts).toBe(9);
});
