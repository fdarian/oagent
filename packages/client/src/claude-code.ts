import { Effect, Schema } from 'effect';

/** Shape of `SessionInfo.harnessMetadata` for sessions on the claude backend. */
export const ClaudeCodeSessionMetadata = Schema.Struct({
	remoteControl: Schema.Boolean,
	remoteControlUrl: Schema.optional(Schema.String),
});

export type ClaudeCodeSessionMetadata = typeof ClaudeCodeSessionMetadata.Type;

const decodeMetadata = Schema.decodeUnknownEffect(ClaudeCodeSessionMetadata);

/** Decodes `SessionInfo.harnessMetadata`; a claude session started without options has none. */
export const decodeClaudeCodeMetadata = (
	harnessMetadata: unknown,
): Effect.Effect<ClaudeCodeSessionMetadata, Schema.SchemaError> =>
	harnessMetadata === null
		? Effect.succeed({ remoteControl: false })
		: decodeMetadata(harnessMetadata);
