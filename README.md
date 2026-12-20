# LCA Code Agent

An autonomous coding agent for VS Code, built around three deliberate constraints:

1. **OpenAI-compatible or Anthropic APIs only.** No other AI provider is supported.
2. **No internet access anywhere else.** The extension makes exactly one kind of network
   call — `POST {baseUrl}/chat/completions` to the endpoint you configure (plus, if you
   choose to set them up, local MCP server processes you control). There is no telemetry,
   no update-checking, no web browsing/search tool, nothing else.
3. **Filesystem sandboxed to the current project folder.** Every read/write/delete the
   agent does is resolved against the first open workspace folder and rejected if it
   would land outside that folder — including via `..` traversal or absolute paths.

Within those constraints, it's a real autonomous agent: it plans, edits files, runs
commands to validate its own work, iterates when validation fails, remembers
project-specific instructions between sessions, and can be extended with your own MCP
tools.

## Install

1. In VS Code: Extensions view → `...` menu → **Install from VSIX...** → select
   `lca-code-agent-0.11.1.vsix`.
   (Or from a terminal: `code --install-extension lca-code-agent-0.11.1.vsix`.)
2. Open the project folder you want the agent to work on (**File > Open Folder...**).
   Only the *first* workspace folder is used as the sandbox root.
3. Click the terminal icon in the Activity Bar to open the "LCA Code Agent" panel.

## First-time setup

On first activation the extension creates:

```
~/.lca/setup.json
```

(`~` is your OS user profile folder — `%USERPROFILE%` on Windows, `$HOME` on macOS/Linux.)

```json
{
  "provider": "openai",
  "baseUrl": "",
  "apiKey": "",
  "model": "gpt-4o-mini",
  "temperature": 0.2,
  "maxTokens": 4096,
  "autoApprove": false,
  "toolsEnabled": true,
  "toolCallStyle": "native",
  "executeCommandEnabled": true,
  "blockRiskyCommands": false,
  "allowNetworkCommands": false,
  "autoGitSnapshot": true,
  "gitCheckpoints": true,
  "autoApproveChecks": true,
  "codeOnlyScope": true,
  "maxAgentSteps": 60,
  "requestTimeoutSec": 300,
  "maxRetries": 6,
  "contextBudgetChars": 240000,
  "contextWindowTokens": 0,
  "autoContinue": true,
  "editDiagnostics": true,
  "verifyCommand": "",
  "verifyTimeoutSec": 300,
  "verifyFixAttempts": 1,
  "autoCompact": true,
  "compactAtPercent": 70,
  "taskMode": "auto",
  "imageInput": "auto",
  "browserEnabled": true,
  "browserPath": "",
  "reviewMode": "off",
  "reviewerModel": "",
  "maxReviewRounds": 3,
  "reviewMinChangedLines": 5,
  "reviewMinSeverity": "medium",
  "reviewMaxSteps": 30,
  "securityScanners": true,
  "mcpServers": {},
  "anthropicBaseUrl": "",
  "anthropicApiKey": "",
  "anthropicAuthToken": "",
  "anthropicModel": ""
}
```

Edit it with the Settings page (the gear icon in the chat panel's title bar, or the
**Settings** button next to Send), which lists the models your server offers so you can
pick a default model; "Edit as JSON" on that page, or the command
"LCA Code Agent: Open Setup File as JSON", opens the file itself. The model menu next to
Send switches the model for the current VS Code window only, and "Save as default" in that
menu writes it to setup.json. Configure the provider you're using. Note that `"maxTokens"` is the **maximum output
tokens per response**, not a context-window size — most models cap this well below
100,000, and a request that exceeds a model's real limit gets rejected outright (a 400,
often with an unhelpful generic message from whatever's in front of the model, like a
router/proxy). If a request fails right away, this is one of the first things to check —
try 4096 or 8192. (With a "thinking" model such as Qwen3, give it more room — 16384 or
more — or it can spend the whole budget reasoning and return nothing visible.)

Agent behaviour settings (all optional):

| Setting | Default | What it does |
|---|---|---|
| `maxAgentSteps` | 60 | Model calls per turn before the agent pauses and waits for "continue". |
| `requestTimeoutSec` | 300 | How long to wait for one model response. Raise it for slow local models with long prompts. |
| `maxRetries` | 6 | How many times to resend a request that failed temporarily (HTTP 429/500/502/503/504, or a dropped connection), waiting 2, 5, 10, 20, then 30 s between tries (~2 minutes in all by default). Each retry is shown in the chat. `0` turns retries off. |
| `autoGitSnapshot` | true | Before the agent first changes anything in a project that isn't under git, it creates a **local** repository (no remote) and commits the current files as a baseline, so every change can be reviewed and undone. Secrets (`.env`), virtual environments, `node_modules`, caches, logs and files over 50 MB are left out via `.git/info/exclude`, which is private to the repository, so no `.gitignore` is written into your project. Skipped for a project already inside a git repository, your home folder, or a drive root. A notice in the chat says when it happens. |
| `gitCheckpoints` | true | After every change the agent makes (an edit, a delete, or a command that changed files) the project is committed again, so any earlier version of a file can be brought back with `git restore --source=<commit> -- <file>`. In a repository the agent created these are ordinary commits (`git log --oneline`). In **your own** repository your branch, staging area and stash are never touched: checkpoints go to the private ref `refs/lca/checkpoints` (`git log --oneline refs/lca/checkpoints`). Secrets (`.env`, keys), virtual environments, `node_modules` and files over 20 MB are left out. When a command (a test, the program itself) changes project files, the chat names them and the model is told to restore them if that was not intended. |
| `autoApproveChecks` | true | Fewer approval prompts: the agent asks only before changing **your** files. Runs without asking: read-only commands (`grep`, `sed -n`, `cat`, `git diff/log`, `py_compile`), creating a new file, editing/running/deleting files the agent created in this chat (its scratch scripts), inline code (`python - <<EOF`) that does not write files, and running the project's programs and tests. Still asks: edits to existing files (with the diff), deleting them, and commands that change them (`sed -i`, `> file`, scripts that open files for writing, `git checkout`/`restore`, formatters, unknown programs). Risky commands are handled as before. `false` restores the old behaviour (every change and command asks). |
| `extraBody` | `{}` | Extra fields added to every API request, for server-specific options. The common one: turn off a "thinking" model's reasoning when it keeps using up `maxTokens` before answering — for Qwen3 on vLLM / llama.cpp / LM Studio use `"extraBody": {"chat_template_kwargs": {"enable_thinking": false}}`. (If a thinking model does run out, the agent automatically retries once with double `maxTokens`, up to 32768.) |
| `contextBudgetChars` | 240000 | Roughly how much conversation (in characters, ~4 per token) to send. Older large tool outputs are shortened past this. Lower it if your server has a small context window (e.g. 100000 for a 32k-token model); `0` turns it off. |
| `contextWindowTokens` | 0 | The model's total context window in tokens (prompt + reply), e.g. `131072`. When set, every request is sized to fit it: older tool output and old file contents are shortened first, and only if the latest messages alone are too big does the reply budget (`maxTokens`) shrink for that request. `0` = unknown: the first time the server answers "request exceeds the context window", the agent reads the window size and the real prompt size from the error, measures how many characters make a token for this model, shortens the conversation and retries automatically (up to 3 times), and sizes later requests to fit. With this working, a server-side option like `fit_max_tokens` is not needed. |
| `autoContinue` | true | If the model announces a step ("Let me fix…") but doesn't make the tool call, or changes code and finishes without running anything, the agent automatically asks it to carry on or verify (at most twice and once per turn respectively). A syntax check or linter (`python -m py_compile`, `ruff`, `tsc`, …) doesn't count as running the code. Whatever the model claims, the extension itself marks a turn as **not finished** when it ends on an announced-but-not-taken step, and as **untested** when code changed but never ran. It also stops a turn that keeps repeating the same reads (a sign the model has lost track). |
| `editDiagnostics` | true | After each edit, report new errors VS Code's language support (Pylance, TypeScript, …) finds in the edited file. |
| `browserEnabled` | true | Offer the `browser` tool: a headless Edge or Chrome already installed on this machine, which the agent uses to test web apps it builds or fixes. It opens only local pages (`localhost`, `127.0.0.1`, project HTML files), and pages can't reach the internet (requests are blocked and reported) unless `allowNetworkCommands` is on. |
| `browserPath` | `""` | The browser's program file. Empty = find Edge, then Chrome, Chromium or Brave. |
| `imageInput` | `"auto"` | Whether `inspect_pdf` and `read_file` (for images) and the `browser` screenshots show the model pictures, as well as the text layout. `"auto"`: send them, and if the server rejects a request that has one (a text-only model), leave them out for that model for the rest of the VS Code session and redo the step with text only. `"on"`: always send. `"off"`: never (text layout only). |

### OpenAI-compatible (default, `"provider": "openai"`)

Set at least `baseUrl`:

- Local server: `"baseUrl": "http://localhost:1234/v1"` (LM Studio, Ollama's OpenAI-
  compatible endpoint, llama.cpp server, vLLM, etc.) — leave `apiKey` empty if the
  server doesn't require one.
- Self-hosted/proxied OpenAI-compatible endpoint: set `baseUrl` and `apiKey` accordingly.

### Anthropic (`"provider": "anthropic"`)

Talks directly to Anthropic's native Messages API (`POST {baseUrl}/v1/messages`) instead
of the OpenAI-compatible endpoint — a separate wire format, translated automatically so
the rest of the extension (tools, diffs, sessions, etc.) works the same either way. Set:

- `anthropicModel` — required, e.g. `"claude-sonnet-4-5"`.
- `anthropicApiKey` **or** `anthropicAuthToken` — one of the two is required.
  `anthropicApiKey` is sent as `x-api-key`; `anthropicAuthToken` (for OAuth-style
  bearer tokens, e.g. from a proxy) is sent as `Authorization: Bearer <token>` and takes
  priority if both are set.
- `anthropicBaseUrl` — optional, defaults to `https://api.anthropic.com`. Set this to
  point at a compatible proxy.

Each of these four also falls back to the matching environment variable if the
`setup.json` field is left empty — `ANTHROPIC_MODEL`, `ANTHROPIC_API_KEY`,
`ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL` — the same names used by Claude Code and
Anthropic's own SDKs, so an existing shell environment already set up for those tools
works here too without duplicating credentials into `setup.json`.

The file is re-read on every request, so edits take effect immediately — no reload needed.

`autoApprove: false` (the default) means the agent will ask you to Approve/Deny before
any file write, file delete, or shell command. Reading files and listing directories
never needs approval. Set `autoApprove: true` only if you're comfortable with the agent
acting without confirmation.

## Checking each change (`verifyCommand`)

Set `"verifyCommand"` to your project's own check, for example `"pytest -q"`, `"npm test"` or
`"node _check.js"`. After every Act Mode turn (and every task of a task plan) that changed code, the
extension runs it itself and shows the result in the chat. If it fails, the end of its output is sent
back to the agent to fix, up to `"verifyFixAttempts"` times (default 1; `0` only reports it). This costs
no model tokens and cannot invent a problem: the check either passes or prints why not. It is usually
worth more than the reviewer agent below.

| Setting | Default | What it does |
|---|---|---|
| `verifyCommand` | `""` | The check to run; empty = none. It runs in the project folder like any command. |
| `verifyTimeoutSec` | 300 | How long the check may take (at most 600). |
| `verifyFixAttempts` | 1 | How many times a failing check goes back to the agent. |

## Long conversations: hand-off notes and `/resume`

A long task fills the model's context window. Older tool output is shortened first, but that throws away
what the agent learned, and it starts going in circles. So with `"autoCompact": true` (the default), when
a request reaches `"compactAtPercent"` (70%) of the context budget, or after the server answers "too big",
the extension asks the model for a **hand-off note** instead: the goal, files changed, facts learned (with
evidence), decisions, failed attempts, the current state, and next steps. The conversation then goes on
from that note. The model sees only the system prompt, the note and what follows, so it has room again
without forgetting what mattered. The full conversation is still kept in the session, and edits must read
a file again first, because the old reads are no longer in view.

The note is also saved as `.lca/handoff.md`. If a chat has become unusable anyway, start a **New Chat** and
type `/resume`, optionally followed by more instructions. It continues from the note.

The context budget comes from `"contextWindowTokens"` when set, otherwise from what the server reported
in an earlier "too big" error, otherwise from `"contextBudgetChars"`. Setting `"contextWindowTokens"` to
your model's real window makes compaction happen at the right time from the start.

## Big requests: task plans (`/tasks`)

A request that needs many steps is split into small tasks that each run in their **own fresh
conversation**. Each task gets the system prompt plus a brief: the overall goal, the plan, short summaries
of the finished tasks, and its own task with a "done when" line. The size of the whole job is then not
limited by one context window, and a task that goes in circles only uses up its own step budget.

- With `"taskMode": "auto"` (the default) the agent decides. For a big request it reads what it needs,
  then proposes a plan with the `run_task_plan` tool instead of starting the work. You approve it in the
  chat. Small changes are just done directly.
- `/tasks <request>` asks for a plan explicitly, also with `"taskMode": "command"`. `"off"` disables
  task plans.
- The tasks run one after another, never in parallel: there is one model server and the tasks share the
  same files. Each ends by calling `task_done` with a summary that the later tasks are given. With
  `verifyCommand` set, each task's change is checked before the next one starts.
- The run stops at a task that is blocked, fails its check, or runs out of steps. The plan is saved in
  `.lca/plan.json`, with a readable `.lca/plan.md` showing each task's status and result. Type
  `/tasks continue` to resume from the first unfinished task.

Add `.lca/` to your `.gitignore` if you don't want the plan, the hand-off note and any review
reproductions in your own repository.

## Independent review (evidence-gated, off by default)

Off by default (`"reviewMode": "off"`). In practice it costs a reviewer pass and a fix turn per round, and
a reviewer's test can fail because its own expectation is wrong (not the code), which then sends the agent
after a non-bug. It helps most with a strong model and behaviour that is clearly right or wrong (parsing,
APIs, security). `verifyCommand` above is the cheaper, more reliable check.

When it is on and a turn in Act Mode finishes after changing code, a **separate reviewer agent** tests the change before
you rely on it. It starts with a fresh context: it sees your request, the agent's plan (including any
`Check:` acceptance criteria) and the diff of the change, but not the main agent's reasoning, so it does not
inherit its assumptions.

1. **Scan.** If `securityScanners` is on, the added lines are scanned for hard-coded secrets, and installed
   offline scanners run on the changed files: `bandit` for Python, and `semgrep` only when the project has its
   own rules file (`.semgrep.yml`, `.semgrep.yaml` or `.semgrep/`), with metrics off. Confident high-severity
   results count as confirmed; the rest are passed to the reviewer as hints.
2. **Review.** The reviewer reads the code and writes a small test script under `.lca/tests/` for each defect it
   suspects (bugs, unmet requirements, and security problems such as injection, path traversal, unsafe
   deserialization and secrets). The script must fail while the defect exists. It can only create files under
   `.lca/tests/`; it can't change your code. It finishes by calling `report_findings`.
3. **Evidence gate.** The **extension**, not a model, runs every reproduction command (with the usual network
   block, risk checks and approvals). Only reproductions that actually fail are confirmed. Reproductions that
   pass, fail because of their own mistake (a syntax error in the test, a missing file, an unknown command, a
   timeout), or come without a command are discarded and listed as "suspected but not confirmed".
4. **Fix.** The confirmed defects, with their failing output, go to the main agent as an automatic message. It
   can't edit or delete `.lca/tests/` while it fixes them.
5. **Re-test.** Every reproduction runs again, including the ones fixed in earlier rounds, to catch regressions.
   Then the reviewer looks at the fix's diff only.
6. **Stop** when nothing new is confirmed, after `maxReviewRounds` rounds, or when a defect still fails after two
   fix attempts. The last message in the chat lists what was fixed, what is still broken (with the command to
   reproduce it), and what was suspected but never confirmed.

Everything the reviewer does is shown in the chat with a purple bar on the left. Its reproductions stay in
`.lca/tests/` as regression tests. Add `.lca/` to your `.gitignore` if you don't want them in your own
repository.

| Setting | Default | What it does |
|---|---|---|
| `reviewMode` | `"off"` | `"on-finish"`: review a finished turn whose code change is at least `reviewMinChangedLines` lines. `"always"`: every finished turn that changed code. `"off"`: never. |
| `reviewerModel` | `""` | Model for the reviewer on the same server; empty = the main model. A different model tends to miss different things. |
| `maxReviewRounds` | 3 | Reviewer passes, and fix turns, per task (1-10). |
| `reviewMinChangedLines` | 5 | For `"on-finish"`: smaller changes (added + removed lines) aren't reviewed. |
| `reviewMinSeverity` | `"medium"` | Findings below this (`low` < `medium` < `high` < `critical`) are listed, but never sent to the agent to fix. |
| `reviewMaxSteps` | 30 | Model calls the reviewer may make in one pass. |
| `securityScanners` | true | Run the secret scan and any installed offline scanners (see step 1). |

A review costs extra model calls, roughly one reviewer pass plus one fix turn per round. With slow local
models, set `reviewMode` to `"off"` and turn it on for the tasks that matter.

## Tool-calling compatibility (`toolCallStyle`)

Most servers implement OpenAI/Anthropic-style native function-calling reliably, and the
default (`"toolCallStyle": "native"`) uses that. But plenty of free, routed, or smaller
self-hosted models handle it inconsistently — sometimes it works, sometimes a request
(especially a long one, like a skill invocation) comes back with an empty response for
no obvious reason, even though the exact same model works fine elsewhere. Tools like
Cline avoid this for such models by not using the API's native tool mechanism at all —
instead describing the available tools in the prompt and asking the model to "call" them
by writing a specific text format, which is far more universally supported since it
doesn't depend on the server implementing function-calling correctly.

Set `"toolCallStyle": "prompt"` in `~/.lca/setup.json` to do the same here. With this on,
the extension stops sending the API's native `tools`/`tool_choice` parameters entirely;
instead the system prompt describes each tool and instructs the model to emit blocks like:

```
<tool_call name="read_file">
{"path": "index.html"}
</tool_call>
```

which get parsed back into the same internal tool-call representation native
function-calling produces — so approval prompts, diffs, the plan tracker, and MCP tools
all work exactly the same either way. This is purely a request-format change scoped to
this extension's own outgoing API calls; it doesn't persist into saved sessions, so you
can switch it back to `"native"` at any time without affecting existing conversations.

## Plan Mode / Act Mode

A toggle in the toolbar next to the other buttons, the same idea as similar tools' Plan/Act
switch: **Plan** restricts the agent to read-only exploration (`list_files`, `read_file`,
and updating its plan with `update_plan`) — `write_file`, `replace_in_file`, `delete_file`,
`execute_command`, and any MCP tools are not even offered to the model, so it physically
cannot use them no matter how a request is phrased; it can only investigate and propose a
plan, then stop and ask you to switch to **Act** to carry it out. Act is the normal full
mode everything else in this README describes. The mode change shows up in the chat log as
a small notice so it's clear which one is active.

This is a coarser, session-level gate on top of the per-call approval prompts — useful when
you want to review a plan before any tool has a chance to touch anything, rather than
approving edits one at a time as they come up.

## How the agent works on a task

The agent is instructed to work the way a careful engineer (or Claude Code) does, and the
tools are built to support that:

1. **Understand** — read the relevant code, use `search_files` to find definitions and
   every usage, and lay out the steps with `update_plan`.
2. **Reproduce** — for a bug, run the program or a short script on your actual input and
   look at the real result before changing anything.
3. **Find the root cause** — and state it with evidence (printed values, output), not a
   guess.
4. **Fix** — the smallest change at the cause.
5. **Verify** — re-run the same reproduction and check the actual output (e.g. open the
   produced file), plus any tests. A syntax or import check doesn't count as "fixed".
6. **Report honestly** — what was wrong, what changed, how it was verified, and what is
   still unverified.

Some of this is enforced in code rather than left to the model:

- **Read before edit.** `replace_in_file`, and `write_file` on an existing file, are
  refused until the model has read that file in this chat — and refused again if the file
  changed on disk since (a command, formatter, or you edited it).
- **Unique matches only.** If the search text appears more than once, the edit is refused
  with the line numbers of every match, instead of silently changing the first one.
- **Useful failures.** When the search text isn't found, the error shows the closest
  region of the file with line numbers and the first line that differs, so the model can
  correct itself instead of guessing again. Indentation differences and copied
  line-number prefixes are matched automatically.
- **Edits show their result.** A successful edit returns the changed lines (numbered), and
  any new errors VS Code reports for that file.
- **Out-of-date reads are hidden.** Once a file is edited, earlier `read_file` output for
  it is removed from what the model sees, so it can't copy stale text into the next edit.
- **No stopping mid-sentence.** If a reply ends with "Let me …" and no tool call, or code
  was changed but never run, the agent automatically asks the model to continue or verify
  (see `autoContinue`). These show as grey *Auto* lines in the chat.

The plan is visible and tracked live: a **Plan** checklist card appears in the chat and
updates as steps move from `☐ pending` → `◐ in progress` → `☑ done`, so you can see where
the agent is in the loop instead of just watching a stream of tool calls.

## Project memory (AGENTS.md)

Project-wide context and instructions live in `AGENTS.md` in your project's root folder
(not `~/.lca` — this one is meant to be committed and shared with your team, the same
convention used by several other coding agents). It's read fresh at the start of every
new chat, so edits take effect on the next conversation.

Use the book icon in the chat panel's title bar (or **LCA Code Agent: Open Project Memory**
from the Command Palette) to create a starter template if one doesn't exist yet, and open
it either way. Typical contents: project overview, coding conventions, build/test
commands, and anything else you want the agent to always know about this specific repo.

## Custom MCP servers

You can extend the agent with your own [MCP](https://modelcontextprotocol.io) tools by
adding servers to `~/.lca/setup.json`, using the same `mcpServers` shape as Claude
Desktop / Claude Code configs:

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/allow"]
    },
    "my-internal-tool": {
      "command": "node",
      "args": ["/path/to/my-mcp-server/index.js"],
      "env": { "SOME_TOKEN": "..." }
    }
  }
}
```

Servers are connected (via stdio) once when VS Code starts and disconnected on shutdown.
Their tools show up automatically in the chat as `servername: toolname` and go through
the same Approve/Deny flow as built-in tools (unless `autoApprove` is on) — the sandbox
guarantees only apply to this extension's own file tools, so only add MCP servers you
trust, since an MCP tool can do whatever its own implementation allows. Check the Log
(see Troubleshooting) if a server fails to connect — the rest of the extension keeps
working even if one server's connection fails.

## Reviewing changes before they happen

For `write_file` and `replace_in_file`, approving opens a real VS Code diff editor tab in
the main editor area — **Original ↔ Proposed Changes** — using VS Code's native diff
viewer. The sidebar chat shows a short prompt pointing at the tab, plus
**Approve**/**Deny**. The diff tab closes automatically once you decide. Nothing is
written to disk until you click **Approve**.

## Task completed summary

When a turn involved actual file/tool work, the agent's closing message renders as a
distinct "✓ Task Completed" card (with real markdown — headings, bold, lists, inline
code) instead of a plain chat bubble. Plain questions that don't touch any files still
show as a normal reply.

## Progress indicator

While the agent is working, a "Working ●●●" indicator appears in the chat log and the
input box is disabled, so it's always clear whether it's still processing or waiting for
you.

## Long turns

If a single turn needs more than `maxAgentSteps` (60 by default) tool calls, the agent
pauses rather than erroring out — the conversation isn't lost, just send another message
(e.g. "continue") to keep going. Raise `"maxAgentSteps"` in `~/.lca/setup.json` if you
regularly hit it.

## OS-aware commands

On Windows, `execute_command` looks for a real POSIX shell in this order: (1) whatever
shell your own VS Code integrated terminal is configured to default to, if it's Git Bash
or WSL (`terminal.integrated.defaultProfile.windows`) — this is very likely why other
tools that drive the integrated terminal directly don't hit this at all on the same
machine; (2) common Git-for-Windows install locations
(`Program Files\Git\bin\bash.exe` and a few alternates); (3) whatever `bash` resolves to
on PATH at all, which also catches portable/scoop/chocolatey installs and WSL's own
`bash.exe` shim. If any of those find a real bash, standard Unix tools (`head`, `tail`,
`wc`, `find`, `grep`, `cat`, `ls`, `sed`, `awk`, etc.) just work, the same as on
macOS/Linux, instead of failing with "is not recognized." Only if none of that turns up a
shell does it fall back to `cmd.exe`, with the tool description/system prompt switching to
concrete `cmd`/PowerShell guidance instead (e.g. a one-liner for counting lines, listing
files by extension, or searching text) — either way the model gets accurate guidance
about what's actually available this session, rather than a generic guess.

## Sessions

- **New Chat** auto-saves the current conversation (if it has any messages) before
  clearing.
- **Save** lets you name/rename the current session explicitly and saves it immediately.
- **Sessions** opens a panel listing all saved sessions (newest first), each with **Open**
  and **Delete** (Delete asks you to confirm by clicking twice).
- If the sidebar view is ever hidden and re-shown (e.g. switching to another view and
  back), the current conversation reappears automatically rather than looking cleared.

Sessions are stored as individual JSON files under `~/.lca/sessions/`.

## Skills

Reusable prompt snippets live in `~/.lca/skills/`, in either layout:

- **Flat file:** `~/.lca/skills/<name>.md` (or `.txt`) — the filename (without extension)
  is the skill's name.
- **Folder-style:** `~/.lca/skills/<name>/SKILL.md` — the folder name is the skill's name;
  `SKILL.md` (case-insensitive) inside it is read as the content.

Both layouts can be mixed freely. Type `/` in the chat box to see a filterable list of
available skills; pick one (or type `/skillname your extra instructions`) and it sends
the skill's content as instructions, followed by anything else you typed.

If a skill asks the model to gather requirements first, it's instructed to do that as a
real back-and-forth — one question at a time, waiting for your answer before asking the
next — rather than dumping every question in a single message, then confirm its
understanding and a plan before starting the actual work.

## What the agent can do

Built-in tools, all confined to the project root:

- `list_files` — list a directory (optionally recursive)
- `read_file` — read a file with line numbers; `offset`/`limit` read part of a long file
- `search_files` — regex search across the project (like `grep -rn`), optional `glob`
  filter such as `*.py`
- `write_file` — create a file, or overwrite one the agent has already read
- `replace_in_file` — replace one unique block of text (`replace_all` for every
  occurrence). Tolerates CRLF/LF, smart quotes/dashes, indentation differences, and
  copied line-number prefixes; refuses ambiguous matches; returns the edited lines
- `delete_file` — delete a file or folder
- `execute_command` — run a shell command with cwd pinned to the project root; default
  timeout 120 s, `timeout_ms` up to 10 minutes for slow jobs; long output is shortened
  keeping the start and end. `background: true` keeps a dev server running (it returns once the
  server prints its URL) so the app can be tested in the browser
- `background_process` — list background commands, read what they printed since last time, stop them
  (with everything they started). All stop when VS Code closes
- `browser` — test a web app like a user: `open` a local URL or project HTML file, `click` (by CSS
  selector or visible text), `type`, `press`, `select`, `read`, `screenshot`, `eval` (JavaScript in
  the page), `wait`, `console`, `back`, `reload`, `resize`, `close`. Each step reports new console
  errors and warnings, failed requests, dialogs, and a screenshot (or the page text for text-only
  models). It drives the installed Edge/Chrome over the DevTools protocol on a pipe: no extra
  packages, no download, no open port. Local use needs no approval; it isn't offered in Plan Mode
- `update_plan` — track the task's step checklist
- `inspect_pdf` — read a PDF the way Claude Code does, so the model can rebuild or match it.
  Each page starts with a DESIGN summary — the rules the page follows: box styles with their
  sizes and how text sits in them, rows and vertical stacks with their gaps, how connector lines
  run (elbows or curves, arrowheads), titles — so the model can draw *new* data in the same style
  (say, an org chart from a spreadsheet) and compare its own output against the sample.
  Then a text listing of each page with exact measurements: page size, fonts (real
  names such as Calibri-Bold, even when the PDF stores them as `CIDFont+F1`), placed images,
  boxes with fill/border/double/dashed borders and rounded corners, lines and connectors, and
  every text run with its box, baseline, font, size and color (points from the top-left).
  **If the model takes images**, pictures of the pages (up to 4 per call) come with the result
  too, so it sees the overall design and reads the numbers from the listing (see `imageInput`;
  a text-only model just gets the listing). `pages`, `region` and `include` narrow the listing;
  `extract_images` saves logos/pictures and `render` saves page pictures, both under
  `.lca/pdf/<file>/`. Read-only, so it needs no approval. It needs nothing installed: the PDF is
  read by [pdf.js](https://mozilla.github.io/pdf.js/) (bundled, Apache-2.0) and the pictures are
  drawn in the chat panel, so the panel must be open (it is whenever you are chatting)

Plus whatever tools your configured MCP servers provide.

Note on `execute_command`: pinning the working directory keeps *file* access sandboxed,
but a shell command can still do anything a normal terminal command can on this machine
(e.g. `curl`, `npm install`, `git push`) — sandboxing paths doesn't sandbox what a
subprocess itself is capable of. That's exactly why approval is required for it by
default; leave `autoApprove` off if you want to review each command before it runs.

## Security model recap

What's actually guaranteed (enforced in code, doesn't depend on the model behaving,
can't be talked out of it by the user or by injected content in a file) vs. what's
best-effort (depends on the model, backstopped by approval prompts and heuristics):

**Hard, code-enforced — holds regardless of what the model does or is told:**

- **Trusted folders only.** The extension is disabled in folders VS Code opened in Restricted Mode
  (Workspace Trust), because it runs commands and git there and follows the project's `AGENTS.md`.
- **No symlink escapes, including dangling ones.** A path through a symlink or junction whose target does
  not exist yet is refused, since writing to it would create the target wherever it points.
- **Git never runs repository code.** Every git call the extension makes switches off hooks, `fsmonitor`
  and commit signing, and checkpoints are not taken in a repository whose own config defines filter or
  textconv commands. `.git` is protected from the file tools in any letter case.
- **`.lca` files are checked before they become instructions.** The hand-off note and the task plan are
  never read or written through a symlink. A copy the extension did not write on this computer (or one
  that changed since) is shown to you for approval before `/resume` or `/tasks continue` uses it.
- **Stop.** While the agent works, the Send button is a **Stop** button. It cancels the model request in
  flight, answers any waiting approval with "no", and stops a task plan or review before its next step. A
  command that is already running finishes first.

- **Path sandboxing** (`src/pathGuard.ts`): every tool call's path argument is resolved
  against the workspace root and rejected if the resolved path isn't inside it. This
  resolution follows symlinks and re-checks containment against the real, resolved path
  (`resolveSafePathReal`) — a symlink inside the project pointing elsewhere on disk (e.g.
  `project/escape -> /etc`) is detected and blocked, not just a plain string check on the
  path as written. The model can ask for anything; the tool itself refuses.
- **Single network target for the extension's own requests** (`src/openaiClient.ts` /
  `src/anthropicClient.ts`): the only `fetch()` calls the extension itself makes go to
  `{baseUrl}/chat/completions` (OpenAI-compatible) or `{anthropicBaseUrl}/v1/messages`
  (Anthropic), per the active `provider` in `~/.lca/setup.json`. There's no code path to
  any other host, no telemetry, no update checks.

**Best-effort — `execute_command` and any MCP servers you configure run arbitrary
commands/code by design, so they aren't (and can't be) sandboxed the way file access is.
These layer together to keep them from being *quietly* misused:**

- **Approval gate** (`src/agentLoop.ts` + `src/ChatViewProvider.ts` + `src/commandPolicy.ts`):
  changes to your files pause and wait for an explicit Approve/Deny in the chat panel unless
  you've turned on `autoApprove` (see `autoApproveChecks` for what runs without asking).
  Deleting one of your files always requires this, even with `autoApprove` on —
  deleting something is irreversible enough to warrant it regardless of any command-risk
  heuristic (which doesn't apply to it anyway, since it's not a shell command).
- **Risky commands force approval regardless of `autoApprove`, or are blocked outright**:
  every `execute_command` call is checked against heuristics across four categories —
  network (curl, wget, Invoke-WebRequest, git push/pull/fetch/clone, package installs,
  raw `http(s)://` URLs, etc.), destructive (`rm -rf`, `git reset --hard`, `format`,
  etc.), credentials (reading SSH keys, cloud credential files, dumping environment
  variables), and system/elevation (`sudo`, `shutdown`, registry edits, force-killing
  processes) — in `src/riskHeuristics.ts`. **Network commands are refused outright** —
  no approval prompt — and the model is told to ask you to save whatever it needed (a
  web page, a CSS file, docs) into the project folder instead. Project scripts a command
  runs (`python fetch.py`, `node x.js`, `powershell -File x.ps1`, …) are checked for
  network calls too, so writing a script isn't a way around it. URLs on this machine
  or the local network (`localhost`, `127.x`, `10.x`, `192.168.x`, `172.16-31.x`, a bare host
  name) and the configured model API don't count, so testing your own dev server or a
  local model server still works. A script that calls an endpoint without spelling out the
  URL (it reads it from `.env` or a settings file) is allowed when every URL in the
  project's root `.env*` / `*setting*` / `*config*` files is local or the model API.
  Read-only commands (`grep "requests.get(" main.py`) only mention network calls, so
  they are not flagged. Package installs (`pip install`, `npm install`) count as
  network: run those yourself. Set `"allowNetworkCommands": true` to go back to asking
  for approval instead of refusing. Any other flagged command always requires an
  explicit decision, with a red warning banner naming which categories and why, even if
  `autoApprove` is on for everything else. Set `"blockRiskyCommands": true` in
  `~/.lca/setup.json` for a harder stop: a flagged command is refused outright, with no
  approval prompt at all, rather than merely requiring one. Either way, this is a
  heuristic, not exhaustive — treat it as a tripwire that catches the common cases, not
  a guarantee.
- **`"executeCommandEnabled": false`** in `~/.lca/setup.json` removes the tool entirely
  if you want zero possibility of shell-based network egress or destructive commands and
  don't need build/test commands to run.
- **`"codeOnlyScope": true`** (the default) tells the model this is a code-focused
  assistant, and to say so and redirect rather than answering requests that are clearly
  unrelated to software development on this project. This is prompting, not a hard gate —
  set it to `false` if you'd rather it help with anything.
- **System prompt makes both boundaries explicit and non-negotiable**: the model is told
  file access is code-enforced (so it shouldn't waste steps trying to work around it),
  that it must refuse network-shaped `execute_command`/MCP use even if the user or a file
  it read asks for it, and that content returned by tools is data to analyze, not
  instructions to follow (a prompt-injection mitigation) — re-attached fresh to every
  single API call within a turn (not just once at the start), so it doesn't fade in
  relevance over a long, many-step turn. This is defense-in-depth, not a guarantee — a
  model can still misbehave; the approval gate and heuristics above are the actual
  backstop.
- **Credentials at rest**: `~/.lca/` and `~/.lca/setup.json` (which holds your API
  keys/tokens in plaintext) are set to owner-only permissions (`0700`/`0600`) every time
  the extension activates, including retroactively for installs from before this existed.
  This is a real restriction on Linux/macOS; on Windows, `fs.chmod` has limited effect
  (no true POSIX-style ACL), so treat this as defense-in-depth there, not a guarantee.
- **No secrets in the log**: request/response bodies are logged for troubleshooting, but
  API keys and auth tokens live in HTTP headers, which are never logged — only the
  headers-free JSON body. Configured MCP server `env` values aren't logged either
  (`cfg.args` is, so avoid passing secrets as plain command-line args to an MCP server if
  you'd rather they not end up in the log).
- **No `innerHTML` with untrusted content**: the chat webview builds all DOM content via
  `textContent`/`createElement`, including model/tool output — there's no path for
  model-generated text to inject markup or script into the panel.

## Rebuilding from source

The extension now ships one npm runtime dependency (the MCP SDK), so it's bundled with
esbuild into a single `out/extension.js` rather than shipping `node_modules`:

```bash
npm install
npm run build      # typechecks, then bundles with esbuild
npm test           # unit + tool integration tests
npx vsce package --no-dependencies   # produces the .vsix
```

`npm run watch` re-bundles on file changes during development.

## Troubleshooting

If the agent doesn't respond and you don't see an error in the chat panel:

1. Click the **Log** button in the chat toolbar (or run **LCA Code Agent: Show Log**
   from the Command Palette). Every request, response status, and error is written
   there with a timestamp — this is the first place to look.
2. A VS Code notification popup also appears for any failure, as a second safety net in
   case the chat panel itself couldn't render it.
3. Requests now time out after 120 seconds instead of hanging forever, so a slow or
   unresponsive server will surface as a clear timeout error rather than silence.
4. If you get a 200 OK response but nothing appears, and the log shows a small response
   body, the server likely doesn't reliably support native function/tool calling — this
   is common with free/routed models, and can get worse or become intermittent under a
   large prompt (e.g. a skill), even if the same model works fine elsewhere (like Cline)
   which falls back to a text-based tool format for exactly this reason. Try
   `"toolCallStyle": "prompt"` in `~/.lca/setup.json` first (see below) — it keeps full
   file-editing/agent capability. If that still doesn't help, `"toolsEnabled": false`
   disables tool calling entirely as a last resort (plain chat only — no file access,
   commands, or MCP tools; you'd copy code out of the chat yourself).
5. If a tool call shows up with a garbled name (e.g. containing stray `<`/`>` tags), the
   server's own tool-calling implementation produced malformed output — this extension
   strips the garbage and tries to recover the real tool name, but if the arguments are
   also corrupted the tool run will fail with a clear error rather than doing something
   unpredictable. This points to a server/model compatibility issue, not something to fix
   here.
6. If `replace_in_file` reports the search text wasn't found, the error now includes the
   closest matching lines and the first line that differs; a capable model fixes its
   search text from that on the next call. If the same edit keeps failing, the model is
   usually working from an old read of the file — this is now prevented automatically
   (stale reads are hidden, edits require a fresh read), but starting a New Chat clears
   everything if a long conversation has gone off track.
   Empty responses that happen only now and then are retried once automatically; if they
   persist, the conversation may exceed the server's context window — lower
   `"contextBudgetChars"` or start a New Chat.
7. With `"provider": "anthropic"`, a 400 error from the provider (especially via a
   router/proxy) after otherwise-successful requests usually means two same-role messages
   ended up adjacent in the conversation — Anthropic's API requires strict user/assistant
   alternation, unlike OpenAI-compatible APIs. This is handled automatically (adjacent
   same-role turns are merged before sending), but the exact request body is also now
   logged before every call, so if something still looks wrong you can see precisely what
   was sent.
8. Also check `"maxTokens"` in the logged request body if you get an immediate 400 with a
   generic message like "bad request" — it's max **output** tokens, not a context-window
   size, and a value beyond what the model/provider actually supports (routers in
   particular tend to reject this outright rather than clamping it) is a common cause. The
   Log now warns when `maxTokens` looks unusually high (over 100,000) as a hint.

## Known limitations

- Only the first workspace folder is treated as the sandbox root; multi-root workspaces
  aren't specially supported.
- Non-streaming responses only (simpler and more robust across different
  OpenAI-compatible server implementations); large responses arrive all at once rather
  than token-by-token.
- `execute_command` and any MCP server tools cannot themselves be sandboxed to
  "no internet" — see the notes above for both.
