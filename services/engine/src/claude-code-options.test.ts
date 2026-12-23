import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as BunServices from '@effect/platform-bun/BunServices';
import { eq } from 'drizzle-orm';
import { Context, Effect, Exit, Layer, Scope } from 'effect';
import { Agents } from './agents.ts';
import { Claude } from './claude.ts';
import { Db } from './db/client.ts';
import * as schema from './db/schema.ts';
import { HarnessRegistry } from './harness-registry.ts';
import { foldTimeline } from './history/timeline.ts';
import { Jobs } from './jobs.ts';
import { PermissionRequests } from './permission-requests.ts';
import { Settings } from './settings.ts';
import {
	createTestDatabase,
	createTestPermissionRequests,
} from './test-database.ts';
import { Worktrees } from './worktree.ts';

const agentScript = fileURLToPath(
	new URL('./test-acp-agent.ts', import.meta.url),
);
const URL_ONE = 'https://claude.ai/code/session_one';
const URL_TWO = 'https://claude.ai/code/session_two';

const previousEnv = {
	OAGENT_CLAUDE_BIN: process.env.OAGENT_CLAUDE_BIN,
	TEST_ACP_FORK: process.env.TEST_ACP_FORK,
	TEST_ACP_REMOTE_CONTROL_URL: process.env.TEST_ACP_REMOTE_CONTROL_URL,
};

beforeAll(() => {
	const directory = mkdtempSync(join(tmpdir(), 'claude-code-options-'));
	const binary = join(directory, 'claude-agent-acp');
	writeFileSync(
		binary,
		`#!/bin/sh\nexec "${process.execPath}" "${agentScript}" "$@"\n`,
	);
	chmodSync(binary, 0o755);
	process.env.OAGENT_CLAUDE_BIN = binary;
	process.env.TEST_ACP_FORK = '1';
	process.env.TEST_ACP_REMOTE_CONTROL_URL = URL_ONE;
});

afterAll(() => {
	for (const [key, value] of Object.entries(previousEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

async function createEnvironment() {
	const database = createTestDatabase();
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
		supportsNativeAgents: () => claude.supportsNativeAgents === true,
		list: () => Effect.succeed([claude]),
		listAgentTargets: () => Effect.succeed([]),
	};
	const jobs = Effect.runSync(
		Jobs.make.pipe(
			Effect.provideService(Scope.Scope, scope),
			Effect.provideService(Db, dbService),
			Effect.provideService(
				PermissionRequests,
				createTestPermissionRequests(dbService),
			),
			Effect.provideService(HarnessRegistry, registry),
			Effect.provideService(Agents, {} as Agents['Service']),
			Effect.provideService(Worktrees, {} as Worktrees['Service']),
		),
	);
	return {
		database,
		claude,
		jobs,
		close: () => Effect.runPromise(Scope.close(scope, Exit.succeed(undefined))),
	};
}

type Environment = Awaited<ReturnType<typeof createEnvironment>>;

const insertSession = (environment: Environment, harnessMetadata: unknown) => {
	const session = environment.database.db
		.insert(schema.sessions)
		.values({
			uuid: crypto.randomUUID(),
			title: 'Claude',
			backend: 'claude',
			cwd: '/tmp',
			origin_cwd: '/tmp',
			harness_metadata: harnessMetadata,
		})
		.returning()
		.get();
	if (session === undefined) throw new Error('Expected inserted session');
	return session;
};

const runJob = async (
	environment: Environment,
	session: ReturnType<typeof insertSession>,
	prompt: string,
) => {
	const reloaded = environment.database.db
		.select()
		.from(schema.sessions)
		.where(eq(schema.sessions.id, session.id))
		.get();
	if (reloaded === undefined) throw new Error('Session disappeared');
	const started = await Effect.runPromise(
		environment.jobs.start({ session: reloaded, prompt, model: 'claude:test' }),
	);
	const result = await Effect.runPromise(
		environment.jobs.wait({ jobId: started.jobId, timeoutMs: 10_000 }),
	);
	return { jobId: started.jobId, result };
};

const metadataOf = (
	environment: Environment,
	session: ReturnType<typeof insertSession>,
) =>
	environment.database.db
		.select({ metadata: schema.sessions.harness_metadata })
		.from(schema.sessions)
		.where(eq(schema.sessions.id, session.id))
		.get()?.metadata;

const remoteControlAnnotations = (environment: Environment, jobId: string) =>
	environment.database.db
		.select({ meta: schema.events.meta })
		.from(schema.events)
		.innerJoin(schema.jobs, eq(schema.events.job_id, schema.jobs.id))
		.where(eq(schema.jobs.uuid, jobId))
		.all()
		.map((row) => row.meta?.['oagent/remote-control'])
		.filter((annotation) => annotation !== undefined);

const timelineOf = (environment: Environment, jobId: string) =>
	foldTimeline(
		environment.jobs
			.readEventsPage(jobId, 0, 500)
			.events.map((entry) => entry.event),
	);

const reportedMeta = (result: { status: string; text?: string }) => {
	if (result.status !== 'done' || result.text === undefined) {
		throw new Error(`Turn did not finish: ${JSON.stringify(result)}`);
	}
	return JSON.parse(result.text);
};

const remoteControlSettings = {
	claudeCode: {
		options: {
			forwardSubagentText: true,
			settings: { remoteControlAtStartup: true },
		},
	},
};

describe('Claude Code session options on a turn', () => {
	test('an opted-in session sends the Remote Control settings on newSession and loadSession', async () => {
		const environment = await createEnvironment();
		const session = insertSession(environment, { remoteControl: true });

		const first = await runJob(environment, session, 'report-meta');
		expect(reportedMeta(first.result)).toEqual(remoteControlSettings);

		const second = await runJob(environment, session, 'report-meta');
		expect(reportedMeta(second.result)).toEqual(remoteControlSettings);

		await environment.close();
		environment.database.sqlite.close();
	});

	test('a session without Remote Control sends it explicitly off', async () => {
		const environment = await createEnvironment();
		const plain = insertSession(environment, null);
		const optedOut = insertSession(environment, { remoteControl: false });
		const expected = {
			claudeCode: {
				options: {
					forwardSubagentText: true,
					settings: { remoteControlAtStartup: false },
				},
			},
		};

		for (const session of [plain, optedOut]) {
			const first = await runJob(environment, session, 'report-meta');
			expect(reportedMeta(first.result)).toEqual(expected);
			const second = await runJob(environment, session, 'report-meta');
			expect(reportedMeta(second.result)).toEqual(expected);
		}

		await environment.close();
		environment.database.sqlite.close();
	});

	test('an announced URL is stored on the session and annotated on the event', async () => {
		const environment = await createEnvironment();
		const session = insertSession(environment, { remoteControl: true });

		const job = await runJob(environment, session, 'announce-remote-control');

		expect(metadataOf(environment, session)).toEqual({
			remoteControl: true,
			remoteControlUrl: URL_ONE,
		});
		expect(remoteControlAnnotations(environment, job.jobId)).toEqual([
			{ url: URL_ONE },
		]);

		await environment.close();
		environment.database.sqlite.close();
	});

	test('a changed URL replaces the stored one', async () => {
		const environment = await createEnvironment();
		const session = insertSession(environment, {
			remoteControl: true,
			remoteControlUrl: URL_TWO,
		});

		await runJob(environment, session, 'announce-remote-control');

		expect(metadataOf(environment, session)).toEqual({
			remoteControl: true,
			remoteControlUrl: URL_ONE,
		});

		await environment.close();
		environment.database.sqlite.close();
	});

	test('a failed start is recorded, annotated and kept out of the result text', async () => {
		const environment = await createEnvironment();
		const session = insertSession(environment, { remoteControl: true });

		const job = await runJob(environment, session, 'fail-remote-control');

		expect(job.result).toMatchObject({ status: 'done', text: 'done' });
		const error =
			"Remote Control requires a claude.ai subscription. Run 'claude auth login' to sign in.";
		expect(metadataOf(environment, session)).toEqual({
			remoteControl: true,
			remoteControlError: error,
		});
		expect(remoteControlAnnotations(environment, job.jobId)).toEqual([
			{ error },
		]);

		await environment.close();
		environment.database.sqlite.close();
	});

	test('a connection announcement without a URL is recorded as an error', async () => {
		const environment = await createEnvironment();
		const session = insertSession(environment, { remoteControl: true });

		const job = await runJob(
			environment,
			session,
			'fail-remote-control-no-url',
		);

		expect(job.result).toMatchObject({ status: 'done', text: 'done' });
		expect(metadataOf(environment, session)).toEqual({
			remoteControl: true,
			remoteControlError: 'Claude Code did not return a session URL.',
		});

		await environment.close();
		environment.database.sqlite.close();
	});

	test('a later announced URL clears the recorded error', async () => {
		const environment = await createEnvironment();
		const session = insertSession(environment, { remoteControl: true });

		await runJob(environment, session, 'fail-remote-control');
		await runJob(environment, session, 'announce-remote-control');

		expect(metadataOf(environment, session)).toEqual({
			remoteControl: true,
			remoteControlUrl: URL_ONE,
		});

		await environment.close();
		environment.database.sqlite.close();
	});

	test('a failed start keeps the URL announced earlier', async () => {
		const environment = await createEnvironment();
		const session = insertSession(environment, {
			remoteControl: true,
			remoteControlUrl: URL_TWO,
		});

		await runJob(environment, session, 'fail-remote-control');

		expect(metadataOf(environment, session)).toMatchObject({
			remoteControlUrl: URL_TWO,
			remoteControlError: expect.stringContaining('claude.ai subscription'),
		});

		await environment.close();
		environment.database.sqlite.close();
	});

	test('an announcement is left alone when Remote Control was not requested', async () => {
		const environment = await createEnvironment();
		const session = insertSession(environment, null);

		const job = await runJob(environment, session, 'announce-remote-control');

		expect(metadataOf(environment, session)).toBeNull();
		expect(remoteControlAnnotations(environment, job.jobId)).toEqual([]);

		await environment.close();
		environment.database.sqlite.close();
	});

	test('the announcement stays out of the result text but in the events', async () => {
		const environment = await createEnvironment();
		const session = insertSession(environment, { remoteControl: true });

		const job = await runJob(environment, session, 'announce-remote-control');

		expect(job.result).toMatchObject({ status: 'done', text: 'done' });
		expect(remoteControlAnnotations(environment, job.jobId)).toEqual([
			{ url: URL_ONE },
		]);

		await environment.close();
		environment.database.sqlite.close();
	});

	test('the announcement is kept in the result text without Remote Control', async () => {
		const environment = await createEnvironment();
		const session = insertSession(environment, null);

		const job = await runJob(environment, session, 'announce-remote-control');

		expect(job.result).toMatchObject({
			status: 'done',
			text: expect.stringContaining('Remote Control connected'),
		});

		await environment.close();
		environment.database.sqlite.close();
	});

	test('a message typed on claude.ai is stored annotated and rendered as a user entry', async () => {
		const environment = await createEnvironment();
		const session = insertSession(environment, { remoteControl: true });

		const job = await runJob(environment, session, 'remote-human-message');

		const userChunks = environment.jobs
			.readEventsPage(job.jobId, 0, 500)
			.events.map((entry) => entry.event)
			.filter((event) => event.sessionUpdate === 'user_message_chunk');
		expect(userChunks.map((event) => event._meta)).toEqual([
			{ 'oagent/remote-human': true },
		]);
		expect(timelineOf(environment, job.jobId)).toContainEqual({
			type: 'user',
			source: 'remote',
			text: 'typed on claude.ai',
		});

		await environment.close();
		environment.database.sqlite.close();
	});

	test('user chunks are left unmarked when Remote Control was not requested', async () => {
		const environment = await createEnvironment();
		const session = insertSession(environment, null);

		const job = await runJob(environment, session, 'remote-human-message');

		const userChunks = environment.jobs
			.readEventsPage(job.jobId, 0, 500)
			.events.map((entry) => entry.event)
			.filter((event) => event.sessionUpdate === 'user_message_chunk');
		expect(userChunks.map((event) => event._meta)).toEqual([undefined]);
		expect(
			timelineOf(environment, job.jobId).filter(
				(entry) => entry.type === 'user',
			),
		).toEqual([]);

		await environment.close();
		environment.database.sqlite.close();
	});

	test('invalid stored options fail the turn', async () => {
		const environment = await createEnvironment();
		const session = insertSession(environment, { remoteControl: 'yes' });

		const job = await runJob(environment, session, 'report-meta');

		expect(job.result.status).toBe('error');

		await environment.close();
		environment.database.sqlite.close();
	});
});
