# IVOL Code Agent 5

IVOL Code Agent 5 is an AI coding agent for VS Code and JetBrains IDEs, built on the open-source upstream **v5.16.2** codebase (Kilo Code legacy, which is derived from Roo Code and Cline). The latest VS Code release is **5.17.168**; all nine PhpStorm, IntelliJ IDEA, PyCharm and WebStorm packages are at **5.17.165**.

This is an independent, unofficial fork. It is not affiliated with or endorsed by the original upstream authors.

**Current version: 5.17.168 (VS Code); JetBrains packages: 5.17.165.** The full per-version history is in [CHANGELOG.md](CHANGELOG.md). This README summarizes everything that differs from upstream 5.16.2.

## Install

**[Download VS Code 5.17.168](https://github.com/oiv-an/ivol-code-agent-5/releases/tag/v5.17.168)** — VSIX and SHA-256 checksums. **[JetBrains packages 5.17.165](https://github.com/oiv-an/ivol-code-agent-5/releases/tag/v5.17.165)** — nine ZIPs and checksums. [Choose your exact IDE package](DOWNLOADS.md).

| Editor        | Packages                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| VS Code       | [Marketplace](https://marketplace.visualstudio.com/items?itemName=ivol.ivol-code-agent-5), [Open VSX](https://open-vsx.org/extension/ivol/ivol-code-agent-5), or [VSIX](https://github.com/oiv-an/ivol-code-agent-5/releases/download/v5.17.168/ivol-code-agent-5-5.17.168.vsix)                                                                                                                     |
| PhpStorm      | [2026.2](https://github.com/oiv-an/ivol-code-agent-5/releases/download/v5.17.165/ivol-code-agent-5-5.17.165-phpstorm.zip)                                                                                                                                                                                                                                                                            |
| IntelliJ IDEA | [2026.2](https://github.com/oiv-an/ivol-code-agent-5/releases/download/v5.17.165/ivol-code-agent-5-5.17.165-intellij-idea.zip), [2025.3](https://github.com/oiv-an/ivol-code-agent-5/releases/download/v5.17.165/ivol-code-agent-5-5.17.165-intellij-idea-2025.3.zip)                                                                                                                                |
| PyCharm       | [2025.1](https://github.com/oiv-an/ivol-code-agent-5/releases/download/v5.17.165/ivol-code-agent-5-5.17.165-pycharm-2025.1.zip), [2026.1](https://github.com/oiv-an/ivol-code-agent-5/releases/download/v5.17.165/ivol-code-agent-5-5.17.165-pycharm-2026.1.zip), [2026.2](https://github.com/oiv-an/ivol-code-agent-5/releases/download/v5.17.165/ivol-code-agent-5-5.17.165-pycharm-2026.2.zip)    |
| WebStorm      | [2024.3](https://github.com/oiv-an/ivol-code-agent-5/releases/download/v5.17.165/ivol-code-agent-5-5.17.165-webstorm-2024.3.zip), [2026.1](https://github.com/oiv-an/ivol-code-agent-5/releases/download/v5.17.165/ivol-code-agent-5-5.17.165-webstorm-2026.1.zip), [2026.2](https://github.com/oiv-an/ivol-code-agent-5/releases/download/v5.17.165/ivol-code-agent-5-5.17.165-webstorm-2026.2.zip) |

The extension ID is `ivol.ivol-code-agent-5`, so an official upstream update cannot replace it. Updating over an existing install keeps task history, provider profiles and secure credentials.

JetBrains ZIPs are installed through **Settings → Plugins → ⚙ → Install Plugin from Disk** without unpacking. They require Node.js 20.6.0 or newer, the bundled JCEF runtime and the Terminal plugin. Pick the archive that matches your IDE platform; do not widen an archive's compatibility range manually. [Installation and compatibility details](DOWNLOADS.md).

All nine JetBrains 5.17.165 packages were built from the same source as the VSIX and passed archive integrity, plugin version, compatibility-range, Java bytecode and bundled-extension checks. Kotlin tests and Plugin Verifier were last run for 5.17.136; these checks do not replace interactive installation testing on each IDE/OS.

Ordinary releases publish VS Code to both stores and GitHub Releases with updated download documentation. Full releases additionally refresh every existing JetBrains target; named-target builds remain available on request.

## What is different from upstream 5.16.2

### Identity, privacy and providers

- Independent product name, icon and extension ID. Upstream updates, the upstream Marketplace listing and upstream cloud services can no longer replace or reach this build.
- Automatic Kilo/Roo account, task sharing, telemetry, cloud Marketplace and upgrade traffic are disabled. Legacy Kilo Gateway choices are removed from settings.
- The provider list is reduced to the ones that are maintained: **OpenAI-compatible endpoints, OpenAI Codex (ChatGPT Plus/Pro account), Claude Code account, Ollama and LM Studio**.
- Each provider profile has an optional, off-by-default **Ignore TLS certificate errors** checkbox for trusted servers with self-signed certificates. It applies only to that profile's API origin, never globally or to OAuth login.
- The **Check connection** button sends a short test request and produces a copyable diagnostic report without credentials or conversation content.
- JetBrains authentication parameters and webview message contents are no longer written to IDE logs.

### Models and reasoning

- **Agent Manager:** launch sub-agents with the active provider's model catalog and a reasoning level. Change the model inside an existing session without restarting it, then use **Continue** after an API failure or repeated tool-use errors. A single manager panel lists saved project sessions across restarts and resumes their local history. Closing the panel stops execution without deleting the saved list; stopped requests no longer show an active spinner.

- The quick model selector shows every model the OpenAI-compatible provider exposes. The catalog is cached, so it appears immediately and survives restarts and temporary provider failures. Nested model ids (for example `#router/free/model`) are shown in full, so different models never look identical (VS Code 5.17.149).
- The reasoning level is chosen right next to the model selector. Added level: **max**, the strongest choice, with automatic fallback to the strongest level the model supports (for example xhigh). The former Ultra level was removed; a saved Ultra is used as max (VS Code 5.17.165).
- **MAX / MED / MIN presets**: three buttons next to the model selector store a model and reasoning pair for each provider profile. The active preset is highlighted in green. New conversations and new windows always start on **MAX** when it is configured; reopened tasks keep their own choice.
- Each conversation keeps its own model, reasoning level and preset. Switching in one window or project no longer changes other windows. The mode and provider profile buttons in the chat bottom bar are remembered separately for each project. Changing the mode keeps the project's current profile, model and preset. New tasks use configured MAX, or provider defaults when MAX is not configured.
- The model selected on the home screen is used for the first message of a new task. The model selector stays available during every task operation.
- ChatGPT Plus/Pro models come only from the signed-in OpenAI account (no built-in list); the catalog reloads right after sign-in, with a 370k context limit and prompt caching kept on.
- OpenAI-compatible requests send an explicit output limit (64,000-token fallback), which prevents silently truncated answers. The maximum output tokens and context window saved in Settings belong to the profile and apply at once to the open chat, chats reopened from history and new chats; a conversation's own model choice never keeps an older limit (VS Code 5.17.160).
- A response cut off by the output token limit (typically one huge file written in a single call) is not replayed at full cost: the model is told to continue in smaller steps — small diffs instead of rewriting files, big new files in parts — and a second cut-off in a row stops with **Retry**. The system prompt also asks models not to write more than ~300 lines in one tool call (VS Code 5.17.162).
- Supported prompt caching is enabled, with stable per-task cache affinity.

### Web search

- **Native web search** (optional) for OpenAI-compatible profiles. The main model decides on its own when to search. Only the isolated search call goes through the Responses API, using a separately selectable search model. Normal turns stay on Chat Completions. Results come back with clickable sources.
- A separate **web search window** opens from the globe button below the chat. It does not send task history or project files, and results can be saved as Markdown (existing files are never overwritten).
- The agent is instructed to use web search first for plain lookups and to open a browser only for logins, forms, testing your own site or when you ask for it.

### Long conversations and performance

- Updates in very long conversations are incremental, which keeps the UI responsive.
- Chat memory is reduced through lightweight previews and a bounded live window of about 80 messages. Older history loads when you scroll up, and the reading position and filters are kept.
- Task history stays small: oversized first messages (for example pasted JSON) are capped in the history index, and the project index is cached. Saving, starting and stopping tasks no longer slow down every window.
- Recursive directory scans stop at `.gitignore` exclusions, so large ignored folders cannot freeze the extension host.
- Large files are read in resumable sections. Listing large archives does not read their contents. Checkpoint diffs no longer freeze on large or binary files.
- OpenAI-compatible stream timeouts and cancellation are fixed. Failed automatic retries are limited and do not replay partial tool work. A request the provider rejects (HTTP 400), a provider timeout or a brief connection failure is retried automatically at most twice; only after the third failure in a row are **Retry** and **Start New Task** offered, so you can switch the model and retry without stopping the task. While a retry request runs, the error card shows that it is in progress, and **Retry** always starts a fresh request with its own Stop (VS Code 5.17.160).
- Prompt caching is always requested for OpenAI-compatible providers with a stable per-task cache key; rejected cache markers are retried later instead of being disabled for good. Gateways that double-count cached tokens no longer make the context counter jump and trigger premature compression.

### Context compression and task memory (Current Task)

- **Current Task** is on by default. The agent maintains `CURRENT_TASK.md` in the project root with the goal, checklist, key data and the exact next step. It removes completed blocks after you confirm and keeps the file short.
- Before compression, the task memory is updated and verified. Afterwards the agent rereads it and **continues working** instead of stopping with a status report. A summary you request yourself still hands control back to you.
- The automatic compression threshold is configurable from 1% to 95% of remaining context (default 10%), globally or per profile, based on the full context window.
- Custom context-window settings apply to active and reopened chats instead of reverting to an older limit stored with the task. The conversation keeps its selected model and reasoning level (VS Code 5.17.154).
- When compression fails, work pauses for an explicit **Retry compression**; there is no bypass that continues ordinary work without the required compression. If the task-memory update itself failed, retry that step first. A verified update is retained across model changes and window reloads. Pressing **Stop** or rolling the chat back cancels a pending task-memory update, so the "Retry update" question no longer returns on every reopen (VS Code 5.17.163). Model, operation and technical details of failures are shown.
- Compression requests do not send screenshots and end with an explicit summary request. This prevents empty summaries on large or image-heavy histories.
- Compression requests do not send old plain-text reasoning, and rewinding then retrying the task-memory update sends its request only once, so neither grows past the context window of ordinary requests (VS Code 5.17.167).
- Screenshots and attached images are shrunk automatically: new images are capped at 2000 px so providers accept them, heavy PNGs are sent as JPEG at the same resolution so that several of them fit into one request (VS Code 5.17.168), and images the model has already seen stay in later requests as compact JPEGs.
- Image generation and editing through the OpenAI-compatible provider: enable it in IVOL settings, pick the image model from the provider list and press Test. The agent saves results to images_ivol/, receives only the file path, and edits the original file when asked (Images API, with a Responses API fallback for editing).
- Web search and image generation can be pinned to a saved OpenAI-compatible profile and model, separately for each tool, so switching the main provider keeps them. The IVOL page has its own profile selector, and MAX/MED/MIN presets always come from the selected profile.
- **Frozen messages**: you can freeze important messages so they are sent with every request, even after compression.
- The agent replies in your language, while code and memory/instruction files stay in English.

### Chat interface

- Agent commands, tool calls, MCP and browser actions are shown in the chat, including auto-approved ones. A toggle next to chat search hides or shows them. Command rows start collapsed with a one-line preview.
- A **Stop** button is always available during tool execution. It shows the current command with elapsed time and cancels task-owned terminal and MCP work without closing the conversation. If the agent keeps working while the chat shows no buttons (for example while it prepares an automatic retry), **Stop** appears anyway; a chat left with no question, no running request and no Stop offers **Continue**, which reopens the task from its saved history (VS Code 5.17.160).
- **Search** in the current conversation from the chat, also available to the agent as a tool.
- **Attach files** from anywhere on disk with drag and drop or the paperclip button. The `@` button lists files from the open project.
- Messages you send while the agent is busy are queued and never lost: the queue is saved with the task, survives Reload Window or reopening the window, and a task that stopped with queued messages resumes on its own to deliver them (VS Code 5.17.161). Unsent input is restored when a task stops. A **Send now** button next to a queued message delivers it to the model with its next request, without stopping the task.
- A **clock** button in the chat input sets one reminder per task: repeat every N minutes or hours, once after a delay, or at an exact time. While the task is open, the text is sent when the agent has finished and is waiting; runs that fall while it works are skipped. A countdown shows the time left, and closing the task stops the reminder. An "Allow browser control" checkbox confirms browser access for that task automatically, without the prompt.
- The auto-approval checkbox is always visible in the bottom toolbar. A **YOLO timer** temporarily auto-approves everything and returns to normal rules when it expires.
- Auto-approve settings (toggles, Max Count, Max Cost) are remembered **per project** and never change other windows. Two per-project bans, **No reading outside project** and **No writing outside project**, deny file access beyond the project folder without asking, even under YOLO. **Save for all projects** makes the current choice the default everywhere (VS Code 5.17.150).
- **Allow any command** in the auto-approve menu runs every terminal command in the current project without asking (denied commands are still blocked, YOLO stays off). Command approvals have a third button, **Allow in project**, which runs the command and turns this setting on for the project (VS Code 5.17.151).
- One checkbox approves all current and future tools of a selected MCP server.
- Completed root tasks remain open for follow-up. A notification appears 5 minutes after a task finishes if you left the editor.
- A dedicated **IVOL settings** section brings together task memory, storage, Telegram, personal browser, web search and model presets.
- **Built-in VS Code chat switch:** one checkbox in IVOL settings disables the editor's own AI chat (Copilot Chat panel and title bar button) in all VS Code windows and projects; unchecking restores the VS Code default.
- **Global rules:** open one shared instruction file directly from IVOL settings, with its full path displayed. Ask the agent from any project to add rules for all projects on the same extension host. Saved edits apply to subsequent requests while the rule is enabled; existing project rules and settings are not migrated automatically.
- File links in agent replies open images, video, audio, PDFs, office documents and archives in the system's default app; source code links open in the editor at the referenced line (VS Code 5.17.164).
- Dollar amounts in replies (for example "$1000 … $440") are shown as plain text; only `$$…$$` blocks render as math formulas.

### Task history and checkpoints

- **Custom task names:** rename tasks inline from recent tasks or full history without editing the conversation. Search matches both the custom name and original prompt; clearing the name restores the original preview. Recent-task cards also offer deletion with confirmation. Tasks with very long first messages open the rename field with a short editable excerpt selected for replacement. When a custom name is set, the task header shows it instead of the first message. Available in VS Code 5.17.145; existing JetBrains packages remain at 5.17.136.
- **Automatic model prices from OpenRouter:** OpenAI-compatible models without configured prices (for example proxy aliases such as `3-claude-opus`) take input, output and cache prices from the public OpenRouter catalog. The newest matching model is used when the alias has no version; the catalog is cached for 24 hours. Manual prices always win, and a settings button copies the OpenRouter prices into the profile. Task cost is therefore shown for new requests. Available in VS Code 5.17.147.
- New tasks are stored **inside each project** in a hidden `.ivol/` folder with automatic Git exclusion, so history and checkpoints move with the project. Older tasks in global storage can be copied with verification. Resetting `.ivol/task-history.json` to `[]` or opening a damaged index no longer prevents the sidebar from loading (VS Code 5.17.153).
- History writes are atomic and recover after interrupted window reloads. Incomplete restores cannot overwrite saved conversations.
- When a task cannot start, an explicit **Retry** action is offered instead of a stuck chat.
- Restoring a checkpoint no longer shows false timeout or "superseded" errors and cancels a pending compression. Editing an earlier message with checkpoint restore now sends the edited text instead of bringing back the original one (VS Code 5.17.166).
- Windows-specific `EPERM ... fsync` history save failures are fixed.

### Browser control

- **BrowserOS neo** integration through local MCP with one-button connect, confirmed browser launch and connection recovery after startup delays. When the browser is not running, reconnection stops after a few attempts instead of retrying endlessly across windows (VS Code 5.17.152).
- **Personal Chrome control** (preview) through a browser extension, with per-task consent, background tabs, visible tab groups, and pause and revoke controls.
- Browser approval is **remembered per task** across window reloads and browser restarts. A browser checkmark beside auto-approval revokes it. If the browser session drops or expires, the next browser action reconnects without asking again; only a manual pause or revoke requires a new approval.
- Browser scripts (`run`, `evaluate`) are allowed after explicit approval. Element interactions still require a fresh page observation.

### Telegram

- Consecutive identical agent messages update one Telegram message with a call count. Different text starts a new series; streaming updates do not count as separate calls.

- The Telegram button stays enabled through connection failures and automatically reconnects until switched off. Short network drops (up to 2 minutes) keep the connection, so text and voice messages sent meanwhile are still delivered; longer outages reconnect without replaying stale commands or approvals. The "work started" notice appears only on a manual activation, not after automatic reconnection. Each manual activation has one saved project introduction: reconnections edit it with a counter instead of sending duplicates, and a deleted introduction is replaced (VS Code 5.17.148).
- Only finished tasks, questions and approval requests play a Telegram notification sound; progress messages (thinking, browser steps, intermediate text) arrive silently (VS Code 5.17.148).

- An explicitly connected task can continue in a private Telegram topic, with readable titles, the pinned original request, formatted replies, screenshots, one-shot approval buttons and remote stop. Activation failures show the failed operation and safe technical code directly in notifications and logs, without exposing bot credentials.
- The Telegram button also opens a per-project control topic with a pinned command list: start tasks by text or voice, open recent tasks, switch mode and provider profile, stop and check status. While it is on, Telegram messages reach the agent immediately, messages typed in the IDE are mirrored to the topic, and tasks opened in the IDE get their own topic automatically. Recent tasks open with `/task1`…`/task3` (or `/task N`), and renaming a task also renames its topic (VS Code 5.17.138).
- Voice messages sent to the topic are transcribed through Groq (key in Settings → IVOL → Groq) and passed to the agent as text. New topics are named "project / short task name", generated by the MIN preset model or the current model.

### Autocomplete

- A separate autocomplete model can be chosen from the current provider, with searchable selection and complete multi-line suggestions. The chat model is not changed.
- Autocomplete is off by default. It is compatible with IntelliSense, reuses pending requests, discards stale results and sends text-only requests. Diagnostics never record source code or credentials.

### Skills and MCP

- Project skills and MCP configuration are discovered in the shared `.agents` folder, and remote servers can be configured with `serverUrl`.
- Automatic MCP reconnection no longer shows notification spam.
- MCP tools load lazily: the prompt lists each server briefly, and full tool schemas are sent only after the agent loads or uses that server (setting `Lazy MCP tools`, on by default). This saves tens of thousands of tokens per request with large MCP servers.

### JetBrains editions (legacy)

- Compatibility with PhpStorm 2026.2, separate packages for IntelliJ IDEA 2026.2 and 2025.3.6.1, PyCharm 2025.1.1.1, 2026.1 and 2026.2.3, and WebStorm 2024.3, 2026.1.5 and 2026.2.3.
- Fixes for task history stored outside the plugin folder (updates cannot erase it), false "connection lost" warnings, concurrent native-library startup and safe editor opening.

## Claude Code account access

If `ANTHROPIC_API_KEY` is set in the environment, Claude Code account access may use that key instead of your subscription. Unset the variable and restart VS Code when you want to use your Claude account.

See [PRIVACY.md](PRIVACY.md) for the data and network behavior of this build.

## Documentation and design history

- [Improvements at a glance](IVOL_CHANGES_RU.md): a compact overview of the fork's additions, updated through 5.17.136 (English content; historical filename retained).
- [Release history](CHANGELOG.md): version-by-version changes, including Agent Manager recovery, scheduled reminders, browser consent, task-history performance and compression fixes.
- [Project task storage](docs/project-task-storage.md): project-local history and migration behavior.
- [Modern prompt audit](docs/modern-prompts-audit-2026-10-01.md): historical source audit and research; proposed prompt changes are not shipped features, and model/API claims require revalidation.
- [Continuous-context proposal](plans/2026-09-11-continuous-context-management.md) and [freeze implementation snapshot](plans/2026-09-11-blocks-C-D-design.md): historical design decisions and recorded verification, not current implementation instructions or a release checklist.

## Development

See [DEVELOPMENT.md](DEVELOPMENT.md) for local build instructions. A VSIX can be built with:

```bash
pnpm vsix
```

## License and attribution

IVOL Code Agent 5 is distributed under the Apache License 2.0. It is based on the [upstream legacy repository](https://github.com/Kilo-Org/kilocode-legacy), which is itself derived from Roo Code and Cline and includes software from Continue. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
