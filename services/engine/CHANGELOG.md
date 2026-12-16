# @oagent/engine

## 0.3.0

### Minor Changes

- 2df86b7: Add the Pi ACP backend through pi-acp, with catalog models, thinking effort controls, externally managed authentication, and session resume.
- 1734aab: Resume job event streams from `Last-Event-ID` (or `?after=`); `oagent/client` reconnects dropped job streams without repeating events.
- d550edf: Add user-defined ACP harnesses: save a custom ACP command in settings and use it like a built-in harness.
  Add `oagent session start --acp "<command>"` to run a session against an unsaved ACP agent.

### Patch Changes

- 46c1209: Reject browser requests from other sites and DNS-rebinding hosts to the local server.
- 5711a24: Recover running jobs whose runner is gone without an engine restart, and end open event streams and waits on them instead of hanging.

## 0.2.0

### Minor Changes

- 711a3c9: Add Claude as an ACP backend via @agentclientprotocol/claude-agent-acp adapter. Supports model selection, effort levels, and aliases. Improves generic ACP catalog fallback for model error hints across all backends.
- 14feeb7: Resume running jobs under the same job ID across engine and service restarts, with graceful shutdown and bounded crash recovery.
