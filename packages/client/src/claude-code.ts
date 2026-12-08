import type { SessionUpdate } from '@agentclientprotocol/sdk';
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

const RemoteControlMeta = Schema.Struct({ url: Schema.String });
const decodeRemoteControlMeta = Schema.decodeUnknownOption(RemoteControlMeta);

/** The Remote Control URL an event announces, if it is the announcement of one. */
export const remoteControlUrlOf = (
	update: SessionUpdate,
): string | undefined => {
	const meta = update._meta?.['oagent/remote-control'];
	if (meta === undefined) return undefined;
	const decoded = decodeRemoteControlMeta(meta);
	return decoded._tag === 'Some' ? decoded.value.url : undefined;
};

/** Whether a person typed this user message on claude.ai while Remote Control was on. */
export const isRemoteHumanMessage = (update: SessionUpdate): boolean =>
	update.sessionUpdate === 'user_message_chunk' &&
	update._meta?.['oagent/remote-human'] === true;
