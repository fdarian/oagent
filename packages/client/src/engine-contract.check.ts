import type {
	ClaudeCodeSessionMetadata as EngineClaudeCodeSessionMetadata,
	JobUpdate as EngineJobUpdate,
	PermissionRequestUpdate as EnginePermissionRequestUpdate,
	PermissionResolvedUpdate as EnginePermissionResolvedUpdate,
	EngineRouter,
} from '@oagent/engine';
import type { InferRouterInputs, InferRouterOutputs } from '@orpc/server';
import type { ClaudeCodeSessionMetadata } from './claude-code.ts';
import type {
	CancelResult,
	JobInfo,
	JobUpdate,
	PermissionOutcome,
	PermissionRequestUpdate,
	PermissionResolvedUpdate,
	SendResult,
	SessionInfo,
	SessionResult,
	SessionStartInput,
	SessionStartResult,
	WaitResult,
} from './types.ts';

// Type-only file: checked by `check:type`, never imported from `index.ts`, so
// the engine graph stays out of `dist/index.d.ts`.

type Inputs = InferRouterInputs<EngineRouter>;
type Outputs = InferRouterOutputs<EngineRouter>;

type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Assert<_T extends true> = never;

export type EngineContract = [
	Assert<Equal<SessionStartInput, Inputs['sessions']['start']>>,
	Assert<Equal<SessionStartResult, Outputs['sessions']['start']>>,
	Assert<Equal<SendResult, Outputs['sessions']['sendMessage']>>,
	Assert<Equal<CancelResult, Outputs['sessions']['cancel']>>,
	Assert<Equal<SessionInfo, Outputs['sessions']['get']>>,
	Assert<Equal<ClaudeCodeSessionMetadata, EngineClaudeCodeSessionMetadata>>,
	Assert<Equal<SessionResult, Outputs['sessions']['result']>>,
	Assert<Equal<JobInfo | undefined, Outputs['jobs']['get']>>,
	// `jobs.wait` also returns an inline `{ status: 'error' }` member that
	// WaitResult already covers.
	Assert<Equal<WaitResult, Outputs['jobs']['wait']>>,
	Assert<Equal<{ ok: true }, Outputs['permissions']['respond']>>,
	Assert<Equal<JobUpdate, EngineJobUpdate>>,
	Assert<Equal<PermissionRequestUpdate, EnginePermissionRequestUpdate>>,
	Assert<Equal<PermissionResolvedUpdate, EnginePermissionResolvedUpdate>>,
	Assert<
		Equal<
			{ requestId: string; outcome: PermissionOutcome },
			Inputs['permissions']['respond']
		>
	>,
	// Inputs the client builds itself: must be accepted by the engine.
	Assert<
		{
			sessionId: string;
			prompt: string;
		} extends Inputs['sessions']['sendMessage']
			? true
			: false
	>,
	Assert<
		{ sessionId: string } extends Inputs['sessions']['cancel'] ? true : false
	>,
	Assert<
		{ sessionId: string } extends Inputs['sessions']['get'] ? true : false
	>,
	Assert<
		{
			sessionId: string;
			wait?: boolean | undefined;
		} extends Inputs['sessions']['result']
			? true
			: false
	>,
	Assert<{ jobId: string } extends Inputs['jobs']['get'] ? true : false>,
	Assert<
		{ jobId: string; timeoutMs: number } extends Inputs['jobs']['wait']
			? true
			: false
	>,
];
