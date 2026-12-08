# Permission requests

By default an oagent session approves every tool call its agent asks about, so it never stops to wait for you. A program that wants a say, for example to let an agent edit files but never run shell commands, starts the session in `ask` mode and answers each request itself through `oagent/client`.

Only `oagent/client` can answer requests. The CLI, the MCP tools and the web UI always start sessions in `auto-approve`.

## Session options

`sessions.start` takes two options that apply to every turn of the session, including `sessions.send` and a turn resumed after an engine restart:

| Option | Values | Default |
| --- | --- | --- |
| `permission` | `'auto-approve'`, `'ask'` | `'auto-approve'` |
| `mode` | an ACP session mode id of the agent, such as `plan` | the agent's own default |

`mode` is passed to the agent unchanged and is applied at the start of each turn. It takes precedence over the mode of an inline `agent` definition's target. oagent doesn't validate it up front: if the agent rejects it, the first job fails with the agent's message, which lists the available modes when the agent reports them.

A fork (`forkId`) doesn't inherit either option from its source session; set them again on the fork's `sessions.start`.

`sessions.get` returns the session's `permission` and `mode`.

## Answering requests

In `ask` mode the agent pauses on each permission request until you answer. The request shows up in three places:

- `jobs.events` emits a `permission_request` event with a `requestId`, the `toolCall` the agent wants to run, and the `options` it offers (ACP `PermissionOption`s, each with an `optionId` and a `kind` such as `allow_once` or `reject_once`).
- `jobs.get` and `sessions.get` list unanswered requests in `pendingPermissions` (`requestId`, `toolCall`, `options`, `createdAt`). Both report requests only while the job is running; `sessions.get` reads the session's running job. Use them to pick up requests raised before you started listening.
- Once answered, a `permission_resolved` event follows with the `requestId`, an `outcome` of `selected`, `rejected` or `cancelled`, and the `optionId` when an option was chosen.

Answer with `permissions.respond(requestId, outcome)`:

```ts
// Pick one of the offered options
oagent.permissions.respond(requestId, { type: 'selected', optionId: 'allow' });

// Decline
oagent.permissions.respond(requestId, { type: 'rejected' });
```

`rejected` answers with the agent's `reject_once` option if it offered one, otherwise its `reject_always` option, otherwise it cancels the request. `permission_resolved` reports which: `outcome: 'rejected'` carries the reject option's `optionId`, and has none when the request was cancelled.

`permissions.respond` fails with `OagentRequestError` when:

- the request isn't pending: it never existed, was already answered, or was lost to a restart (code `NOT_FOUND`);
- `selected` names an `optionId` the request didn't offer (code `BAD_REQUEST`).

A request nobody answers holds its turn open until you cancel the session. The engine does not treat that wait as a stall, so it won't tear the turn down for being idle.

## Waiting

`jobs.wait` and `sessions.result(id, { wait: true })` keep blocking while a request is pending; a turn that is waiting for you is still running. Consume `jobs.events` alongside them, or the wait never ends.

## When a request is cancelled instead

When a turn ends for any reason (done, error, cancel, engine shutdown), each of its pending requests resolves as `cancelled` and a `permission_resolved` event is written before the stream closes. The agent receives ACP's `cancelled` outcome. The same applies when the agent side cancels a request itself, and to requests from a subagent that outlives its turn: ask-mode sessions never fall back to auto-approving.

Pending requests don't survive an engine restart. On a graceful shutdown they resolve `cancelled` as above. After a crash, the engine resolves the leftovers `cancelled` at startup, before it resumes the interrupted job. The resumed turn asks again under a new `requestId`, so answering the old id fails with "not pending". Re-read `pendingPermissions` after a reconnect rather than reusing ids.

## Example

Start a session in `ask` mode, approve what the agent asks to do once and decline everything else:

```ts
import { Effect, Stream } from 'effect';
import { Oagent } from 'oagent/client';

const program = Effect.gen(function* () {
	const oagent = yield* Oagent;

	const session = yield* oagent.sessions.start({
		title: 'Update the changelog',
		prompt: 'Add an entry for the latest release to CHANGELOG.md',
		cwd: '/path/to/repo',
		permission: 'ask',
	});

	yield* oagent.jobs.events(session.jobId).pipe(
		Stream.runForEach((event) => {
			const update = event.update;
			if (update.sessionUpdate !== 'permission_request') return Effect.void;
			const allow = update.options.find(
				(option) => option.kind === 'allow_once',
			);
			return oagent.permissions.respond(
				update.requestId,
				allow === undefined
					? { type: 'rejected' }
					: { type: 'selected', optionId: allow.optionId },
			);
		}),
	);

	return yield* oagent.sessions.result(session.sessionId);
});

program.pipe(Effect.provide(Oagent.layer()), Effect.runPromise);
```

The event stream ends when the job does, so `sessions.result` afterwards returns at once.
