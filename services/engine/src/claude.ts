import { Context, Effect, Layer } from 'effect';
import { AcpTurnFailed } from './acp-agent.ts';
import { makeAcpAdapterHarness } from './acp-harness.ts';
import { decodeClaudeCodeMetadata } from './claude-code-metadata.ts';
import {
	annotateRemoteControlUpdate,
	annotateRemoteHumanUpdate,
	remoteControlUrlOf,
} from './claude-remote-control.ts';
import type { Harness } from './harness.ts';
import { Settings } from './settings.ts';

const adapter = makeAcpAdapterHarness({
	backend: 'claude',
	defaultBinary: 'claude-agent-acp',
	binaryEnvVar: 'OAGENT_CLAUDE_BIN',
	effortConfigId: 'effort',
	efforts: [
		{ value: 'default', label: 'Default' },
		{ value: 'low', label: 'Low' },
		{ value: 'medium', label: 'Medium' },
		{ value: 'high', label: 'High' },
		{ value: 'max', label: 'Max' },
	],
	nativeSubagents: true,
});

type RunTurn = Harness['runTurn'];

/**
 * Sends the Claude Code `_meta` the session's stored options call for and
 * records the Remote Control URL the adapter announces.
 */
export const withClaudeCodeOptions =
	(runTurn: RunTurn): RunTurn =>
	(input) =>
		Effect.gen(function* () {
			const metadata = yield* decodeClaudeCodeMetadata(
				input.harnessMetadata === undefined ? null : input.harnessMetadata,
			).pipe(
				Effect.mapError(
					(cause) =>
						new AcpTurnFailed({
							code: 'INVALID_HARNESS_METADATA',
							message: `The session's Claude Code options are invalid: ${cause.message}`,
							cause,
						}),
				),
			);
			let knownUrl = metadata.remoteControlUrl;
			const announcementTexts: string[] = [];
			const onEvent = input.onEvent;
			const result = yield* runTurn({
				...input,
				sessionMeta: {
					claudeCode: {
						options: {
							// Without this the adapter keeps subagent text internal to the Agent tool call.
							forwardSubagentText: true,
							...(metadata.remoteControl
								? { settings: { remoteControlAtStartup: true } }
								: {}),
						},
					},
				},
				onEvent: !metadata.remoteControl
					? onEvent
					: (update) => {
							if (update.sessionUpdate === 'user_message_chunk') {
								onEvent?.(annotateRemoteHumanUpdate(update));
								return;
							}
							const url = remoteControlUrlOf(update);
							if (url === undefined) {
								onEvent?.(update);
								return;
							}
							if (
								update.sessionUpdate === 'agent_message_chunk' &&
								update.content.type === 'text'
							) {
								announcementTexts.push(update.content.text);
							}
							onEvent?.(annotateRemoteControlUpdate(update, url));
							if (url === knownUrl) return;
							knownUrl = url;
							input.onHarnessMetadata?.({
								...metadata,
								remoteControlUrl: url,
							});
						},
			});
			return {
				...result,
				text: announcementTexts.reduce(
					(text, announcement) => text.replace(announcement, ''),
					result.text,
				),
			};
		});

export const getClaudeBinary = adapter.getBinary;
export const resolveClaudeBinary = adapter.resolveBinary;
export const createClaudeAcpConfig = adapter.createConfig;
export const getClaudeConfigOptions = adapter.getConfigOptions;

export class Claude extends Context.Service<Claude>()('oagent/Claude', {
	make: adapter.make.pipe(
		Effect.map((harness) => ({
			...harness,
			runTurn: withClaudeCodeOptions(harness.runTurn),
		})),
	),
}) {
	/** Everything but the `Settings` it reads, so tests can supply their own. */
	static readonly layerWithoutSettings = Layer.effect(Claude, Claude.make).pipe(
		Layer.provide(adapter.acpLayer),
	);

	static readonly layer = Claude.layerWithoutSettings.pipe(
		Layer.provide(Settings.layer),
	);
}
