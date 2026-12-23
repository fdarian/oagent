import { Context, Effect, Layer } from 'effect';
import { AcpAgent, AcpTurnFailed } from './acp-agent.ts';
import { makeAcpAdapterHarness } from './acp-harness.ts';
import { decodeClaudeCodeMetadata } from './claude-code-metadata.ts';
import {
	createRemoteControlTracker,
	createRemoteTurnSegmenter,
} from './claude-remote-control.ts';
import { type Harness, HarnessWatchError } from './harness.ts';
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
			let known = metadata;
			const tracker = createRemoteControlTracker({
				readMetadata: () => known,
				onHarnessMetadata: (next) => {
					known = next;
					input.onHarnessMetadata?.(next);
				},
			});
			const onEvent = input.onEvent;
			const result = yield* runTurn({
				...input,
				sessionMeta: {
					claudeCode: {
						options: {
							// Without this the adapter keeps subagent text internal to the Agent tool call.
							forwardSubagentText: true,
							// Explicit off: a global Claude setting could otherwise turn it on for sessions that didn't opt in.
							settings: { remoteControlAtStartup: metadata.remoteControl },
							// Only applied at session setup: the `agent` config option doesn't load the agent's MCP servers.
							...(input.agent === undefined ? {} : { agent: input.agent }),
						},
					},
				},
				onEvent: !metadata.remoteControl
					? onEvent
					: (update) => onEvent?.(tracker.annotate(update)),
			});
			return {
				...result,
				text: tracker.withoutAnnouncements(result.text),
			};
		});

/**
 * Turns the updates of a Remote Control session between oagent turns into the
 * turns a person drives from claude.ai; a session without Remote Control has
 * nothing to watch.
 */
const withRemoteTurnWatching =
	(acpAgent: AcpAgent['Service']): NonNullable<Harness['watchSession']> =>
	(input) =>
		Effect.gen(function* () {
			const decodeCurrent = () => {
				const current = input.readHarnessMetadata();
				return decodeClaudeCodeMetadata(current === undefined ? null : current);
			};
			const metadata = yield* decodeCurrent().pipe(
				Effect.mapError(
					(cause) =>
						new HarnessWatchError({
							code: 'INVALID_HARNESS_METADATA',
							message: `The session's Claude Code options are invalid: ${cause.message}`,
							cause,
						}),
				),
			);
			if (!metadata.remoteControl) return;
			yield* acpAgent
				.watchSession({
					sessionId: input.harnessSessionId,
					onUpdate: createRemoteTurnSegmenter({
						// Already validated above; later values come from this engine's own writes.
						readMetadata: () => Effect.runSync(decodeCurrent()),
						onHarnessMetadata: input.onHarnessMetadata,
						onTurn: input.onTurn,
					}),
				})
				.pipe(
					Effect.mapError(
						(cause) =>
							new HarnessWatchError({
								code: 'CONNECTION_FAILED',
								message: cause.message,
								cause,
							}),
					),
				);
		});

export const getClaudeBinary = adapter.getBinary;
export const resolveClaudeBinary = adapter.resolveBinary;
export const createClaudeAcpConfig = adapter.createConfig;
export const getClaudeConfigOptions = adapter.getConfigOptions;

export class Claude extends Context.Service<Claude>()('oagent/Claude', {
	make: Effect.gen(function* () {
		const harness = yield* adapter.make;
		const acpAgent = yield* AcpAgent;
		return {
			...harness,
			supportsNativeAgents: true,
			runTurn: withClaudeCodeOptions(harness.runTurn),
			watchSession: withRemoteTurnWatching(acpAgent),
		};
	}),
}) {
	/** Everything but the `Settings` it reads, so tests can supply their own. */
	static readonly layerWithoutSettings = Layer.effect(Claude, Claude.make).pipe(
		Layer.provide(adapter.acpLayer),
	);

	static readonly layer = Claude.layerWithoutSettings.pipe(
		Layer.provide(Settings.layer),
	);
}
