import type {
	PermissionOption,
	SessionUpdate,
	ToolCallUpdate,
} from '@agentclientprotocol/sdk';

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

/** A stored or published job event: ACP session updates plus oagent-specific variants. */
export type JobUpdate =
	| SessionUpdate
	| PermissionRequestUpdate
	| PermissionResolvedUpdate;
