import { Effect, Schema } from 'effect';

export const ClaudeCodeSessionMetadata = Schema.Struct({
	remoteControl: Schema.Boolean,
	remoteControlUrl: Schema.optional(Schema.String),
	/** Why Remote Control didn't start; cleared by the next announced URL. */
	remoteControlError: Schema.optional(Schema.String),
});

export type ClaudeCodeSessionMetadata = typeof ClaudeCodeSessionMetadata.Type;

/** The Claude Code options a caller may pass when starting a session. */
export const ClaudeCodeOptions = Schema.Struct({
	remoteControl: Schema.optional(Schema.Boolean),
});

export type ClaudeCodeOptions = typeof ClaudeCodeOptions.Type;

export const claudeCodeMetadataFromOptions = (
	options: ClaudeCodeOptions,
): ClaudeCodeSessionMetadata => ({
	remoteControl: options.remoteControl === true,
});

const decodeMetadata = Schema.decodeUnknownEffect(ClaudeCodeSessionMetadata);

/** Decodes a Claude session's `harness_metadata`; a session started without options has none. */
export const decodeClaudeCodeMetadata = (
	harnessMetadata: unknown,
): Effect.Effect<ClaudeCodeSessionMetadata, Schema.SchemaError> =>
	harnessMetadata === null
		? Effect.succeed({ remoteControl: false })
		: decodeMetadata(harnessMetadata);
