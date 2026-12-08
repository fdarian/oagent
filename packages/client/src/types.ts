import type {
	PermissionOption,
	SessionUpdate,
	ToolCallUpdate,
} from '@agentclientprotocol/sdk';

/**
 * Public shapes are written out by hand so `dist/index.d.ts` stays
 * self-contained; `engine-contract.check.ts` fails `check:type` when the
 * engine router drifts from them.
 */

export type SessionStartInput = {
	readonly title: string;
	readonly prompt: string;
	readonly cwd?: string | undefined;
	readonly model?: string | undefined;
	readonly agent_type?: string | undefined;
	readonly forkId?: string | undefined;
	readonly agent?:
		| {
				readonly name: string;
				readonly description?: string | undefined;
				readonly targets: readonly {
					readonly backend: string;
					readonly target: string;
				}[];
		  }
		| undefined;
	readonly acp?:
		| {
				readonly binary: string;
				readonly args: readonly string[];
		  }
		| undefined;
	readonly worktree?:
		| {
				readonly branch?: string | undefined;
				readonly base?: string | undefined;
		  }
		| undefined;
	/**
	 * `ask` holds each agent permission request until the consumer answers it
	 * through `permissions.respond`. Defaults to `auto-approve`.
	 */
	readonly permission?: 'auto-approve' | 'ask' | undefined;
	/**
	 * The agent's own ACP session mode, passed through and applied every turn.
	 * An unknown mode fails the first job.
	 */
	readonly mode?: string | undefined;
	readonly claudeCode?:
		| {
				readonly remoteControl?: boolean | undefined;
		  }
		| undefined;
};

export type SessionStartResult = {
	sessionId: string;
	jobId: string;
	worktreePath?: string;
	worktreeBranch?: string;
};

export type SendResult =
	| { sessionId: string; jobId: string; delivery: 'steered' }
	| {
			sessionId: string;
			jobId: string;
			delivery: 'started';
			worktreePath?: string | undefined;
			worktreeBranch?: string | undefined;
	  };

export type CancelResult =
	| { ok: false; status?: undefined }
	| { ok: true; status: 'cancelled' | 'idle' };

export type JobStatus = 'running' | 'done' | 'error' | 'cancelled';

/** `remote` is a turn a person typed on claude.ai; its `prompt` is that message. */
export type JobOrigin = 'oagent' | 'remote';

export type JobSummary = {
	id: string;
	title: string;
	status: JobStatus;
	origin: JobOrigin;
	createdAt: number;
	terminatedAt?: number;
	prompt: string;
	cwd: string;
	backend: string;
	model?: string;
	agentType?: string;
	sessionId: string;
	harnessSessionId?: string;
	worktreePath?: string;
	worktreeBranch?: string;
};

export type PendingPermission = {
	requestId: string;
	toolCall: ToolCallUpdate;
	options: PermissionOption[];
	createdAt: number;
};

export type PermissionOutcome =
	| { type: 'selected'; optionId: string }
	| { type: 'rejected' };

export type SessionInfo = {
	id: string;
	title: string;
	cwd: string;
	createdAt: number;
	backend: string;
	acpCommand: { binary: string; args: string[] } | undefined;
	permission: 'auto-approve' | 'ask';
	mode: string | undefined;
	/** Harness-owned options; decode with `ClaudeCodeSessionMetadata` for claude sessions. */
	harnessMetadata: unknown;
	model: string | undefined;
	supportsModelSwitch: boolean;
	status: JobStatus | undefined;
	jobs: JobSummary[];
	pendingPermissions: PendingPermission[];
};

export type JobInfo = {
	id: string;
	title: string;
	status: JobStatus;
	origin: JobOrigin;
	createdAt: number;
	terminatedAt: number | undefined;
	prompt: string;
	cwd: string;
	backend: string;
	model: string | undefined;
	agentType: string | undefined;
	sessionId: string;
	harnessSessionId: string | undefined;
	worktreePath: string | undefined;
	worktreeBranch: string | undefined;
	pendingPermissions: PendingPermission[];
};

export type SessionResultOptions = {
	/** Block until the session's latest job reaches a terminal status. */
	readonly wait?: boolean | undefined;
};

export type SessionResult =
	| { status: 'running'; jobId: string }
	| {
			status: 'done';
			sessionId: string;
			text: string;
			stopReason: string | undefined;
			jobId: string;
	  }
	| {
			status: 'error';
			message: string;
			sessionId?: string | undefined;
			jobId: string;
	  }
	| { status: 'cancelled'; sessionId?: string | undefined; jobId: string };

export type WaitResult =
	| { readonly status: 'running' }
	| {
			readonly status: 'done';
			readonly sessionId: string;
			readonly text: string;
			readonly stopReason: string | undefined;
	  }
	| {
			readonly status: 'error';
			readonly message: string;
			readonly sessionId?: string;
	  }
	| { readonly status: 'cancelled'; readonly sessionId?: string };

export type PermissionRequestUpdate = {
	sessionUpdate: 'permission_request';
	requestId: string;
	toolCall: ToolCallUpdate;
	options: PermissionOption[];
};

export type PermissionResolvedUpdate = {
	sessionUpdate: 'permission_resolved';
	requestId: string;
	outcome: 'selected' | 'rejected' | 'cancelled';
	/** Set when an option was chosen, including a reject option for `rejected`. */
	optionId?: string;
};

export type JobUpdate =
	| SessionUpdate
	| PermissionRequestUpdate
	| PermissionResolvedUpdate;

export type JobEvent = {
	readonly sequence: number;
	readonly update: JobUpdate;
};

export type JobEventsOptions = {
	/** Resume after this event sequence: only later events are delivered. */
	readonly after?: number;
};

export type JobChange = {
	readonly type: 'created' | 'status' | 'updated';
	readonly jobId: string;
	readonly status?: string;
};
