import { expect, test } from 'bun:test';
import { remoteControlUrlOf } from './claude-code.ts';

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
