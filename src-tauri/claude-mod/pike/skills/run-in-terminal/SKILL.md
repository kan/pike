---
name: run-in-terminal
description: Use instead of asking the user to run sudo, logins or other TTY commands. Runs the command in a new Pike terminal tab where the user answers the prompts, and returns its exit code. Also use when a command just failed because it had no terminal ("not a tty", "a terminal is required", "interactive authentication is required"), or opens a full-screen or menu UI (ssh, gh auth login, npm init, git rebase -i, an installer).
---

# Run a command in a Pike terminal tab

This Claude Code session runs in a terminal of the Pike app. `pike run` opens a new tab there, runs the command in it, waits until it ends, and exits with the command's exit code. The user sees the tab and answers its prompts.

Bash tool:

```bash
"$PIKE_HOOK_EXE" run -- 'sudo apt install ripgrep'
```

PowerShell tool (the pipe makes PowerShell wait for the result):

```powershell
& $env:PIKE_HOOK_EXE run -- 'gh auth login' | Out-Default; "exit code: $LASTEXITCODE"
```

If `PIKE_HOOK_EXE` is not set, this session is not in a Pike terminal, and the command cannot be used.

## Before you run it

- Commands that need no input belong in the normal shell tool. It returns their output directly.
- Say in your message which command you are about to open and what the user has to answer. They may not be looking at the tab.
- Set `run_in_background: true` on the tool call when the user has to answer something. A foreground call is cut off at the tool's time limit, while the command goes on in the tab without you.
- Do not ask the user to give you a password or a code. They type it into the tab.

## Writing the command

- Pass the whole command as one quoted argument. It is then run as a command line, so pipes, `&&` and variables work.
- The tab uses the same shell as the terminal this session was started from, which can differ from your tool's shell: write the command in that shell's syntax.
- The tab starts in your current directory, but in a new shell: environment variables, functions and activated environments from your tool's shell are not there.
- In a PowerShell tab, do not use `exit` in the command: the result is then always 130. Let the last command set the exit code.
- Line breaks and tabs are not accepted. Put a multi-line script in a file and run the file.

## Reading the result

- The exit code is the command's own. A tab that succeeded closes by itself; a tab that failed stays open for the user to read.
- Exit code 125 with a `pike run:` line on stderr means the command could not be started or its result is unknown, for example because the user closed the tab. Tell the user, and do not start it again without asking.
- By default no output is returned. Add `--output` before `--` to print the end of what the tab showed (up to 200 lines). It puts everything on that screen into this conversation, so leave it out when the screen can show a token, key or other secret.
