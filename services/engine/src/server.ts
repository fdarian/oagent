/// <reference types="bun" />
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { Context, Deferred, Duration, Effect, Layer, Schema } from 'effect';
import { Agents } from './agents.ts';
import { AliasPresets } from './alias-presets.ts';
import { loadConfig } from './config.ts';
import { CustomHarnesses } from './custom-harnesses.ts';
import { HarnessRegistry } from './harness-registry.ts';
import { Harnesses } from './harnesses.ts';
import { handleJobsStream } from './http/jobs-stream.ts';
import {
	PORTLESS_ALIAS,
	rejectUntrustedRequest,
} from './http/request-guard.ts';
import { serveSPA } from './http/spa.ts';
import { handleJobEvents, resolveResumeAfter } from './http/sse.ts';
import { handleJobWait } from './http/wait.ts';
import { createIdleTracker, IdleExit, trackResponseBody } from './idle.ts';
import { Jobs } from './jobs.ts';
import { registerTools } from './mcp/register-tools.ts';
import { formatMcpInstructions } from './mcp/tools/start.ts';
import { PermissionRequests } from './permission-requests.ts';
import { createEngineHandler } from './rpc/handler.ts';
import type { EngineServices } from './rpc/router.ts';
import { SessionCosts } from './session-costs.ts';
import { SessionWatchers } from './session-watchers.ts';
import { Sessions } from './sessions.ts';
import { Settings } from './settings.ts';
import { SideChats } from './side-chats.ts';

const PORTLESS_PUBLIC_BASE = `https://${PORTLESS_ALIAS}.localhost`;

class PortlessRegistrationError extends Schema.TaggedError<PortlessRegistrationError>()(
	'PortlessRegistrationError',
	{ cause: Schema.Defect() },
) {
	override get message() {
		return String(this.cause);
	}
}

type RequestHandler = (request: Request) => Response | Promise<Response>;

export function acquireHttpListener(port: number) {
	return Effect.gen(function* () {
		const ready = yield* Deferred.make<RequestHandler, Error>();
		const state: {
			handler?: RequestHandler;
			pending?: Promise<RequestHandler>;
		} = {};
		const resolvedPort =
			process.env.OPENCODE_MCP_PORT === undefined
				? port
				: Number.parseInt(process.env.OPENCODE_MCP_PORT, 10);
		const server = yield* Effect.acquireRelease(
			Effect.try(() =>
				Bun.serve({
					hostname: '127.0.0.1',
					port: resolvedPort,
					idleTimeout: 0,
					fetch: (request) => {
						if (state.handler !== undefined) return state.handler(request);
						state.pending ??= Effect.runPromise(Deferred.await(ready));
						return state.pending.then((handler) => handler(request));
					},
				}),
			),
			(server) =>
				Deferred.fail(
					ready,
					new Error('Engine stopped before becoming ready'),
				).pipe(
					Effect.andThen(
						Effect.sync(() => {
							server.stop(true);
						}),
					),
				),
		);
		return {
			server,
			activate: (handler: RequestHandler) =>
				Effect.sync(() => {
					state.handler = handler;
				}).pipe(Effect.andThen(Deferred.succeed(ready, handler))),
		};
	});
}

type HttpListener = Effect.Success<ReturnType<typeof acquireHttpListener>>;

type ServerOptions = {
	port: number;
	serverInfo: { name: string; version: string };
	filemap?: Record<string, string>;
	portless?: boolean;
	idleExit?: Duration.Duration;
	listener?: HttpListener;
};

export class Engine extends Context.Service<Engine>()('engine', {
	make: Effect.gen(function* () {
		const jobs = yield* Jobs;
		const sessionWatchers = yield* SessionWatchers;
		const sessionService = yield* Sessions;
		const settings = yield* Settings;
		const agents = yield* Agents;
		const harnesses = yield* Harnesses;
		const engineHandler = yield* createEngineHandler;
		const services = yield* Effect.context<Exclude<EngineServices, IdleExit>>();
		const getMcpInstructions = () =>
			formatMcpInstructions(jobs.listAliases(), agents.list());
		yield* Effect.forkScoped(
			harnesses
				.refresh()
				.pipe(
					Effect.catchTag('HarnessesError', (error) =>
						Effect.logWarning(`harness detection failed: ${error.message}`),
					),
				),
		);

		return {
			mcp: {
				getInstructions: getMcpInstructions,
				registerTools: (server: McpServer, services: Context.Context<never>) =>
					registerTools(server, jobs, sessionService, settings, services),
			},
			startServer: (options: ServerOptions) =>
				Effect.gen(function* () {
					const jobs = yield* Jobs;

					const resolvedPort =
						process.env.OPENCODE_MCP_PORT !== undefined
							? Number.parseInt(process.env.OPENCODE_MCP_PORT, 10)
							: options.port;

					const mcpHandler = createMcpHandler(() => {
						const server = new McpServer(
							{
								name: options.serverInfo.name,
								version: options.serverInfo.version,
							},
							{ instructions: getMcpInstructions() },
						);
						registerTools(server, jobs, sessionService, settings, services);
						return server;
					});
					const lifecycle = { accepting: true };

					const tracker =
						options.idleExit === undefined ? undefined : createIdleTracker();
					const idleExit = IdleExit.fromTracker(tracker);
					const rpcServices = Context.add(services, IdleExit, idleExit);
					const dispatch = async (request: Request) => {
						const url = new URL(request.url);
						const rejection = rejectUntrustedRequest(request, url.pathname);
						if (rejection !== undefined) return rejection;
						if (!lifecycle.accepting)
							return new Response('oagent is restarting', {
								status: 503,
								headers: { 'retry-after': '30' },
							});

						// 1. MCP endpoint
						if (url.pathname === '/mcp') {
							return mcpHandler.fetch(request);
						}

						// 2. oRPC endpoint
						if (url.pathname === '/rpc' || url.pathname.startsWith('/rpc/')) {
							const result = await engineHandler.handle(request, {
								prefix: '/rpc',
								context: { 'effect/context': rpcServices },
							});
							if (result.matched) {
								return result.response;
							}
						}

						// 3. Global jobs SSE stream
						if (url.pathname === '/jobs/events')
							return handleJobsStream(jobs, request.signal);

						// 4. Per-job SSE events endpoint
						const eventsJobId = url.pathname.match(
							/^\/jobs\/([^/]+)\/events$/,
						)?.[1];
						if (eventsJobId !== undefined) {
							const after = resolveResumeAfter(request);
							if (after instanceof Response) return after;
							return handleJobEvents(jobs, eventsJobId, request.signal, after);
						}

						// 5. Wait endpoint
						const waitJobId = url.pathname.match(
							/^\/jobs\/([^/]+)\/wait$/,
						)?.[1];
						if (waitJobId !== undefined) {
							const timeoutParam = url.searchParams.get('timeoutMs');
							const timeoutMs =
								timeoutParam !== null
									? Number.parseInt(timeoutParam, 10)
									: 600_000;
							return handleJobWait(jobs, waitJobId, timeoutMs, services);
						}

						// 6. SPA fallback
						if (options.filemap !== undefined) {
							const spaResponse = serveSPA(options.filemap, url.pathname);
							if (spaResponse !== undefined) return spaResponse;
						}

						return new Response('Not Found', { status: 404 });
					};

					const fetchHandler = async (request: Request) => {
						if (tracker === undefined) return dispatch(request);
						const finish = tracker.enter(new URL(request.url).pathname);
						request.signal.addEventListener('abort', finish, { once: true });
						try {
							const response = await dispatch(request);
							return trackResponseBody(response, finish);
						} catch (cause) {
							finish();
							throw cause;
						}
					};

					function tryBind(targetPort: number) {
						try {
							return {
								server: Bun.serve({
									hostname: '127.0.0.1',
									port: targetPort,
									idleTimeout: 0,
									fetch: fetchHandler,
								}),
								didFallback: false,
							};
						} catch (cause) {
							const msg =
								cause instanceof Error ? cause.message : String(cause);
							const code =
								cause instanceof Error
									? (cause as { code?: string }).code
									: undefined;
							if (
								options.idleExit === undefined &&
								(code === 'EADDRINUSE' ||
									msg.includes('EADDRINUSE') ||
									msg.includes('address already in use'))
							) {
								return {
									server: Bun.serve({
										hostname: '127.0.0.1',
										port: 0,
										idleTimeout: 0,
										fetch: fetchHandler,
									}),
									didFallback: true,
								};
							}
							throw cause;
						}
					}

					const bindResult =
						options.listener === undefined
							? yield* Effect.try({
									try: () => tryBind(resolvedPort),
									catch: (cause) =>
										new Error(
											`Failed to start HTTP server on port ${resolvedPort}: ${cause instanceof Error ? cause.message : String(cause)}`,
										),
								})
							: { server: options.listener.server, didFallback: false };
					if (options.listener !== undefined)
						yield* options.listener.activate(fetchHandler);
					yield* Effect.addFinalizer(() =>
						Effect.gen(function* () {
							lifecycle.accepting = false;
							yield* jobs.shutdown;
							yield* Effect.tryPromise({
								try: () => bindResult.server.stop(false),
								catch: (cause) => cause,
							}).pipe(
								Effect.timeout(1_000),
								Effect.catch((cause) =>
									Effect.logDebug(
										'Forcing HTTP shutdown after drain budget',
										cause,
									),
								),
							);
							yield* Effect.tryPromise({
								try: () => bindResult.server.stop(true),
								catch: (cause) => cause,
							}).pipe(
								Effect.catch((cause) =>
									Effect.logWarning('HTTP forced shutdown failed', cause),
								),
							);
						}),
					);
					yield* sessionWatchers.start.pipe(
						Effect.provideService(IdleExit, idleExit),
					);
					if (bindResult.didFallback) {
						yield* Effect.logWarning(
							`port ${resolvedPort} in use, falling back to a free port`,
						);
					}

					yield* Effect.logInfo(
						`oagent listening on http://127.0.0.1:${bindResult.server.port}/mcp`,
					);

					const fileConfig = yield* loadConfig();
					const portlessEnabled =
						options.portless === true || fileConfig.portless === true;

					if (portlessEnabled) {
						const portlessBin = Bun.which('portless');
						if (portlessBin == null) {
							yield* Effect.logWarning(
								'portless registration failed — `portless` not found in PATH',
							);
						} else {
							const exitCode = yield* Effect.tryPromise({
								try: () =>
									Bun.spawn(
										[
											portlessBin,
											'alias',
											PORTLESS_ALIAS,
											String(bindResult.server.port),
										],
										{ stdout: 'pipe', stderr: 'pipe' },
									).exited,
								catch: (cause) => new PortlessRegistrationError({ cause }),
							});
							if (exitCode === 0) {
								process.on('exit', () => {
									Bun.spawnSync([
										portlessBin,
										'alias',
										'--remove',
										PORTLESS_ALIAS,
									]);
								});
								yield* Effect.logInfo(
									`oagent accessible at ${PORTLESS_PUBLIC_BASE}`,
								);
							} else {
								yield* Effect.logWarning(
									`portless registration failed — run \`portless proxy start\` first for ${PORTLESS_PUBLIC_BASE} access`,
								);
							}
						}
					}

					if (options.idleExit === undefined || tracker === undefined)
						yield* Effect.never;
					else {
						const ms = Duration.toMillis(options.idleExit);
						while (!tracker.shouldExit(ms, jobs.hasRunning()))
							yield* Effect.sleep(Math.min(30_000, ms));
					}
				}).pipe(Effect.scoped, Effect.provideService(Jobs, jobs)),
		};
	}),
}) {
	static readonly layer = Layer.effect(Engine, Engine.make).pipe(
		Layer.provide(Jobs.layer),
		Layer.provide(SessionWatchers.layer),
		Layer.provide(PermissionRequests.layer),
		Layer.provide(AliasPresets.layer),
		Layer.provide(Sessions.layer),
		Layer.provide(SessionCosts.layer),
		Layer.provide(SideChats.layer),
		Layer.provide(Harnesses.layer),
		Layer.provide(HarnessRegistry.layer),
		Layer.provide(CustomHarnesses.layer),
		Layer.provide(Settings.layer),
		Layer.provide(Agents.layer),
	);
}
