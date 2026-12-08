import { afterAll, beforeAll, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { Effect, Layer } from 'effect';
import { Claude } from './claude.ts';
import { Settings } from './settings.ts';

const agentScript = fileURLToPath(
	new URL('./test-acp-agent.ts', import.meta.url),
);

const previousEnv = {
	OAGENT_CLAUDE_BIN: process.env.OAGENT_CLAUDE_BIN,
	TEST_ACP_FORK: process.env.TEST_ACP_FORK,
};

beforeAll(() => {
	const directory = mkdtempSync(join(tmpdir(), 'claude-watch-'));
	const binary = join(directory, 'claude-agent-acp');
	writeFileSync(
		binary,
		`#!/bin/sh\nexec "${process.execPath}" "${agentScript}" "$@"\n`,
	);
	chmodSync(binary, 0o755);
	process.env.OAGENT_CLAUDE_BIN = binary;
	process.env.TEST_ACP_FORK = '1';
});

afterAll(() => {
	for (const [key, value] of Object.entries(previousEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

const settings = {
	getHarnessEnv: () => ({}),
} as unknown as Settings['Service'];

const watchAfterTurn = (harnessMetadata: unknown) =>
	Effect.gen(function* () {
		const claude = yield* Claude;
		const watchSession = claude.watchSession;
		if (watchSession === undefined) {
			throw new Error('Claude should expose watchSession');
		}
		const first = yield* claude.runTurn({
			prompt: 'hello',
			cwd: process.cwd(),
			harnessMetadata,
		});
		const log: Array<unknown> = [];
		const watching = yield* Effect.forkScoped(
			Effect.scoped(
				watchSession({
					harnessSessionId: first.sessionId,
					readHarnessMetadata: () => harnessMetadata,
					onHarnessMetadata: () => {},
					onTurn: (start) => {
						log.push({ start: start.prompt });
						return {
							isOpen: () => true,
							appendPrompt: (text) => log.push({ appendPrompt: text }),
							event: (update: SessionUpdate) =>
								log.push({ event: update.sessionUpdate }),
							end: (result) => log.push({ end: result }),
						};
					},
				}),
			),
		);
		yield* claude.runTurn({
			prompt: 'unsolicited-turn',
			sessionId: first.sessionId,
			cwd: process.cwd(),
			harnessMetadata,
		});
		yield* Effect.sleep('400 millis');
		const completed = watching.pollUnsafe() !== undefined;
		return { log, completed };
	}).pipe(
		Effect.scoped,
		Effect.provide(
			Claude.layerWithoutSettings.pipe(
				Layer.provide(Layer.succeed(Settings, settings)),
			),
		),
	);

test('records a turn typed on claude.ai on a Remote Control session', async () => {
	const result = await Effect.runPromise(
		watchAfterTurn({ remoteControl: true }),
	);

	expect(result.log).toEqual([
		{ start: 'typed on claude.ai' },
		{ event: 'agent_message_chunk' },
		{ event: 'usage_update' },
		{ end: { text: 'answered remotely', stopReason: 'end_turn' } },
	]);
	expect(result.completed).toBe(false);
});

test('does not watch a session without Remote Control', async () => {
	const result = await Effect.runPromise(
		watchAfterTurn({ remoteControl: false }),
	);

	expect(result.log).toEqual([]);
	expect(result.completed).toBe(true);
});
