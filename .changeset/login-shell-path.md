---
"oagent": minor
---

The background service now finds backend CLIs on your login shell's current `PATH` each time it launches one, so switching how an adapter is installed no longer needs a service restart.

`oagent doctor` warns when the running engine and your shell find different backend CLIs.

Failures now show the adapter's own explanation instead of "Internal error".
