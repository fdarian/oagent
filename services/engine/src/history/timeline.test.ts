import { describe, expect, test } from 'bun:test';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { foldTimeline } from './timeline.ts';

const agent = (text: string): SessionUpdate => ({
	sessionUpdate: 'agent_message_chunk',
	content: { type: 'text', text },
});

const steer = (text: string): SessionUpdate => ({
	sessionUpdate: 'user_message_chunk',
	content: { type: 'text', text },
	_meta: { 'oagent/steer': true },
});

const remoteHuman = (text: string, messageId?: string): SessionUpdate => ({
	sessionUpdate: 'user_message_chunk',
	...(messageId === undefined ? {} : { messageId }),
	content: { type: 'text', text },
	_meta: { 'oagent/remote-human': true },
});

describe('foldTimeline', () => {
	test('merges adjacent assistant chunks and splits them around other entries', () => {
		expect(
			foldTimeline([
				agent('Hel'),
				agent('lo'),
				{ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Run' },
				agent('Bye'),
			]),
		).toEqual([
			{ type: 'assistant', text: 'Hello' },
			{ type: 'tool', title: 'Run', kind: null, status: null, target: null },
			{ type: 'assistant', text: 'Bye' },
		]);
	});

	test('dropped events do not break adjacency', () => {
		expect(
			foldTimeline([
				agent('a'),
				{
					sessionUpdate: 'agent_thought_chunk',
					content: { type: 'text', text: 'thinking' },
				},
				{ sessionUpdate: 'usage_update', size: 10, used: 1 },
				agent('b'),
			]),
		).toEqual([{ type: 'assistant', text: 'ab' }]);
	});

	test('keeps only steer user chunks and merges adjacent ones', () => {
		expect(
			foldTimeline([
				{
					sessionUpdate: 'user_message_chunk',
					content: { type: 'text', text: 'initial prompt echo' },
				},
				steer('go '),
				steer('left'),
				agent('ok'),
				steer('now right'),
				{
					sessionUpdate: 'user_message_chunk',
					content: { type: 'text', text: 'flag false' },
					_meta: { 'oagent/steer': false },
				},
			]),
		).toEqual([
			{ type: 'user', source: 'steer', text: 'go left' },
			{ type: 'assistant', text: 'ok' },
			{ type: 'user', source: 'steer', text: 'now right' },
		]);
	});

	test('keeps back-to-back remote messages with different ids apart', () => {
		expect(
			foldTimeline([
				remoteHuman('first ', 'm1'),
				remoteHuman('message', 'm1'),
				remoteHuman('second', 'm2'),
			]),
		).toEqual([
			{ type: 'user', source: 'remote', text: 'first message' },
			{ type: 'user', source: 'remote', text: 'second' },
		]);
	});

	test('renders remote human chunks as their own user entries', () => {
		expect(
			foldTimeline([
				agent('a'),
				remoteHuman('from '),
				remoteHuman('phone'),
				steer('and steer'),
				remoteHuman('again'),
				agent('b'),
			]),
		).toEqual([
			{ type: 'assistant', text: 'a' },
			{ type: 'user', source: 'remote', text: 'from phone' },
			{ type: 'user', source: 'steer', text: 'and steer' },
			{ type: 'user', source: 'remote', text: 'again' },
			{ type: 'assistant', text: 'b' },
		]);
	});

	test('folds tool call updates into one entry at first appearance', () => {
		expect(
			foldTimeline([
				{
					sessionUpdate: 'tool_call',
					toolCallId: 'a',
					title: 'Read file',
					kind: 'read',
					status: 'pending',
				},
				agent('between'),
				{
					sessionUpdate: 'tool_call_update',
					toolCallId: 'a',
					status: 'in_progress',
					title: null,
				},
				{
					sessionUpdate: 'tool_call',
					toolCallId: 'b',
					title: 'Edit',
					kind: 'edit',
				},
				{
					sessionUpdate: 'tool_call_update',
					toolCallId: 'a',
					status: 'completed',
					kind: null,
				},
			]),
		).toEqual([
			{
				type: 'tool',
				title: 'Read file',
				kind: 'read',
				status: 'completed',
				target: null,
			},
			{ type: 'assistant', text: 'between' },
			{ type: 'tool', title: 'Edit', kind: 'edit', status: null, target: null },
		]);
	});

	test('an update arriving without a prior tool_call creates the entry', () => {
		expect(
			foldTimeline([
				{
					sessionUpdate: 'tool_call_update',
					toolCallId: 'x',
					status: 'failed',
				},
			]),
		).toEqual([
			{ type: 'tool', title: null, kind: null, status: 'failed', target: null },
		]);
	});

	test('takes the target from the latest location, falling back to rawInput', () => {
		const target = (events: SessionUpdate[]) => {
			const entry = foldTimeline(events)[0];
			if (entry?.type !== 'tool') throw new Error('expected a tool entry');
			return entry.target;
		};
		const call = (
			update: Partial<
				Extract<SessionUpdate, { sessionUpdate: 'tool_call_update' }>
			>,
		): SessionUpdate => ({
			sessionUpdate: 'tool_call_update',
			toolCallId: 'r',
			...update,
		});

		expect(
			target([
				call({
					title: 'read',
					locations: [{ path: '/a.ts' }, { path: '/b.ts' }],
				}),
				call({ status: 'completed', locations: null }),
				call({ locations: [{ path: '/c.ts' }] }),
			]),
		).toBe('/c.ts');
		expect(
			target([
				call({
					rawInput: { path: 'services/engine/scripts/dev.ts', limit: 160 },
				}),
			]),
		).toBe('services/engine/scripts/dev.ts');
		expect(target([call({ rawInput: { file_path: 'a.ts' } })])).toBe('a.ts');
		expect(target([call({ rawInput: { filePath: 'b.ts' } })])).toBe('b.ts');
		expect(target([call({ rawInput: { path: 3 } })])).toBeNull();
		expect(target([call({ rawInput: 'a.ts' })])).toBeNull();
		expect(
			target([
				call({ locations: [{ path: '/loc.ts' }] }),
				call({ rawInput: { path: 'raw.ts' } }),
			]),
		).toBe('/loc.ts');
	});

	test('a plan directly after a plan replaces it', () => {
		const first = [
			{ content: 'one', priority: 'medium', status: 'pending' },
		] as const;
		const second = [
			{ content: 'one', priority: 'medium', status: 'completed' },
		] as const;
		expect(
			foldTimeline([
				{ sessionUpdate: 'plan', entries: [...first] },
				{ sessionUpdate: 'plan', entries: [...second] },
				agent('x'),
				{ sessionUpdate: 'plan', entries: [...first] },
			]),
		).toEqual([
			{ type: 'plan', entries: [...second] },
			{ type: 'assistant', text: 'x' },
			{ type: 'plan', entries: [...first] },
		]);
	});

	test('emits notices and drops unrelated update types', () => {
		const dropped: SessionUpdate[] = [
			{ sessionUpdate: 'available_commands_update', availableCommands: [] },
			{ sessionUpdate: 'current_mode_update', currentModeId: 'm' },
			{ sessionUpdate: 'session_info_update', title: 't' },
			{ sessionUpdate: 'plan_removed', planId: 'p' },
			{
				sessionUpdate: 'compaction_update',
				compactionId: 'c',
				status: 'started',
			},
			{
				sessionUpdate: 'compaction_summary_chunk',
				compactionId: 'c',
				content: { type: 'text', text: 'summary' },
			},
			{ sessionUpdate: 'subagent_update', sessionId: 's' },
			{
				sessionUpdate: 'session_message',
				messageId: 'm',
				content: [{ type: 'text', text: 'hi' }],
			},
			{
				sessionUpdate: 'session_message_chunk',
				messageId: 'm',
				content: { type: 'text', text: 'hi' },
			},
			{ sessionUpdate: 'cursor_extension' } as unknown as SessionUpdate,
		];
		expect(
			foldTimeline([
				...dropped,
				{ sessionUpdate: 'notice', severity: 'warning', title: 'Careful' },
			]),
		).toEqual([{ type: 'notice', severity: 'warning', title: 'Careful' }]);
	});

	test('emits permission requests and resolutions', () => {
		expect(
			foldTimeline([
				{
					sessionUpdate: 'permission_request',
					requestId: 'r1',
					toolCall: { toolCallId: 't1', title: 'Run rm' },
					options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
				},
				{
					sessionUpdate: 'permission_request',
					requestId: 'r2',
					toolCall: { toolCallId: 't2' },
					options: [],
				},
				{
					sessionUpdate: 'permission_resolved',
					requestId: 'r1',
					outcome: 'selected',
					optionId: 'allow',
				},
				{
					sessionUpdate: 'permission_resolved',
					requestId: 'r2',
					outcome: 'cancelled',
				},
			]),
		).toEqual([
			{ type: 'permission_request', requestId: 'r1', title: 'Run rm' },
			{ type: 'permission_request', requestId: 'r2', title: null },
			{
				type: 'permission_resolved',
				requestId: 'r1',
				outcome: 'selected',
				optionId: 'allow',
			},
			{
				type: 'permission_resolved',
				requestId: 'r2',
				outcome: 'cancelled',
				optionId: null,
			},
		]);
	});

	test('renders non-text blocks as placeholders', () => {
		expect(
			foldTimeline([
				agent('see '),
				{
					sessionUpdate: 'agent_message_chunk',
					content: { type: 'image', data: 'AAAA', mimeType: 'image/png' },
				},
				{
					sessionUpdate: 'agent_message_chunk',
					content: { type: 'resource_link', name: 'f', uri: 'file:///f' },
				},
				{
					sessionUpdate: 'agent_message_chunk',
					content: {
						type: 'resource',
						resource: { uri: 'file:///f', text: 'body' },
					},
				},
				{
					sessionUpdate: 'agent_message_chunk',
					content: { type: 'audio', data: 'AAAA', mimeType: 'audio/wav' },
				},
			]),
		).toEqual([
			{
				type: 'assistant',
				text: 'see [image][resource_link][resource][audio]',
			},
		]);
	});

	test('empty text chunks produce no entry', () => {
		expect(foldTimeline([agent(''), steer('')])).toEqual([]);
	});
});
