<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/logo-dark.svg">
    <img src="docs/logo-light.svg" width="120" height="120" alt="">
  </picture>
</p>

<h1 align="center">Omniscient</h1>

<p align="center">
  A local web chat UI for coding agents that speak the
  <a href="https://agentclientprotocol.com">Agent Client Protocol (ACP)</a>, starting with
  <a href="https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server">GitHub Copilot CLI</a>.
  <br>Formerly agent-web-ui.
</p>

> **Status: early version.** Used daily with GitHub Copilot CLI (tested with version 1.0.129 in
> WSL). Expect rough edges.

## How it works

```
Browser  ──WebSocket──▶  Omniscient server    ──stdio (ACP)──▶  copilot --acp --stdio
         127.0.0.1 only                         child process
```

- The server starts the agent as a child process over stdio: the agent opens no network port.
  Each conversation has its own agent process, so an agent that crashes only ends its own
  conversation. A conversation that is idle and shown in no tab for 10 minutes sleeps: its process
  stops (about 260 MB saved with Copilot CLI) and starts again, loading the same session, when you
  open it. Copilot CLI then forgets what was "always allowed".
- The server listens on `127.0.0.1` only and serves the web UI.
- Only requests addressed to `127.0.0.1`/`localhost` are served, and the WebSocket only accepts the
  server's own origin (protection against DNS rebinding and cross-site WebSocket hijacking).
- Every request from the agent to change something (writing a file, running a command…) is shown in
  the UI and waits for your decision. Omniscient answers by itself only requests that just read
  (the commands GitHub Copilot CLI marks read-only such as `ls`, others known to only read such as
  `git -C <dir> status`, `ls` in a loop, `awk`, or lines like `grep x $(find …)` whose
  variables and `$(…)` are checked too, and access to the directories given to the agent
  with `--add-dir`, where the knowledge base and the projects' `root` are added for you) and
  creating or updating Markdown sheets in the knowledge base (`system-map.md`, `glossary.md`, and
  files under `projects/` except hidden paths and agent instruction files; moves and deletions still
  ask). Copilot CLI does the reading part in its terminal, but over ACP it asks for each of them.
  Reading or editing elsewhere still asks.

It is designed to run inside WSL and be opened from a browser on Windows through WSL2's localhost forwarding,
but it works on any Linux or macOS machine.

### Features

- Chat with streamed responses and Markdown rendering (code blocks, diffs); web links open in a new
  tab
- Tool calls and the agent's reasoning shown as they happen; shell commands stream their output live
- Sub-agents working in parallel (Copilot CLI) each get their own card, with their current step,
  tool calls and answer, instead of mixing into the conversation
- What the agent does between two messages (tool calls, sub-agents, thinking) folds into one line
  that says what runs now; open it for the details. A permission request always stays in view
- Several conversations at once, in a sidebar, each in its own working directory; a background
  conversation that finishes or needs you (a permission, a question) notifies you
- The logo's waves move while an agent works (sidebar, "Working…" line) and on an empty
  conversation; the favicon is a still version of it
- Conversation templates (the + button next to "New conversation"): a name, a pre-prompt sent in
  front of the first message, a default folder and a title. `{{name}}` in the pre-prompt or title is
  asked when a conversation starts (e.g. `Bug fix — {{issue}}`); `{{notes}}` is the path of a
  file kept for that conversation, where the pre-prompt can ask the agent to keep its notes so a
  long or resumed conversation loses nothing. The pre-prompt shows folded above the first message
- Conversations survive a page reload (a turn keeps running and a permission request keeps waiting
  meanwhile); with Copilot CLI, past sessions (including those started in its terminal UI) can be
  resumed from the History
- Approve or reject each action the agent asks permission for; see what you allowed for the rest of
  the conversation ("Always allow"); stop a turn at any time, or send a message to redirect the agent
- Answer the agent's questions in a form (ACP elicitation; Copilot CLI's `ask_user`): text,
  numbers, yes/no, choices; a single choice is one click, any choice also takes your own answer
  ("Other"), Skip declines. Like permissions, a question waits for you and is never answered on your
  behalf
- Answer permissions and questions without scrolling back down: a floating bubble (top right)
  shows new requests with Allow, Reject (or a question's choices) and a link to their place in the
  chat, several requests folding into one; it leaves out those whose card is on screen; a
  panel on the right (its button counts the waiting requests) shows each with what the agent said
  before asking (a long message shows its end, and unfolds) and every detail, and replaces the
  bubbles while it is open
- Both side panels can be resized by dragging their edge (or with the arrow keys once focused;
  double click for the default width); their widths are remembered
- The message box grows with its text up to 70 % of the window; drag its top edge to make it taller
  or smaller (remembered). Resized by hand, it keeps that height until the message is sent
- Attach images and files of any type (paste, drop or pick; up to 10 files of 25 MB each): text
  files go in the message, PDFs as content, other files as a link to a copy the agent opens with
  its own tools
- Mention files with `@`, use the agent's slash commands with completion, recall previous messages
  with ↑
- `/clear` starts a fresh context in the same conversation (a new agent session; Copilot CLI has
  no `/clear` of its own over ACP): the agent forgets, the chat is cleared, the earlier session
  stays in the History
- The agent's plan, the conversation's context usage (a small bar under the message box, numbers
  on hover) and model prices (Copilot CLI) are shown
- With Copilot CLI, the account's limited quotas (premium requests…, for every tool using the
  account) show as a small ring at the bottom of the sidebar; click it for what is left, when it
  resets, and a mark on the bar where the usage should be by now to last the month (working days
  only: no weekends, nor French public holidays when the browser is on Paris time). Unlimited quotas are left out. Read again after each turn and every 10 minutes
- Choose the agent's model, mode (e.g. Agent or Plan), reasoning effort and context size when the
  agent offers them. Settings that let the agent act without asking (such as Copilot's Autopilot or
  "Allow All") are never offered, and the server refuses them
- Export a conversation as Markdown; light, dark or system theme (one button, bottom left)
- A **knowledge base** about your projects, written by the agent: `omniscient init`
  creates `~/omniscient-knowledge` (a git repository of Markdown sheets: rules for the agent, one
  short map per project, who calls whom), Omniscient starts in it and gives Copilot CLI
  access to your projects' clones. Ask in plain words ("explore the project X", "how do returns work
  in Y?"): the agent opens the maps, goes to the right code and answers from it. Most useful for questions across several projects. The base works
  with Copilot CLI alone too; `omniscient upgrade` brings its rules up to date. Its `docs/` folder is for people:
  functional documentation that agents neither read nor review unless asked, each new one a new
  version (`app-v1`, `app-v2`)

- **Maps kept up to date**: Omniscient compares each map with the project's main branch on `origin`
  (a `git fetch` and a comparison: no model, and your branch and files are left alone). It counts as
  out of date when a file or a name it cites is gone, a new folder appeared, or much of the code
  changed; a small change does not matter. The sidebar lists those maps, each with an **Update**
  button. When a message names a project, the agent gets its latest commits since the map was written; when the map is out of date, it is told to rely on the main branch, and the
  map is updated in a conversation of its own. By default, Omniscient checks the change for secrets,
  commits it on the default branch and pushes (`scripts/publish.sh` from the kit). To work through
  review branches instead, add `"Use review branches."` in the base's Team rules: automatic updates
  on a message are then turned off, and pushing and merging are yours

## Requirements

- Node.js 22.12 or later
- An ACP agent, for example GitHub Copilot CLI, installed and signed in (`copilot` must be on your `PATH`)

## Installation

There is no npm package yet: install from a clone. In WSL (or any Linux/macOS shell):

```sh
git clone https://github.com/fabien-joseph/omniscient.git
cd omniscient
npm ci
npm run build
npm link -w packages/server   # puts the `omniscient` command on your PATH
```

To update: `git pull && npm ci && npm run build`. To uninstall: `npm rm -g omniscient`.

## Usage

```sh
omniscient init                      # once: creates the knowledge base ~/omniscient-knowledge
omniscient upgrade                   # after a git pull: brings the base's kit files up to date
omniscient                           # in ~/omniscient-knowledge if it exists
omniscient --here                    # in the current directory
omniscient --cwd ~/dev/my-project    # in this directory
```

Then open <http://localhost:7420> (from Windows too, when running in WSL). The agent starts when the
page opens. Stop the server with Ctrl+C.

The agent works in the **knowledge base** `~/omniscient-knowledge` when that folder exists, whatever
folder you start Omniscient from, so the base's `AGENTS.md` is loaded in every conversation;
otherwise in the current directory. `OMNISCIENT_KNOWLEDGE` sets another folder for the base.
`omniscient init [dir]` creates the base from the kit shipped with Omniscient, with a first git
commit, and never touches a folder that already has files. To join a base your team already
shares, clone it to `~/omniscient-knowledge` instead. After updating Omniscient, `omniscient upgrade`
brings the base's rules, skills and templates up to date and commits: it keeps the project index
and Team rules of `AGENTS.md`, never touches the sheets, keeps a kit file you changed by hand, and
refuses to run while the base has uncommitted changes. The base records the kit's version: `upgrade`
never rolls it back to an older kit (update Omniscient first), and `omniscient` says at start-up when
the base's kit is behind (run `omniscient upgrade`) or ahead (update Omniscient).
With Copilot CLI, Omniscient also gives the agent access to the projects' root (`root` in the
base's `locations.local.yaml`, else `locations.yaml`) and to the base (`--add-dir`), and names the
base in `COPILOT_CUSTOM_INSTRUCTIONS_DIRS` for conversations opened elsewhere.

```
omniscient [options] [-- <agent command>...]

  -C, --cwd <dir>    Working directory of the agent (default: ~/omniscient-knowledge if it
                     exists, otherwise the current directory)
      --here         Use the current directory instead of the knowledge base
  -p, --port <port>  HTTP port, always bound to 127.0.0.1 (default: 7420)
      --debug        Log a summary of every ACP message
  -h, --help         Show this help
  -v, --version      Show the version
```

The agent command defaults to `copilot --acp --stdio`. Anything after `--` replaces it, for example
`omniscient -- copilot --acp --stdio --model gpt-5`.

Several conversations can run at once (sidebar); each one has its own working directory, chosen when
it starts (the folder above is the default). Conversations live in the server's memory; with Copilot CLI, past
sessions (including those started in its terminal UI) can be resumed from the sidebar's History.

### Run as a service (systemd)

To have the server always running, use the systemd user service in
[`contrib/systemd/omniscient.service`](contrib/systemd/omniscient.service). In WSL, systemd must
be enabled first: add the following to `/etc/wsl.conf`, then run `wsl --shutdown` from Windows.

```ini
[boot]
systemd=true
```

Then:

```sh
mkdir -p ~/.config/systemd/user
cp contrib/systemd/omniscient.service ~/.config/systemd/user/
# Edit the ExecStart and PATH lines (see the comments in the file):
#   command -v node; dirname "$(command -v copilot)"; pwd
systemctl --user daemon-reload
systemctl --user enable --now omniscient
journalctl --user -u omniscient -f   # logs
```

The service starts with your first WSL session. To keep it running when no WSL terminal is open, run
`loginctl enable-linger "$USER"` (WSL may still stop an idle distribution). The server binds to
127.0.0.1 only, as always.

### Windows shortcut

To open the UI like an app from the Start menu or the taskbar, create a Windows shortcut whose
target is (Edge, or `chrome.exe` with the same flag):

```text
"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" --app=http://localhost:7420
```

`--app` opens a window without tabs or address bar; pin it to the taskbar. With the systemd
service the server is already running. Without it, start the server from the shortcut instead,
for example with a `.cmd` file (replace `Ubuntu` with your distribution, see `wsl -l`):

```bat
@echo off
start "" wsl.exe -d Ubuntu -- bash -lc "cd ~ && omniscient"
timeout /t 3 /nobreak >nul
start "" msedge.exe --app=http://localhost:7420
```

`bash -lc` loads your shell profile, so `node` and `copilot` are found (nvm included). Closing the
WSL window stops the server.

## Development

```sh
npm install
npm run dev        # server + web UI with hot reload, using the mock agent
```

Open the URL printed by Vite. The repository includes a mock ACP agent (`packages/mock-agent`), so no
real agent account is needed for development or tests.

| Command               | Description                                                    |
| --------------------- | -------------------------------------------------------------- |
| `npm run build`       | Build all packages                                             |
| `npm start`           | Start the built server (agent: Copilot CLI)                    |
| `npm run lint`        | ESLint                                                         |
| `npm run typecheck`   | TypeScript type checking                                       |
| `npm run format`      | Format with Prettier                                           |
| `npm test`            | Unit tests (Vitest)                                            |
| `npm run e2e`         | End-to-end tests (Playwright, mock agent)                      |
| `npm run readme:logo` | Regenerate the README's animated logo (`docs/`) from the app's |

### Configuration

Environment variables (command-line options take precedence):

| Variable                | Default                  | Description                                                            |
| ----------------------- | ------------------------ | ---------------------------------------------------------------------- |
| `PORT`                  | `7420`                   | HTTP port (always bound to `127.0.0.1`)                                |
| `AGENT_COMMAND`         | `copilot --acp --stdio`  | Agent command line, split on whitespace                                |
| `AGENT_CWD`             | _(see Usage)_            | Working directory of the agent                                         |
| `OMNISCIENT_KNOWLEDGE`  | `~/omniscient-knowledge` | Knowledge base folder, the default working directory when it exists    |
| `WEB_ROOT`              | `packages/web/dist`      | Directory of the built web UI                                          |
| `EXTRA_ALLOWED_ORIGINS` | _(none)_                 | Comma-separated extra origins allowed to open the WebSocket (dev only) |
| `OMNISCIENT_DEBUG`      | _(unset)_                | Set to `1` to log a summary of every ACP message (prefix `[acp]`)      |

Attached files are kept while their conversation lasts, in
`$XDG_CACHE_HOME/omniscient/uploads` (default `~/.cache/omniscient/uploads`), outside your
projects.

Templates are saved in `$XDG_CONFIG_HOME/omniscient/templates.json` (default
`~/.config/omniscient/templates.json`), which can also be edited by hand. The notes files of
conversations started from a template are in `$XDG_DATA_HOME/omniscient/notes/<template>/`
(default `~/.local/share/omniscient/notes/`), named after the conversation's title; with Copilot
CLI, the agent asks once for permission to write there (outside the conversation's folder).

Coming from agent-web-ui (the former name): on its first start, Omniscient moves
`~/.config/agent-web-ui` and `~/.local/share/agent-web-ui` to the new folders (the old data path
stays as a link, so conversations started before still find their notes), and the page keeps the
preferences saved in the browser. `AGENT_WEB_UI_DEBUG` still works.

With `npm start`, options go after an extra `--`: `npm start -- --cwd ~/dev -- node path/to/agent.js`.

## Repository layout

```
packages/
  shared/      WebSocket protocol types shared by server and web UI
  server/      HTTP + WebSocket server, ACP client (the `omniscient` command)
  web/         React + Vite web UI
  mock-agent/  Fake ACP agent for development and tests
e2e/           Playwright end-to-end tests
```

## License

[GPL-3.0-or-later](LICENSE)

This project is not affiliated with or endorsed by GitHub.
