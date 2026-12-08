# IVOL Code Agent 5

IVOL Code Agent 5 is an AI coding agent for VS Code, built on the open-source upstream v5.16.2 codebase.

This is an independent, unofficial fork. It is not affiliated with or endorsed by the original upstream authors. It uses its own extension ID, so an official upstream release cannot replace it.

The full list of changes is in the [README on GitHub](https://github.com/oiv-an/ivol-code-agent-5/blob/stable-v5/README.md) and in the included CHANGELOG.

## Main differences from upstream

- **Privacy:** automatic Kilo/Roo account, task sharing, telemetry, cloud Marketplace and upgrade traffic are disabled.
- **Providers:** OpenAI-compatible endpoints, OpenAI Codex (ChatGPT Plus/Pro), Claude Code account, Ollama and LM Studio. Each profile has an optional TLS certificate exception and a connection check.
- **Models:** a fast cached model selector, reasoning level beside it (including max and Ultra), MAX / MED / MIN presets, and a separate model and reasoning choice per conversation and project.
- **Agent Manager:** sub-agents with provider model and reasoning selection, model switching within existing sessions, explicit continuation after errors, and one persistent project session list with local history recovery after restart.
- **Web search:** optional native web search that the model triggers on its own, with sources, plus a separate search window from the globe button.
- **Long conversations:** incremental updates, a bounded live message window with history loading on scroll, a compact task history index and fast saves. Custom context-window settings apply to active and reopened chats without resetting the selected model or reasoning level.
- **Current Task memory:** `CURRENT_TASK.md` keeps the goal, checklist and next step. Work continues after successful context compression; failures require explicit retry without discarding a verified memory update. Frozen messages stay in context.
- **Chat:** tool and command activity shown in chat, an always-available Stop button (also when the chat shows no other controls), bounded automatic retries after provider errors, timeouts and brief connection failures with a visible retry state and a Retry button after the third failure, conversation search, file attachments from anywhere on disk, a message queue that never loses input with a "Send now" button, per-task scheduled reminders, automatic shrinking of screenshots and attached images, image generation and editing through your provider, and a YOLO timer.
- **Built-in chat switch:** disable the editor's own AI chat in all VS Code windows with one checkbox in IVOL settings.
- **Global rules:** one shared instruction file for your projects, with its full path and an editor button in IVOL settings. Existing rules are not migrated automatically.
- **Task history:** custom task names editable directly in recent tasks and history without changing the conversation, search by name or original prompt, a selected short editable draft even for very long first messages, and deletion from recent-task cards. Stored inside each project in `.ivol/` with atomic, recoverable writes and reliable checkpoint restore.
- **Browser:** BrowserOS neo and personal Chrome control, with browser approval remembered per task.
- **Telegram:** continue an explicitly connected task in a private Telegram topic, including voice messages transcribed through Groq, plus a per-project control topic for starting and switching tasks, modes and profiles. The button stays enabled through failures and reconnects automatically until switched off, with visible recovery status and no replay of offline commands or stale approvals. Each manual activation keeps one project introduction, updated with a reconnection counter instead of duplicate messages. Consecutive identical agent messages update one message with a call count; different text starts a new series. Failures include safe diagnostics without exposing credentials.
- **Autocomplete:** a separate model for autocomplete, off by default.

## Claude Code account access

If `ANTHROPIC_API_KEY` is set in the environment, it can conflict with Claude Code account access and cause requests to use that API key instead. Unset the variable and restart VS Code when you want to use your Claude account subscription.

## Data and network access

When you submit a chat request, prompts, selected files and other context are sent to the AI provider you selected. Provider credentials are kept in VS Code secure storage. Local providers can be used through Ollama or LM Studio. Browser, MCP, terminal and similar tools may access services or files that you explicitly select or configure.

Read the [IVOL Code Agent 5 Privacy Policy](https://github.com/oiv-an/ivol-code-agent-5/blob/stable-v5/PRIVACY.md) before using the extension.

## Versioning

Version `5.17.159` is based on upstream `5.16.2` plus the IVOL improvements and stability fixes.

## License and attribution

IVOL Code Agent 5 is distributed under the Apache License 2.0. It is based on the [upstream legacy repository](https://github.com/Kilo-Org/kilocode-legacy), which is itself derived from Roo Code and Cline and includes software from Continue. See the included `LICENSE` and `NOTICE` files for details.
