import { describe, expect, test } from 'bun:test';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import {
	annotateRemoteControlUpdate,
	annotateRemoteHumanUpdate,
	createRemoteTurnSegmenter,
	REMOTE_CONTROL_META_KEY,
	REMOTE_HUMAN_META_KEY,
	remoteControlAnnouncementOf,
} from './claude-remote-control.ts';

const URL = 'https://claude.ai/code/session_01NVRyHAkcAR5A3JnZsfvbBN';

const chunk = (text: string, messageId?: string): SessionUpdate => ({
	sessionUpdate: 'agent_message_chunk',
	...(messageId === undefined ? {} : { messageId }),
	content: { type: 'text', text },
});

const announcement = `\n\n> **Remote Control connected:** Continue this session from claude.ai/code or the Claude mobile app: ${URL}\n> Run /remote-control off to disconnect.\n\n`;
const commandReply = `Remote Control is active. Continue this session from claude.ai/code or the Claude mobile app:\n\n${URL}\n\nRun /remote-control off to disconnect.`;

const startFailure =
	"\n\n> **Could not start Remote Control:** Remote Control requires a claude.ai subscription. Run 'claude auth login' to sign in.\n\n";

describe('remoteControlAnnouncementOf', () => {
	test('extracts the URL from the connection announcement', () => {
		expect(remoteControlAnnouncementOf(chunk(announcement))).toEqual({
			kind: 'connected',
			url: URL,
		});
	});

	test('extracts the URL from the /remote-control command reply', () => {
		expect(remoteControlAnnouncementOf(chunk(commandReply))).toEqual({
			kind: 'connected',
			url: URL,
		});
	});

	test('reads the reason off a failed start', () => {
		expect(remoteControlAnnouncementOf(chunk(startFailure))).toEqual({
			kind: 'failed',
			error:
				"Remote Control requires a claude.ai subscription. Run 'claude auth login' to sign in.",
		});
	});

	test('treats a connection announcement without a URL as a failure', () => {
		expect(
			remoteControlAnnouncementOf(
				chunk(
					'\n\n> **Remote Control connected:** Claude Code did not return a session URL.\n\n',
				),
			),
		).toEqual({
			kind: 'failed',
			error: 'Claude Code did not return a session URL.',
		});
	});

	test('ignores a chunk that carries a messageId', () => {
		expect(
			remoteControlAnnouncementOf(chunk(announcement, 'msg-1')),
		).toBeUndefined();
		expect(
			remoteControlAnnouncementOf(chunk(startFailure, 'msg-1')),
		).toBeUndefined();
	});

	test('ignores model text that merely mentions Remote Control', () => {
		expect(
			remoteControlAnnouncementOf(
				chunk('Remote Control connects you to https://claude.ai/code/x.'),
			),
		).toBeUndefined();
	});

	test('ignores other update kinds and non-text content', () => {
		expect(
			remoteControlAnnouncementOf({
				sessionUpdate: 'agent_thought_chunk',
				content: { type: 'text', text: announcement },
			}),
		).toBeUndefined();
		expect(
			remoteControlAnnouncementOf({
				sessionUpdate: 'agent_message_chunk',
				content: { type: 'image', data: '', mimeType: 'image/png' },
			}),
		).toBeUndefined();
	});
});

describe('annotateRemoteControlUpdate', () => {
	test('adds the URL to the update meta and keeps the rest intact', () => {
		const update = {
			...chunk(announcement),
			_meta: { other: true },
		} satisfies SessionUpdate;
		expect(
			annotateRemoteControlUpdate(update, { kind: 'connected', url: URL }),
		).toEqual({
			...update,
			_meta: { other: true, [REMOTE_CONTROL_META_KEY]: { url: URL } },
		});
	});

	test('adds the reason of a failed start', () => {
		expect(
			annotateRemoteControlUpdate(chunk(startFailure), {
				kind: 'failed',
				error: 'nope',
			})._meta,
		).toEqual({ [REMOTE_CONTROL_META_KEY]: { error: 'nope' } });
	});
});

describe('annotateRemoteHumanUpdate', () => {
	test('marks the update and keeps its existing meta', () => {
		const update = {
			sessionUpdate: 'user_message_chunk',
			messageId: 'uuid-1',
			content: { type: 'text', text: 'hi from phone' },
			_meta: { other: true },
		} satisfies SessionUpdate;
		expect(annotateRemoteHumanUpdate(update)).toEqual({
			...update,
			_meta: { other: true, [REMOTE_HUMAN_META_KEY]: true },
		});
	});

	test('adds meta to an update that has none', () => {
		const update = {
			sessionUpdate: 'user_message_chunk',
			content: { type: 'text', text: 'x' },
		} satisfies SessionUpdate;
		expect(annotateRemoteHumanUpdate(update)._meta).toEqual({
			[REMOTE_HUMAN_META_KEY]: true,
		});
	});
});

describe('createRemoteTurnSegmenter', () => {
	const userChunk = (text: string): SessionUpdate => ({
		sessionUpdate: 'user_message_chunk',
		content: { type: 'text', text },
	});
	const usage: SessionUpdate = {
		sessionUpdate: 'usage_update',
		used: 1,
		size: 10,
		cost: { amount: 0.01, currency: 'USD' },
		_meta: { '_claude/origin': { kind: 'human' } },
	};

	const segment = (
		metadata: { remoteControl: boolean } = { remoteControl: true },
	) => {
		const log: Array<unknown> = [];
		const published: Array<unknown> = [];
		const onUpdate = createRemoteTurnSegmenter({
			metadata,
			onHarnessMetadata: (next) => published.push(next),
			onTurn: (start) => {
				log.push({ start: start.prompt });
				return {
					appendPrompt: (text) => log.push({ appendPrompt: text }),
					event: (update) => log.push({ event: update }),
					end: (result) => log.push({ end: result }),
				};
			},
		});
		return { onUpdate, log, published };
	};

	test('starts a turn on the human message and appends further chunks to the prompt', () => {
		const { onUpdate, log } = segment();
		onUpdate(userChunk('hello '));
		onUpdate(userChunk('world'));
		onUpdate(chunk('hi', 'm1'));
		expect(log).toEqual([
			{ start: 'hello ' },
			{ appendPrompt: 'world' },
			{ event: chunk('hi', 'm1') },
		]);
	});

	test('tags user chunks after the first output as remote human events', () => {
		const { onUpdate, log } = segment();
		onUpdate(userChunk('first'));
		onUpdate(chunk('working', 'm1'));
		onUpdate(userChunk('second'));
		expect(log[2]).toEqual({
			event: {
				...userChunk('second'),
				_meta: { [REMOTE_HUMAN_META_KEY]: true },
			},
		});
	});

	test('ends the turn at the usage update with the agent text', () => {
		const { onUpdate, log } = segment();
		onUpdate(userChunk('go'));
		onUpdate(chunk('first ', 'm1'));
		onUpdate(chunk('second', 'm1'));
		onUpdate(usage);
		expect(log.slice(-2)).toEqual([
			{ event: usage },
			{ end: { text: 'first second', stopReason: 'end_turn' } },
		]);
	});

	test('a usage update without cost does not end the turn', () => {
		const { onUpdate, log } = segment();
		onUpdate(userChunk('go'));
		onUpdate({ sessionUpdate: 'usage_update', used: 1, size: 10 });
		expect(log.some((entry) => 'end' in (entry as object))).toBe(false);
	});

	test('starts a new turn after one ended, and ignores updates between turns', () => {
		const { onUpdate, log } = segment();
		onUpdate(userChunk('one'));
		onUpdate(usage);
		onUpdate(chunk('stray', 'm2'));
		onUpdate(usage);
		onUpdate(userChunk('two'));
		expect(log.filter((entry) => 'start' in (entry as object))).toEqual([
			{ start: 'one' },
			{ start: 'two' },
		]);
		expect(log.filter((entry) => 'end' in (entry as object))).toHaveLength(1);
	});

	test('keeps announcements out of the result text and records a new URL outside a turn', () => {
		const { onUpdate, log, published } = segment();
		onUpdate(chunk(announcement));
		expect(published).toEqual([{ remoteControl: true, remoteControlUrl: URL }]);
		expect(log).toEqual([]);

		onUpdate(userChunk('go'));
		onUpdate(chunk(commandReply));
		onUpdate(chunk('answer', 'm1'));
		onUpdate(usage);
		expect(log[1]).toEqual({
			event: annotateRemoteControlUpdate(chunk(commandReply), {
				kind: 'connected',
				url: URL,
			}),
		});
		expect(log.at(-1)).toEqual({
			end: { text: 'answer', stopReason: 'end_turn' },
		});
	});

	test('leaves subagent output out of the result text', () => {
		const { onUpdate, log } = segment();
		onUpdate(userChunk('go'));
		onUpdate({
			...chunk('child', 'm1'),
			_meta: { 'oagent/subagent': { sessionId: 'c', parentSessionId: null } },
		});
		onUpdate(chunk('parent', 'm2'));
		onUpdate(usage);
		expect(log.at(-1)).toEqual({
			end: { text: 'parent', stopReason: 'end_turn' },
		});
	});
});
