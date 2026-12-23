---
"oagent": minor
---

`--agent` and `agent_type` now select a Claude Code agent on the `claude` backend, including agents from `.claude/agents` that aren't configured in oagent.

A configured agent's `claude` target is now a Claude Code agent name, no longer a permission mode such as `plan`. Use the session `mode` for that.
