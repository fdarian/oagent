import { expect, test } from 'bun:test';
import { Effect } from 'effect';
import { listenForTerminal } from './channel-stream.ts';

test('reconnects after fetch and stream errors and completes', async () => {
	const state = { connections: 0 };
	const server = Bun.serve({
		port: 0,
		fetch: () => {
			state.connections += 1;
			if (state.connections === 1)
				return new Response('restarting', { status: 503 });
			if (state.connections === 2)
				return new Response(
					new ReadableStream({
						start(controller) {
							controller.error(new Error('Transport lost'));
						},
					}),
				);
			return new Response(
				'data: {"sessionUpdate":"plan","entries":[]}\n\ndata: "__terminal__"\n\n',
				{ headers: { 'content-type': 'text/event-stream' } },
			);
		},
	});
	const events: unknown[] = [];
	try {
		await Effect.runPromise(
			listenForTerminal(
				server.url.toString(),
				'job-1',
				async (event) => {
					events.push(event);
				},
				{ initialDelayMs: 5, maxDelayMs: 10, retryBudgetMs: 1_000 },
			),
		);
		expect(state.connections).toBe(3);
		expect(events).toEqual([{ sessionUpdate: 'plan', entries: [] }]);
	} finally {
		await server.stop(true);
	}
});

test('resumes with Last-Event-ID and drops overlapping frames', async () => {
	const requests: (string | null)[] = [];
	const server = Bun.serve({
		port: 0,
		fetch: (request) => {
			requests.push(request.headers.get('last-event-id'));
			const headers = { 'content-type': 'text/event-stream' };
			if (requests.length === 1)
				return new Response(
					'id: 1\ndata: {"n":1}\n\nid: 2\ndata: {"n":2}\n\n',
					{ headers },
				);
			return new Response(
				'id: 2\ndata: {"n":2}\n\nid: 3\ndata: {"n":3}\n\ndata: "__terminal__"\n\n',
				{ headers },
			);
		},
	});
	const events: unknown[] = [];
	try {
		await Effect.runPromise(
			listenForTerminal(
				server.url.toString(),
				'job-1',
				async (event) => {
					events.push(event);
				},
				{ initialDelayMs: 5, maxDelayMs: 10, retryBudgetMs: 1_000 },
			),
		);
		expect(requests).toEqual([null, '2']);
		expect(events).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
	} finally {
		await server.stop(true);
	}
});

test('an aborted listener does not keep reconnecting', async () => {
	const controller = new AbortController();
	const server = Bun.serve({
		port: 0,
		fetch: () => new Response('restarting', { status: 503 }),
	});
	try {
		const pending = Effect.runPromise(
			listenForTerminal(server.url.toString(), 'job-1', async () => {}),
			{ signal: controller.signal },
		);
		controller.abort();
		await expect(pending).rejects.toBeDefined();
	} finally {
		await server.stop(true);
	}
});
