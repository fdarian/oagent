import { describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { decodeClaudeCodeMetadata } from './claude-code-metadata.ts';

describe('decodeClaudeCodeMetadata', () => {
	test('null means Remote Control is off', async () => {
		expect(await Effect.runPromise(decodeClaudeCodeMetadata(null))).toEqual({
			remoteControl: false,
		});
	});

	test('decodes stored metadata with a URL', async () => {
		const stored = { remoteControl: true, remoteControlUrl: 'https://x/y' };
		expect(await Effect.runPromise(decodeClaudeCodeMetadata(stored))).toEqual(
			stored,
		);
	});

	test('rejects malformed metadata', async () => {
		const failure = await Effect.runPromise(
			Effect.flip(decodeClaudeCodeMetadata({ remoteControl: 'yes' })),
		);
		expect(failure._tag).toBe('SchemaError');
	});
});
