# Antigravity ACP implementation

An Explain starts an ACP session. An Ask on generated content forks its native
parent in a PTY, then resumes the child in ACP. Retry resumes its own session.
The Bridge keeps its existing stream events and native session reference format.

- Replace directory-wide fork discovery with a fresh private CLI log per PTY.
  Accept one parent-to-child result for the requested parent, wait for PTY exit,
  and confirm the named DB is stable. Serialize PTY forks and coordinate them
  with Bridge activity on the same native session. Release the parent before
  running the child prompt.
- Start one ACP front process with isolated workers and a Bridge-owned runtime
  profile. Share native history with TUI, attach only Bridge tools per session,
  and close each worker before unlocking its native session. Keep the current
  cache proxy and collect native per-turn usage by conversation ID.
- Preserve the offline TLS transport test. Add one offline regression test for
  explicit fork-log correlation despite unrelated DBs and one for ACP dispatch
  and per-session permissions at the transport boundary. Cover ACP's separate
  fixed-effort model IDs (three new cases total).
  Extend the existing opt-in real-agy case to overlap sibling Ask and Explain.
- Verify no-model ACP capabilities with the installed binary. Run the ordinary
  build, generated docs and default test suite. The real inference check remains
  available via the existing explicit live command.
