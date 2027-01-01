# oagent

## 0.7.0

### Minor Changes

- e121bda: The background service now finds backend CLIs on your login shell's current `PATH` each time it launches one, so switching how an adapter is installed no longer needs a service restart.
  
  `oagent doctor` warns when the running engine and your shell find different backend CLIs.
  
  Failures now show the adapter's own explanation instead of "Internal error".

### Patch Changes

- dc52560: The standalone binary is now built with Bun AOT compilation and no longer reads `bunfig.toml` or `.env` from the directory it runs in.

## 0.6.0

### Minor Changes

- 114635b: `--agent` and `agent_type` now select a Claude Code agent on the `claude` backend, including agents from `.claude/agents` that aren't configured in oagent.
  
  A configured agent's `claude` target is now a Claude Code agent name, no longer a permission mode such as `plan`. Use the session `mode` for that.

### Patch Changes

- 3cf1f4d: Fail a job with an error message when its ACP adapter cannot be started, instead of the job dying silently.
- 6647823: Run background engines from the oagent home directory, so deleting the worktree that started one no longer breaks every agent spawn.
- 1221aa7: Fail a job immediately with the real error when its turn crashes, instead of leaving it running until recovery reports an engine restart.

## 0.5.0

### Minor Changes

- 77959d2: Record messages typed on claude.ai between turns of a Remote Control session as jobs with `origin: 'remote'`.
- 7f7f490: Add `claudeCode: { remoteControl: true }` (CLI: `--claude-remote-control`) to start Claude sessions with Remote Control on, and expose its URL through `oagent/client`.
- ec02a64: Side chats now work for Claude jobs, not just OpenCode.
- 858cc88: Add `oagent/client`, an Effect library for starting, streaming and waiting on oagent sessions from your own programs, with on-demand local engine start.
- 6eadf55: Add `permission: 'ask'` and `mode` session options to `oagent/client`, with `permissions.respond` and `pendingPermissions` for answering agent permission requests.
- 2df86b7: Add the Pi ACP backend through pi-acp, with catalog models, thinking effort controls, externally managed authentication, and session resume.
- 1734aab: Resume job event streams from `Last-Event-ID` (or `?after=`); `oagent/client` reconnects dropped job streams without repeating events.
- d550edf: Add user-defined ACP harnesses: save a custom ACP command in settings and use it like a built-in harness.
  Add `oagent session start --acp "<command>"` to run a session against an unsaved ACP agent.
- 027a743: Add `oagent session` commands to start, message, get results from, cancel and list sessions from the command line.
- 7fd5f0f: Add a `history` MCP tool and `oagent session history` command to read a session's past turns and expand a single turn, including a running one's progress.
- a360156: Filter the web session sidebar by last activity (1d, 3d, 7d, 30d, All), defaulting to the last 3 days.
- 7fd5f0f: Rename the session `read` MCP tool to `result`.
- ec2860a: Add `--worktree [branch-name]` and `--worktree-base-branch` to `oagent session start` to name the worktree branch and override its base.

### Patch Changes

- 46c1209: Reject browser requests from other sites and DNS-rebinding hosts to the local server.
- 0b74275: Report interrupted OpenCode turns and rejected prompts as errors instead of completed jobs.
- d4a325f: Include the Pi backend in `oagent models --backend` choices and help text.
- 7574196: Respawn the ACP harness when its process dies between turns instead of failing every later job with "ACP connection closed".
- e5b54e8: `oagent session list` now defaults to the current directory, matches subdirectories and worktree sessions by their origin directory, and takes `--all`.
- 5daea92: Fix blank web UI under `serve --idle-exit` caused by missing asset Content-Type headers.
- fd0fd8f: On-demand and `service start` daemons now share one pid file, so `oagent service stop`/`uninstall` stop whichever runs, and `service start` switches a running on-demand daemon to service mode in place.
- 5711a24: Recover running jobs whose runner is gone without an engine restart, and end open event streams and waits on them instead of hanging.
- 0ef8bcc: Add top-level `oagent models`, `oagent agents` and `oagent aliases` commands for listing valid `--model` and `--agent` values.

## 0.4.0

### Minor Changes

- b578aaf: Add `oagent mcp stdio` with `--bare`, `--alias`, and `--agents` for ephemeral config; it starts an idle-exiting engine on demand. Remove `oagent stdio`.
- ee11949: Add user-defined descriptions for configured agent types and include them in the web UI and MCP tool descriptions.
- 711a3c9: Add Claude as an ACP backend via @agentclientprotocol/claude-agent-acp adapter. Supports model selection, effort levels, and aliases. Improves generic ACP catalog fallback for model error hints across all backends.
- 56f9131: Expose configured custom agents in session headers and improve agent description display.
- 14feeb7: Resume running jobs under the same job ID across engine and service restarts, with graceful shutdown and bounded crash recovery.
- 4768edb: `steer` tool to send message mid-turns
- ff00ba4: Add durable side chats for jobs. Side chats fork the job's ACP session, persist independently, stream their events, and provide a tabbed drawer with a composer for creating, switching, and sending messages.

### Patch Changes

- d65bcab: Clearer error message and show binary path
- d4eb034: Persist harness versions and use version-aware OpenCode model discovery.
- 416c470: Disable OpenCode's interactive question tool on oagent sessions without changing global or project permissions.
- 3aa531e: Accept an optional `#effort` suffix on the `start` model, e.g. `claude:sonnet#medium`.
- 6a43905: Add per-harness environment variable settings for ACP sessions.

## 0.3.2

### Patch Changes

- 37f2cc7: Allow OpenCode aliases to configure model reasoning effort.

## 0.3.1

### Patch Changes

- c3e5199: Add separate reasoning-effort configuration for Codex aliases.
- ee3b13b: Replace `OAGENT_CONFIG_PATH` and `OAGENT_DB_PATH` with `OAGENT_HOME_DIR`, from which oagent derives its config, database, logs, and service state paths.

## 0.3.0

### Minor Changes

- 09ff46e: Keep `serve` as the foreground logging command, run it quietly in the background with `service start`, and add separate macOS login-item install and uninstall commands.

### Patch Changes

- a136ab5: Fix Codex ACP turns hanging and correctly apply combined model and reasoning selections.

## 0.2.2

### Patch Changes

- 503ae65: Lazily start backend agent subprocesses and auto-release them after 5 minutes idle.

## 0.2.1

### Patch Changes

- 9af297d: Ad-hoc sign the macOS release binaries so Apple Silicon no longer SIGKILLs the CLI on launch. Cross-compiled darwin binaries built on the Ubuntu runner had an invalid signature; they are now re-signed (rcodesign on CI, codesign locally) before packaging.

## 0.2.0

### Minor Changes

- 37733ef: Prepare the first publishable `oagent` release with an npm launcher, GitHub release binaries, and Homebrew automation.
