import { describe, expect, test } from 'bun:test';
import type { PermissionOption } from '@agentclientprotocol/sdk';
import { Effect } from 'effect';
import type { JobUpdate } from './job-update.ts';
import {
	createTestDatabase,
	createTestPermissionRequests,
} from './test-database.ts';

const options: PermissionOption[] = [
	{ optionId: 'allow', name: 'Allow', kind: 'allow_once' },
];

function open(signal?: AbortSignal) {
	const permissionRequests = createTestPermissionRequests(createTestDatabase());
	const events: JobUpdate[] = [];
	const answer = Effect.runPromise(
		permissionRequests.ask({
			jobId: 'job-1',
			params: {
				sessionId: 'harness-session',
				toolCall: { toolCallId: 'call-1' },
				options,
			},
			publish: (event) => events.push(event),
			signal,
		}),
	);
	const requestId = events.map((event) =>
		event.sessionUpdate === 'permission_request' ? event.requestId : undefined,
	)[0];
	if (requestId === undefined) throw new Error('Expected a request event');
	return { permissionRequests, events, answer, requestId };
}

describe('PermissionRequests.ask', () => {
	test('aborting the signal settles the request as cancelled', async () => {
		const controller = new AbortController();
		const request = open(controller.signal);
		controller.abort();

		expect(await request.answer).toEqual({ outcome: { outcome: 'cancelled' } });
		expect(request.events[1]).toEqual({
			sessionUpdate: 'permission_resolved',
			requestId: request.requestId,
			outcome: 'cancelled',
		});
		const error = await Effect.runPromise(
			request.permissionRequests
				.respond({
					requestId: request.requestId,
					outcome: { type: 'rejected' },
				})
				.pipe(Effect.flip),
		);
		expect(error).toMatchObject({
			_tag: 'PermissionNotPending',
			requestId: request.requestId,
		});
	});

	test('an answer wins over a later abort', async () => {
		const controller = new AbortController();
		const request = open(controller.signal);
		await Effect.runPromise(
			request.permissionRequests.respond({
				requestId: request.requestId,
				outcome: { type: 'selected', optionId: 'allow' },
			}),
		);
		controller.abort();

		expect(await request.answer).toEqual({
			outcome: { outcome: 'selected', optionId: 'allow' },
		});
		expect(request.events).toHaveLength(2);
	});

	test('still answers the agent when publishing the resolution fails', async () => {
		const permissionRequests = createTestPermissionRequests(
			createTestDatabase(),
		);
		let requestId: string | undefined;
		const answer = Effect.runPromise(
			permissionRequests.ask({
				jobId: 'job-1',
				params: {
					sessionId: 'harness-session',
					toolCall: { toolCallId: 'call-1' },
					options,
				},
				publish: (event) => {
					if (event.sessionUpdate === 'permission_request') {
						requestId = event.requestId;
						return;
					}
					throw new Error('publish failed');
				},
			}),
		);
		if (requestId === undefined) throw new Error('Expected a request');
		await Effect.runPromiseExit(
			permissionRequests.respond({
				requestId,
				outcome: { type: 'selected', optionId: 'allow' },
			}),
		);

		expect(await answer).toEqual({
			outcome: { outcome: 'selected', optionId: 'allow' },
		});
	});
});
