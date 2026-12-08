# Claude Remote Control

A Claude session started through oagent runs headless on the machine hosting the engine. With Remote Control on, the same session is also reachable from claude.ai/code and the Claude mobile app, so a person can watch it, steer it or take it over without going back to that machine.

Only `oagent/client` and the CLI can opt a session in; the MCP tools and the web UI can't. The web UI does show messages typed remotely.

## Opt in

Pass `claudeCode` when starting a session with a `claude:` model:

```ts
const session = yield* oagent.sessions.start({
	title: 'Refactor the parser',
	prompt: 'Split parser.ts into one module per grammar rule',
	cwd: '/path/to/repo',
	claudeCode: { remoteControl: true },
});
```

From the shell, use `oagent session start --claude-remote-control`. Passing `claudeCode` on any other backend fails the start.

The option is stored with the session and applies to every later turn, including `sessions.send` and a turn resumed after an engine restart.

## Reading the URL

The URL appears once the Claude adapter has connected, which is usually within the first turn. Two places carry it.

The session, once a turn has announced it:

```ts
import { decodeClaudeCodeMetadata } from 'oagent/client';

const info = yield* oagent.sessions.get(session.sessionId);
const metadata = yield* decodeClaudeCodeMetadata(info.harnessMetadata);
metadata.remoteControlUrl; // 'https://claude.ai/code/session_...' or undefined
```

`remoteControlUrl` stays `undefined` until the announcement arrives, so poll `sessions.get` or use the event stream below. The URL is stable across resumes of the same session; a fresh adapter process announces the same one again.

The job event stream, as the announcement happens:

```ts
import { remoteControlUrlOf } from 'oagent/client';

yield* oagent.jobs.events(session.jobId).pipe(
	Stream.runForEach((event) => {
		const url = remoteControlUrlOf(event.update);
		return url === undefined ? Effect.void : Effect.log(url);
	}),
);
```

The announcement stays in the event stream but is removed from the job's result text.

## When Remote Control doesn't start

The adapter can fail to start Remote Control, for example when the engine's machine isn't logged in to a claude.ai subscription. The job still succeeds: the turn runs as a normal headless one, and the reason is recorded on the session:

```ts
metadata.remoteControlError; // "Remote Control requires a claude.ai subscription. Run 'claude auth login'..." or undefined
```

The same reason is on the event stream, where `remoteControlErrorOf(event.update)` reads it, and, like the announcement, it is removed from the job's result text. A later turn that announces a URL clears `remoteControlError`. A failed start keeps any `remoteControlUrl` announced earlier.

## Messages typed on claude.ai

While a turn is running, a message a person types on claude.ai arrives as a `user_message_chunk`. `isRemoteHumanMessage(event.update)` tells it apart from oagent's own prompts and steers.

Between turns, the engine keeps listening. After an oagent turn on a Remote Control session finishes or is cancelled, the engine holds the Claude adapter process and watches the session until it has been quiet for 60 minutes (a turn from oagent or from claude.ai resets the clock) or the adapter closes. While a watcher is active, an on-demand engine doesn't idle-exit.

A turn typed on claude.ai while nothing runs becomes a job with `origin: 'remote'`. Its `prompt` is the message the person typed, and the rest of the turn is recorded like any other job. Consumers find it through the job-list change events or `sessions.get`; `JobSummary.origin` and `JobInfo.origin` tell the two kinds apart. `oagent session history` prints a remote job's prompt as `[remote user]`, and the web UI shows it as a remote message.

`sessions.send` while a remote turn is running waits for that turn to end instead of steering it; `jobs.steer` on it fails. A remote turn that goes 30 minutes without any update from Claude is marked as an error, since its closing marker may never arrive. If the engine restarts during a remote turn, the job is marked as an error, and watching resumes only after the next oagent turn on that session.

## Limits

- Claude backend only.
- The engine's machine must be logged in to a claude.ai subscription. An API key or access-token-only environment, such as an SSH session without the keychain, doesn't fail the job; it records `remoteControlError` instead.
- A session that didn't opt in always starts with Remote Control off, whatever the machine's global Claude settings say.
- `/remote-control off` typed inside the session isn't tracked. The next turn that starts a fresh adapter process turns Remote Control on again.
- The Remote Control link only works while oagent holds the Claude adapter process: during a turn and for up to 60 minutes of inactivity afterwards. Past that the process closes and the link ends; sending another turn starts a new process and reconnects to the same URL.
- After an engine restart, messages typed on claude.ai aren't recorded until the next oagent turn on the session.
