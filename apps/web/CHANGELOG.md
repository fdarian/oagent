# @oagent/web

## 0.4.0

### Minor Changes

- 2df86b7: Add the Pi ACP backend through pi-acp, with catalog models, thinking effort controls, externally managed authentication, and session resume.
- d550edf: Add user-defined ACP harnesses: save a custom ACP command in settings and use it like a built-in harness.
  Add `oagent session start --acp "<command>"` to run a session against an unsaved ACP agent.

## 0.3.0

### Minor Changes

- 711a3c9: Add Claude as an ACP backend via @agentclientprotocol/claude-agent-acp adapter. Supports model selection, effort levels, and aliases. Improves generic ACP catalog fallback for model error hints across all backends.

### Patch Changes

- f6ca16e: Render OpenCode execute codemode

## 0.2.0

### Minor Changes

- b53fef6: MCP start tool's blocking timeout configurable from the web Settings page
