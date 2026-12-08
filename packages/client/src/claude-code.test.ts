import { expect, test } from 'bun:test';
import { isRemoteHumanMessage, remoteControlUrlOf } from './claude-code.ts';

const chunk = (meta?: Record<string, unknown>) => ({
	sessionUpdate: 'agent_message_chunk' as const,
	content: { type: 'text' as const, text: 'x' },
	...(meta === undefined ? {} : { _meta: meta }),
});

test('reads the announced URL off an annotated update', () => {
	expect(
		remoteControlUrlOf(
			chunk({ 'oagent/remote-control': { url: 'https://claude.ai/code/s' } }),
		),
	).toBe('https://claude.ai/code/s');
});

test('returns undefined for updates without the annotation', () => {
	expect(remoteControlUrlOf(chunk())).toBeUndefined();
	expect(remoteControlUrlOf(chunk({ other: 1 }))).toBeUndefined();
	expect(
		remoteControlUrlOf(chunk({ 'oagent/remote-control': { url: 3 } })),
	).toBeUndefined();
});

test('recognizes a user chunk annotated as typed on claude.ai', () => {
	const userChunk = (meta?: Record<string, unknown>) => ({
		sessionUpdate: 'user_message_chunk' as const,
		content: { type: 'text' as const, text: 'x' },
		...(meta === undefined ? {} : { _meta: meta }),
	});
	expect(isRemoteHumanMessage(userChunk({ 'oagent/remote-human': true }))).toBe(
		true,
	);
	expect(isRemoteHumanMessage(userChunk())).toBe(false);
	expect(isRemoteHumanMessage(userChunk({ 'oagent/steer': true }))).toBe(false);
	expect(isRemoteHumanMessage(chunk({ 'oagent/remote-human': true }))).toBe(
		false,
	);
});
