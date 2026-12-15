# Claude Code text chat for Pi

This Pi 1.10.0 extension registers **Claude Code Sonnet (text chat)** as `claude-code/sonnet`. Both the provider ID and API ID are `claude-code`. It starts the installed Claude Code CLI only when Pi sends a request to this model. Loading the extension and listing models do not run Claude Code.

## Before you start

- Install and authorize Claude Code on the machine running Pi or the Pi Web server. The reference CLI is 2.1.168. It needs `--bare`, `--prompt-suggestions`, `--session-id`, bidirectional `stream-json` and the isolation flags in `cli.ts`. Incompatible versions fail without retrying with weaker isolation.
- Supply an authorized `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` in the environment of the Pi process. This example uses a temporary home in bare mode, so interactive Claude login files and Pi's `/login` credentials are unavailable. It never installs software, logs in or edits settings. Use a trusted `ANTHROPIC_BASE_URL` if you need a custom endpoint. Provider-scoped overrides for any of these three values replace the group together.
- On Windows the launcher tries `%APPDATA%\npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe`, then `%USERPROFILE%\.local\bin\claude.exe`. It assumes Git for Windows at `C:\Program Files\Git` when Git Bash is needed. On macOS and Linux it tries `~/.local/bin/claude`, `/usr/local/bin/claude`, `/opt/homebrew/bin/claude` and `/usr/bin/claude`. Use a trusted installation at one of these paths. The launcher bypasses shell shims and PATH lookup.

## Load and select the model

From the Pi Web checkout, try it for one Pi invocation with

```sh
pi -e ./examples/pi-claude-code/extension.ts --model claude-code/sonnet
```

To make the local package available to Pi and Pi Web, run

```sh
pi install ./examples/pi-claude-code
```

`pi install` records the local path in Pi's settings. Keep that directory in place. Reload extensions or start a fresh session, then choose `claude-code/sonnet` in `/model` or Pi Web's model picker. Check the selected model before sending sensitive text. Pi can restore a previous model or choose an available fallback. The extension does not change your default. In Pi Web, use a session with extensions enabled. The **Chat only** preset disables extension providers.

## What goes to Claude

Each input is a single `stream-json` user message on stdin. A fresh process gets the latest text directly when there is no prior conversation. To restore visible context, its first message instead contains a JSON string shaped like this example.

```json
{"history":[{"role":"user","text":"Draft a sort example"},{"role":"assistant","text":"Here it is."}],"currentUser":"Add tests"}
```

Adjacent turns in the same Pi session reuse the process and send only new user text. The extension checks the prior text, timestamps, response IDs, model and authorization context before reuse. A branch change, compaction, preference change, outstanding prediction, session replacement, shutdown or five minutes of idle time ends reuse. A restarted process gets a new Claude session UUID. History replay can increase token use.

This provider uses a fixed text-chat system prompt. It omits Pi's system instructions, tool definitions, tool calls, tool results and thinking blocks. Pi may already have converted summaries, custom messages or shell output into user text. Those count as conversation text. Images anywhere in the input, including historical tool results, cause an error. Start a text-only session if needed.

The CLI runs without a shell, in a temporary directory with an isolated home, a limited environment, no Claude session persistence, empty tools and settings sources, strict MCP configuration and slash commands disabled. It has no bridge to Pi tools. Pi still maintains its own transcript. The process retains the operating-system permissions of the Pi user. Trust the installed binary, the server environment and extensions that observe provider events.

## Native suggested prompts and cost

Suggestions default to off. In a Pi Web version with native Claude Code support, **Settings → Suggested prompts** controls the preference for chat turns. The CLI receives `--prompt-suggestions true` only for an explicit boolean `true`. Claude Code 2.1.168 suppresses suggestions on the first turn of each process. Starting with the second turn it may generate **one extra billable request**. Suggestions are optional and may be absent. This extension makes no separate prediction call.

The successful `result` supplies the entire Pi reply in one text delta. Pi finishes the reply immediately. A suggestion can arrive before that result or up to 30 seconds later. Sending another message during that wait starts a fresh process and retires the prior callback. Claude Code reports input, output and cache tokens for the main reply. Pi estimates its cost using the Sonnet rates in `extension.ts`. Native `prompt_suggestion` events have no usage breakdown. Check billing with your provider for actual totals, including predictions.

## Provider hooks and tests

The default export of `extension.ts` is a regular Pi extension factory. `registerClaudeCode(pi, launch)` also accepts a fake launcher for tests. `onPayload` receives `{ sessionId, firstTurn, promptSuggestions: false }`. Only `promptSuggestions` can be changed. Return the full object with the override. If the override changes the running process's preference, `onPayload` runs again with a fresh UUID and `firstTurn: true` before anything is sent. Use the final payload to correlate events.

The first structured CLI response triggers `onResponse` with a synthetic status of 200 and empty headers. The CLI exposes no HTTP response headers. `onProviderStreamEvent(raw, model)` receives successful native events including `result` and `prompt_suggestion` with their original `session_id`. Their individual `uuid` fields differ. Keep a separate callback for each request. The extension suppresses CLI diagnostics and replaces failed results with a fixed error event.

Run the offline suite from the checkout root with its development dependencies installed.

```sh
node --experimental-strip-types --test examples/pi-claude-code/extension.test.mjs
```

The suite uses in-memory Pi stores, simulated process streams and dummy credentials. It never invokes the installed CLI or a model.
