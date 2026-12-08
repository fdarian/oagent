import { describe, expect, test } from 'bun:test';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import {
	annotateRemoteControlUpdate,
	REMOTE_CONTROL_META_KEY,
	remoteControlUrlOf,
} from './claude-remote-control.ts';

const URL = 'https://claude.ai/code/session_01NVRyHAkcAR5A3JnZsfvbBN';

const chunk = (text: string, messageId?: string): SessionUpdate => ({
	sessionUpdate: 'agent_message_chunk',
	...(messageId === undefined ? {} : { messageId }),
	content: { type: 'text', text },
});

const announcement = `\n\n> **Remote Control connected:** Continue this session from claude.ai/code or the Claude mobile app: ${URL}\n> Run /remote-control off to disconnect.\n\n`;
const commandReply = `Remote Control is active. Continue this session from claude.ai/code or the Claude mobile app:\n\n${URL}\n\nRun /remote-control off to disconnect.`;

describe('remoteControlUrlOf', () => {
	test('extracts the URL from the connection announcement', () => {
		expect(remoteControlUrlOf(chunk(announcement))).toBe(URL);
	});

	test('extracts the URL from the /remote-control command reply', () => {
		expect(remoteControlUrlOf(chunk(commandReply))).toBe(URL);
	});

	test('ignores a chunk that carries a messageId', () => {
		expect(remoteControlUrlOf(chunk(announcement, 'msg-1'))).toBeUndefined();
	});

	test('ignores model text that merely mentions Remote Control', () => {
		expect(
			remoteControlUrlOf(
				chunk('Remote Control connects you to https://claude.ai/code/x.'),
			),
		).toBeUndefined();
	});

	test('ignores an announcement without a URL', () => {
		expect(
			remoteControlUrlOf(chunk('> **Remote Control connected:** soon')),
		).toBeUndefined();
	});

	test('ignores other update kinds and non-text content', () => {
		expect(
			remoteControlUrlOf({
				sessionUpdate: 'agent_thought_chunk',
				content: { type: 'text', text: announcement },
			}),
		).toBeUndefined();
		expect(
			remoteControlUrlOf({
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
		expect(annotateRemoteControlUpdate(update, URL)).toEqual({
			...update,
			_meta: { other: true, [REMOTE_CONTROL_META_KEY]: { url: URL } },
		});
	});
});
