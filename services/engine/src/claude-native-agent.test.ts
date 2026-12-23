import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as BunServices from '@effect/platform-bun/BunServices';
import { eq } from 'drizzle-orm';
import { Context, Effect, Exit, Layer, Scope } from 'effect';
import {
	AgentNotMappedForBackend,
	Agents,
	AgentTypeNotFound,
} from './agents.ts';
import { Claude } from './claude.ts';
import { Db } from './db/client.ts';
import * as schema from './db/schema.ts';
import { HarnessRegistry } from './harness-registry.ts';
import { Jobs } from './jobs.ts';
import { PermissionRequests } from './permission-requests.ts';
import { Sessions } from './sessions.ts';
import { Settings } from './settings.ts';
import {
	createTestDatabase,
	createTestPermissionRequests,
} from './test-database.ts';
import { Worktrees } from './worktree.ts';

const agentScript = fileURLToPath(
	new URL('./test-acp-agent.ts', import.meta.url),
);
const previousEnv = {
	OAGENT_CLAUDE_BIN: process.env.OAGENT_CLAUDE_BIN,
	TEST_ACP_FORK: process.env.TEST_ACP_FORK,
	TEST_ACP_AGENTS_FILE: process.env.TEST_ACP_AGENTS_FILE,
};
const directory = mkdtempSync(join(tmpdir(), 'claude-native-agent-'));
const agentsFile = join(directory, 'agents');

beforeAll(() => {
	const binary = join(directory, 'claude-agent-acp');
	writeFileSync(
		binary,
		`#!/bin/sh\nexec "${process.execPath}" "${agentScript}" "$@"\n`,
	);
	chmodSync(binary, 0o755);
	process.env.OAGENT_CLAUDE_BIN = binary;
	process.env.TEST_ACP_FORK = '1';
	process.env.TEST_ACP_AGENTS_FILE = agentsFile;
	writeFileSync(agentsFile, 'posthog,oracle');
});

afterAll(() => {
	for (const [key, value] of Object.entries(previousEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

/** A fresh engine over `database`; building a second one stands in for a restart. */
async function startEngine(database: ReturnType<typeof createTestDatabase>) {
	const dbService = {
		db: database.db,
		sqlite: database.sqlite,
	} as unknown as Db['Service'];
	const scope = Effect.runSync(Scope.make());
	const settings = Effect.runSync(
		Settings.make.pipe(Effect.provideService(Db, dbService)),
	);
	const context = await Effect.runPromise(
		Layer.buildWithScope(
			Claude.layerWithoutSettings.pipe(
				Layer.provide(Layer.succeed(Settings, settings)),
				Layer.provide(BunServices.layer),
			),
			scope,
		),
	);
	const claude = Context.get(context, Claude);
	const registry: HarnessRegistry['Service'] = {
		builtin: () => claude,
		resolve: () => Effect.succeed(claude),
		resolveForSession: () => Effect.succeed(claude),
		supportsModelSwitch: () => claude.supportsModelSwitch,
		supportsNativeAgents: (backend) => backend === 'claude',
		list: () => Effect.succeed([claude]),
		listAgentTargets: () => Effect.succeed([]),
	};
	const agents = Effect.runSync(
		Agents.make.pipe(Effect.provideService(Db, dbService)),
	);
	const worktrees = {} as Worktrees['Service'];
	const jobs = Effect.runSync(
		Jobs.make.pipe(
			Effect.provideService(Scope.Scope, scope),
			Effect.provideService(Db, dbService),
			Effect.provideService(
				PermissionRequests,
				createTestPermissionRequests(dbService),
			),
			Effect.provideService(HarnessRegistry, registry),
			Effect.provideService(Agents, agents),
			Effect.provideService(Worktrees, worktrees),
		),
	);
	const sessions = Effect.runSync(
		Sessions.make.pipe(
			Effect.provideService(Db, dbService),
			Effect.provideService(HarnessRegistry, registry),
			Effect.provideService(Jobs, jobs),
			Effect.provideService(Worktrees, worktrees),
		),
	);
	const wait = (started: { jobId: string }) =>
		Effect.runPromise(jobs.wait({ jobId: started.jobId, timeoutMs: 10_000 }));
	return {
		agents,
		sessions,
		wait,
		close: () => Effect.runPromise(Scope.close(scope, Exit.succeed(undefined))),
	};
}

const startInput = {
	title: 'Native agent',
	cwd: '/tmp',
	model: 'claude:test',
	prompt: 'report-meta',
};

const agentOf = (result: { status: string; text?: string }) => {
	if (result.status !== 'done' || result.text === undefined) {
		throw new Error(`Turn did not finish: ${JSON.stringify(result)}`);
	}
	return JSON.parse(result.text).claudeCode.options.agent;
};

describe('Claude Code agents', () => {
	test('an unregistered name is selected at setup and survives follow-ups and a restart', async () => {
		const database = createTestDatabase();
		const first = await startEngine(database);
		const started = await Effect.runPromise(
			first.sessions.start({ ...startInput, agentType: 'posthog' }),
		);
		expect(agentOf(await first.wait(started))).toBe('posthog');

		// Registering the name afterwards must not redirect the session.
		first.agents.save({
			name: 'posthog',
			targets: [{ backend: 'claude', target: 'oracle' }],
		});
		const followUp = await Effect.runPromise(
			first.sessions.sendMessage({
				sessionId: started.sessionId,
				prompt: 'report-meta',
			}),
		);
		expect(agentOf(await first.wait(followUp))).toBe('posthog');
		await first.close();

		const second = await startEngine(database);
		const afterRestart = await Effect.runPromise(
			second.sessions.sendMessage({
				sessionId: started.sessionId,
				prompt: 'report-meta',
			}),
		);
		expect(agentOf(await second.wait(afterRestart))).toBe('posthog');
		await second.close();
		database.sqlite.close();
	});

	test('a fork keeps the agent, or takes another one', async () => {
		const database = createTestDatabase();
		const engine = await startEngine(database);
		const source = await Effect.runPromise(
			engine.sessions.start({ ...startInput, agentType: 'posthog' }),
		);
		await engine.wait(source);

		const kept = await Effect.runPromise(
			engine.sessions.start({ ...startInput, forkId: source.sessionId }),
		);
		expect(agentOf(await engine.wait(kept))).toBe('posthog');

		const changed = await Effect.runPromise(
			engine.sessions.start({
				...startInput,
				forkId: source.sessionId,
				agentType: 'oracle',
			}),
		);
		expect(agentOf(await engine.wait(changed))).toBe('oracle');
		await engine.close();
		database.sqlite.close();
	});

	test('a registered agent wins over the native name and needs a Claude mapping', async () => {
		const database = createTestDatabase();
		const engine = await startEngine(database);
		engine.agents.save({
			name: 'oracle',
			targets: [{ backend: 'claude', target: 'posthog' }],
		});
		engine.agents.save({
			name: 'posthog',
			targets: [{ backend: 'opencode', target: 'plan' }],
		});

		const started = await Effect.runPromise(
			engine.sessions.start({ ...startInput, agentType: 'oracle' }),
		);
		expect(agentOf(await engine.wait(started))).toBe('posthog');

		const error = await Effect.runPromise(
			engine.sessions
				.start({ ...startInput, agentType: 'posthog' })
				.pipe(Effect.flip),
		);
		expect(error).toBeInstanceOf(AgentNotMappedForBackend);
		await engine.close();
		database.sqlite.close();
	});

	test('a permission mode applies next to the agent, and the agent is never sent as the mode', async () => {
		const database = createTestDatabase();
		const engine = await startEngine(database);
		const withMode = await Effect.runPromise(
			engine.sessions.start({
				...startInput,
				agentType: 'posthog',
				mode: 'plan',
				prompt: 'report-mode',
			}),
		);
		expect(await engine.wait(withMode)).toMatchObject({ text: 'plan' });
		const followUp = await Effect.runPromise(
			engine.sessions.sendMessage({
				sessionId: withMode.sessionId,
				prompt: 'report-meta',
			}),
		);
		expect(agentOf(await engine.wait(followUp))).toBe('posthog');

		const withoutMode = await Effect.runPromise(
			engine.sessions.start({
				...startInput,
				agentType: 'posthog',
				prompt: 'report-mode',
			}),
		);
		expect(await engine.wait(withoutMode)).toMatchObject({ text: 'undefined' });
		await engine.close();
		database.sqlite.close();
	});

	test('a name Claude does not select fails the job without running the prompt', async () => {
		const database = createTestDatabase();
		const engine = await startEngine(database);
		const started = await Effect.runPromise(
			engine.sessions.start({ ...startInput, agentType: 'missing' }),
		);
		expect(await engine.wait(started)).toMatchObject({
			status: 'error',
			message:
				'AcpTurnFailed(AGENT_NOT_AVAILABLE): Agent "missing" is not available in /tmp. Available agents: default, posthog, oracle.',
		});
		expect(database.db.select().from(schema.events).all()).toEqual([]);
		expect(
			database.db
				.select()
				.from(schema.sessions)
				.where(eq(schema.sessions.uuid, started.sessionId))
				.get()?.harness_session_id,
		).toBeNull();
		await engine.close();
		database.sqlite.close();
	});

	test('a follow-up works again once a missing agent is restored', async () => {
		const database = createTestDatabase();
		const first = await startEngine(database);
		const started = await Effect.runPromise(
			first.sessions.start({ ...startInput, agentType: 'posthog' }),
		);
		await first.wait(started);
		await first.close();

		const second = await startEngine(database);
		const send = () =>
			Effect.runPromise(
				second.sessions.sendMessage({
					sessionId: started.sessionId,
					prompt: 'report-meta',
				}),
			);
		writeFileSync(agentsFile, 'oracle');
		try {
			expect(await second.wait(await send())).toMatchObject({
				status: 'error',
				message: expect.stringContaining('AGENT_NOT_AVAILABLE'),
			});
		} finally {
			writeFileSync(agentsFile, 'posthog,oracle');
		}
		expect(agentOf(await second.wait(await send()))).toBe('posthog');
		await second.close();
		database.sqlite.close();
	});

	test('other backends still reject an unregistered name', async () => {
		const database = createTestDatabase();
		const engine = await startEngine(database);
		const error = await Effect.runPromise(
			engine.sessions
				.start({
					...startInput,
					model: 'opencode:test',
					agentType: 'posthog',
				})
				.pipe(Effect.flip),
		);
		expect(error).toBeInstanceOf(AgentTypeNotFound);
		await engine.close();
		database.sqlite.close();
	});
});
