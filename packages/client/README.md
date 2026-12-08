# @oagent/client

Effect client for driving [oagent](https://github.com/fdarian/oagent) sessions from your own program: start a session, stream its events, send follow-ups, wait for results.

## Install

```sh
pnpm add @oagent/client effect
```

Works on Node 18+ and Bun. The `oagent` binary must be on your `PATH` if you want the client to start a local engine for you.

## Usage

```ts
import { Effect, Stream } from 'effect';
import { Oagent } from '@oagent/client';

const program = Effect.gen(function* () {
	const oagent = yield* Oagent;

	const session = yield* oagent.sessions.start({
		title: 'Fix the flaky test',
		prompt: 'Find out why checkout.test.ts is flaky',
		cwd: '/path/to/repo',
	});

	yield* oagent.jobs.events(session.jobId).pipe(
		Stream.runForEach((event) => Effect.log(event.update.sessionUpdate)),
	);

	const result = yield* oagent.sessions.result(session.sessionId);
	yield* Effect.log(result);
});

program.pipe(Effect.provide(Oagent.layer()), Effect.runPromise);
```

Every call fails with `OagentUnavailableError` (engine unreachable) or `OagentRequestError` (the engine rejected the request).

<details>
<summary>Engine URL and starting it on demand</summary>

`Oagent.layer({ url })` defaults to `http://localhost:$OPENCODE_MCP_PORT` (17777). When a localhost engine refuses the connection, the client runs `oagent service ensure` and retries once. Use `autoStart: { binary, idleExit }` to change the executable or idle timeout, or `autoStart: false` to turn it off.

</details>
