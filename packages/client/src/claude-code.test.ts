import { expect, test } from 'bun:test';
import {
	isRemoteHumanMessage,
	remoteControlErrorOf,
	remoteControlUrlOf,
} from './claude-code.ts';
import type { JobEvent } from './types.ts';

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

test('reads the failure reason off an annotated update, not the URL', () => {
	const failed = chunk({
		'oagent/remote-control': { error: 'no subscription' },
	});
	expect(remoteControlErrorOf(failed)).toBe('no subscription');
	expect(remoteControlUrlOf(failed)).toBeUndefined();
	expect(
		remoteControlErrorOf(
			chunk({ 'oagent/remote-control': { url: 'https://claude.ai/code/s' } }),
		),
	).toBeUndefined();
	expect(remoteControlErrorOf(chunk())).toBeUndefined();
});

test('accepts the update of a job event, including permission updates', () => {
	const event: JobEvent = {
		sequence: 1,
		update: chunk({
			'oagent/remote-control': { url: 'https://claude.ai/code/s' },
		}),
	};
	expect(remoteControlUrlOf(event.update)).toBe('https://claude.ai/code/s');
	expect(remoteControlErrorOf(event.update)).toBeUndefined();
	expect(isRemoteHumanMessage(event.update)).toBe(false);

	const resolved: JobEvent['update'] = {
		sessionUpdate: 'permission_resolved',
		requestId: 'r',
		outcome: 'selected',
	};
	expect(remoteControlUrlOf(resolved)).toBeUndefined();
	expect(isRemoteHumanMessage(resolved)).toBe(false);
});
