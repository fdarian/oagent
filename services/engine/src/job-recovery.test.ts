import { describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import {
	isRunnerAlive,
	isRunnerLive,
	recoveryDecision,
} from './job-recovery.ts';

const recoverable = {
	runnerAlive: false,
	origin: 'oagent' as const,
	resumeCount: 0,
	backend: 'opencode',
	interruptedAt: null,
	harnessSessionId: 'ses_test',
	model: 'test',
};

test('live runners are untouched, even at the cap', async () => {
	expect(await Effect.runPromise(isRunnerAlive(process.pid))).toBe(true);
	expect(
		recoveryDecision({ ...recoverable, runnerAlive: true, resumeCount: 3 }),
	).toBe('skip');
});

test('dead runners resume below the cap', async () => {
	const child = Bun.spawn(['true']);
	await child.exited;
	expect(await Effect.runPromise(isRunnerAlive(child.pid))).toBe(false);
	expect(recoveryDecision(recoverable)).toBe('resume');
	expect(recoveryDecision({ ...recoverable, resumeCount: 2 })).toBe('resume');
	expect(recoveryDecision({ ...recoverable, resumeCount: 3 })).toEqual({
		error: 'engine restarted too many times while running',
	});
});

test('a Remote Control turn is not resumed', () => {
	expect(recoveryDecision({ ...recoverable, origin: 'remote' })).toEqual({
		error: 'engine restarted during a Remote Control turn',
	});
	expect(
		recoveryDecision({ ...recoverable, origin: 'remote', runnerAlive: true }),
	).toBe('skip');
});

test('Cursor requires a clean interruption', () => {
	expect(recoveryDecision({ ...recoverable, backend: 'cursor' })).toEqual({
		error: 'engine restarted while running',
	});
	expect(
		recoveryDecision({
			...recoverable,
			backend: 'cursor',
			interruptedAt: new Date(),
		}),
	).toBe('resume');
});

test('missing persisted conversation or model cannot resume', () => {
	expect(recoveryDecision({ ...recoverable, harnessSessionId: null })).toEqual({
		error: 'engine restarted without a persisted harness session',
	});
	expect(recoveryDecision({ ...recoverable, model: null })).toEqual({
		error: 'engine restarted without a persisted model',
	});
});

describe('isRunnerLive', () => {
	const now = 1_000_000;
	const base = {
		runnerPid: 4242,
		heartbeatAt: new Date(now - 1_000),
		now,
		engineStartedAt: now - 60_000,
		ownPid: 1,
		staleAfter: 45_000,
		pidAlive: true,
	};

	test('no runner pid is dead', () => {
		expect(isRunnerLive({ ...base, runnerPid: null })).toBe(false);
	});

	test('a foreign pid needs both a live process and a fresh heartbeat', () => {
		expect(isRunnerLive(base)).toBe(true);
		expect(isRunnerLive({ ...base, pidAlive: false })).toBe(false);
		expect(isRunnerLive({ ...base, heartbeatAt: new Date(now - 45_000) })).toBe(
			false,
		);
		expect(isRunnerLive({ ...base, heartbeatAt: null })).toBe(false);
	});

	test('a reused foreign pid with a stale heartbeat is dead', () => {
		expect(
			isRunnerLive({
				...base,
				pidAlive: true,
				heartbeatAt: new Date(now - 600_000),
			}),
		).toBe(false);
	});

	test('own pid is alive only for heartbeats written by this engine', () => {
		const own = { ...base, runnerPid: 1, pidAlive: true };
		expect(isRunnerLive({ ...own, heartbeatAt: new Date(now - 1_000) })).toBe(
			true,
		);
		expect(
			isRunnerLive({
				...own,
				engineStartedAt: now - 500,
				heartbeatAt: new Date(now - 1_000),
			}),
		).toBe(false);
		expect(isRunnerLive({ ...own, heartbeatAt: new Date(now - 50_000) })).toBe(
			false,
		);
	});
});
