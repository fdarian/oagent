import { createORPCClient } from '@orpc/client';
import { RPCLink } from '@orpc/client/fetch';
import type {
	CancelResult,
	JobInfo,
	PermissionOutcome,
	SendResult,
	SessionInfo,
	SessionResult,
	SessionStartInput,
	SessionStartResult,
	WaitResult,
} from './types.ts';

type Call<I, O> = (input: I, options?: { signal?: AbortSignal }) => Promise<O>;

// Mirrors the engine procedures the client uses; `engine-contract.check.ts`
// keeps the input and output types in sync with the router.
export type RpcClient = {
	sessions: {
		start: Call<SessionStartInput, SessionStartResult>;
		sendMessage: Call<{ sessionId: string; prompt: string }, SendResult>;
		cancel: Call<{ sessionId: string }, CancelResult>;
		get: Call<{ sessionId: string }, SessionInfo>;
		result: Call<
			{ sessionId: string; wait?: boolean | undefined },
			SessionResult
		>;
	};
	jobs: {
		get: Call<{ jobId: string }, JobInfo | undefined>;
		wait: Call<{ jobId: string; timeoutMs: number }, WaitResult>;
	};
	permissions: {
		respond: Call<
			{ requestId: string; outcome: PermissionOutcome },
			{ ok: true }
		>;
	};
};

export function createRpcClient(url: string): RpcClient {
	return createORPCClient(new RPCLink({ origin: url, url: '/rpc' }));
}
