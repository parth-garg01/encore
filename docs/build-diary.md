# Build diary

Real commands and results, newest last. Times are IST (UTC+05:30).

## 21 Dec 2026, preflight (lead)

- 17:48. Empty workspace except the PRD. Started a fresh repository (`git init -b main`). Disk: 224 GiB free. Time zone Asia/Kolkata.
- Versions: git 2.54.0, Node v26.13.0, npm 11.20.0. Docker: not installed. Redis: not installed. PostgreSQL 17 binaries: present (Homebrew).
- Remote `github.com/parth-garg01/encore`: public, empty, created 2026-12-21T11:31:42Z (inside the event window).
- Commit signing: SSH signing verified on the first commit (`Good "git" signature`).
- Omega: `@future-agi/omega-core`, `-sdk` and `-memory` are all at 1.9.0 (engines `node >=22.18.0`). A scratch probe ran a real `AgentWorkflowRunner` workflow (agent step, then tool step), saved the `workflow.checkpointed` checkpoints with tmp-file-plus-rename, was SIGKILLed during the tool step, and resumed with `runner.resume` in a fresh process. Result: the model step was not repeated, the in-flight tool step ran a second time, and the run succeeded. Omega also warned `OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT`, which confirms that Encore needs its own effect journal.
- Tirion: the user approved the install. Read the official `install.sh` (SHA-256 `1ea60f9d…700f`): user-level, no admin rights, verifies the SonarSource Developer ID signature. Installed with `--no-app --no-shell-update`, which gave Tirion 0.5.0.983 at `~/.local/bin/tirion`. `tirion auth status` showed the built-in `claude_code` profile as `ok`, signed in through Claude Code with the Pro plan.
- Tirion provider check (read-only): `TIRION_BUILD_PROVIDER_PROFILE=claude_code TIRION_BUILD_BASE_MODEL=claude-sonnet-5-5 tirion --prompt "Reply with exactly: tirion-ok" --mode ask --prompt-permission-mode fail-on-ask --format result-json --timeout 120 --no-subagents` returned `final_text: "tirion-ok"`, `exit_classification: success`, session `sess_61d5fac96388a1f3`. Passing the profile as a CLI flag failed with "Build Provider profile ... not defined in the admitted settings". The env-var form works.
- Omega model access: no API keys in the environment. Omega's own source says a Claude plan may be used only by running the user's unmodified `claude` binary (its `claude-code` backend). Copied the argument list from `@future-agi/omega` 1.9.0 (`-p --output-format json --permission-mode default --tools "" ...`). One tool-free call returned JSON in about 4 s.
- Redis: the official Redis 8.12.2 source, built project-locally by `redis-memory-server`.
- SonarQube Cloud: no `SONAR_TOKEN` and no project exists yet. Creating a SonarQube Cloud organization or project is an account-level external integration, so it was not done. See `RUN_STATUS.md` for the exact steps the user would take.
