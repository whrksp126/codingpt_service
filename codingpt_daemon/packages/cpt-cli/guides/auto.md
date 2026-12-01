# auto — scheduled agent runs

An automation = one repository + one prompt + one schedule on **this PC**. When it is due, CodingPT starts an agent: in a fresh worktree (`--mode new`, default) or in the folder itself (`--mode existing`). The user sees every run on PC and phone, and is notified when you create one.

```
cpt auto list
cpt auto create --name "Weekday audit" --prompt "…" --cron "0 9 * * 1-5" [--tz Asia/Seoul]
                [--repo <dir>=cwd] [--agent claude|codex|gemini] [--model <id>] [--base <branch>]
                [--mode new|existing] [--reuse] [--precheck "<shell>"] [--precheck-timeout <sec>] [--grace <min>=720]
cpt auto edit <id> [same flags]      cpt auto pause|resume <id>
cpt auto run <id>                    run once now
cpt auto runs [--id <id>]            history        cpt auto log <runId>   output of one run
cpt auto stop <runId>                cpt auto remove <id> --yes
```

- Create one only when the user asked for something recurring. Write the prompt so it stands alone: the agent starts with no memory of this conversation. Say what to report and when to do nothing.
- `--precheck`: shell command run first in the repository; non-zero exit skips that run (cheap way to avoid spending tokens, e.g. `git fetch -q && ! git diff --quiet HEAD origin/main`).
- Minimum interval 15 minutes. A run is skipped if the previous one is still going. Five failures in a row turn it off.
- An agent started by an automation cannot create, edit, resume or run automations (`AUTO_LOOP`). Only the user can allow Computer Use for an automation or lift "pause all".
- Remove only when the user asked for it.
