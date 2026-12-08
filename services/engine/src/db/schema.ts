import type {
	AvailableCommand,
	ContentBlock,
	PermissionOption,
	PlanEntry,
	SessionConfigOption,
	ToolCallContent,
	ToolCallLocation,
	ToolCallUpdate,
} from '@agentclientprotocol/sdk';
import { sql } from 'drizzle-orm';
import {
	type AnySQLiteColumn,
	index,
	integer,
	real,
	sqliteTable,
	text,
	uniqueIndex,
} from 'drizzle-orm/sqlite-core';

export const sessions = sqliteTable(
	'sessions',
	{
		id: integer({ mode: 'number' }).primaryKey({ autoIncrement: true }),
		uuid: text().notNull(),
		title: text().notNull(),
		backend: text().notNull(),
		acp_command: text({ mode: 'json' }).$type<{
			binary: string;
			args: string[];
		}>(),
		/** Harness-owned session options; opaque to the engine core. */
		harness_metadata: text({ mode: 'json' }).$type<unknown>(),
		model: text(),
		reasoning_effort: text(),
		permission_mode: text({ enum: ['auto-approve', 'ask'] })
			.notNull()
			.default('auto-approve'),
		mode: text(),
		harness_session_id: text(),
		cwd: text().notNull(),
		origin_cwd: text().notNull(),
		worktree_path: text(),
		worktree_branch: text(),
		forked_from_job_id: integer({ mode: 'number' }).references(
			(): AnySQLiteColumn => jobs.id,
		),
		created_at: integer({ mode: 'timestamp_ms' })
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(table) => [uniqueIndex('sessions_uuid_uq').on(table.uuid)],
);

export const sessionCosts = sqliteTable(
	'session_costs',
	{
		id: integer({ mode: 'number' }).primaryKey({ autoIncrement: true }),
		session_id: integer({ mode: 'number' })
			.notNull()
			.references(() => sessions.id),
		input_tokens: integer().notNull(),
		output_tokens: integer().notNull(),
		cache_creation_tokens: integer().notNull(),
		cache_read_tokens: integer().notNull(),
		total_cost_usd: real().notNull(),
		computed_at: integer({ mode: 'timestamp_ms' })
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(table) => [uniqueIndex('session_costs_session_id_uq').on(table.session_id)],
);

export const jobs = sqliteTable(
	'jobs',
	{
		id: integer({ mode: 'number' }).primaryKey({ autoIncrement: true }),
		uuid: text().notNull(),
		status: text({ enum: ['running', 'done', 'error', 'cancelled'] }).notNull(),
		/** `remote` jobs record turns a person drove outside oagent (Claude Remote Control); the engine did not prompt them. */
		origin: text({ enum: ['oagent', 'remote'] })
			.notNull()
			.default('oagent'),
		prompt: text().notNull(),
		model: text(),
		reasoning_effort: text(),
		agent_type: text(),
		/** Inline definitions are snapshots; configured agents resolve their name each turn. */
		agent_target: text(),
		created_at: integer({ mode: 'timestamp_ms' })
			.notNull()
			.$defaultFn(() => new Date()),
		terminated_at: integer({ mode: 'timestamp_ms' }),
		runner_pid: integer(),
		heartbeat_at: integer({ mode: 'timestamp_ms' }),
		interrupted_at: integer({ mode: 'timestamp_ms' }),
		resume_count: integer().notNull().default(0),
		session_id: integer({ mode: 'number' })
			.notNull()
			.references(() => sessions.id),
		harness_last_message_id: text(),
		text: text(),
		stop_reason: text(),
		error_message: text(),
		side_chat_id: integer({ mode: 'number' }).references(
			(): AnySQLiteColumn => sideChats.id,
			{ onDelete: 'cascade' },
		),
	},
	(table) => [
		uniqueIndex('jobs_uuid_uq').on(table.uuid),
		index('jobs_status_created_at_idx').on(table.status, table.created_at),
		index('jobs_side_chat_created_at_idx').on(
			table.side_chat_id,
			table.created_at,
		),
		uniqueIndex('jobs_side_chat_running_uq')
			.on(table.side_chat_id)
			.where(sql`${table.status} = 'running'`),
		uniqueIndex('jobs_session_running_uq')
			.on(table.session_id)
			.where(sql`${table.status} = 'running'`),
	],
);

export const sideChats = sqliteTable(
	'side_chats',
	{
		id: integer({ mode: 'number' }).primaryKey({ autoIncrement: true }),
		uuid: text().notNull(),
		source_job_id: integer({ mode: 'number' })
			.notNull()
			.references((): AnySQLiteColumn => jobs.id, { onDelete: 'cascade' }),
		session_id: text(),
		first_turn_dispatched_at: integer({ mode: 'timestamp_ms' }),
		created_at: integer({ mode: 'timestamp_ms' })
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(table) => [
		uniqueIndex('side_chats_uuid_uq').on(table.uuid),
		index('side_chats_source_job_created_at_idx').on(
			table.source_job_id,
			table.created_at,
		),
	],
);

export const events = sqliteTable(
	'events',
	{
		id: integer({ mode: 'number' }).primaryKey({ autoIncrement: true }),
		job_id: integer({ mode: 'number' })
			.notNull()
			.references(() => jobs.id, { onDelete: 'cascade' }),
		created_at: integer({ mode: 'timestamp_ms' })
			.notNull()
			.$defaultFn(() => new Date()),
		type: text({
			enum: [
				'user_message_chunk',
				'agent_message_chunk',
				'agent_thought_chunk',
				'tool_call',
				'tool_call_update',
				'plan',
				'available_commands_update',
				'current_mode_update',
				'config_option_update',
				'session_info_update',
				'usage_update',
				'plan_update',
				'plan_removed',
				'compaction_update',
				'compaction_summary_chunk',
				'notice',
				'subagent_update',
				'session_message',
				'session_message_chunk',
				'cursor_extension',
				'permission_request',
				'permission_resolved',
			],
		}).notNull(),
		meta: text({ mode: 'json' }).$type<Record<string, unknown> | null>(),
	},
	(table) => [
		index('events_job_created_at_id_idx').on(
			table.job_id,
			table.created_at,
			table.id,
		),
	],
);

export const chunkEvents = sqliteTable('chunk_events', {
	event_id: integer({ mode: 'number' })
		.primaryKey()
		.references(() => events.id, { onDelete: 'cascade' }),
	message_id: text(),
	content: text({ mode: 'json' }).$type<ContentBlock>().notNull(),
});

export const toolCallEvents = sqliteTable('tool_call_events', {
	event_id: integer({ mode: 'number' })
		.primaryKey()
		.references(() => events.id, { onDelete: 'cascade' }),
	tool_call_id: text().notNull(),
	name: text(),
	title: text(),
	status: text({ enum: ['pending', 'in_progress', 'completed', 'failed'] }),
	kind: text({
		enum: [
			'read',
			'edit',
			'delete',
			'move',
			'search',
			'execute',
			'think',
			'fetch',
			'switch_mode',
			'other',
		],
	}),
	content: text({ mode: 'json' }).$type<ToolCallContent[] | null>(),
	locations: text({ mode: 'json' }).$type<ToolCallLocation[] | null>(),
	raw_input: text({ mode: 'json' }).$type<unknown>(),
	raw_output: text({ mode: 'json' }).$type<unknown>(),
});

export const planEvents = sqliteTable('plan_events', {
	event_id: integer({ mode: 'number' })
		.primaryKey()
		.references(() => events.id, { onDelete: 'cascade' }),
	entries: text({ mode: 'json' }).$type<PlanEntry[]>().notNull(),
});

export const availableCommandsEvents = sqliteTable(
	'available_commands_events',
	{
		event_id: integer({ mode: 'number' })
			.primaryKey()
			.references(() => events.id, { onDelete: 'cascade' }),
		available_commands: text({ mode: 'json' })
			.$type<AvailableCommand[]>()
			.notNull(),
	},
);

export const currentModeEvents = sqliteTable('current_mode_events', {
	event_id: integer({ mode: 'number' })
		.primaryKey()
		.references(() => events.id, { onDelete: 'cascade' }),
	current_mode_id: text().notNull(),
});

export const configOptionEvents = sqliteTable('config_option_events', {
	event_id: integer({ mode: 'number' })
		.primaryKey()
		.references(() => events.id, { onDelete: 'cascade' }),
	config_options: text({ mode: 'json' })
		.$type<SessionConfigOption[]>()
		.notNull(),
});

export const sessionInfoEvents = sqliteTable('session_info_events', {
	event_id: integer({ mode: 'number' })
		.primaryKey()
		.references(() => events.id, { onDelete: 'cascade' }),
	title: text(),
	updated_at: text(),
});

export const usageEvents = sqliteTable('usage_events', {
	event_id: integer({ mode: 'number' })
		.primaryKey()
		.references(() => events.id, { onDelete: 'cascade' }),
	size: integer({ mode: 'number' }).notNull(),
	used: integer({ mode: 'number' }).notNull(),
	cost_amount: real(),
	cost_currency: text(),
});

export const planUpdateEvents = sqliteTable('plan_update_events', {
	event_id: integer({ mode: 'number' })
		.primaryKey()
		.references(() => events.id, { onDelete: 'cascade' }),
	plan_id: text().notNull(),
	plan_type: text({ enum: ['items', 'file', 'markdown'] }).notNull(),
	entries: text({ mode: 'json' }).$type<PlanEntry[]>(),
	uri: text(),
	markdown: text(),
});

export const planRemovedEvents = sqliteTable('plan_removed_events', {
	event_id: integer({ mode: 'number' })
		.primaryKey()
		.references(() => events.id, { onDelete: 'cascade' }),
	plan_id: text().notNull(),
});

// Optional-and-nullable ACP fields are plain text columns holding three states,
// see db/patch-column.ts: SQL NULL = omitted, JSON `null` = explicitly cleared, other JSON = value.
export const compactionUpdateEvents = sqliteTable('compaction_update_events', {
	event_id: integer({ mode: 'number' })
		.primaryKey()
		.references(() => events.id, { onDelete: 'cascade' }),
	compaction_id: text().notNull(),
	status: text().notNull(),
	summary: text(),
	error: text(),
});

export const compactionSummaryChunkEvents = sqliteTable(
	'compaction_summary_chunk_events',
	{
		event_id: integer({ mode: 'number' })
			.primaryKey()
			.references(() => events.id, { onDelete: 'cascade' }),
		compaction_id: text().notNull(),
		content: text({ mode: 'json' }).$type<ContentBlock>().notNull(),
	},
);

export const noticeEvents = sqliteTable('notice_events', {
	event_id: integer({ mode: 'number' })
		.primaryKey()
		.references(() => events.id, { onDelete: 'cascade' }),
	severity: text().notNull(),
	title: text().notNull(),
	description: text(),
});

export const subagentUpdateEvents = sqliteTable('subagent_update_events', {
	event_id: integer({ mode: 'number' })
		.primaryKey()
		.references(() => events.id, { onDelete: 'cascade' }),
	child_session_id: text().notNull(),
	title: text(),
	description: text(),
	capabilities: text(),
	state: text(),
});

export const sessionMessageEvents = sqliteTable('session_message_events', {
	event_id: integer({ mode: 'number' })
		.primaryKey()
		.references(() => events.id, { onDelete: 'cascade' }),
	message_id: text().notNull(),
	sender_session_id: text(),
	recipient_session_id: text(),
	content: text(),
});

export const sessionMessageChunkEvents = sqliteTable(
	'session_message_chunk_events',
	{
		event_id: integer({ mode: 'number' })
			.primaryKey()
			.references(() => events.id, { onDelete: 'cascade' }),
		message_id: text().notNull(),
		sender_session_id: text(),
		recipient_session_id: text(),
		content: text({ mode: 'json' }).$type<ContentBlock>().notNull(),
	},
);

export const permissionRequestEvents = sqliteTable(
	'permission_request_events',
	{
		event_id: integer({ mode: 'number' })
			.primaryKey()
			.references(() => events.id, { onDelete: 'cascade' }),
		request_id: text().notNull(),
		tool_call: text({ mode: 'json' }).$type<ToolCallUpdate>().notNull(),
		options: text({ mode: 'json' }).$type<PermissionOption[]>().notNull(),
	},
	(table) => [
		index('permission_request_events_request_id_idx').on(table.request_id),
	],
);

export const permissionResolvedEvents = sqliteTable(
	'permission_resolved_events',
	{
		event_id: integer({ mode: 'number' })
			.primaryKey()
			.references(() => events.id, { onDelete: 'cascade' }),
		request_id: text().notNull(),
		outcome: text({
			enum: ['selected', 'rejected', 'cancelled'],
		}).notNull(),
		option_id: text(),
	},
	(table) => [
		index('permission_resolved_events_request_id_idx').on(table.request_id),
	],
);

export const modelAliases = sqliteTable(
	'model_aliases',
	{
		id: integer({ mode: 'number' }).primaryKey({ autoIncrement: true }),
		name: text().notNull(),
		backend: text().notNull(),
		model_id: text().notNull(),
		reasoning_effort: text(),
		description: text(),
		created_at: integer({ mode: 'timestamp_ms' })
			.notNull()
			.$defaultFn(() => new Date()),
		updated_at: integer({ mode: 'timestamp_ms' })
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(table) => [uniqueIndex('model_aliases_name_uq').on(table.name)],
);

export const aliasPresets = sqliteTable(
	'alias_presets',
	{
		id: integer({ mode: 'number' }).primaryKey({ autoIncrement: true }),
		uuid: text().notNull(),
		name: text().notNull(),
		active: integer({ mode: 'boolean' }).notNull().default(false),
		created_at: integer({ mode: 'timestamp_ms' })
			.notNull()
			.$defaultFn(() => new Date()),
		updated_at: integer({ mode: 'timestamp_ms' })
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(table) => [
		uniqueIndex('alias_presets_uuid_uq').on(table.uuid),
		uniqueIndex('alias_presets_name_uq').on(table.name),
		uniqueIndex('alias_presets_active_uq')
			.on(table.active)
			.where(sql`${table.active} = 1`),
	],
);

export const aliasPresetItems = sqliteTable(
	'alias_preset_items',
	{
		id: integer({ mode: 'number' }).primaryKey({ autoIncrement: true }),
		preset_id: integer({ mode: 'number' })
			.notNull()
			.references(() => aliasPresets.id, { onDelete: 'cascade' }),
		name: text().notNull(),
		backend: text().notNull(),
		model_id: text().notNull(),
		reasoning_effort: text(),
		description: text(),
		created_at: integer({ mode: 'timestamp_ms' })
			.notNull()
			.$defaultFn(() => new Date()),
		updated_at: integer({ mode: 'timestamp_ms' })
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(table) => [
		uniqueIndex('alias_preset_items_preset_name_uq').on(
			table.preset_id,
			table.name,
		),
	],
);

export const agents = sqliteTable(
	'agents',
	{
		id: integer({ mode: 'number' }).primaryKey({ autoIncrement: true }),
		name: text().notNull(),
		description: text(),
		created_at: integer({ mode: 'timestamp_ms' })
			.notNull()
			.$defaultFn(() => new Date()),
		updated_at: integer({ mode: 'timestamp_ms' })
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(table) => [uniqueIndex('agents_name_uq').on(table.name)],
);

export const agentHarnessTargets = sqliteTable(
	'agent_harness_targets',
	{
		id: integer({ mode: 'number' }).primaryKey({ autoIncrement: true }),
		agent_id: integer({ mode: 'number' })
			.notNull()
			.references(() => agents.id, { onDelete: 'cascade' }),
		backend: text().notNull(),
		target: text().notNull(),
		created_at: integer({ mode: 'timestamp_ms' })
			.notNull()
			.$defaultFn(() => new Date()),
		updated_at: integer({ mode: 'timestamp_ms' })
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(table) => [
		uniqueIndex('agent_harness_targets_agent_id_backend_uq').on(
			table.agent_id,
			table.backend,
		),
	],
);

export const settings = sqliteTable(
	'settings',
	{
		id: integer({ mode: 'number' }).primaryKey({ autoIncrement: true }),
		key: text().notNull(),
		value: text().notNull(),
		created_at: integer({ mode: 'timestamp_ms' })
			.notNull()
			.$defaultFn(() => new Date()),
		updated_at: integer({ mode: 'timestamp_ms' })
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(table) => [uniqueIndex('settings_key_uq').on(table.key)],
);

export const harnesses = sqliteTable('harnesses', {
	backend: text().primaryKey(),
	binary_path: text().notNull(),
	version: text(),
	detected_at: integer({ mode: 'timestamp_ms' })
		.notNull()
		.$defaultFn(() => new Date()),
});

export const customHarnesses = sqliteTable('custom_harnesses', {
	id: text().primaryKey(),
	name: text().notNull(),
	binary: text().notNull(),
	args: text({ mode: 'json' }).$type<string[]>().notNull(),
	created_at: integer({ mode: 'timestamp_ms' })
		.notNull()
		.$defaultFn(() => new Date()),
	updated_at: integer({ mode: 'timestamp_ms' })
		.notNull()
		.$defaultFn(() => new Date()),
});
