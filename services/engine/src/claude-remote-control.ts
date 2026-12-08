import type { ContentBlock, SessionUpdate } from '@agentclientprotocol/sdk';
import { createTurnTextBuffer } from './acp-agent.ts';
import type { ClaudeCodeSessionMetadata } from './claude-code-metadata.ts';
import type { UnsolicitedTurnHandler, UnsolicitedTurnSink } from './harness.ts';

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

/** The metadata after `announcement`, or undefined when it changes nothing. */
const withAnnouncement = (
	metadata: ClaudeCodeSessionMetadata,
	announcement: RemoteControlAnnouncement,
): ClaudeCodeSessionMetadata | undefined => {
	if (announcement.kind === 'connected') {
		if (
			metadata.remoteControlUrl === announcement.url &&
			metadata.remoteControlError === undefined
		) {
			return undefined;
		}
		return {
			remoteControl: metadata.remoteControl,
			remoteControlUrl: announcement.url,
		};
	}
	if (metadata.remoteControlError === announcement.error) return undefined;
	return {
		...metadata,
		remoteControlError: announcement.error,
	};
};

/**
 * Applies Remote Control annotations to a Remote Control session's updates and
 * records the URL or error an announcement reports through `onHarnessMetadata`.
 */
export function createRemoteControlTracker(input: {
	/** The session's metadata as of now: it can change between announcements. */
	readMetadata: () => ClaudeCodeSessionMetadata;
	onHarnessMetadata?: (metadata: ClaudeCodeSessionMetadata) => void;
}) {
	const announcementTexts: string[] = [];
	return {
		annotate: (update: SessionUpdate): SessionUpdate => {
			if (update.sessionUpdate === 'user_message_chunk') {
				return annotateRemoteHumanUpdate(update);
			}
			const announcement = remoteControlAnnouncementOf(update);
			if (announcement === undefined) return update;
			if (
				update.sessionUpdate === 'agent_message_chunk' &&
				update.content.type === 'text'
			) {
				announcementTexts.push(update.content.text);
			}
			const next = withAnnouncement(input.readMetadata(), announcement);
			if (next !== undefined) input.onHarnessMetadata?.(next);
			return annotateRemoteControlUpdate(update, announcement);
		},
		/** `text` without the announcements this tracker has seen. */
		withoutAnnouncements: (text: string) =>
			announcementTexts.reduce(
				(remaining, announcement) => remaining.replace(announcement, ''),
				text,
			),
	};
}

type OpenRemoteTurn = {
	sink: UnsolicitedTurnSink;
	/** Still collecting the human's message: nothing but user chunks has arrived. */
	promptOpen: boolean;
	text: ReturnType<typeof createTurnTextBuffer>;
};

/** What a content block adds to the prompt text of the turn it starts. */
const promptPartOf = (content: ContentBlock) =>
	content.type === 'text' ? content.text : `[${content.type}]`;

/**
 * Splits the updates of a Remote Control session between oagent turns into the
 * turns a person drives from claude.ai. The adapter forwards such a turn as
 * the human's live `user_message_chunk`, the agent's updates, and a closing
 * `usage_update` carrying `cost` (`_meta['_claude/origin']` names who drove
 * it), as it does for any turn.
 */
export function createRemoteTurnSegmenter(input: {
	readMetadata: () => ClaudeCodeSessionMetadata;
	onHarnessMetadata: (metadata: ClaudeCodeSessionMetadata) => void;
	onTurn: UnsolicitedTurnHandler;
}): (update: SessionUpdate) => void {
	const tracker = createRemoteControlTracker({
		readMetadata: input.readMetadata,
		onHarnessMetadata: input.onHarnessMetadata,
	});
	let turn: OpenRemoteTurn | undefined;
	return (update) => {
		// A turn that can no longer be recorded (cancelled, or never opened) must
		// not swallow the next message.
		if (turn !== undefined && !turn.sink.isOpen()) turn = undefined;
		if (turn === undefined) {
			if (update.sessionUpdate !== 'user_message_chunk') {
				// Outside a turn there is nothing to record, but an announcement can
				// still carry a new URL.
				tracker.annotate(update);
				return;
			}
			turn = {
				sink: input.onTurn({ prompt: promptPartOf(update.content) }),
				promptOpen: true,
				text: createTurnTextBuffer(),
			};
			if (update.content.type !== 'text') {
				turn.sink.event(tracker.annotate(update));
			}
			return;
		}
		if (update.sessionUpdate === 'user_message_chunk' && turn.promptOpen) {
			turn.sink.appendPrompt(promptPartOf(update.content));
			if (update.content.type !== 'text') {
				turn.sink.event(tracker.annotate(update));
			}
			return;
		}
		turn.promptOpen = false;
		turn.text.observe(update);
		turn.sink.event(tracker.annotate(update));
		if (update.sessionUpdate !== 'usage_update') return;
		if (update.cost === undefined || update.cost === null) return;
		const finished = turn;
		turn = undefined;
		finished.sink.end({
			text: tracker.withoutAnnouncements(finished.text.text()),
			stopReason: 'end_turn',
		});
	};
}
