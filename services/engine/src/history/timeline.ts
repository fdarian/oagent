import type {
	ContentBlock,
	NoticeSeverity,
	PlanEntry,
	ToolCallStatus,
	ToolKind,
} from '@agentclientprotocol/sdk';
import { REMOTE_HUMAN_META_KEY } from '../claude-remote-control.ts';
import type { JobUpdate, PermissionResolvedUpdate } from '../job-update.ts';

export type ToolEntry = {
	type: 'tool';
	/** Null until some update for this tool call carries the field. */
	title: string | null;
	kind: ToolKind | null;
	status: ToolCallStatus | null;
	/** File the call acts on, for tools whose title doesn't name it. */
	target: string | null;
};

/** `steer` is a message sent through oagent; `remote` was typed on claude.ai. */
export type UserSource = 'steer' | 'remote';

export type TimelineEntry =
	| { type: 'assistant'; text: string }
	| { type: 'user'; source: UserSource; text: string }
	| ToolEntry
	| { type: 'plan'; entries: PlanEntry[] }
	| { type: 'notice'; severity: NoticeSeverity; title: string }
	| { type: 'permission_request'; requestId: string; title: string | null }
	| {
			type: 'permission_resolved';
			requestId: string;
			outcome: PermissionResolvedUpdate['outcome'];
			optionId: string | null;
	  };

const STEER_META_KEY = 'oagent/steer';

function blockText(block: ContentBlock): string {
	return block.type === 'text' ? block.text : `[${block.type}]`;
}

const RAW_INPUT_PATH_KEYS = ['path', 'file_path', 'filePath'];

function rawInputPath(rawInput: unknown): string | null {
	if (typeof rawInput !== 'object' || rawInput === null) return null;
	const input = rawInput as Record<string, unknown>;
	for (const key of RAW_INPUT_PATH_KEYS) {
		const value = input[key];
		if (typeof value === 'string' && value !== '') return value;
	}
	return null;
}

function userSourceOf(event: {
	_meta?: { [key: string]: unknown } | null;
}): UserSource | undefined {
	if (event._meta?.[STEER_META_KEY] === true) return 'steer';
	if (event._meta?.[REMOTE_HUMAN_META_KEY] === true) return 'remote';
	return undefined;
}

/**
 * Folds a turn's raw ACP updates into the entries a reader of the turn needs.
 * Dropped updates never break adjacency: only emitted entries are compared when
 * merging text chunks or replacing a plan.
 */
export function foldTimeline(events: readonly JobUpdate[]): TimelineEntry[] {
	const entries: TimelineEntry[] = [];
	const toolEntries = new Map<string, ToolEntry>();
	// A location-derived target is more reliable than rawInput, so rawInput
	// never replaces one.
	const locationTargets = new Set<string>();

	const appendAssistant = (text: string) => {
		if (text === '') return;
		const last = entries[entries.length - 1];
		if (last?.type === 'assistant') {
			last.text += text;
			return;
		}
		entries.push({ type: 'assistant', text });
	};

	// The id of the message an entry's first chunk belonged to, so back-to-back
	// messages of one source stay separate entries.
	const userMessageIds = new WeakMap<TimelineEntry, string>();

	const appendUser = (
		source: UserSource,
		text: string,
		messageId: string | null | undefined,
	) => {
		if (text === '') return;
		const last = entries[entries.length - 1];
		if (last?.type === 'user' && last.source === source) {
			const openId = userMessageIds.get(last);
			const isSameMessage =
				openId === undefined ||
				messageId === undefined ||
				messageId === null ||
				openId === messageId;
			if (isSameMessage) {
				last.text += text;
				return;
			}
		}
		const entry: TimelineEntry = { type: 'user', source, text };
		if (messageId !== undefined && messageId !== null) {
			userMessageIds.set(entry, messageId);
		}
		entries.push(entry);
	};

	for (const event of events) {
		switch (event.sessionUpdate) {
			case 'agent_message_chunk':
				appendAssistant(blockText(event.content));
				break;
			case 'user_message_chunk': {
				const source = userSourceOf(event);
				if (source !== undefined) {
					appendUser(source, blockText(event.content), event.messageId);
				}
				break;
			}
			case 'tool_call':
			case 'tool_call_update': {
				const existing = toolEntries.get(event.toolCallId);
				const entry: ToolEntry = existing ?? {
					type: 'tool',
					title: null,
					kind: null,
					status: null,
					target: null,
				};
				entry.title = event.title ?? entry.title;
				entry.kind = event.kind ?? entry.kind;
				entry.status = event.status ?? entry.status;
				const location = event.locations?.[0]?.path;
				if (location !== undefined) {
					entry.target = location;
					locationTargets.add(event.toolCallId);
				} else if (!locationTargets.has(event.toolCallId)) {
					entry.target = rawInputPath(event.rawInput) ?? entry.target;
				}
				if (existing === undefined) {
					toolEntries.set(event.toolCallId, entry);
					entries.push(entry);
				}
				break;
			}
			case 'plan': {
				const last = entries[entries.length - 1];
				if (last?.type === 'plan') {
					last.entries = event.entries;
					break;
				}
				entries.push({ type: 'plan', entries: event.entries });
				break;
			}
			case 'notice':
				entries.push({
					type: 'notice',
					severity: event.severity,
					title: event.title,
				});
				break;
			case 'permission_request':
				entries.push({
					type: 'permission_request',
					requestId: event.requestId,
					title: event.toolCall.title ?? null,
				});
				break;
			case 'permission_resolved':
				entries.push({
					type: 'permission_resolved',
					requestId: event.requestId,
					outcome: event.outcome,
					optionId: event.optionId ?? null,
				});
				break;
			default:
				break;
		}
	}
	return entries;
}
