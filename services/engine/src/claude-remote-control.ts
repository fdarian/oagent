import type { SessionUpdate } from '@agentclientprotocol/sdk';

export const REMOTE_CONTROL_META_KEY = 'oagent/remote-control';
export const REMOTE_HUMAN_META_KEY = 'oagent/remote-human';

const START_FAILURE_MARKER = '**Could not start Remote Control:**';
const CONNECTED_MARKER = '**Remote Control connected:**';

const ANNOUNCEMENT_MARKERS = [
	CONNECTED_MARKER,
	// Reply of the adapter's `/remote-control` command.
	'Remote Control is active.',
];

const URL_PATTERN = /https:\/\/claude\.ai\/code\/[^\s<>)\]]+/;

export type RemoteControlAnnouncement =
	| { kind: 'connected'; url: string }
	| { kind: 'failed'; error: string };

const unquote = (text: string) =>
	text
		.split('\n')
		.map((line) => line.replace(/^>\s?/, ''))
		.join('\n')
		.trim();

/**
 * What the adapter's Remote Control message says, if `update` is one. The
 * adapter has no structured field for it: it sends a message chunk without a
 * `messageId`, which is what tells it apart from model text quoting the phrase.
 */
export function remoteControlAnnouncementOf(
	update: SessionUpdate,
): RemoteControlAnnouncement | undefined {
	if (update.sessionUpdate !== 'agent_message_chunk') return undefined;
	if (update.messageId !== undefined && update.messageId !== null) {
		return undefined;
	}
	if (update.content.type !== 'text') return undefined;
	const text = update.content.text;
	const failureAt = text.indexOf(START_FAILURE_MARKER);
	if (failureAt !== -1) {
		return {
			kind: 'failed',
			error: unquote(text.slice(failureAt + START_FAILURE_MARKER.length)),
		};
	}
	if (!ANNOUNCEMENT_MARKERS.some((marker) => text.includes(marker))) {
		return undefined;
	}
	const url = URL_PATTERN.exec(text)?.[0];
	if (url !== undefined) return { kind: 'connected', url };
	const connectedAt = text.indexOf(CONNECTED_MARKER);
	// "Connected" without a URL is the adapter reporting it got none.
	return connectedAt === -1
		? undefined
		: {
				kind: 'failed',
				error: unquote(text.slice(connectedAt + CONNECTED_MARKER.length)),
			};
}

/** `update` with the announcement attached to its `_meta`. */
export function annotateRemoteControlUpdate(
	update: SessionUpdate,
	announcement: RemoteControlAnnouncement,
): SessionUpdate {
	return {
		...update,
		_meta: {
			...update._meta,
			[REMOTE_CONTROL_META_KEY]:
				announcement.kind === 'connected'
					? { url: announcement.url }
					: { error: announcement.error },
		},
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
