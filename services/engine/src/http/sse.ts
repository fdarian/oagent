import type { Jobs } from '../jobs.ts';

const SEQUENCE_PATTERN = /^\d+$/;

function parseSequence(raw: string): number | undefined {
	if (!SEQUENCE_PATTERN.test(raw)) return undefined;
	const value = Number(raw);
	return Number.isSafeInteger(value) ? value : undefined;
}

/**
 * Resolves the sequence an events stream resumes after: the `Last-Event-ID`
 * header wins over `?after=`, and neither means start from the beginning (0).
 * An empty header counts as absent, as EventSource treats it. A malformed
 * value yields a 400 response.
 */
export function resolveResumeAfter(request: Request): number | Response {
	const headerValue = request.headers.get('last-event-id');
	const header = headerValue === '' ? null : headerValue;
	const query = new URL(request.url).searchParams.get('after');
	const raw = header ?? query;
	if (raw === null) return 0;
	const sequence = parseSequence(raw);
	if (sequence === undefined) {
		const source = header !== null ? 'Last-Event-ID' : 'after';
		return new Response(`Invalid ${source}: expected a non-negative integer`, {
			status: 400,
		});
	}
	return sequence;
}

export function handleJobEvents(
	jobs: Jobs['Service'],
	jobId: string,
	signal: AbortSignal,
	afterSequence: number,
): Response {
	const job = jobs.getJobMetadata(jobId);
	if (job === undefined) {
		return new Response('Job not found', { status: 404 });
	}

	let unsubscribe = (): void => {};
	let stopKeepAlive = (): void => {};
	let closed = false;

	const stream = new ReadableStream({
		start(controller) {
			const encode = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
			const encodeEvent = (sequence: number, data: unknown) =>
				`id: ${sequence}\n${encode(data)}`;

			const safeClose = () => {
				if (closed) return;
				closed = true;
				stopKeepAlive();
				controller.close();
			};
			const safeEnqueue = (data: string) => {
				if (closed) return;
				controller.enqueue(data);
			};

			const buffer: Array<
				Parameters<Parameters<Jobs['Service']['subscribe']>[1]>[0]
			> = [];
			let maxSequence = afterSequence;
			let live = false;

			const onAbort = (): void => {
				unsubscribe();
				safeClose();
			};

			signal.addEventListener('abort', onAbort, { once: true });
			if (signal.aborted) {
				onAbort();
				return;
			}

			/**
			 * A job run by another engine never emits live 'event' payloads here, so
			 * whatever it persisted after the last frame sent must be replayed before
			 * the stream is told the job is over.
			 */
			const finishStream = (): void => {
				const BATCH_SIZE = 100;
				let cursor = maxSequence;
				while (true) {
					const page = jobs.readEventsPage(jobId, cursor, BATCH_SIZE);
					for (const item of page.events) {
						if (item.sequence <= maxSequence) continue;
						maxSequence = item.sequence;
						safeEnqueue(encodeEvent(item.sequence, item.event));
					}
					if (page.nextCursor === null) break;
					cursor = page.nextCursor;
				}
				safeEnqueue(encode('__terminal__'));
				safeClose();
				unsubscribe();
				signal.removeEventListener('abort', onAbort);
			};

			const keepAlive = setInterval(() => {
				safeEnqueue(': keep-alive\n\n');
			}, 25_000);
			stopKeepAlive = () => clearInterval(keepAlive);

			const listener = (
				payload: Parameters<Parameters<Jobs['Service']['subscribe']>[1]>[0],
			) => {
				if (payload.type === 'shutdown') {
					onAbort();
					signal.removeEventListener('abort', onAbort);
					return;
				}
				if (live) {
					if (payload.type === 'terminal') {
						finishStream();
						return;
					}
					if (payload.sequence > maxSequence) {
						maxSequence = payload.sequence;
						safeEnqueue(encodeEvent(payload.sequence, payload.event));
					}
				} else {
					buffer.push(payload);
				}
			};

			unsubscribe = jobs.subscribe(jobId, listener);

			// Kick off history replay asynchronously so HTTP headers flush immediately.
			(async () => {
				if (closed) {
					unsubscribe();
					return;
				}
				const BATCH_SIZE = 100;
				let cursor = afterSequence;
				while (true) {
					if (closed || signal.aborted) {
						onAbort();
						return;
					}
					const page = jobs.readEventsPage(jobId, cursor, BATCH_SIZE);
					for (const item of page.events) {
						if (signal.aborted) {
							onAbort();
							return;
						}
						safeEnqueue(encodeEvent(item.sequence, item.event));
						if (item.sequence > maxSequence) maxSequence = item.sequence;
					}
					if (page.nextCursor === null) break;
					cursor = page.nextCursor;
					await new Promise<void>((r) => setImmediate(r));
				}

				// Atomically switch to live and drain buffer
				live = true;
				for (const payload of buffer) {
					if (payload.type === 'shutdown') return;
					if (signal.aborted) {
						onAbort();
						return;
					}
					if (payload.type === 'terminal') {
						finishStream();
						return;
					}
					if (payload.sequence > maxSequence) {
						maxSequence = payload.sequence;
						safeEnqueue(encodeEvent(payload.sequence, payload.event));
					}
				}
				buffer.length = 0;

				// Race fix: if job became terminal between subscribe and drain,
				// we may have missed the emitter event. Re-check status; if terminal, close now.
				const current = jobs.getJobMetadata(jobId);
				if (current !== undefined && current.status !== 'running') {
					finishStream();
				}
			})();
		},
		cancel(_reason) {
			closed = true;
			stopKeepAlive();
			unsubscribe();
		},
	});

	return new Response(stream, {
		status: 200,
		headers: {
			'content-type': 'text/event-stream',
			'cache-control': 'no-cache',
			connection: 'keep-alive',
		},
	});
}
