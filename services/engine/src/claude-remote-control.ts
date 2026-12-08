import type { SessionUpdate } from '@agentclientprotocol/sdk';

export const REMOTE_CONTROL_META_KEY = 'oagent/remote-control';
export const REMOTE_HUMAN_META_KEY = 'oagent/remote-human';

const ANNOUNCEMENT_MARKERS = [
	'**Remote Control connected:**',
	// Reply of the adapter's `/remote-control` command.
	'Remote Control is active.',
];

const URL_PATTERN = /https:\/\/claude\.ai\/code\/[^\s<>)\]]+/;

/**
 * The URL from the adapter's Remote Control announcement, if `update` is one.
 * The adapter has no structured field for it: it sends a message chunk without
 * a `messageId`, which is what tells it apart from model text quoting the phrase.
 */
export function remoteControlUrlOf(update: SessionUpdate): string | undefined {
	if (update.sessionUpdate !== 'agent_message_chunk') return undefined;
	if (update.messageId !== undefined && update.messageId !== null) {
		return undefined;
	}
	if (update.content.type !== 'text') return undefined;
	const text = update.content.text;
	if (!ANNOUNCEMENT_MARKERS.some((marker) => text.includes(marker))) {
		return undefined;
	}
	return URL_PATTERN.exec(text)?.[0];
}

/** `update` with the announced URL attached to its `_meta`. */
export function annotateRemoteControlUpdate(
	update: SessionUpdate,
	url: string,
): SessionUpdate {
	return {
		...update,
		_meta: { ...update._meta, [REMOTE_CONTROL_META_KEY]: { url } },
	};
}

/**
 * `update` marked as typed by a person on claude.ai. Only valid for updates the
 * adapter forwarded live: it never echoes oagent's own prompt, and history
 * replay is filtered out before the wrapper sees it.
 */
export function annotateRemoteHumanUpdate(
	update: SessionUpdate,
): SessionUpdate {
	return {
		...update,
		_meta: { ...update._meta, [REMOTE_HUMAN_META_KEY]: true },
	};
}
