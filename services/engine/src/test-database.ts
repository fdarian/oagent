import { Database } from 'bun:sqlite';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { Effect } from 'effect';
import { Db } from './db/client.ts';
import * as schema from './db/schema.ts';
import { PermissionRequests } from './permission-requests.ts';

const TEST_SCHEMA = `
CREATE TABLE alias_presets (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT NOT NULL UNIQUE, name TEXT NOT NULL UNIQUE, active INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE UNIQUE INDEX alias_presets_active_uq ON alias_presets(active) WHERE active = 1;
CREATE TABLE alias_preset_items (id INTEGER PRIMARY KEY AUTOINCREMENT, preset_id INTEGER NOT NULL REFERENCES alias_presets(id) ON DELETE CASCADE, name TEXT NOT NULL, backend TEXT NOT NULL, model_id TEXT NOT NULL, reasoning_effort TEXT, description TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(preset_id, name));
PRAGMA foreign_keys = ON;

CREATE TABLE sessions (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	uuid TEXT NOT NULL UNIQUE,
	title TEXT NOT NULL,
	backend TEXT NOT NULL,
	acp_command TEXT,
	harness_metadata TEXT,
	model TEXT,
	reasoning_effort TEXT,
	permission_mode TEXT NOT NULL DEFAULT 'auto-approve',
	mode TEXT,
	harness_session_id TEXT,
	cwd TEXT NOT NULL,
	origin_cwd TEXT NOT NULL,
	worktree_path TEXT,
	worktree_branch TEXT,
	forked_from_job_id INTEGER REFERENCES jobs(id),
	created_at INTEGER NOT NULL
);

CREATE TABLE side_chats (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	uuid TEXT NOT NULL UNIQUE,
	source_job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
	session_id TEXT,
	first_turn_dispatched_at INTEGER,
	created_at INTEGER NOT NULL
);

CREATE TABLE session_costs (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	session_id INTEGER NOT NULL UNIQUE REFERENCES sessions(id),
	input_tokens INTEGER NOT NULL,
	output_tokens INTEGER NOT NULL,
	cache_creation_tokens INTEGER NOT NULL,
	cache_read_tokens INTEGER NOT NULL,
	total_cost_usd REAL NOT NULL,
	computed_at INTEGER NOT NULL
);

CREATE TABLE settings (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	key TEXT NOT NULL UNIQUE,
	value TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);

CREATE TABLE jobs (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	uuid TEXT NOT NULL UNIQUE,
	status TEXT NOT NULL,
	origin TEXT NOT NULL DEFAULT 'oagent',
	prompt TEXT NOT NULL,
	model TEXT,
	reasoning_effort TEXT,
	agent_type TEXT,
	agent_target TEXT,
	created_at INTEGER NOT NULL,
	terminated_at INTEGER,
	runner_pid INTEGER,
	heartbeat_at INTEGER,
	interrupted_at INTEGER,
	resume_count INTEGER NOT NULL DEFAULT 0,
	session_id INTEGER NOT NULL REFERENCES sessions(id),
	harness_last_message_id TEXT,
	text TEXT,
	stop_reason TEXT,
	error_message TEXT,
	side_chat_id INTEGER REFERENCES side_chats(id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX jobs_side_chat_running_uq
	ON jobs (side_chat_id) WHERE status = 'running';
CREATE UNIQUE INDEX jobs_session_running_uq
	ON jobs (session_id) WHERE status = 'running';

CREATE TABLE events (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
	created_at INTEGER NOT NULL,
	type TEXT NOT NULL,
	meta TEXT
);
CREATE TABLE chunk_events (
	event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
	message_id TEXT,
	content TEXT NOT NULL
);
CREATE TABLE tool_call_events (
	event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
	tool_call_id TEXT NOT NULL,
	name TEXT,
	title TEXT,
	status TEXT,
	kind TEXT,
	content TEXT,
	locations TEXT,
	raw_input TEXT,
	raw_output TEXT
);
CREATE TABLE plan_events (
	event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
	entries TEXT NOT NULL
);
CREATE TABLE available_commands_events (
	event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
	available_commands TEXT NOT NULL
);
CREATE TABLE current_mode_events (
	event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
	current_mode_id TEXT NOT NULL
);
CREATE TABLE config_option_events (
	event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
	config_options TEXT NOT NULL
);
CREATE TABLE session_info_events (
	event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
	title TEXT,
	updated_at TEXT
);
CREATE TABLE usage_events (
	event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
	size INTEGER NOT NULL,
	used INTEGER NOT NULL,
	cost_amount REAL,
	cost_currency TEXT
);

CREATE TABLE plan_update_events (
	event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
	plan_id TEXT NOT NULL,
	plan_type TEXT NOT NULL,
	entries TEXT,
	uri TEXT,
	markdown TEXT
);
CREATE TABLE plan_removed_events (
	event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
	plan_id TEXT NOT NULL
);
CREATE TABLE compaction_update_events (
	event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
	compaction_id TEXT NOT NULL,
	status TEXT NOT NULL,
	summary TEXT,
	error TEXT
);
CREATE TABLE compaction_summary_chunk_events (
	event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
	compaction_id TEXT NOT NULL,
	content TEXT NOT NULL
);
CREATE TABLE notice_events (
	event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
	severity TEXT NOT NULL,
	title TEXT NOT NULL,
	description TEXT
);
CREATE TABLE subagent_update_events (
	event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
	child_session_id TEXT NOT NULL,
	title TEXT,
	description TEXT,
	capabilities TEXT,
	state TEXT
);
CREATE TABLE session_message_events (
	event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
	message_id TEXT NOT NULL,
	sender_session_id TEXT,
	recipient_session_id TEXT,
	content TEXT
);
CREATE TABLE session_message_chunk_events (
	event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
	message_id TEXT NOT NULL,
	sender_session_id TEXT,
	recipient_session_id TEXT,
	content TEXT NOT NULL
);
CREATE TABLE permission_request_events (
	event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
	request_id TEXT NOT NULL,
	tool_call TEXT NOT NULL,
	options TEXT NOT NULL
);
CREATE INDEX permission_request_events_request_id_idx ON permission_request_events (request_id);
CREATE TABLE permission_resolved_events (
	event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
	request_id TEXT NOT NULL,
	outcome TEXT NOT NULL,
	option_id TEXT
);
CREATE INDEX permission_resolved_events_request_id_idx ON permission_resolved_events (request_id);

CREATE TABLE custom_harnesses (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	binary TEXT NOT NULL,
	args TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);

CREATE TABLE harnesses (
	backend TEXT PRIMARY KEY,
	binary_path TEXT NOT NULL,
	version TEXT,
	detected_at INTEGER NOT NULL
);

CREATE TABLE agents (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	name TEXT NOT NULL UNIQUE,
	description TEXT,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE TABLE agent_harness_targets (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
	backend TEXT NOT NULL,
	target TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	UNIQUE(agent_id, backend)
);
CREATE TABLE model_aliases (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	name TEXT NOT NULL UNIQUE,
	backend TEXT NOT NULL,
	model_id TEXT NOT NULL,
	reasoning_effort TEXT,
	description TEXT,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
`;

export function createTestDatabase(databasePath = ':memory:') {
	const sqlite = new Database(databasePath);
	sqlite.exec(TEST_SCHEMA);
	return { sqlite, db: drizzle(sqlite, { schema }) };
}

export function connectTestDatabase(databasePath: string) {
	const sqlite = new Database(databasePath);
	sqlite.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
	return { sqlite, db: drizzle(sqlite, { schema }) };
}

export function createTestPermissionRequests(db: Db['Service']) {
	return Effect.runSync(
		PermissionRequests.make.pipe(Effect.provideService(Db, db)),
	);
}
