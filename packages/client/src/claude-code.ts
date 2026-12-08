import { Effect, Schema } from 'effect';
import type { JobUpdate } from './types.ts';

/** Shape of `SessionInfo.harnessMetadata` for sessions on the claude backend. */
export const ClaudeCodeSessionMetadata = Schema.Struct({
	remoteControl: Schema.Boolean,
	remoteControlUrl: Schema.optional(Schema.String),
	/** Why Remote Control didn't start; cleared by the next announced URL. */
	remoteControlError: Schema.optional(Schema.String),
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

const RemoteControlMeta = Schema.Union([
	Schema.Struct({ url: Schema.String }),
	Schema.Struct({ error: Schema.String }),
]);
const decodeRemoteControlMeta = Schema.decodeUnknownOption(RemoteControlMeta);

const remoteControlMetaOf = (update: JobUpdate) => {
	if (!('_meta' in update)) return undefined;
	const meta = update._meta?.['oagent/remote-control'];
	if (meta === undefined) return undefined;
	const decoded = decodeRemoteControlMeta(meta);
	return decoded._tag === 'Some' ? decoded.value : undefined;
};

/** The Remote Control URL an event announces, if it is the announcement of one. */
export const remoteControlUrlOf = (update: JobUpdate): string | undefined => {
	const meta = remoteControlMetaOf(update);
	return meta !== undefined && 'url' in meta ? meta.url : undefined;
};

/** Why Remote Control failed to start, if the event reports it. */
export const remoteControlErrorOf = (update: JobUpdate): string | undefined => {
	const meta = remoteControlMetaOf(update);
	return meta !== undefined && 'error' in meta ? meta.error : undefined;
};

/** Whether a person typed this user message on claude.ai while Remote Control was on. */
export const isRemoteHumanMessage = (update: JobUpdate): boolean =>
	update.sessionUpdate === 'user_message_chunk' &&
	update._meta?.['oagent/remote-human'] === true;
