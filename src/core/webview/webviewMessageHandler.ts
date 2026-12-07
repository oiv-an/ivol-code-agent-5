import { safeWriteJson } from "../../utils/safeWriteJson"
import * as path from "path"
import * as os from "os"
import * as fs from "fs/promises"
import { getRooDirectoriesForCwd } from "../../services/roo-config/index.js"
import pWaitFor from "p-wait-for"
import * as vscode from "vscode"
// kilocode_change start
import {
	fastApplyApiProviderSchema,
	isGlobalStateKey,
	isPersonalProvider,
	isPersonalRouterModelProvider,
} from "@roo-code/types"
import {
	MaybeTypedWebviewMessage,
	SeeNewChangesPayload,
	TaskHistoryRequestPayload,
	TasksByIdRequestPayload,
	UpdateGlobalStateMessage,
} from "../../shared/WebviewMessage"
// kilocode_change end

import {
	type Language,
	type GlobalState,
	type ClineMessage,
	type ModelRecord,
	type WebviewMessage,
	type EditQueuedMessagePayload,
	// kilocode_change start
	autocompleteServiceSettingsSchema,
	fastApplyModelSchema,
	// kilocode_change end
	DEFAULT_CHECKPOINT_TIMEOUT_SECONDS,
	RooCodeSettings,
	ExperimentId,
	checkoutDiffPayloadSchema,
	checkoutRestorePayloadSchema,
	requestCheckpointRestoreApprovalPayloadSchema, // kilocode_change
} from "@roo-code/types"
import { customToolRegistry } from "@roo-code/core"
import { TelemetryService } from "@roo-code/telemetry"

import { type ApiMessage } from "../task-persistence/apiMessages"
import { saveTaskMessages } from "../task-persistence"

import { ClineProvider } from "./ClineProvider"
import { BrowserSessionPanelManager } from "./BrowserSessionPanelManager"
import { handleCheckpointRestoreOperation } from "./checkpointRestoreHandler"
import { generateErrorDiagnostics } from "./diagnosticsHandler"
import { changeLanguage, t } from "../../i18n"
import { Package } from "../../shared/package"
import { type RouterName, toRouterName } from "../../shared/api"
import { MessageEnhancer } from "./messageEnhancer"

import { checkExistKey } from "../../shared/checkExistApiConfig"
import { experimentDefault } from "../../shared/experiments"
import { Terminal } from "../../integrations/terminal/Terminal"
import { openFile } from "../../integrations/misc/open-file"
import { openImage, saveImage } from "../../integrations/misc/image-handler"
import { projectHistoryPage } from "../../shared/kilocode/chatHistoryProjection" // kilocode_change
import { searchChatHistory, chatHistoryContext } from "../../shared/kilocode/chatHistorySearch" // kilocode_change
import { selectImages } from "../../integrations/misc/process-images"
import { selectAnyFiles, saveDroppedFiles } from "../../integrations/misc/process-files" // kilocode_change
import { getTheme } from "../../integrations/theme/getTheme"
import { discoverChromeHostUrl, tryChromeHostUrl } from "../../services/browser/browserDiscovery"
import { searchWorkspaceFiles } from "../../services/search/file-search"
import { fileExistsAtPath } from "../../utils/fs"
import { playTts, setTtsEnabled, setTtsSpeed, stopTts } from "../../utils/tts"
import { showSystemNotification } from "../../integrations/notifications" // kilocode_change
import { singleCompletionHandler } from "../../utils/single-completion-handler" // kilocode_change
import { searchCommits } from "../../utils/git"
import { exportSettings, importSettingsWithFeedback } from "../config/importExport"
import { updateYoloMode, YOLO_MODE_STATE_KEYS } from "../config/yoloMode" // kilocode_change
import { getOpenAiModels } from "../../api/providers/openai"
import { OpenAiModelCatalogCache } from "../../api/providers/openai-model-cache" // kilocode_change
// kilocode_change: personal build omits hidden-provider catalog fetchers
import { openMention } from "../mentions"
import { resolveImageMentions } from "../mentions/resolveImageMentions"
import { RooIgnoreController } from "../ignore/RooIgnoreController"
import { getWorkspacePath } from "../../utils/path"
import { Mode, defaultModeSlug } from "../../shared/modes"
import { getModels, flushModels, refreshModels } from "../../api/providers/fetchers/modelCache" // kilocode_change
import { GetModelsOptions } from "../../shared/api"
import { generateSystemPrompt } from "./generateSystemPrompt"
import { getCommand } from "../../utils/commands"
import { OcaTokenManager } from "../../api/providers/oca/OcaTokenManager" // kilocode_change
import { toggleWorkflow, toggleRule, createRuleFile, deleteRuleFile } from "./kilorules"
import { mermaidFixPrompt } from "../prompts/utilities/mermaid" // kilocode_change
// kilocode_change start
import { editMessageHandler } from "../kilocode/webview/webviewMessageHandlerUtils"
import { AutocompleteServiceManager } from "../../services/autocomplete/AutocompleteServiceManager"
import { handleChatCompletionRequest } from "../../services/autocomplete/chat-autocomplete/handleChatCompletionRequest"
import { handleChatCompletionAccepted } from "../../services/autocomplete/chat-autocomplete/handleChatCompletionAccepted"
// kilocode_change end

const ALLOWED_VSCODE_SETTINGS = new Set(["terminal.integrated.inheritEnv"])

import { MarketplaceManager } from "../../services/marketplace"
import { UsageTracker } from "../../utils/usage-tracker" // kilocode_change
import { seeNewChanges } from "../checkpoints/kilocode/seeNewChanges" // kilocode_change
import { getTaskHistory } from "../../shared/kilocode/getTaskHistory" // kilocode_change
// kilocode_change: personal build omits Kilo organization and SAP catalog refresh helpers
import { AutoPurgeScheduler } from "../../services/auto-purge" // kilocode_change
import { setPendingTodoList } from "../tools/UpdateTodoListTool"
import { ManagedIndexer } from "../../services/code-index/managed/ManagedIndexer"
import {
	handleProviderConnectionTest,
	cancelProviderConnectionTest,
	copyProviderConnectionReport,
} from "./providerConnectionTest" // kilocode_change
import { handleStandaloneWebSearch, cancelStandaloneWebSearch, saveStandaloneWebSearch } from "./standaloneWebSearch" // kilocode_change
import { createTaskSchedule } from "../kilocode/task-schedule/taskSchedule" // kilocode_change

// kilocode_change: personal build intentionally has no pre-release updater command
// kilocode_change start: draft catalogs must never inherit credentials or TLS exceptions from another profile.
function canUseStoredCatalogSettings(
	message: WebviewMessage,
	activeProvider: string | undefined,
	requestedProvider: string,
) {
	return (
		activeProvider === requestedProvider &&
		!message.requestId &&
		!["profileId", "baseUrl", "apiKey", "allowInsecureTls"].some((key) => Object.hasOwn(message.values ?? {}, key))
	)
}
// kilocode_change end

// kilocode_change: one explicit browser preparation flow per provider; revoke invalidates it immediately.
const browserOSConnectRequests = new WeakMap<ClineProvider, object>()

export const webviewMessageHandler = async (
	provider: ClineProvider,
	message: MaybeTypedWebviewMessage, // kilocode_change switch to MaybeTypedWebviewMessage for better type-safety
	marketplaceManager?: MarketplaceManager,
) => {
	// Utility functions provided for concise get/update of global state via contextProxy API.
	const getGlobalState = <K extends keyof GlobalState>(key: K) => provider.contextProxy.getValue(key)
	const updateGlobalState = async <K extends keyof GlobalState>(key: K, value: GlobalState[K]) =>
		await provider.contextProxy.setValue(key, value)

	const getCurrentCwd = () => {
		return provider.getCurrentTask()?.cwd || provider.cwd
	}

	/**
	 * Resolves image file mentions in incoming messages.
	 * Matches read_file behavior: respects size limits and model capabilities.
	 */
	const resolveIncomingImages = async (payload: { text?: string; images?: string[] }) => {
		const text = payload.text ?? ""
		const images = payload.images
		const currentTask = provider.getCurrentTask()
		const state = await provider.getState()
		const resolved = await resolveImageMentions({
			text,
			images,
			cwd: getCurrentCwd(),
			rooIgnoreController: currentTask?.rooIgnoreController,
			maxImageFileSize: state.maxImageFileSize,
			maxTotalImageSize: state.maxTotalImageSize,
		})
		return resolved
	}
	/**
	 * Shared utility to find message indices based on timestamp.
	 * When multiple messages share the same timestamp (e.g., after condense),
	 * this function prefers non-summary messages to ensure user operations
	 * target the intended message rather than the summary.
	 */
	const findMessageIndices = (messageTs: number, currentCline: any) => {
		// Find the exact message by timestamp, not the first one after a cutoff
		const messageIndex = currentCline.clineMessages.findIndex((msg: ClineMessage) => msg.ts === messageTs)

		// Find all matching API messages by timestamp
		const allApiMatches = currentCline.apiConversationHistory
			.map((msg: ApiMessage, idx: number) => ({ msg, idx }))
			.filter(({ msg }: { msg: ApiMessage }) => msg.ts === messageTs)

		// Prefer non-summary message if multiple matches exist (handles timestamp collision after condense)
		const preferred = allApiMatches.find(({ msg }: { msg: ApiMessage }) => !msg.isSummary) || allApiMatches[0]
		const apiConversationHistoryIndex = preferred?.idx ?? -1

		return { messageIndex, apiConversationHistoryIndex }
	}

	/**
	 * Fallback: find first API history index at or after a timestamp.
	 * Used when the exact user message isn't present in apiConversationHistory (e.g., after condense).
	 */
	const findFirstApiIndexAtOrAfter = (ts: number, currentCline: any) => {
		if (typeof ts !== "number") return -1
		return currentCline.apiConversationHistory.findIndex(
			(msg: ApiMessage) => typeof msg?.ts === "number" && (msg.ts as number) >= ts,
		)
	}

	/**
	 * Handles message deletion operations with user confirmation
	 */
	const handleDeleteOperation = async (messageTs: number): Promise<void> => {
		// Check if there's a checkpoint before this message
		const currentCline = provider.getCurrentTask()
		let hasCheckpoint = false

		if (!currentCline) {
			await vscode.window.showErrorMessage(t("common:errors.message.no_active_task_to_delete"))
			return
		}

		const { messageIndex } = findMessageIndices(messageTs, currentCline)

		if (messageIndex !== -1) {
			// Find the last checkpoint before this message
			const checkpoints = currentCline.clineMessages.filter(
				(msg) => msg.say === "checkpoint_saved" && msg.ts > messageTs,
			)
			hasCheckpoint = checkpoints.length > 0
		}

		// Send message to webview to show delete confirmation dialog
		await provider.postMessageToWebview({
			type: "showDeleteMessageDialog",
			messageTs,
			hasCheckpoint,
		})
	}

	/**
	 * Handles confirmed message deletion from webview dialog
	 */
	const handleDeleteMessageConfirm = async (messageTs: number, restoreCheckpoint?: boolean): Promise<void> => {
		const currentCline = provider.getCurrentTask()
		if (!currentCline) {
			console.error("[handleDeleteMessageConfirm] No current cline available")
			return
		}

		const { messageIndex, apiConversationHistoryIndex } = findMessageIndices(messageTs, currentCline)
		// Determine API truncation index with timestamp fallback if exact match not found
		let apiIndexToUse = apiConversationHistoryIndex
		const tsThreshold = currentCline.clineMessages[messageIndex]?.ts
		if (apiIndexToUse === -1 && typeof tsThreshold === "number") {
			apiIndexToUse = findFirstApiIndexAtOrAfter(tsThreshold, currentCline)
		}

		if (messageIndex === -1) {
			await vscode.window.showErrorMessage(t("common:errors.message.message_not_found", { messageTs }))
			return
		}

		try {
			const targetMessage = currentCline.clineMessages[messageIndex]

			// If checkpoint restoration is requested, find and restore to the last checkpoint before this message
			if (restoreCheckpoint) {
				// Find the last checkpoint before this message
				const checkpoints = currentCline.clineMessages.filter(
					(msg) => msg.say === "checkpoint_saved" && msg.ts > messageTs,
				)

				const nextCheckpoint = checkpoints[0]

				if (nextCheckpoint && nextCheckpoint.text) {
					await handleCheckpointRestoreOperation({
						provider,
						currentCline,
						messageTs: targetMessage.ts!,
						messageIndex,
						checkpoint: { hash: nextCheckpoint.text },
						operation: "delete",
					})
				} else {
					// No checkpoint found before this message
					console.log("[handleDeleteMessageConfirm] No checkpoint found before message")
					vscode.window.showWarningMessage("No checkpoint found before this message")
				}
			} else {
				// kilocode_change start: calculate the cost of messages being deleted before removing them
				const messagesToDelete = currentCline.clineMessages.slice(messageIndex)
				let deletedCost = 0
				for (const msg of messagesToDelete) {
					if (msg.say === "api_req_started" && msg.text) {
						try {
							const apiReqInfo = JSON.parse(msg.text)
							if (apiReqInfo.cost && typeof apiReqInfo.cost === "number") {
								deletedCost += apiReqInfo.cost
							}
						} catch {
							// ignore parse errors
						}
					}
				}

				// add the deleted cost to the task's cumulative total
				if (deletedCost > 0) {
					currentCline.addDeletedApiCost(deletedCost)
				}
				// kilocode_change end

				// For non-checkpoint deletes, preserve checkpoint associations for remaining messages
				// Store checkpoints from messages that will be preserved
				const preservedCheckpoints = new Map<number, any>()
				for (let i = 0; i < messageIndex; i++) {
					const msg = currentCline.clineMessages[i]
					if (msg?.checkpoint && msg.ts) {
						preservedCheckpoints.set(msg.ts, msg.checkpoint)
					}
				}

				// Delete this message and all subsequent messages using MessageManager
				await currentCline.messageManager.rewindToTimestamp(targetMessage.ts!, { includeTargetMessage: false })

				// Restore checkpoint associations for preserved messages
				for (const [ts, checkpoint] of preservedCheckpoints) {
					const msgIndex = currentCline.clineMessages.findIndex((msg) => msg.ts === ts)
					if (msgIndex !== -1) {
						currentCline.clineMessages[msgIndex].checkpoint = checkpoint
					}
				}

				// Save the updated messages with restored checkpoints
				await saveTaskMessages({
					messages: currentCline.clineMessages,
					taskId: currentCline.taskId,
					globalStoragePath: provider.contextProxy.globalStorageUri.fsPath,
				})

				// Update the UI to reflect the deletion
				await provider.postStateToWebview()
			}
		} catch (error) {
			console.error("Error in delete message:", error)
			vscode.window.showErrorMessage(
				t("common:errors.message.error_deleting_message", {
					error: error instanceof Error ? error.message : String(error),
				}),
			)
		}
	}

	/**
	 * Handles message editing operations with user confirmation
	 */
	const handleEditOperation = async (messageTs: number, editedContent: string, images?: string[]): Promise<void> => {
		// Check if there's a checkpoint before this message
		const currentCline = provider.getCurrentTask()
		let hasCheckpoint = false
		if (currentCline) {
			const { messageIndex } = findMessageIndices(messageTs, currentCline)
			if (messageIndex !== -1) {
				// Find the last checkpoint before this message
				const checkpoints = currentCline.clineMessages.filter(
					(msg) => msg.say === "checkpoint_saved" && msg.ts > messageTs,
				)

				hasCheckpoint = checkpoints.length > 0
			} else {
				console.log("[webviewMessageHandler] Edit - Message not found in clineMessages!")
			}
		} else {
			console.log("[webviewMessageHandler] Edit - No currentCline available!")
		}

		// Send message to webview to show edit confirmation dialog
		await provider.postMessageToWebview({
			type: "showEditMessageDialog",
			messageTs,
			text: editedContent,
			hasCheckpoint,
			images,
		})
	}

	/**
	 * Handles confirmed message editing from webview dialog
	 */
	const handleEditMessageConfirm = async (
		messageTs: number,
		editedContent: string,
		restoreCheckpoint?: boolean,
		images?: string[],
	): Promise<void> => {
		const currentCline = provider.getCurrentTask()
		if (!currentCline) {
			console.error("[handleEditMessageConfirm] No current cline available")
			return
		}

		// Use findMessageIndices to find messages based on timestamp
		const { messageIndex, apiConversationHistoryIndex } = findMessageIndices(messageTs, currentCline)

		if (messageIndex === -1) {
			const errorMessage = t("common:errors.message.message_not_found", { messageTs })
			console.error("[handleEditMessageConfirm]", errorMessage)
			await vscode.window.showErrorMessage(errorMessage)
			return
		}

		try {
			const targetMessage = currentCline.clineMessages[messageIndex]

			// If checkpoint restoration is requested, find and restore to the last checkpoint before this message
			if (restoreCheckpoint) {
				// Find the last checkpoint before this message
				const checkpoints = currentCline.clineMessages.filter(
					(msg) => msg.say === "checkpoint_saved" && msg.ts > messageTs,
				)

				const nextCheckpoint = checkpoints[0]

				if (nextCheckpoint && nextCheckpoint.text) {
					await handleCheckpointRestoreOperation({
						provider,
						currentCline,
						messageTs: targetMessage.ts!,
						messageIndex,
						checkpoint: { hash: nextCheckpoint.text },
						operation: "edit",
						editData: {
							editedContent,
							images,
							apiConversationHistoryIndex,
						},
					})
					// The task will be cancelled and reinitialized by checkpointRestore
					// The pending edit will be processed in the reinitialized task
					return
				} else {
					// No checkpoint found before this message
					console.log("[handleEditMessageConfirm] No checkpoint found before message")
					vscode.window.showWarningMessage("No checkpoint found before this message")
					// Continue with non-checkpoint edit
				}
			}

			// For non-checkpoint edits, remove the ORIGINAL user message being edited and all subsequent messages
			// Determine the correct starting index to delete from (prefer the last preceding user_feedback message)
			let deleteFromMessageIndex = messageIndex
			let deleteFromApiIndex = apiConversationHistoryIndex

			// Find the nearest preceding user message to ensure we replace the original, not just the assistant reply
			for (let i = messageIndex; i >= 0; i--) {
				const m = currentCline.clineMessages[i]
				if (m?.say === "user_feedback") {
					deleteFromMessageIndex = i
					// Align API history truncation to the same user message timestamp if present
					const userTs = m.ts
					if (typeof userTs === "number") {
						const apiIdx = currentCline.apiConversationHistory.findIndex(
							(am: ApiMessage) => am.ts === userTs,
						)
						if (apiIdx !== -1) {
							deleteFromApiIndex = apiIdx
						}
					}
					break
				}
			}

			// Timestamp fallback for API history when exact user message isn't present
			if (deleteFromApiIndex === -1) {
				const tsThresholdForEdit = currentCline.clineMessages[deleteFromMessageIndex]?.ts
				if (typeof tsThresholdForEdit === "number") {
					deleteFromApiIndex = findFirstApiIndexAtOrAfter(tsThresholdForEdit, currentCline)
				}
			}

			// Store checkpoints from messages that will be preserved
			const preservedCheckpoints = new Map<number, any>()
			for (let i = 0; i < deleteFromMessageIndex; i++) {
				const msg = currentCline.clineMessages[i]
				if (msg?.checkpoint && msg.ts) {
					preservedCheckpoints.set(msg.ts, msg.checkpoint)
				}
			}

			// Delete the original (user) message and all subsequent messages using MessageManager
			const rewindTs = currentCline.clineMessages[deleteFromMessageIndex]?.ts
			if (rewindTs) {
				await currentCline.messageManager.rewindToTimestamp(rewindTs, { includeTargetMessage: false })
			}

			// Restore checkpoint associations for preserved messages
			for (const [ts, checkpoint] of preservedCheckpoints) {
				const msgIndex = currentCline.clineMessages.findIndex((msg) => msg.ts === ts)
				if (msgIndex !== -1) {
					currentCline.clineMessages[msgIndex].checkpoint = checkpoint
				}
			}

			// Save the updated messages with restored checkpoints
			await saveTaskMessages({
				messages: currentCline.clineMessages,
				taskId: currentCline.taskId,
				globalStoragePath: provider.contextProxy.globalStorageUri.fsPath,
			})

			// Update the UI to reflect the deletion
			await provider.postStateToWebview()

			await currentCline.submitUserMessage(editedContent, images)
		} catch (error) {
			console.error("Error in edit message:", error)
			vscode.window.showErrorMessage(
				t("common:errors.message.error_editing_message", {
					error: error instanceof Error ? error.message : String(error),
				}),
			)
		}
	}

	/**
	 * Handles message modification operations (delete or edit) with confirmation dialog
	 * @param messageTs Timestamp of the message to operate on
	 * @param operation Type of operation ('delete' or 'edit')
	 * @param editedContent New content for edit operations
	 * @returns Promise<void>
	 */
	const handleMessageModificationsOperation = async (
		messageTs: number,
		operation: "delete" | "edit",
		editedContent?: string,
		images?: string[],
	): Promise<void> => {
		if (operation === "delete") {
			await handleDeleteOperation(messageTs)
		} else if (operation === "edit" && editedContent) {
			await handleEditOperation(messageTs, editedContent, images)
		}
	}

	switch (message.type) {
		// kilocode_change start
		case "startAdvisorCheck":
		case "cancelAdvisorCheck":
		case "openAdvisorExtension":
		case "getAdvisorState": {
			const { handleAdvisor } = await import("../kilocode/webview/advisorHandler")
			await handleAdvisor(provider, message)
			break
		}
		case "getTelegramState":
		case "saveTelegramSettings":
		case "saveGroqApiKey": // kilocode_change
		case "activateTelegram":
		case "deactivateTelegram": {
			const { handleTelegram } = await import("../kilocode/webview/telegramHandler")
			await handleTelegram(provider, message)
			break
		}
		// kilocode_change start
		case "getBuiltInChatDisabled":
		case "setBuiltInChatDisabled": {
			const { handleBuiltInChat } = await import("../kilocode/webview/builtInChatHandler")
			await handleBuiltInChat(provider, message.type === "setBuiltInChatDisabled" ? !!message.bool : undefined)
			break
		}
		// kilocode_change end
		case "getGlobalInstructions":
		case "openGlobalInstructions": {
			const { handleGlobalInstructions } = await import("../kilocode/webview/globalInstructionsHandler")
			await handleGlobalInstructions(provider, message.type === "openGlobalInstructions")
			break
		}
		case "getProjectTaskStorage":
		case "setProjectTaskStorage":
		case "copyTasksToProject": {
			const { handleProjectTaskStorage } = await import("../kilocode/webview/projectTaskStorageHandler")
			await handleProjectTaskStorage(provider, message)
			break
		}
		// kilocode_change end
		// kilocode_change: explicit draft-only checks never enter the task or profile mutation pipeline.
		case "startStandaloneWebSearch": // kilocode_change: independent of Task and chat input.
			await handleStandaloneWebSearch(provider, message)
			break
		case "cancelStandaloneWebSearch": // kilocode_change
			cancelStandaloneWebSearch(provider, message.requestId)
			break
		case "saveStandaloneWebSearch": // kilocode_change: save only a backend-owned result by identity.
			await saveStandaloneWebSearch(provider, message.requestId)
			break
		case "testProviderConnection":
			await handleProviderConnectionTest(provider, message)
			break
		case "copyProviderConnectionReport":
			await copyProviderConnectionReport(provider, message.requestId)
			break
		case "cancelProviderConnectionTest":
			cancelProviderConnectionTest(provider, message.requestId)
			break
		case "webviewDidLaunch":
			// Load custom modes first
			const customModes = await provider.customModesManager.getCustomModes()
			await updateGlobalState("customModes", customModes)

			// kilocode_change: personal build only refreshes Kilo organization modes after an explicit change

			// Refresh workflow toggles
			const { refreshWorkflowToggles } = await import("../context/instructions/workflows") // kilocode_change
			await refreshWorkflowToggles(provider.context, provider.cwd) // kilocode_change

			provider.postStateToWebview()
			provider.postRulesDataToWebview() // kilocode_change: send workflows and rules immediately
			provider.workspaceTracker?.initializeFilePaths() // Don't await.

			getTheme().then((theme) => provider.postMessageToWebview({ type: "theme", text: JSON.stringify(theme) }))

			// If MCP Hub is already initialized, update the webview with
			// current server list.
			const mcpHub = provider.getMcpHub()

			if (mcpHub) {
				provider.postMessageToWebview({ type: "mcpServers", mcpServers: mcpHub.getAllServers() })
			}

			provider.providerSettingsManager
				.listConfig()
				.then(async (listApiConfig) => {
					if (!listApiConfig) {
						return
					}

					if (listApiConfig.length === 1) {
						// Check if first time init then sync with exist config.
						if (!checkExistKey(listApiConfig[0])) {
							const { apiConfiguration } = await provider.getState()

							await provider.providerSettingsManager.saveConfig(
								listApiConfig[0].name ?? "default",
								apiConfiguration,
							)

							listApiConfig[0].apiProvider = apiConfiguration.apiProvider
						}
					}

					const currentConfigName = getGlobalState("currentApiConfigName")

					if (currentConfigName) {
						if (!(await provider.providerSettingsManager.hasConfig(currentConfigName))) {
							// Current config name not valid, get first config in list.
							const name = listApiConfig[0]?.name
							await updateGlobalState("currentApiConfigName", name)

							if (name) {
								await provider.activateProviderProfile({ name })
								return
							}
						}
					}

					await Promise.all([
						await updateGlobalState("listApiConfigMeta", listApiConfig),
						await provider.postMessageToWebview({ type: "listApiConfig", listApiConfig }),
					])
				})
				.catch((error) =>
					provider.log(
						`Error list api configuration: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`,
					),
				)

			// Telemetry is permanently disabled in the personal build.
			TelemetryService.instance.updateTelemetryState(false)

			provider.isViewLaunched = true
			break
		// kilocode_change start: fetch one bounded page, or open full content outside the chat heap.
		case "searchChatHistory": {
			const task = provider.getCurrentTask()
			const request = message.chatSearchRequest
			if (
				!task ||
				!request ||
				request.taskId !== task.taskId ||
				typeof request.requestId !== "string" ||
				request.requestId.length > 100 ||
				typeof request.query !== "string" ||
				request.query.length > 200
			)
				break
			if ([request.before, request.messageTs].some((value) => value !== undefined && !Number.isFinite(value)))
				break
			const result =
				request.messageTs !== undefined
					? {
							hits: [],
							messages: chatHistoryContext(task.clineMessages, request.messageTs, request.query.trim()),
						}
					: searchChatHistory(task.clineMessages, request.query, request.before)
			await provider.postMessageToWebview({
				type: "chatSearchResult",
				chatSearchResult: { ...result, taskId: task.taskId, requestId: request.requestId },
			})
			break
		}
		case "loadChatHistoryPage": {
			const task = provider.getCurrentTask()
			const request = message.chatHistoryRequest
			if (!task || request?.taskId !== task.taskId) break
			if ([request.before, request.after].some((value) => value !== undefined && !Number.isFinite(value))) break
			await provider.postMessageToWebview({
				type: "chatHistoryPage",
				chatHistoryPage: projectHistoryPage(task.taskId, task.clineMessages, request),
			})
			break
		}
		case "openChatMessage": {
			const task = provider.getCurrentTask()
			const request = message.chatMessageRequest
			if (!task || request?.taskId !== task.taskId) break
			const row = task.clineMessages.find((item) => item.ts === request.ts)
			if (!row) break
			if (request.imageIndex !== undefined) {
				const image = row.images?.[request.imageIndex]
				if (image) await openImage(image)
			} else {
				const document = await vscode.workspace.openTextDocument({
					content: row.text ?? "",
					language: "plaintext",
				})
				await vscode.window.showTextDocument(document, { preview: true, preserveFocus: true })
			}
			break
		}
		// kilocode_change end
		case "newTask":
			// Initializing new instance of Cline will make sure that any
			// agentically running promises in old instance don't affect our new
			// task. This essentially creates a fresh slate for the new task.
			try {
				const resolved = await resolveIncomingImages({ text: message.text, images: message.images })
				await provider.createTask(resolved.text, resolved.images)
				// Task created successfully - notify the UI to reset
				await provider.postMessageToWebview({ type: "invoke", invoke: "newChat" })
			} catch (error) {
				// For all errors, reset the UI and show error
				await provider.postMessageToWebview({ type: "invoke", invoke: "newChat" })
				// Show error to user
				vscode.window.showErrorMessage(
					`Failed to create task: ${error instanceof Error ? error.message : String(error)}`,
				)
			}
			break
		// kilocode_change start
		case "condense":
			provider.getCurrentTask()?.handleWebviewAskResponse("yesButtonClicked")
			break
		// kilocode_change end
		case "customInstructions":
			await provider.updateCustomInstructions(message.text)
			break

		case "askResponse":
			{
				// kilocode_change start: resolve media against the original task and retain late text as queued input.
				const targetTask = provider.getCurrentTask()
				const resolved = await resolveIncomingImages({ text: message.text, images: message.images })
				if (targetTask && !targetTask.abort) {
					targetTask.receiveWebviewAskResponse(message.askResponse!, resolved.text, resolved.images)
				} else if (resolved.text || resolved.images?.length) {
					await provider.postMessageToWebview({
						type: "invoke",
						invoke: "setChatBoxMessage",
						text: message.text,
						images: message.images,
					})
				}
				// kilocode_change end
			}
			break

		case "updateSettings":
			if (message.updatedSettings) {
				for (const [key, value] of Object.entries(message.updatedSettings)) {
					// kilocode_change: only the dedicated explicit action can change YOLO authorization
					if (YOLO_MODE_STATE_KEYS.some((stateKey) => stateKey === key)) continue
					let newValue = value

					if (key === "language") {
						newValue = value ?? "en"
						changeLanguage(newValue as Language)
					} else if (key === "allowedCommands") {
						const commands = value ?? []

						newValue = Array.isArray(commands)
							? commands.filter((cmd) => typeof cmd === "string" && cmd.trim().length > 0)
							: []

						await vscode.workspace
							.getConfiguration(Package.name)
							.update("allowedCommands", newValue, vscode.ConfigurationTarget.Global)
					} else if (key === "deniedCommands") {
						const commands = value ?? []

						newValue = Array.isArray(commands)
							? commands.filter((cmd) => typeof cmd === "string" && cmd.trim().length > 0)
							: []

						await vscode.workspace
							.getConfiguration(Package.name)
							.update("deniedCommands", newValue, vscode.ConfigurationTarget.Global)
					} else if (key === "ttsEnabled") {
						newValue = value ?? true
						setTtsEnabled(newValue as boolean)
					} else if (key === "ttsSpeed") {
						newValue = value ?? 1.0
						setTtsSpeed(newValue as number)
					} else if (key === "terminalShellIntegrationTimeout") {
						if (value !== undefined) {
							Terminal.setShellIntegrationTimeout(value as number)
						}
					} else if (key === "terminalShellIntegrationDisabled") {
						if (value !== undefined) {
							Terminal.setShellIntegrationDisabled(value as boolean)
						}
					} else if (key === "terminalCommandDelay") {
						if (value !== undefined) {
							Terminal.setCommandDelay(value as number)
						}
					} else if (key === "terminalPowershellCounter") {
						if (value !== undefined) {
							Terminal.setPowershellCounter(value as boolean)
						}
					} else if (key === "terminalZshClearEolMark") {
						if (value !== undefined) {
							Terminal.setTerminalZshClearEolMark(value as boolean)
						}
					} else if (key === "terminalZshOhMy") {
						if (value !== undefined) {
							Terminal.setTerminalZshOhMy(value as boolean)
						}
					} else if (key === "terminalZshP10k") {
						if (value !== undefined) {
							Terminal.setTerminalZshP10k(value as boolean)
						}
					} else if (key === "terminalZdotdir") {
						if (value !== undefined) {
							Terminal.setTerminalZdotdir(value as boolean)
						}
					} else if (key === "terminalCompressProgressBar") {
						if (value !== undefined) {
							Terminal.setCompressProgressBar(value as boolean)
						}
					} else if (key === "mcpEnabled") {
						newValue = value ?? true
						const mcpHub = provider.getMcpHub()

						if (mcpHub) {
							await mcpHub.handleMcpEnabledChange(newValue as boolean)
						}
					} else if (key === "experiments") {
						if (!value) {
							continue
						}

						newValue = {
							...(getGlobalState("experiments") ?? experimentDefault),
							...(value as Record<ExperimentId, boolean>),
						}
					} else if (key === "customSupportPrompts") {
						if (!value) {
							continue
						}
					}

					await provider.contextProxy.setValue(key as keyof RooCodeSettings, newValue)
				}

				await provider.postStateToWebview()
				// kilocode_change start: saving the BrowserOS mode also prepares its built-in MCP server.
				if (message.updatedSettings.browserMode === "browseros") {
					const hub = provider.getMcpHub()
					try {
						if (!hub) throw new Error("MCP is not available")
						const setup = await hub.ensureBrowserOSConnection()
						await provider.postMessageToWebview({
							type: "browserOSAccessResult",
							success: true,
							text: hub.browserOSAccess.getStatus(),
							values: {
								serverName: setup.serverName,
								source: setup.source,
								endpoint: setup.endpoint,
								changed: setup.changes.length > 0,
							},
						})
					} catch (error) {
						// Setup problems must stay visible instead of leaving an unusable browser mode.
						await provider.postMessageToWebview({
							type: "browserOSAccessResult",
							success: false,
							text: error instanceof Error ? error.message : String(error),
						})
					}
				}
				// kilocode_change end
			}

			break

		case "terminalOperation":
			if (message.terminalOperation) {
				provider.getCurrentTask()?.handleTerminalOperation(message.terminalOperation)
			}
			break
		case "clearTask":
			// Clear task resets the current session. Delegation flows are
			// handled via metadata; parent resumption occurs through
			// reopenParentFromDelegation, not via finishSubTask.
			await provider.clearTask()
			await provider.postStateToWebview()
			break
		case "didShowAnnouncement":
			await updateGlobalState("lastShownAnnouncementId", provider.latestAnnouncementId)
			await provider.postStateToWebview()
			break
		case "selectImages":
			const images = await selectImages()
			await provider.postMessageToWebview({
				type: "selectedImages",
				images,
				context: message.context,
				messageTs: message.messageTs,
			})
			break
		// kilocode_change start: attach any file from the file system
		case "selectFiles": {
			const filePaths = await selectAnyFiles()
			await provider.postMessageToWebview({
				type: "selectedFiles",
				filePaths,
				context: message.context,
				messageTs: message.messageTs,
				requestId: message.requestId,
			})
			break
		}
		case "saveDroppedFiles": {
			let filePaths: string[] = []
			try {
				filePaths = await saveDroppedFiles(message.droppedFiles ?? [])
			} catch (error) {
				provider.log(`Failed to save dropped files: ${error instanceof Error ? error.message : String(error)}`)
			}
			await provider.postMessageToWebview({
				type: "selectedFiles",
				filePaths,
				context: message.context,
				messageTs: message.messageTs,
				requestId: message.requestId,
			})
			break
		}
		// kilocode_change end
		case "exportCurrentTask":
			const currentTaskId = provider.getCurrentTask()?.taskId
			if (currentTaskId) {
				provider.exportTaskWithId(currentTaskId)
			}
			break
		case "shareCurrentTask":
			vscode.window.showInformationMessage("Cloud task sharing is disabled in IVOL Code Agent 5.")
			break
		case "showTaskWithId":
			try {
				await provider.showTaskWithId(message.text!)
			} catch (error) {
				provider.log(
					`[showTaskWithId] Failed to open task ${message.text}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				)
			}
			break
		case "condenseTaskContextRequest":
			await provider.condenseTaskContext(message.text!, message.contextMemoryMode) // kilocode_change: preserve explicit manual route.
			break
		// kilocode_change start: rename metadata without editing or resuming the conversation.
		case "renameTaskWithId":
			if (typeof message.taskId === "string" && typeof message.text === "string") {
				try {
					await provider.renameTaskWithId(message.taskId, message.text)
				} catch (error) {
					await vscode.window.showErrorMessage(`Failed to rename task: ${String(error)}`)
				}
			}
			break
		// kilocode_change end
		case "deleteTaskWithId":
			provider.deleteTaskWithId(message.text!)
			break
		case "deleteMultipleTasksWithIds": {
			const ids = message.ids
			const excludeFavorites = message.excludeFavorites

			if (Array.isArray(ids)) {
				// kilocode_change start: Use deleteMultipleTasks which handles excludeFavorites
				try {
					await provider.deleteMultipleTasks(ids, excludeFavorites)
					await provider.postStateToWebview()
					console.log(`Batch deletion completed: ${ids.length} tasks processed`)
				} catch (error) {
					console.log(`Batch deletion failed: ${error instanceof Error ? error.message : String(error)}`)
				}
				// kilocode_change end
			}
			break
		}
		case "exportTaskWithId":
			provider.exportTaskWithId(message.text!)
			break
		case "getTaskWithAggregatedCosts": {
			try {
				const taskId = message.text
				if (!taskId) {
					throw new Error("Task ID is required")
				}
				const result = await provider.getTaskWithAggregatedCosts(taskId)
				await provider.postMessageToWebview({
					type: "taskWithAggregatedCosts",
					// IMPORTANT: ChatView stores aggregatedCostsMap keyed by message.text (taskId)
					// so we must include it here.
					text: taskId,
					historyItem: result.historyItem,
					aggregatedCosts: result.aggregatedCosts,
				})
			} catch (error) {
				console.error("Error getting task with aggregated costs:", error)
				await provider.postMessageToWebview({
					type: "taskWithAggregatedCosts",
					// Include taskId when available for correlation in UI logs.
					text: message.text,
					error: error instanceof Error ? error.message : String(error),
				})
			}
			break
		}
		case "importSettings": {
			await importSettingsWithFeedback({
				providerSettingsManager: provider.providerSettingsManager,
				contextProxy: provider.contextProxy,
				customModesManager: provider.customModesManager,
				provider: provider,
			})
			await provider.postMessageToWebview({ type: "settingsImported" })
			break
		}
		case "exportSettings":
			await exportSettings({
				providerSettingsManager: provider.providerSettingsManager,
				contextProxy: provider.contextProxy,
			})

			break
		case "resetState":
			await provider.resetState()
			break
		case "flushRouterModels":
			const routerNameFlush: RouterName = toRouterName(message.text)
			// kilocode_change start: hidden providers cannot trigger model-catalog traffic
			if (!isPersonalRouterModelProvider(routerNameFlush)) {
				provider.log(`[Models] Ignored non-personal router-model flush for ${routerNameFlush}`)
				break
			}
			// kilocode_change end
			// Note: flushRouterModels is a generic flush without credentials
			// For providers that need credentials, use their specific handlers
			await flushModels({ provider: routerNameFlush } as GetModelsOptions, true)
			break
		// kilocode_change start: fail-closed personal provider catalog
		case "requestRouterModels":
			// Optional single provider filter from webview
			const requestedProvider = message?.values?.provider
			const providerFilter = requestedProvider ? toRouterName(requestedProvider) : undefined
			if (!providerFilter) {
				provider.log("[Models] Ignored unfiltered router-model request in personal build")
				provider.postMessageToWebview({
					type: "routerModels",
					...(message.requestId ? { requestId: message.requestId } : {}), // kilocode_change
					routerModels: {} as Record<RouterName, ModelRecord>,
				})
				break
			}

			if (!isPersonalRouterModelProvider(providerFilter)) {
				provider.log(`[Models] Ignored non-personal router-model request for ${providerFilter}`)
				provider.postMessageToWebview({
					type: "routerModels",
					...(message.requestId ? { requestId: message.requestId } : {}), // kilocode_change
					routerModels: { [providerFilter]: {} } as Record<RouterName, ModelRecord>,
					values: { provider: providerFilter },
				})
				break
			}

			const { apiConfiguration } = await provider.getState()
			// kilocode_change start: settings may request discovery before a profile is saved.
			const useStoredCatalogSettings = canUseStoredCatalogSettings(
				message,
				apiConfiguration.apiProvider,
				providerFilter,
			)
			const catalogTlsSetting =
				typeof message.values?.allowInsecureTls === "boolean"
					? message.values.allowInsecureTls
					: useStoredCatalogSettings
						? apiConfiguration.allowInsecureTls
						: undefined
			const catalogTlsOptions = catalogTlsSetting === undefined ? {} : { allowInsecureTls: catalogTlsSetting }
			const draftBaseUrl = typeof message.values?.baseUrl === "string" ? message.values.baseUrl : undefined
			const draftApiKey = typeof message.values?.apiKey === "string" ? message.values.apiKey : undefined
			const draftNumCtx =
				typeof message.values?.numCtx === "number" &&
				Number.isSafeInteger(message.values.numCtx) &&
				message.values.numCtx >= 128
					? message.values.numCtx
					: undefined
			// kilocode_change end

			// Only local discovery and the authenticated ChatGPT Codex catalog are
			// available in the personal build. Everything else stays fail-closed.
			const shouldRefresh = message?.values?.refresh === true
			const routerModels = { [providerFilter]: {} } as Record<RouterName, ModelRecord>
			const candidates: { key: RouterName; options: GetModelsOptions }[] = [
				{ key: "openai-codex", options: { provider: "openai-codex", ...catalogTlsOptions } },
				{
					key: "ollama",
					options: {
						provider: "ollama",
						baseUrl:
							draftBaseUrl ?? (useStoredCatalogSettings ? apiConfiguration.ollamaBaseUrl : undefined),
						apiKey: draftApiKey ?? (useStoredCatalogSettings ? apiConfiguration.ollamaApiKey : undefined),
						numCtx: draftNumCtx ?? (useStoredCatalogSettings ? apiConfiguration.ollamaNumCtx : undefined),
						...catalogTlsOptions,
					},
				},
				{
					key: "lmstudio",
					options: {
						provider: "lmstudio",
						baseUrl:
							draftBaseUrl ?? (useStoredCatalogSettings ? apiConfiguration.lmStudioBaseUrl : undefined),
						...catalogTlsOptions,
					},
				},
			]
			const targetCandidate = candidates.find(({ key }) => key === providerFilter)

			if (shouldRefresh && targetCandidate && providerFilter !== "openai-codex") {
				await flushModels(targetCandidate.options, true)
			}

			if (targetCandidate) {
				try {
					// The account catalog is refreshed whenever it is requested so a
					// long-lived v5 installation automatically sees newly released models.
					// On auth/network failure refreshModels returns the last known good cache.
					// kilocode_change: no bundled model list; an empty catalog is reported as an error.
					if (providerFilter === "openai-codex") {
						const accountModels = await refreshModels(targetCandidate.options)
						if (Object.keys(accountModels).length === 0) {
							throw new Error("OpenAI Codex model catalog is unavailable. Sign in to OpenAI Codex again.")
						}
						routerModels[providerFilter] = accountModels
					} else {
						routerModels[providerFilter] = await getModels(targetCandidate.options)
					}
				} catch (error) {
					const errorMessage = error instanceof Error ? error.message : String(error)
					console.error(`Error fetching models for ${providerFilter}:`, error)
					provider.postMessageToWebview({
						type: "singleRouterModelFetchResponse",
						...(message.requestId ? { requestId: message.requestId } : {}), // kilocode_change
						success: false,
						error: errorMessage,
						values: { provider: providerFilter },
					})
				}
			}

			provider.postMessageToWebview({
				type: "routerModels",
				...(message.requestId ? { requestId: message.requestId } : {}), // kilocode_change
				routerModels,
				values: { provider: requestedProvider },
			})
			break
		// kilocode_change end
		case "requestOllamaModels": {
			// Specific handler for Ollama models only.
			const { apiConfiguration: ollamaApiConfig } = await provider.getState()
			const useStoredOllamaSettings = canUseStoredCatalogSettings(message, ollamaApiConfig.apiProvider, "ollama") // kilocode_change
			try {
				const ollamaOptions = {
					provider: "ollama" as const,
					baseUrl:
						typeof message.values?.baseUrl === "string"
							? message.values.baseUrl
							: useStoredOllamaSettings
								? ollamaApiConfig.ollamaBaseUrl
								: undefined,
					apiKey:
						typeof message.values?.apiKey === "string"
							? message.values.apiKey
							: useStoredOllamaSettings
								? ollamaApiConfig.ollamaApiKey
								: undefined,
					numCtx: useStoredOllamaSettings ? ollamaApiConfig.ollamaNumCtx : undefined, // kilocode_change
					allowInsecureTls:
						typeof message.values?.allowInsecureTls === "boolean"
							? message.values.allowInsecureTls
							: useStoredOllamaSettings
								? ollamaApiConfig.allowInsecureTls
								: undefined, // kilocode_change
				}
				// Flush cache and refresh to ensure fresh models.
				await flushModels(ollamaOptions, true)

				const ollamaModels = await getModels(ollamaOptions)

				if (Object.keys(ollamaModels).length > 0) {
					provider.postMessageToWebview({
						type: "ollamaModels",
						ollamaModels: ollamaModels,
						...(message.requestId ? { requestId: message.requestId } : {}),
					})
				}
			} catch (error) {
				// Silently fail - user hasn't configured Ollama yet
				console.debug("Ollama models fetch failed:", error)
			}
			break
		}
		case "requestLmStudioModels": {
			// Specific handler for LM Studio models only.
			const { apiConfiguration: lmStudioApiConfig } = await provider.getState()
			const useStoredLmStudioSettings = canUseStoredCatalogSettings(
				message,
				lmStudioApiConfig.apiProvider,
				"lmstudio",
			) // kilocode_change
			try {
				const lmStudioOptions = {
					provider: "lmstudio" as const,
					baseUrl:
						typeof message.values?.baseUrl === "string"
							? message.values.baseUrl
							: useStoredLmStudioSettings
								? lmStudioApiConfig.lmStudioBaseUrl
								: undefined,
					allowInsecureTls:
						typeof message.values?.allowInsecureTls === "boolean"
							? message.values.allowInsecureTls
							: useStoredLmStudioSettings
								? lmStudioApiConfig.allowInsecureTls
								: undefined, // kilocode_change
				}
				// Flush cache and refresh to ensure fresh models.
				await flushModels(lmStudioOptions, true)

				const lmStudioModels = await getModels(lmStudioOptions)

				if (Object.keys(lmStudioModels).length > 0) {
					provider.postMessageToWebview({
						type: "lmStudioModels",
						...(message.requestId ? { requestId: message.requestId } : {}), // kilocode_change
						lmStudioModels: lmStudioModels,
					})
				}
			} catch (error) {
				// Silently fail - user hasn't configured LM Studio yet.
				console.debug("LM Studio models fetch failed:", error)
			}
			break
		}
		// kilocode_change start: hidden remote providers return local empty responses
		case "requestRooModels": {
			provider.log("[Models] Ignored Roo model request in personal build")
			provider.postMessageToWebview({
				type: "singleRouterModelFetchResponse",
				success: true,
				values: { provider: "roo", models: {} },
			})
			break
		}
		case "requestRooCreditBalance": {
			provider.log("[Models] Ignored Roo credit request in personal build")
			provider.postMessageToWebview({
				type: "rooCreditBalance",
				requestId: message.requestId,
				values: { error: "Roo provider is unavailable in this personal build" },
			})
			break
		}
		// kilocode_change end
		case "requestOpenAiModels": {
			let openAiModels: string[] = []
			let backgroundRefreshPending = false
			const baseUrl = typeof message?.values?.baseUrl === "string" ? message.values.baseUrl : undefined
			const apiKey = typeof message?.values?.apiKey === "string" ? message.values.apiKey : undefined
			const profileId = typeof message?.values?.profileId === "string" ? message.values.profileId.trim() : ""
			const allowInsecureTls = message.values?.allowInsecureTls === true // kilocode_change: never inherit another profile's exception
			const openAiHeaders = Object.entries(message?.values?.openAiHeaders ?? {}).reduce<Record<string, string>>(
				(headers, [headerName, headerValue]) => {
					if (typeof headerValue === "string") {
						headers[headerName] = headerValue
					}

					return headers
				},
				{},
			)

			if (baseUrl && apiKey) {
				const loadModels = async () => {
					const authenticatedModels = await getOpenAiModels(baseUrl, apiKey, openAiHeaders, allowInsecureTls)

					if (authenticatedModels.length > 0) {
						return authenticatedModels
					}

					// Some personal OpenAI-compatible gateways expose /models publicly
					// while rejecting an otherwise valid completion API key on that route.
					provider.log("[Models] Authenticated model catalog was empty; retrying the public catalog")
					const publicHeaders = Object.entries(openAiHeaders).reduce<Record<string, string>>(
						(headers, [headerName, headerValue]) => {
							if (headerName.toLowerCase() !== "authorization") {
								headers[headerName] = headerValue
							}

							return headers
						},
						{},
					)

					return getOpenAiModels(baseUrl, undefined, publicHeaders, allowInsecureTls)
				}

				if (profileId) {
					const identity = { profileId, baseUrl, allowInsecureTls }
					const catalogCache = new OpenAiModelCatalogCache(provider.context.globalState, {
						log: (logMessage) => provider.log(logMessage),
					})

					void catalogCache.purgeLegacyCache()
					const savedModels = catalogCache.get(identity)

					if (savedModels.length > 0) {
						// Return the saved catalog immediately. Network refresh must never freeze the quick selector.
						openAiModels = savedModels
						backgroundRefreshPending = true
						void catalogCache.refresh(identity, loadModels).then((refreshedModels) => {
							provider.log(
								`[Models] OpenAI-compatible catalog refreshed in background with ${refreshedModels.length} models`,
							)
							provider.postMessageToWebview({
								type: "openAiModels",
								openAiModels: refreshedModels,
								requestId: message.requestId,
								values: { backgroundRefresh: true },
							})
						})
					} else {
						openAiModels = await catalogCache.refresh(identity, loadModels)
					}
				} else {
					openAiModels = await loadModels()
				}

				provider.log(`[Models] OpenAI-compatible catalog ready with ${openAiModels.length} models`)
			}

			// kilocode_change start: always finish and correlate quick model catalog requests
			provider.postMessageToWebview({
				type: "openAiModels",
				openAiModels,
				requestId: message.requestId,
				...(backgroundRefreshPending ? { values: { backgroundRefreshPending: true } } : {}),
			})
			// kilocode_change end
			break
		}
		// kilocode_change start: model catalog of a saved profile for pinned search/image settings.
		// Credentials are read on the extension side and never sent to the webview.
		case "requestPinnedProfileModels": {
			const profileId = typeof message.values?.profileId === "string" ? message.values.profileId.trim() : ""
			let openAiModels: string[] = []
			let error: string | undefined
			try {
				if (!profileId) throw new Error("No profile selected.")
				const profile = await provider.providerSettingsManager.getProfile({ id: profileId })
				if (profile.apiProvider !== "openai") throw new Error("The selected profile is not OpenAI-compatible.")
				if (!profile.openAiBaseUrl) throw new Error("The selected profile has no Base URL.")
				const headers = profile.openAiHeaders ?? {}
				const tls = profile.allowInsecureTls === true
				openAiModels = await getOpenAiModels(profile.openAiBaseUrl, profile.openAiApiKey, headers, tls)
				if (openAiModels.length === 0) {
					openAiModels = await getOpenAiModels(profile.openAiBaseUrl, undefined, headers, tls)
				}
			} catch (err) {
				error = err instanceof Error ? err.message : String(err)
			}
			provider.postMessageToWebview({
				type: "openAiModels",
				openAiModels,
				requestId: message.requestId,
				...(error ? { error } : {}),
			})
			break
		}
		// kilocode_change end
		// kilocode_change start: settings "Test" button for the image generation model
		case "testImageGeneration": {
			const values = message.values ?? {}
			const model = typeof values.model === "string" ? values.model.trim() : ""
			let baseUrl = typeof values.baseUrl === "string" ? values.baseUrl : undefined
			let apiKey = typeof values.apiKey === "string" ? values.apiKey : undefined
			let allowInsecureTls = values.allowInsecureTls === true
			let openAiHeaders = Object.entries(values.openAiHeaders ?? {}).reduce<Record<string, string>>(
				(headers, [headerName, headerValue]) => {
					if (typeof headerValue === "string") headers[headerName] = headerValue
					return headers
				},
				{},
			)
			const startedAt = Date.now()
			try {
				if (!model) throw new Error("Select an image generation model first.")
				// A pinned saved profile supplies its own credentials; they never reach the webview.
				const pinnedProfileId = typeof values.profileId === "string" ? values.profileId.trim() : ""
				if (pinnedProfileId) {
					const profile = await provider.providerSettingsManager.getProfile({ id: pinnedProfileId })
					if (profile.apiProvider !== "openai")
						throw new Error("The selected profile is not OpenAI-compatible.")
					baseUrl = profile.openAiBaseUrl
					apiKey = profile.openAiApiKey
					openAiHeaders = profile.openAiHeaders ?? {}
					allowInsecureTls = profile.allowInsecureTls === true
				}
				const { generateOpenAiImage } = await import("../kilocode/image-generation/openAiImageGeneration")
				const result = await generateOpenAiImage(
					{
						apiProvider: "openai",
						openAiBaseUrl: baseUrl,
						openAiApiKey: apiKey,
						openAiHeaders,
						allowInsecureTls,
					},
					model,
					"A small red apple on a white background, simple flat illustration.",
				)
				const mime = result.extension === "jpg" ? "jpeg" : result.extension
				provider.postMessageToWebview({
					type: "imageGenerationTestResult",
					requestId: message.requestId,
					success: true,
					values: {
						model,
						bytes: result.data.length,
						durationMs: Date.now() - startedAt,
						preview: `data:image/${mime};base64,${result.data.toString("base64")}`,
					},
				})
			} catch (error) {
				const errorMessage = error instanceof Error ? error.message : String(error)
				provider.log(`[ImageGeneration] Test failed for model ${model}: ${errorMessage}`)
				provider.postMessageToWebview({
					type: "imageGenerationTestResult",
					requestId: message.requestId,
					success: false,
					error: errorMessage,
					values: { model, durationMs: Date.now() - startedAt },
				})
			}
			break
		}
		// kilocode_change end
		// kilocode_change start: OpenRouter price lookup for an OpenAI-compatible model ID
		case "requestOpenRouterPricing": {
			const modelId = typeof message.values?.modelId === "string" ? message.values.modelId.trim() : ""
			const { ensureOpenRouterPriceCatalog, matchOpenRouterModel } = await import(
				"../../api/providers/kilocode/openrouter-pricing"
			)
			const catalog = await ensureOpenRouterPriceCatalog({ force: message.values?.force === true })
			const match = modelId && catalog ? matchOpenRouterModel(modelId, catalog.entries) : undefined
			provider.postMessageToWebview({
				type: "openRouterPricing",
				requestId: message.requestId,
				success: !!match,
				error: !catalog
					? "OpenRouter price catalog is unavailable"
					: !match
						? `No OpenRouter model matches "${modelId}"`
						: undefined,
				values: { modelId, fetchedAt: catalog?.fetchedAt, match },
			})
			break
		}
		// kilocode_change end
		// kilocode_change start: hidden catalogs cannot initiate provider discovery
		case "requestVsCodeLmModels":
			provider.log("[Models] Ignored VS Code LM model request in personal build")
			provider.postMessageToWebview({ type: "vsCodeLmModels", vsCodeLmModels: [] })
			break
		case "requestHuggingFaceModels":
			provider.log("[Models] Ignored Hugging Face model request in personal build")
			provider.postMessageToWebview({ type: "huggingFaceModels", huggingFaceModels: [] })
			break
		// kilocode_change end
		// kilocode_change start
		case "requestSapAiCoreModels": {
			provider.log("[Models] Ignored SAP AI Core model request in personal build")
			provider.postMessageToWebview({ type: "sapAiCoreModels", sapAiCoreModels: {} })
			break
		}
		case "requestSapAiCoreDeployments": {
			provider.log("[Models] Ignored SAP AI Core deployment request in personal build")
			provider.postMessageToWebview({ type: "sapAiCoreDeployments", sapAiCoreDeployments: {} })
			break
		}
		// kilocode_change end
		case "openImage":
			openImage(message.text!, { values: message.values })
			break
		case "saveImage":
			saveImage(message.dataUri!)
			break
		case "openFile":
			let filePath: string = message.text!
			if (!path.isAbsolute(filePath)) {
				filePath = path.join(getCurrentCwd(), filePath)
			}
			openFile(filePath, message.values as { create?: boolean; content?: string; line?: number })
			break
		case "openMention":
			openMention(getCurrentCwd(), message.text)
			break
		case "openExternal":
			if (message.url) {
				vscode.env.openExternal(vscode.Uri.parse(message.url))
			}
			break
		// kilocode_change start
		case "oca/login": {
			OcaTokenManager.loginWithoutAutoOpen((url: string) => {
				provider.postMessageToWebview({ type: "oca/show-auth-url", url })
			})
				.then(async () => {
					await provider.postMessageToWebview({ type: "oca/login-success" })
				})
				.catch(async (error: unknown) => {
					await provider.postMessageToWebview({
						type: "oca/login-error",
						error: error instanceof Error ? error.message : String(error),
					})
				})
			break
		}
		case "oca/logout": {
			try {
				await OcaTokenManager.logout()
				try {
					await provider.context.secrets.delete("ocaTokenSet")
				} catch {}
				await provider.postMessageToWebview({ type: "oca/logout-success" })
			} catch (error) {
				await provider.postMessageToWebview({
					type: "oca/login-error",
					error: error instanceof Error ? error.message : String(error),
				})
			}
			break
		}
		case "oca/status": {
			try {
				const valid = await OcaTokenManager.getValid()
				await provider.postMessageToWebview({
					type: "oca/status",
					authenticated: !!valid?.access_token,
				})
			} catch {
				await provider.postMessageToWebview({
					type: "oca/status",
					authenticated: false,
				})
			}
			break
		}
		// kilocode_change end
		case "checkpointDiff":
			const result = checkoutDiffPayloadSchema.safeParse(message.payload)

			if (result.success) {
				await provider.getCurrentTask()?.checkpointDiff(result.data)
			}

			break
		// kilocode_change start
		case "seeNewChanges":
			const task = provider.getCurrentTask()
			if (task && message.payload && message.payload) {
				await seeNewChanges(task, (message.payload as SeeNewChangesPayload).commitRange)
			}
			break
		case "tasksByIdRequest": {
			const request = message.payload as TasksByIdRequestPayload
			await provider.postMessageToWebview({
				type: "tasksByIdResponse",
				payload: {
					requestId: request.requestId,
					tasks: provider.getTaskHistory().filter((task) => request.taskIds.includes(task.id)),
				},
			})
			break
		}
		case "taskHistoryRequest": {
			await provider.postMessageToWebview({
				type: "taskHistoryResponse",
				payload: getTaskHistory(
					provider.getTaskHistory(),
					provider.cwd,
					message.payload as TaskHistoryRequestPayload,
				),
			})
			break
		}
		// kilocode_change end
		case "requestCheckpointRestoreApproval": {
			const result = requestCheckpointRestoreApprovalPayloadSchema.safeParse(message.payload)

			if (result.success) {
				const { commitHash, checkpointTs, messagesToRemove, confirmationText } = result.data
				const task = provider.getCurrentTask()

				if (task) {
					const askMessage = {
						ts: Date.now(),
						type: "ask" as const,
						ask: "checkpoint_restore" as const,
						text: JSON.stringify({
							commitHash,
							checkpointTs,
							messagesToRemove,
							confirmationText,
						}),
					}

					task.clineMessages.push(askMessage)
					await provider.postStateToWebview()
				}
			}

			break
		}
		case "checkpointRestore": {
			const result = checkoutRestorePayloadSchema.safeParse(message.payload)

			if (result.success) {
				await provider.cancelTask()

				try {
					// kilocode_change: large task histories take longer than 3s to reload.
					await pWaitFor(() => provider.getCurrentTask()?.isInitialized === true, { timeout: 30_000 })
				} catch (error) {
					vscode.window.showErrorMessage(t("common:errors.checkpoint_timeout"))
				}

				try {
					await provider.getCurrentTask()?.checkpointRestore(result.data)
				} catch (error) {
					vscode.window.showErrorMessage(t("common:errors.checkpoint_failed"))
				}
			}

			break
		}
		case "cancelTask":
			await provider.cancelTask()
			break
		// kilocode_change start
		case "checkTaskActivity":
			await provider.postTaskActivity(message.text)
			break
		case "recoverStalledTask":
			await provider.recoverStalledTask(message.text)
			break
		// kilocode_change end
		case "cancelAutoApproval":
			// Cancel any pending auto-approval timeout for the current task
			provider.getCurrentTask()?.cancelAutoApprovalTimeout()
			break
		case "killBrowserSession":
			{
				const task = provider.getCurrentTask()
				if (task?.browserSession) {
					await task.browserSession.closeBrowser()
					await provider.postStateToWebview()
				}
			}
			break
		case "openBrowserSessionPanel":
			{
				// Toggle the Browser Session panel (open if closed, close if open)
				const panelManager = BrowserSessionPanelManager.getInstance(provider)
				await panelManager.toggle()
			}
			break
		case "showBrowserSessionPanelAtStep":
			{
				const panelManager = BrowserSessionPanelManager.getInstance(provider)

				// If this is a launch action, reset the manual close flag
				if (message.isLaunchAction) {
					panelManager.resetManualCloseFlag()
				}

				// Show panel if:
				// 1. Manual click (forceShow) - always show
				// 2. Launch action - always show and reset flag
				// 3. Auto-open for non-launch action - only if user hasn't manually closed
				if (message.forceShow || message.isLaunchAction || panelManager.shouldAllowAutoOpen()) {
					// Ensure panel is shown and populated
					await panelManager.show()

					// Navigate to a specific step if provided
					// For launch actions: navigate to step 0
					// For manual clicks: navigate to the clicked step
					// For auto-opens of regular actions: don't navigate, let BrowserSessionRow's
					// internal auto-advance logic handle it (only advances if user is on most recent step)
					if (typeof message.stepIndex === "number" && message.stepIndex >= 0) {
						await panelManager.navigateToStep(message.stepIndex)
					}
				}
			}
			break
		case "refreshBrowserSessionPanel":
			{
				// Re-send the latest browser session snapshot to the panel
				const panelManager = BrowserSessionPanelManager.getInstance(provider)
				const task = provider.getCurrentTask()
				if (task) {
					const messages = task.clineMessages || []
					const browserSessionStartIndex = messages.findIndex(
						(m) =>
							m.ask === "browser_action_launch" ||
							(m.say === "browser_session_status" && m.text?.includes("opened")),
					)
					const browserSessionMessages =
						browserSessionStartIndex !== -1 ? messages.slice(browserSessionStartIndex) : []
					const isBrowserSessionActive = task.browserSession?.isSessionActive() ?? false
					await panelManager.updateBrowserSession(browserSessionMessages, isBrowserSessionActive)
				}
			}
			break
		case "allowedCommands": {
			// Validate and sanitize the commands array
			const commands = message.commands ?? []
			const validCommands = Array.isArray(commands)
				? commands.filter((cmd) => typeof cmd === "string" && cmd.trim().length > 0)
				: []

			await updateGlobalState("allowedCommands", validCommands)

			// Also update workspace settings.
			await vscode.workspace
				.getConfiguration(Package.name)
				.update("allowedCommands", validCommands, vscode.ConfigurationTarget.Global)

			break
		}
		case "deniedCommands": {
			// Validate and sanitize the commands array
			const commands = message.commands ?? []
			const validCommands = Array.isArray(commands)
				? commands.filter((cmd) => typeof cmd === "string" && cmd.trim().length > 0)
				: []

			await updateGlobalState("deniedCommands", validCommands)

			// Also update workspace settings.
			await vscode.workspace
				.getConfiguration(Package.name)
				.update("deniedCommands", validCommands, vscode.ConfigurationTarget.Global)

			break
		}
		case "openCustomModesSettings": {
			const customModesFilePath = await provider.customModesManager.getCustomModesFilePath()

			if (customModesFilePath) {
				openFile(customModesFilePath)
			}

			break
		}
		case "openKeyboardShortcuts": {
			// Open VSCode keyboard shortcuts settings and optionally filter to show the Roo Code commands
			const searchQuery = message.text || ""
			if (searchQuery) {
				// Open with a search query pre-filled
				await vscode.commands.executeCommand("workbench.action.openGlobalKeybindings", searchQuery)
			} else {
				// Just open the keyboard shortcuts settings
				await vscode.commands.executeCommand("workbench.action.openGlobalKeybindings")
			}
			break
		}
		case "openMcpSettings": {
			const mcpSettingsFilePath = await provider.getMcpHub()?.getMcpSettingsFilePath()

			if (mcpSettingsFilePath) {
				openFile(mcpSettingsFilePath)
			}

			break
		}
		case "openProjectMcpSettings": {
			if (!vscode.workspace.workspaceFolders?.length) {
				vscode.window.showErrorMessage(t("common:errors.no_workspace"))
				return
			}

			const workspaceFolder = getCurrentCwd()
			const rooDir = path.join(workspaceFolder, ".kilocode")
			const mcpPath = path.join(rooDir, "mcp.json")

			try {
				await fs.mkdir(rooDir, { recursive: true })
				const exists = await fileExistsAtPath(mcpPath)

				if (!exists) {
					await safeWriteJson(mcpPath, { mcpServers: {} })
				}

				openFile(mcpPath)
			} catch (error) {
				vscode.window.showErrorMessage(t("mcp:errors.create_json", { error: `${error}` }))
			}

			break
		}
		case "deleteMcpServer": {
			if (!message.serverName) {
				break
			}

			try {
				provider.log(`Attempting to delete MCP server: ${message.serverName}`)
				await provider.getMcpHub()?.deleteServer(message.serverName, message.source as "global" | "project")
				provider.log(`Successfully deleted MCP server: ${message.serverName}`)

				// Refresh the webview state
				await provider.postStateToWebview()
			} catch (error) {
				const errorMessage = error instanceof Error ? error.message : String(error)
				provider.log(`Failed to delete MCP server: ${errorMessage}`)
				// Error messages are already handled by McpHub.deleteServer
			}
			break
		}
		case "restartMcpServer": {
			try {
				await provider.getMcpHub()?.restartConnection(message.text!, message.source as "global" | "project")
			} catch (error) {
				provider.log(
					`Failed to retry connection for ${message.text}: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`,
				)
			}
			break
		}
		// kilocode_change start: MCP OAuth sign-in handler
		case "mcpServerOAuthSignIn": {
			try {
				const mcpHub = provider.getMcpHub()
				if (!mcpHub) {
					provider.log("MCP Hub not available for OAuth sign-in")
					break
				}
				if (!message.serverName) {
					provider.log("Server name required for OAuth sign-in")
					break
				}
				// Trigger OAuth flow for the specified server
				await mcpHub.initiateOAuthSignIn(message.serverName, message.source as "global" | "project")
			} catch (error) {
				provider.log(
					`Failed to initiate OAuth sign-in for ${message.serverName}: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`,
				)
				vscode.window.showErrorMessage(t("mcp:errors.oauth_signin_failed"))
			}
			break
		}
		// kilocode_change end
		// kilocode_change start: server-level auto-approval is an explicit, source-scoped opt-in.
		case "toggleServerAlwaysAllow": {
			if (
				!message.serverName ||
				(message.source !== "global" && message.source !== "project") ||
				typeof message.alwaysAllow !== "boolean"
			)
				break
			try {
				await provider
					.getMcpHub()
					?.toggleServerAlwaysAllow(message.serverName, message.source, message.alwaysAllow)
				await provider.postStateToWebview()
			} catch (error) {
				provider.log(
					`Failed to update MCP server auto-approval: ${error instanceof Error ? error.message : String(error)}`,
				)
				vscode.window.showErrorMessage(
					`Failed to save MCP auto-approval: ${error instanceof Error ? error.message : String(error)}`,
				)
			}
			break
		}
		// kilocode_change end
		case "toggleToolAlwaysAllow": {
			try {
				await provider
					.getMcpHub()
					?.toggleToolAlwaysAllow(
						message.serverName!,
						message.source as "global" | "project",
						message.toolName!,
						Boolean(message.alwaysAllow),
					)
			} catch (error) {
				provider.log(
					`Failed to toggle auto-approve for tool ${message.toolName}: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`,
				)
			}
			break
		}
		case "toggleToolEnabledForPrompt": {
			try {
				await provider
					.getMcpHub()
					?.toggleToolEnabledForPrompt(
						message.serverName!,
						message.source as "global" | "project",
						message.toolName!,
						Boolean(message.isEnabled),
					)
			} catch (error) {
				provider.log(
					`Failed to toggle enabled for prompt for tool ${message.toolName}: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`,
				)
			}
			break
		}
		case "toggleMcpServer": {
			try {
				await provider
					.getMcpHub()
					?.toggleServerDisabled(
						message.serverName!,
						message.disabled!,
						message.source as "global" | "project",
					)
			} catch (error) {
				provider.log(
					`Failed to toggle MCP server ${message.serverName}: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`,
				)
			}
			break
		}
		case "enableMcpServerCreation":
			await updateGlobalState("enableMcpServerCreation", message.bool ?? true)
			await provider.postStateToWebview()
			break
		// kilocode_change begin
		case "openGlobalKeybindings":
			vscode.commands.executeCommand(
				"workbench.action.openGlobalKeybindings",
				message.text ?? "ivol-code-agent-5.",
			)
			break
		case "showSystemNotification":
			const isSystemNotificationsEnabled = getGlobalState("systemNotificationsEnabled") ?? true
			if (!isSystemNotificationsEnabled && !message.alwaysAllow) {
				break
			}
			if (message.notificationOptions) {
				showSystemNotification(message.notificationOptions)
			}
			break
		case "systemNotificationsEnabled":
			const systemNotificationsEnabled = message.bool ?? true
			await updateGlobalState("systemNotificationsEnabled", systemNotificationsEnabled)
			await provider.postStateToWebview()
			break
		case "openInBrowser":
			// kilocode_change: switchToPreRelease is intentionally unavailable in personal builds
			if (message.url) {
				vscode.env.openExternal(vscode.Uri.parse(message.url))
			}
			break
		// kilocode_change end
		case "remoteControlEnabled":
			vscode.window.showInformationMessage("Remote cloud control is disabled in IVOL Code Agent 5.")
			break

		case "taskSyncEnabled":
			vscode.window.showInformationMessage("Cloud task sync is disabled in IVOL Code Agent 5.")
			break

		case "refreshAllMcpServers": {
			const mcpHub = provider.getMcpHub()

			if (mcpHub) {
				await mcpHub.refreshAllConnections()
			}

			break
		}

		case "ttsEnabled":
			const ttsEnabled = message.bool ?? true
			await updateGlobalState("ttsEnabled", ttsEnabled)
			setTtsEnabled(ttsEnabled)
			await provider.postStateToWebview()
			break
		case "ttsSpeed":
			const ttsSpeed = message.value ?? 1.0
			await updateGlobalState("ttsSpeed", ttsSpeed)
			setTtsSpeed(ttsSpeed)
			await provider.postStateToWebview()
			break
		case "playTts":
			if (message.text) {
				playTts(message.text, {
					onStart: () => provider.postMessageToWebview({ type: "ttsStart", text: message.text }),
					onStop: () => provider.postMessageToWebview({ type: "ttsStop", text: message.text }),
				})
			}

			break
		case "stopTts":
			stopTts()
			break

		// kilocode_change start: launch does not grant browser access and is never auto-approved.
		case "launchPersonalBrowser": {
			try {
				if (message.text !== "chrome-extension" && message.text !== "browseros")
					throw new Error("Select a personal browser mode first")
				const { launchPersonalBrowser } = await import("../../services/browser/kilocode/BrowserLauncher")
				const launched = await launchPersonalBrowser(message.text)
				await provider.postMessageToWebview({
					type: "personalBrowserLaunchResult",
					success: true,
					text: launched ? "launched" : "cancelled",
				})
			} catch (error) {
				await provider.postMessageToWebview({
					type: "personalBrowserLaunchResult",
					success: false,
					text: error instanceof Error ? error.message : String(error),
				})
			}
			break
		}
		// kilocode_change end
		// kilocode_change start: BrowserOS grants are never controlled by model auto-approval.
		case "browserOSAccess": {
			const hub = provider.getMcpHub()
			try {
				if (!hub) throw new Error("MCP is not available")
				switch (message.text) {
					// kilocode_change start: one button prepares the browser and requests task permission.
					case "connectAndGrant": {
						if (browserOSConnectRequests.has(provider))
							throw new Error("Browser connection is already in progress")
						// The explicit action also stores the checkbox, so the choice survives without pressing Save.
						const allowTaskActions =
							typeof message.values?.allowTaskActions === "boolean"
								? message.values.allowTaskActions
								: provider.contextProxy.getValue("browserOSAllowTaskActions") === true
						const request = {}
						browserOSConnectRequests.set(provider, request)
						const isCurrent = () =>
							browserOSConnectRequests.get(provider) === request &&
							provider.contextProxy.getValue("browserMode") === "browseros"
						try {
							await provider.contextProxy.setValue("browserMode", "browseros")
							await provider.contextProxy.setValue("browserOSAllowTaskActions", allowTaskActions)
							await provider.postStateToWebview()
							const { connectBrowserOSForTask } = await import(
								"../../services/browser/kilocode/BrowserOSConnectFlow"
							)
							const { launchPersonalBrowser } = await import(
								"../../services/browser/kilocode/BrowserLauncher"
							)
							const setup = await connectBrowserOSForTask({
								isCurrent,
								connect: () =>
									hub.prepareSelectedBrowserOSConnection(message.serverName, message.source),
								launch: () => launchPersonalBrowser("browseros", isCurrent),
								progress: async (stage) => {
									await provider.postMessageToWebview({
										type: "browserOSAccessResult",
										success: true,
										text: hub.browserOSAccess.getStatus(),
										values: { stage, busy: true },
									})
								},
								grant: async (connection) => {
									await hub.grantBrowserOSAccess(
										connection.serverName,
										async () => {
											if (!isCurrent()) return false
											const allow = t("mcp:browserOS.allow")
											const answer = await vscode.window.showWarningMessage(
												t(
													allowTaskActions
														? "mcp:browserOS.permissionTaskActions"
														: "mcp:browserOS.permission",
													{ serverName: connection.serverName },
												),
												{ modal: true },
												allow,
											)
											return answer === allow && isCurrent()
										},
										connection.source,
										allowTaskActions,
									)
								},
							})
							await provider.postMessageToWebview({
								type: "browserOSAccessResult",
								success: true,
								text: hub.browserOSAccess.getStatus(),
								values: {
									busy: false,
									stage: setup ? "ready" : "cancelled",
									serverName: setup?.serverName,
									source: setup?.source,
								},
							})
						} finally {
							if (browserOSConnectRequests.get(provider) === request)
								browserOSConnectRequests.delete(provider)
						}
						return
					}
					// kilocode_change end
					// kilocode_change start: the built-in browser server is configured by IVOL, not by hand.
					case "connect": {
						const setup = await hub.ensureBrowserOSConnection()
						await provider.postMessageToWebview({
							type: "browserOSAccessResult",
							success: true,
							text: hub.browserOSAccess.getStatus(),
							values: {
								serverName: setup.serverName,
								source: setup.source,
								endpoint: setup.endpoint,
								changed: setup.changes.length > 0,
							},
						})
						return
					}
					// kilocode_change end
					case "grant": {
						const serverName = message.serverName || "browseros-neo"
						await hub.grantBrowserOSAccess(
							serverName,
							async () => {
								const allow = t("mcp:browserOS.allow")
								return (
									(await vscode.window.showWarningMessage(
										t("mcp:browserOS.permission", { serverName }),
										{ modal: true },
										allow,
									)) === allow
								)
							},
							message.source,
						)
						break
					}
					case "pause":
						browserOSConnectRequests.delete(provider) // kilocode_change
						hub.cancelBrowserOSPreparation?.() // kilocode_change: a pending dialog cannot undo manual pause
						if (hub.browserOSAccess.getStatus() === "awaitingPermission") hub.browserOSAccess.revoke()
						else hub.browserOSAccess.pause()
						await hub.blockBrowserTaskPermission?.() // kilocode_change: pause survives window reload.
						break
					case "resume":
						hub.browserOSAccess.resume()
						break
					case "revokeTask": // kilocode_change: stale toolbar messages must not revoke another task.
						if (!message.taskId || provider.getCurrentTask()?.taskId !== message.taskId) return
						browserOSConnectRequests.delete(provider)
						await hub.revokeBrowserTaskPermission(message.taskId)
						break
					case "revoke":
						browserOSConnectRequests.delete(provider) // kilocode_change: cancel pending launch/setup/grant
						await hub.revokeBrowserTaskPermission() // kilocode_change
						break
					case "status":
						break
					default:
						throw new Error("Unknown BrowserOS access action")
				}
				await provider.postMessageToWebview({
					type: "browserOSAccessResult",
					success: true,
					text: hub.browserOSAccess.getStatus(),
				})
			} catch (error) {
				await provider.postMessageToWebview({
					type: "browserOSAccessResult",
					success: false,
					text: error instanceof Error ? error.message : String(error),
				})
			}
			break
		}
		// kilocode_change end
		// kilocode_change start: pairing credentials only cross the trusted settings channel.
		case "pairChromeConnector": {
			const { chromeConnector } = await import("../../services/browser/kilocode/ChromeConnector")
			try {
				const text = await chromeConnector.startPairing()
				await provider.postMessageToWebview({ type: "chromeConnectorResult", success: true, text })
			} catch {
				await provider.postMessageToWebview({
					type: "chromeConnectorResult",
					success: false,
					text: "Could not start Chrome pairing.",
				})
			}
			break
		}
		case "chromeControl": {
			const { chromeConnector } = await import("../../services/browser/kilocode/ChromeConnector")
			try {
				if (message.text !== "status" && provider.context.globalState.get("browserMode") !== "chrome-extension")
					throw new Error("Select personal Chrome before changing browser control")
				if (message.text === "pause") await chromeConnector.pause()
				else if (message.text === "resume") {
					const allow = t("mcp:browserOS.allow")
					await chromeConnector.resume(
						async () =>
							(await vscode.window.showWarningMessage(
								t("mcp:chromeControl.resumePermission"),
								{ modal: true },
								allow,
							)) === allow,
						() => provider.context.globalState.get("browserMode") === "chrome-extension",
					)
				} else if (message.text !== "status") throw new Error("Unknown Chrome control action")
				await provider.postMessageToWebview({
					type: "chromeConnectorResult",
					success: true,
					text: chromeConnector.getStatus(),
				})
			} catch (error) {
				await provider.postMessageToWebview({
					type: "chromeConnectorResult",
					success: false,
					text: error instanceof Error ? error.message : String(error),
				})
			}
			break
		}
		case "stopChromeConnector": {
			const { chromeConnector } = await import("../../services/browser/kilocode/ChromeConnector")
			await chromeConnector.stop()
			await provider.postMessageToWebview({
				type: "chromeConnectorResult",
				success: true,
				text: chromeConnector.getStatus(),
			})
			break
		}
		// kilocode_change end
		case "testBrowserConnection":
			// If no text is provided, try auto-discovery
			if (!message.text) {
				// Use testBrowserConnection for auto-discovery
				const chromeHostUrl = await discoverChromeHostUrl()

				if (chromeHostUrl) {
					// Send the result back to the webview
					await provider.postMessageToWebview({
						type: "browserConnectionResult",
						success: !!chromeHostUrl,
						text: `Auto-discovered and tested connection to Chrome: ${chromeHostUrl}`,
						values: { endpoint: chromeHostUrl },
					})
				} else {
					await provider.postMessageToWebview({
						type: "browserConnectionResult",
						success: false,
						text: "No Chrome instances found on the network. Make sure Chrome is running with remote debugging enabled (--remote-debugging-port=9222).",
					})
				}
			} else {
				// Test the provided URL
				const customHostUrl = message.text
				const hostIsValid = await tryChromeHostUrl(message.text)

				// Send the result back to the webview
				await provider.postMessageToWebview({
					type: "browserConnectionResult",
					success: hostIsValid,
					text: hostIsValid
						? `Successfully connected to Chrome: ${customHostUrl}`
						: "Failed to connect to Chrome",
				})
			}
			break
		// kilocode_change start
		case "morphApiKey":
			await updateGlobalState("morphApiKey", message.text)
			await provider.postStateToWebview()
			break
		case "fastApplyModel": {
			const nextModel = fastApplyModelSchema.safeParse(message.text).data ?? "auto"
			await updateGlobalState("fastApplyModel", nextModel)
			await provider.postStateToWebview()
			break
		}
		case "fastApplyApiProvider": {
			const parsedProvider = fastApplyApiProviderSchema.safeParse(message.text).data ?? "current"
			const nextProvider = parsedProvider === "kilocode" ? "current" : parsedProvider
			await updateGlobalState("fastApplyApiProvider", nextProvider)
			await provider.postStateToWebview()
			break
		}
		// kilocode_change end
		case "updateVSCodeSetting": {
			const { setting, value } = message

			if (setting !== undefined && value !== undefined) {
				if (ALLOWED_VSCODE_SETTINGS.has(setting)) {
					await vscode.workspace.getConfiguration().update(setting, value, true)
				} else {
					vscode.window.showErrorMessage(`Cannot update restricted VSCode setting: ${setting}`)
				}
			}

			break
		}
		case "getVSCodeSetting":
			const { setting } = message

			if (setting) {
				try {
					await provider.postMessageToWebview({
						type: "vsCodeSetting",
						setting,
						value: vscode.workspace.getConfiguration().get(setting),
					})
				} catch (error) {
					console.error(`Failed to get VSCode setting ${message.setting}:`, error)

					await provider.postMessageToWebview({
						type: "vsCodeSetting",
						setting,
						error: `Failed to get setting: ${error.message}`,
						value: undefined,
					})
				}
			}

			break

		case "mode":
			// kilocode_change: pass reviewScope option to skip scope dialog when starting review from completion suggestion
			await provider.handleModeSwitch(message.text as Mode, {
				reviewScope: message.reviewScope,
			})
			break
		case "updatePrompt":
			if (message.promptMode && message.customPrompt !== undefined) {
				const existingPrompts = getGlobalState("customModePrompts") ?? {}
				const updatedPrompts = { ...existingPrompts, [message.promptMode]: message.customPrompt }
				await updateGlobalState("customModePrompts", updatedPrompts)
				const currentState = await provider.getStateToPostToWebview()
				const stateWithPrompts = {
					...currentState,
					customModePrompts: updatedPrompts,
					hasOpenedModeSelector: currentState.hasOpenedModeSelector ?? false,
				}
				provider.postMessageToWebview({ type: "state", state: stateWithPrompts })

				if (TelemetryService.hasInstance()) {
					// Determine which setting was changed by comparing objects
					const oldPrompt = existingPrompts[message.promptMode] || {}
					const newPrompt = message.customPrompt
					const changedSettings = Object.keys(newPrompt).filter(
						(key) =>
							JSON.stringify((oldPrompt as Record<string, unknown>)[key]) !==
							JSON.stringify((newPrompt as Record<string, unknown>)[key]),
					)

					if (changedSettings.length > 0) {
						TelemetryService.instance.captureModeSettingChanged(changedSettings[0])
					}
				}
			}
			break
		case "deleteMessage": {
			if (!provider.getCurrentTask()) {
				await vscode.window.showErrorMessage(t("common:errors.message.no_active_task_to_delete"))
				break
			}

			if (typeof message.value !== "number" || !message.value) {
				await vscode.window.showErrorMessage(t("common:errors.message.invalid_timestamp_for_deletion"))
				break
			}

			await handleMessageModificationsOperation(message.value, "delete")
			break
		}
		case "submitEditedMessage": {
			if (
				provider.getCurrentTask() &&
				typeof message.value === "number" &&
				message.value &&
				message.editedMessageContent
			) {
				await handleMessageModificationsOperation(
					message.value,
					"edit",
					message.editedMessageContent,
					message.images,
				)
			}
			break
		}

		case "hasOpenedModeSelector":
			await updateGlobalState("hasOpenedModeSelector", message.bool ?? true)
			await provider.postStateToWebview()
			break
		// kilocode_change start
		case "hasCompletedOnboarding":
			await updateGlobalState("hasCompletedOnboarding", message.bool ?? true)
			await provider.postStateToWebview()
			break
		case "kiloCodeImageApiKey":
			await provider.contextProxy.setValue("kiloCodeImageApiKey", message.text)
			await provider.postStateToWebview()
			break
		case "showAutoApproveMenu":
			await updateGlobalState("showAutoApproveMenu", message.bool ?? true)
			await provider.postStateToWebview()
			break
		case "showTaskTimeline":
			await updateGlobalState("showTaskTimeline", message.bool ?? false)
			await provider.postStateToWebview()
			break
		case "sendMessageOnEnter":
			await updateGlobalState("sendMessageOnEnter", message.bool ?? false)
			await provider.postStateToWebview()
			break
		// kilocode_change end
		case "showTimestamps":
			await updateGlobalState("showTimestamps", message.bool ?? false)
			await provider.postStateToWebview()
			break
		// kilocode_change start
		case "showDiffStats":
			await updateGlobalState("showDiffStats", message.bool ?? true)
			await provider.postStateToWebview()
			break
		// kilocode_change end
		case "hideCostBelowThreshold":
			await updateGlobalState("hideCostBelowThreshold", message.value)
			await provider.postStateToWebview()
			break
		case "allowVeryLargeReads":
			await updateGlobalState("allowVeryLargeReads", message.bool ?? false)
			await provider.postStateToWebview()
			break
		// kilocode_change end

		case "setReasoningBlockCollapsed":
			await updateGlobalState("reasoningBlockCollapsed", message.bool ?? true)
			// No need to call postStateToWebview here as the UI already updated optimistically
			break
		case "setHistoryPreviewCollapsed":
			await updateGlobalState("historyPreviewCollapsed", message.bool ?? false)
			// No need to call postStateToWebview here as the UI already updated optimistically
			break
		case "toggleApiConfigPin":
			if (message.text) {
				const currentPinned = getGlobalState("pinnedApiConfigs") ?? {}
				const updatedPinned: Record<string, boolean> = { ...currentPinned }

				if (currentPinned[message.text]) {
					delete updatedPinned[message.text]
				} else {
					updatedPinned[message.text] = true
				}

				await updateGlobalState("pinnedApiConfigs", updatedPinned)
				await provider.postStateToWebview()
			}
			break
		case "enhancementApiConfigId":
			await updateGlobalState("enhancementApiConfigId", message.text)
			await provider.postStateToWebview()
			break
		// kilocode_change start - commitMessageApiConfigId
		case "commitMessageApiConfigId":
			await updateGlobalState("commitMessageApiConfigId", message.text)
			await provider.postStateToWebview()
			break
		// kilocode_change end - commitMessageApiConfigId
		// kilocode_change start - terminalCommandApiConfigId
		case "terminalCommandApiConfigId":
			await updateGlobalState("terminalCommandApiConfigId", message.text)
			await provider.postStateToWebview()
			break
		// kilocode_change end - terminalCommandApiConfigId
		// kilocode_change start - ghostServiceSettings
		case "ghostServiceSettings":
			if (!message.values) {
				return
			}
			// Validate ghostServiceSettings structure
			const validatedSettings = autocompleteServiceSettingsSchema.parse(message.values)
			await updateGlobalState("ghostServiceSettings", validatedSettings)
			await provider.postStateToWebview()
			vscode.commands.executeCommand("ivol-code-agent-5.autocomplete.reload")
			break
		case "snoozeAutocomplete":
			if (typeof message.value === "number" && message.value > 0) {
				await AutocompleteServiceManager.getInstance()?.snooze(message.value)
			} else {
				await AutocompleteServiceManager.getInstance()?.unsnooze()
			}
			break
		// kilocode_change end
		// kilocode_change start: AI gatekeeper for YOLO mode
		case "yoloGatekeeperApiConfigId":
			await updateGlobalState("yoloGatekeeperApiConfigId", message.text)
			await provider.postStateToWebview()
			break
		// kilocode_change end
		case "updateCondensingPrompt":
			// Store the condensing prompt in customSupportPrompts["CONDENSE"]
			// instead of customCondensingPrompt.
			const currentSupportPrompts = getGlobalState("customSupportPrompts") ?? {}
			const updatedSupportPrompts = { ...currentSupportPrompts, CONDENSE: message.text }
			await updateGlobalState("customSupportPrompts", updatedSupportPrompts)
			// Also update the old field for backward compatibility during migration.
			await updateGlobalState("customCondensingPrompt", message.text)
			await provider.postStateToWebview()
			break
		case "autoApprovalEnabled":
			await updateGlobalState("autoApprovalEnabled", message.bool ?? false)
			await provider.postStateToWebview()
			break
		// kilocode_change start: current project's auto-approve choices become every project's default
		case "saveAutoApproveForAllProjects":
			await provider.contextProxy.saveAutoApproveForAllProjects()
			await provider.postStateToWebview()
			break
		// kilocode_change end
		// kilocode_change start: yolo mode
		case "yoloMode":
		case "startYoloModeTimer":
			try {
				await updateYoloMode(
					provider.contextProxy,
					message.type === "startYoloModeTimer"
						? { type: "timer", minutes: message.value }
						: { type: "toggle", enabled: message.bool === true },
				)
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error)
				provider.log(`[YOLO] Settings change failed: ${detail}`)
				void vscode.window.showErrorMessage(t("kilocode:yoloTimer.saveFailed", { error: detail }))
			} finally {
				await provider.postStateToWebview()
			}
			break
		// kilocode_change end
		case "enhancePrompt":
			if (message.text) {
				try {
					const state = await provider.getState()

					const {
						apiConfiguration,
						customSupportPrompts,
						listApiConfigMeta = [],
						enhancementApiConfigId,
						includeTaskHistoryInEnhance,
					} = state

					const currentCline = provider.getCurrentTask()

					const result = await MessageEnhancer.enhanceMessage({
						text: message.text,
						apiConfiguration,
						customSupportPrompts,
						listApiConfigMeta,
						enhancementApiConfigId,
						includeTaskHistoryInEnhance,
						currentClineMessages: currentCline?.clineMessages,
						providerSettingsManager: provider.providerSettingsManager,
					})

					if (result.success && result.enhancedText) {
						MessageEnhancer.captureTelemetry(currentCline?.taskId, includeTaskHistoryInEnhance)
						await provider.postMessageToWebview({ type: "enhancedPrompt", text: result.enhancedText })
					} else {
						throw new Error(result.error || "Unknown error")
					}
				} catch (error) {
					provider.log(
						`Error enhancing prompt: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`,
					)

					TelemetryService.instance.captureException(error, { context: "enhance_prompt" }) // kilocode_change
					vscode.window.showErrorMessage(t("common:errors.enhance_prompt"))
					await provider.postMessageToWebview({ type: "enhancedPrompt" })
				}
			}
			break
		case "getSystemPrompt":
			try {
				const systemPrompt = await generateSystemPrompt(provider, message)

				await provider.postMessageToWebview({
					type: "systemPrompt",
					text: systemPrompt,
					mode: message.mode,
				})
			} catch (error) {
				provider.log(
					`Error getting system prompt:  ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`,
				)
				vscode.window.showErrorMessage(t("common:errors.get_system_prompt"))
			}
			break
		case "copySystemPrompt":
			try {
				const systemPrompt = await generateSystemPrompt(provider, message)

				await vscode.env.clipboard.writeText(systemPrompt)
				await vscode.window.showInformationMessage(t("common:info.clipboard_copy"))
			} catch (error) {
				provider.log(
					`Error getting system prompt:  ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`,
				)
				vscode.window.showErrorMessage(t("common:errors.get_system_prompt"))
			}
			break
		case "searchCommits": {
			const cwd = getCurrentCwd()
			if (cwd) {
				try {
					const commits = await searchCommits(message.query || "", cwd)
					await provider.postMessageToWebview({
						type: "commitSearchResults",
						commits,
					})
				} catch (error) {
					provider.log(
						`Error searching commits: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`,
					)
					vscode.window.showErrorMessage(t("common:errors.search_commits"))
				}
			}
			break
		}
		// kilocode_change start
		case "showFeedbackOptions": {
			const githubIssuesText = t("common:feedback.githubIssues")

			const answer = await vscode.window.showInformationMessage(
				t("common:feedback.description"),
				{ modal: true },
				githubIssuesText,
			)

			if (answer === githubIssuesText) {
				await vscode.env.openExternal(vscode.Uri.parse("https://github.com/oiv-an/ivol-code-agent-5/issues"))
			}
			break
		}
		// kilocode_change end
		case "searchFiles": {
			const workspacePath = getCurrentCwd()

			if (!workspacePath) {
				// Handle case where workspace path is not available
				await provider.postMessageToWebview({
					type: "fileSearchResults",
					results: [],
					requestId: message.requestId,
					error: "No workspace path available",
				})
				break
			}
			try {
				// Call file search service with query from message
				const results = await searchWorkspaceFiles(
					message.query || "",
					workspacePath,
					20, // Use default limit, as filtering is now done in the backend
				)

				// Get the RooIgnoreController from the current task, or create a new one
				const currentTask = provider.getCurrentTask()
				let rooIgnoreController = currentTask?.rooIgnoreController
				let tempController: RooIgnoreController | undefined

				// If no current task or no controller, create a temporary one
				if (!rooIgnoreController) {
					tempController = new RooIgnoreController(workspacePath)
					await tempController.initialize()
					rooIgnoreController = tempController
				}

				try {
					// Get showRooIgnoredFiles setting from state
					const { showRooIgnoredFiles = false } = (await provider.getState()) ?? {}

					// Filter results using RooIgnoreController if showRooIgnoredFiles is false
					let filteredResults = results
					if (!showRooIgnoredFiles && rooIgnoreController) {
						const allowedPaths = rooIgnoreController.filterPaths(results.map((r) => r.path))
						filteredResults = results.filter((r) => allowedPaths.includes(r.path))
					}

					// Send results back to webview
					await provider.postMessageToWebview({
						type: "fileSearchResults",
						results: filteredResults,
						requestId: message.requestId,
					})
				} finally {
					// Dispose temporary controller to prevent resource leak
					tempController?.dispose()
				}
			} catch (error) {
				const errorMessage = error instanceof Error ? error.message : String(error)

				// Send error response to webview
				await provider.postMessageToWebview({
					type: "fileSearchResults",
					results: [],
					error: errorMessage,
					requestId: message.requestId,
				})
			}
			break
		}
		case "updateTodoList": {
			const payload = message.payload as { todos?: any[] }
			const todos = payload?.todos
			if (Array.isArray(todos)) {
				setPendingTodoList(provider.getCurrentTask(), todos) // kilocode_change: edit only this task's pending approval.
			}
			break
		}
		case "refreshCustomTools": {
			try {
				const toolDirs = getRooDirectoriesForCwd(getCurrentCwd()).map((dir) => path.join(dir, "tools"))
				await customToolRegistry.loadFromDirectories(toolDirs)

				await provider.postMessageToWebview({
					type: "customToolsResult",
					tools: customToolRegistry.getAllSerialized(),
				})
			} catch (error) {
				await provider.postMessageToWebview({
					type: "customToolsResult",
					tools: [],
					error: error instanceof Error ? error.message : String(error),
				})
			}

			break
		}
		case "saveApiConfiguration":
			if (message.text && message.apiConfiguration) {
				try {
					await provider.providerSettingsManager.saveConfig(message.text, message.apiConfiguration)
					const listApiConfig = await provider.providerSettingsManager.listConfig()
					await updateGlobalState("listApiConfigMeta", listApiConfig)
					vscode.commands.executeCommand("ivol-code-agent-5.autocomplete.reload") // kilocode_change: Reload autocomplete model when API provider settings change
				} catch (error) {
					provider.log(
						`Error save api configuration: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`,
					)
					vscode.window.showErrorMessage(t("common:errors.save_api_config"))
				}
			}
			break
		case "upsertApiConfiguration":
			// kilocode_change start: check for kilocodeToken change to remove organizationId and fetch organization modes
			if (message.text && message.apiConfiguration) {
				let configToSave = message.apiConfiguration
				let organizationChanged = false

				try {
					const { ...currentConfig } = await provider.providerSettingsManager.getProfile({
						name: message.text,
					})
					// Only clear organization ID if we actually had a kilocode token before and it's different now
					const hadPreviousToken = currentConfig.kilocodeToken !== undefined
					const hasNewToken = message.apiConfiguration.kilocodeToken !== undefined
					const tokensAreDifferent = currentConfig.kilocodeToken !== message.apiConfiguration.kilocodeToken

					if (hadPreviousToken && hasNewToken && tokensAreDifferent) {
						configToSave = { ...message.apiConfiguration, kilocodeOrganizationId: undefined }
						await updateGlobalState("hasPerformedOrganizationAutoSwitch", undefined)
					}

					organizationChanged =
						currentConfig.kilocodeOrganizationId !== message.apiConfiguration.kilocodeOrganizationId

					if (organizationChanged) {
						provider.log(
							"[Models] Stored Kilo organization change without vendor refresh in personal build",
						)
					}
				} catch (error) {
					// Config might not exist yet, that's fine
				}

				// kilocode_change start: If we're updating the active profile, we need to activate it to ensure it's persisted
				const currentApiConfigName = getGlobalState("currentApiConfigName") || "default"
				const isActiveProfile = message.text === currentApiConfigName
				await provider.upsertProviderProfile(message.text, configToSave, isActiveProfile) // Activate if it's the current active profile
				vscode.commands.executeCommand("ivol-code-agent-5.autocomplete.reload")
				// kilocode_change end

				// Ensure state is posted to webview after profile update to reflect organization mode changes
				if (organizationChanged) {
					await provider.postStateToWebview()
				}

				// kilocode_change: Reload autocomplete model when API provider settings change
				vscode.commands.executeCommand("ivol-code-agent-5.autocomplete.reload")
			}
			// kilocode_change end: check for kilocodeToken change to remove organizationId and fetch organization modes
			break
		// kilocode_change start: chat-footer model/reasoning/preset choice stays in this task
		case "setTaskModelSelection":
			if (message.text && message.apiConfiguration) {
				try {
					await provider.setTaskModelSelection(message.text, message.apiConfiguration)
					vscode.commands.executeCommand("ivol-code-agent-5.autocomplete.reload")
				} catch (error) {
					provider.log(
						`Error setting task model selection: ${error instanceof Error ? error.message : String(error)}`,
					)
					vscode.window.showErrorMessage(t("common:errors.save_api_config"))
				}
			}
			break
		// kilocode_change end
		case "renameApiConfiguration":
			if (message.values && message.apiConfiguration) {
				try {
					const { oldName, newName } = message.values

					if (oldName === newName) {
						break
					}

					// Load the old configuration to get its ID.
					const { id } = await provider.providerSettingsManager.getProfile({ name: oldName })

					// Create a new configuration with the new name and old ID.
					await provider.providerSettingsManager.saveConfig(newName, { ...message.apiConfiguration, id })

					// Delete the old configuration.
					await provider.providerSettingsManager.deleteConfig(oldName)

					// Re-activate to update the global settings related to the
					// currently activated provider profile.
					await provider.activateProviderProfile({ name: newName })

					// kilocode_change: Reload autocomplete model when API provider settings change
					vscode.commands.executeCommand("ivol-code-agent-5.autocomplete.reload")
				} catch (error) {
					provider.log(
						`Error rename api configuration: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`,
					)

					vscode.window.showErrorMessage(t("common:errors.rename_api_config"))
				}
			}
			break
		case "loadApiConfiguration":
			if (message.text) {
				try {
					await provider.activateProviderProfile({ name: message.text })
				} catch (error) {
					provider.log(
						`Error load api configuration: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`,
					)
					vscode.window.showErrorMessage(t("common:errors.load_api_config"))
				}
			}
			break
		case "loadApiConfigurationById":
			if (message.text) {
				try {
					await provider.activateProviderProfile({ id: message.text })
				} catch (error) {
					provider.log(
						`Error load api configuration by ID: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`,
					)
					vscode.window.showErrorMessage(t("common:errors.load_api_config"))
				}
			}
			break
		// kilocode_change start: Load profile configuration for editing without activating
		case "getProfileConfigurationForEditing":
			if (message.text) {
				const { name: _, ...profileConfig } = await provider.providerSettingsManager.getProfile({
					name: message.text,
				})
				// Send the configuration back to the webview without activating it
				await provider.postMessageToWebview({
					type: "profileConfigurationForEditing",
					text: message.text,
					apiConfiguration: profileConfig,
				})
			}
			break
		// kilocode_change end
		case "deleteApiConfiguration":
			if (message.text) {
				const answer = await vscode.window.showInformationMessage(
					t("common:confirmation.delete_config_profile"),
					{ modal: true },
					t("common:answers.yes"),
				)

				if (answer !== t("common:answers.yes")) {
					break
				}

				const oldName = message.text

				// kilocode_change start: activate only an allowed replacement after deletion
				const newName = (await provider.providerSettingsManager.listConfig()).find(
					(c) => c.name !== oldName && isPersonalProvider(c.apiProvider),
				)?.name
				// kilocode_change end

				if (!newName) {
					vscode.window.showErrorMessage(t("common:errors.delete_api_config"))
					return
				}

				try {
					await provider.providerSettingsManager.deleteConfig(oldName)
					await provider.activateProviderProfile({ name: newName })

					// kilocode_change: Reload autocomplete model when API provider settings change
					vscode.commands.executeCommand("ivol-code-agent-5.autocomplete.reload")
				} catch (error) {
					provider.log(
						`Error delete api configuration: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`,
					)

					vscode.window.showErrorMessage(t("common:errors.delete_api_config"))
				}
			}
			break
		case "deleteMessageConfirm":
			if (!message.messageTs) {
				await vscode.window.showErrorMessage(t("common:errors.message.cannot_delete_missing_timestamp"))
				break
			}

			if (typeof message.messageTs !== "number") {
				await vscode.window.showErrorMessage(t("common:errors.message.cannot_delete_invalid_timestamp"))
				break
			}

			await handleDeleteMessageConfirm(message.messageTs, message.restoreCheckpoint)
			break
		// kilocode_change start: the user decides what context compaction may not touch.
		case "togglePinnedMessage": {
			const currentTask = provider.getCurrentTask()
			if (!currentTask || typeof message.messageTs !== "number") {
				break
			}
			if (message.chatMessageRequest && message.chatMessageRequest.taskId !== currentTask.taskId) break
			try {
				await currentTask.setMessagePinned(message.messageTs, message.pinned === true, "user")
				await provider.postStateToWebview()
				if (message.chatHistoryRequest?.taskId === currentTask.taskId) {
					await provider.postMessageToWebview({
						type: "chatHistoryPage",
						chatHistoryPage: projectHistoryPage(
							currentTask.taskId,
							currentTask.clineMessages,
							message.chatHistoryRequest,
						),
					})
				}
			} catch (error) {
				await vscode.window.showErrorMessage(
					`Could not change message freezing: ${error instanceof Error ? error.message : String(error)}`,
				)
				provider.log(
					`Failed to toggle the keep mark for message ${message.messageTs}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				)
			}
			break
		}
		// kilocode_change end
		case "editMessageConfirm":
			if (message.messageTs && message.text) {
				const resolved = await resolveIncomingImages({ text: message.text, images: message.images })
				await handleEditMessageConfirm(
					message.messageTs,
					resolved.text,
					message.restoreCheckpoint,
					resolved.images,
				)
			}
			break
		case "getListApiConfiguration":
			try {
				const listApiConfig = await provider.providerSettingsManager.listConfig()
				await updateGlobalState("listApiConfigMeta", listApiConfig)
				provider.postMessageToWebview({ type: "listApiConfig", listApiConfig })
			} catch (error) {
				provider.log(
					`Error get list api configuration: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`,
				)
				vscode.window.showErrorMessage(t("common:errors.list_api_config"))
			}
			break

		case "updateMcpTimeout":
			if (message.serverName && typeof message.timeout === "number") {
				try {
					await provider
						.getMcpHub()
						?.updateServerTimeout(
							message.serverName,
							message.timeout,
							message.source as "global" | "project",
						)
				} catch (error) {
					provider.log(
						`Failed to update timeout for ${message.serverName}: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`,
					)
					vscode.window.showErrorMessage(t("common:errors.update_server_timeout"))
				}
			}
			break
		case "updateCustomMode":
			if (message.modeConfig) {
				try {
					// Check if this is a new mode or an update to an existing mode
					const existingModes = await provider.customModesManager.getCustomModes()
					const isNewMode = !existingModes.some((mode) => mode.slug === message.modeConfig?.slug)

					await provider.customModesManager.updateCustomMode(message.modeConfig.slug, message.modeConfig)
					// Update state after saving the mode
					const customModes = await provider.customModesManager.getCustomModes()
					await updateGlobalState("customModes", customModes)
					await updateGlobalState("mode", message.modeConfig.slug)
					await provider.postStateToWebview()

					// Track telemetry for custom mode creation or update
					if (TelemetryService.hasInstance()) {
						if (isNewMode) {
							// This is a new custom mode
							TelemetryService.instance.captureCustomModeCreated(
								message.modeConfig.slug,
								message.modeConfig.name,
							)
						} else {
							// Determine which setting was changed by comparing objects
							const existingMode = existingModes.find((mode) => mode.slug === message.modeConfig?.slug)
							const changedSettings = existingMode
								? Object.keys(message.modeConfig).filter(
										(key) =>
											JSON.stringify((existingMode as Record<string, unknown>)[key]) !==
											JSON.stringify((message.modeConfig as Record<string, unknown>)[key]),
									)
								: []

							if (changedSettings.length > 0) {
								TelemetryService.instance.captureModeSettingChanged(changedSettings[0])
							}
						}
					}
				} catch (error) {
					// Error already shown to user by updateCustomMode
					// Just prevent unhandled rejection and skip state updates
				}
			}
			break
		case "deleteCustomMode":
			if (message.slug) {
				// Get the mode details to determine source and rules folder path
				const customModes = await provider.customModesManager.getCustomModes()
				const modeToDelete = customModes.find((mode) => mode.slug === message.slug)

				if (!modeToDelete) {
					break
				}

				// Determine the scope based on source (project or global)
				const scope = modeToDelete.source || "global"

				// Determine the rules folder path
				let rulesFolderPath: string
				if (scope === "project") {
					const workspacePath = getWorkspacePath()
					if (workspacePath) {
						rulesFolderPath = path.join(workspacePath, ".kilocode", `rules-${message.slug}`)
					} else {
						rulesFolderPath = path.join(".kilocode", `rules-${message.slug}`)
					}
				} else {
					// Global scope - use OS home directory
					const homeDir = os.homedir()
					rulesFolderPath = path.join(homeDir, ".kilocode", `rules-${message.slug}`)
				}

				// Check if the rules folder exists
				const rulesFolderExists = await fileExistsAtPath(rulesFolderPath)

				// If this is a check request, send back the folder info
				if (message.checkOnly) {
					await provider.postMessageToWebview({
						type: "deleteCustomModeCheck",
						slug: message.slug,
						rulesFolderPath: rulesFolderExists ? rulesFolderPath : undefined,
					})
					break
				}

				// Delete the mode
				await provider.customModesManager.deleteCustomMode(message.slug)

				// Delete the rules folder if it exists
				if (rulesFolderExists) {
					try {
						await fs.rm(rulesFolderPath, { recursive: true, force: true })
						provider.log(`Deleted rules folder for mode ${message.slug}: ${rulesFolderPath}`)
					} catch (error) {
						provider.log(`Failed to delete rules folder for mode ${message.slug}: ${error}`)
						// Notify the user about the failure
						vscode.window.showErrorMessage(
							t("common:errors.delete_rules_folder_failed", {
								rulesFolderPath,
								error: error instanceof Error ? error.message : String(error),
							}),
						)
						// Continue with mode deletion even if folder deletion fails
					}
				}

				// Switch back to default mode after deletion
				await updateGlobalState("mode", defaultModeSlug)
				await provider.postStateToWebview()
			}
			break
		case "exportMode":
			if (message.slug) {
				try {
					// Get custom mode prompts to check if built-in mode has been customized
					const customModePrompts = getGlobalState("customModePrompts") || {}
					const customPrompt = customModePrompts[message.slug]

					// Export the mode with any customizations merged directly
					const result = await provider.customModesManager.exportModeWithRules(message.slug, customPrompt)

					if (result.success && result.yaml) {
						// Get last used directory for export
						const lastExportPath = getGlobalState("lastModeExportPath")
						let defaultUri: vscode.Uri

						if (lastExportPath) {
							// Use the directory from the last export
							const lastDir = path.dirname(lastExportPath)
							defaultUri = vscode.Uri.file(path.join(lastDir, `${message.slug}-export.yaml`))
						} else {
							// Default to workspace or home directory
							const workspaceFolders = vscode.workspace.workspaceFolders
							if (workspaceFolders && workspaceFolders.length > 0) {
								defaultUri = vscode.Uri.file(
									path.join(workspaceFolders[0].uri.fsPath, `${message.slug}-export.yaml`),
								)
							} else {
								defaultUri = vscode.Uri.file(`${message.slug}-export.yaml`)
							}
						}

						// Show save dialog
						const saveUri = await vscode.window.showSaveDialog({
							defaultUri,
							filters: {
								"YAML files": ["yaml", "yml"],
							},
							title: "Save mode export",
						})

						if (saveUri && result.yaml) {
							// Save the directory for next time
							await updateGlobalState("lastModeExportPath", saveUri.fsPath)

							// Write the file to the selected location
							await fs.writeFile(saveUri.fsPath, result.yaml, "utf-8")

							// Send success message to webview
							provider.postMessageToWebview({
								type: "exportModeResult",
								success: true,
								slug: message.slug,
							})

							// Show info message
							vscode.window.showInformationMessage(t("common:info.mode_exported", { mode: message.slug }))
						} else {
							// User cancelled the save dialog
							provider.postMessageToWebview({
								type: "exportModeResult",
								success: false,
								error: "Export cancelled",
								slug: message.slug,
							})
						}
					} else {
						// Send error message to webview
						provider.postMessageToWebview({
							type: "exportModeResult",
							success: false,
							error: result.error,
							slug: message.slug,
						})
					}
				} catch (error) {
					const errorMessage = error instanceof Error ? error.message : String(error)
					provider.log(`Failed to export mode ${message.slug}: ${errorMessage}`)

					// Send error message to webview
					provider.postMessageToWebview({
						type: "exportModeResult",
						success: false,
						error: errorMessage,
						slug: message.slug,
					})
				}
			}
			break
		case "importMode":
			try {
				// Get last used directory for import
				const lastImportPath = getGlobalState("lastModeImportPath")
				let defaultUri: vscode.Uri | undefined

				if (lastImportPath) {
					// Use the directory from the last import
					const lastDir = path.dirname(lastImportPath)
					defaultUri = vscode.Uri.file(lastDir)
				} else {
					// Default to workspace or home directory
					const workspaceFolders = vscode.workspace.workspaceFolders
					if (workspaceFolders && workspaceFolders.length > 0) {
						defaultUri = vscode.Uri.file(workspaceFolders[0].uri.fsPath)
					}
				}

				// Show file picker to select YAML file
				const fileUri = await vscode.window.showOpenDialog({
					canSelectFiles: true,
					canSelectFolders: false,
					canSelectMany: false,
					defaultUri,
					filters: {
						"YAML files": ["yaml", "yml"],
					},
					title: "Select mode export file to import",
				})

				if (fileUri && fileUri[0]) {
					// Save the directory for next time
					await updateGlobalState("lastModeImportPath", fileUri[0].fsPath)

					// Read the file content
					const yamlContent = await fs.readFile(fileUri[0].fsPath, "utf-8")

					// Import the mode with the specified source level
					const result = await provider.customModesManager.importModeWithRules(
						yamlContent,
						message.source || "project", // Default to project if not specified
					)

					if (result.success) {
						// Update state after importing
						const customModes = await provider.customModesManager.getCustomModes()
						await updateGlobalState("customModes", customModes)
						await provider.postStateToWebview()

						// Send success message to webview, include the imported slug so UI can switch
						provider.postMessageToWebview({
							type: "importModeResult",
							success: true,
							slug: result.slug,
						})

						// Show success message
						vscode.window.showInformationMessage(t("common:info.mode_imported"))
					} else {
						// Send error message to webview
						provider.postMessageToWebview({
							type: "importModeResult",
							success: false,
							error: result.error,
						})

						// Show error message
						vscode.window.showErrorMessage(t("common:errors.mode_import_failed", { error: result.error }))
					}
				} else {
					// User cancelled the file dialog - reset the importing state
					provider.postMessageToWebview({
						type: "importModeResult",
						success: false,
						error: "cancelled",
					})
				}
			} catch (error) {
				const errorMessage = error instanceof Error ? error.message : String(error)
				provider.log(`Failed to import mode: ${errorMessage}`)

				// Send error message to webview
				provider.postMessageToWebview({
					type: "importModeResult",
					success: false,
					error: errorMessage,
				})

				// Show error message
				vscode.window.showErrorMessage(t("common:errors.mode_import_failed", { error: errorMessage }))
			}
			break
		case "checkRulesDirectory":
			if (message.slug) {
				const hasContent = await provider.customModesManager.checkRulesDirectoryHasContent(message.slug)

				provider.postMessageToWebview({
					type: "checkRulesDirectoryResult",
					slug: message.slug,
					hasContent: hasContent,
				})
			}
			break

		case "humanRelayResponse":
			if (message.requestId && message.text) {
				vscode.commands.executeCommand(getCommand("handleHumanRelayResponse"), {
					requestId: message.requestId,
					text: message.text,
					cancelled: false,
				})
			}
			break

		case "humanRelayCancel":
			if (message.requestId) {
				vscode.commands.executeCommand(getCommand("handleHumanRelayResponse"), {
					requestId: message.requestId,
					cancelled: true,
				})
			}
			break

		// Legacy cloud account requests are retained only for message compatibility.
		// They intentionally return local disabled responses and never access Kilo.
		case "fetchProfileDataRequest":
			provider.postMessageToWebview({
				type: "profileDataResponse",
				payload: { success: false, error: "Kilo cloud accounts are disabled in this personal build." },
			})
			break
		case "fetchBalanceDataRequest":
			provider.postMessageToWebview({
				type: "balanceDataResponse",
				payload: { success: false, error: "Kilo cloud balances are disabled in this personal build." },
			})
			break
		case "shopBuyCredits":
			provider.log("Ignored legacy Kilo credit purchase request in personal build.")
			break

		case "fetchMcpMarketplace": {
			await provider.fetchMcpMarketplace(message.bool)
			break
		}

		case "downloadMcp": {
			if (message.mcpId) {
				await provider.downloadMcp(message.mcpId)
			}
			break
		}

		case "silentlyRefreshMcpMarketplace": {
			await provider.silentlyRefreshMcpMarketplace()
			break
		}

		case "toggleWorkflow": {
			if (message.workflowPath && typeof message.enabled === "boolean" && typeof message.isGlobal === "boolean") {
				await toggleWorkflow(
					message.workflowPath,
					message.enabled,
					message.isGlobal,
					provider.contextProxy,
					provider.context,
				)
				await provider.postRulesDataToWebview()
			}
			break
		}

		case "refreshRules": {
			await provider.postRulesDataToWebview()
			break
		}

		// kilocode_change start
		case "refreshSkills": {
			await provider.postSkillsDataToWebview()
			break
		}
		// kilocode_change end

		case "toggleRule": {
			if (message.rulePath && typeof message.enabled === "boolean" && typeof message.isGlobal === "boolean") {
				await toggleRule(
					message.rulePath,
					message.enabled,
					message.isGlobal,
					provider.contextProxy,
					provider.context,
				)
				await provider.postRulesDataToWebview()
			}
			break
		}

		case "createRuleFile": {
			if (
				message.filename &&
				typeof message.isGlobal === "boolean" &&
				(message.ruleType === "rule" || message.ruleType === "workflow")
			) {
				try {
					await createRuleFile(message.filename, message.isGlobal, message.ruleType)
				} catch (error) {
					console.error("Error creating rule file:", error)
					vscode.window.showErrorMessage(t("kilocode:rules.errors.failedToCreateRuleFile"))
				}
				await provider.postRulesDataToWebview()
			}
			break
		}

		case "deleteRuleFile": {
			if (message.rulePath) {
				try {
					await deleteRuleFile(message.rulePath)
				} catch (error) {
					console.error("Error deleting rule file:", error)
					vscode.window.showErrorMessage(t("kilocode:rules.errors.failedToDeleteRuleFile"))
				}
				await provider.postRulesDataToWebview()
			}
			break
		}

		case "reportBug":
			provider.getCurrentTask()?.handleWebviewAskResponse("yesButtonClicked")
			break
		// end kilocode_change
		case "telemetrySetting": {
			await updateGlobalState("telemetrySetting", "disabled")
			TelemetryService.instance.updateTelemetryState(false)
			await provider.postStateToWebview()
			break
		}
		case "debugSetting": {
			await vscode.workspace
				.getConfiguration(Package.name)
				.update("debug", message.bool ?? false, vscode.ConfigurationTarget.Global)
			await provider.postStateToWebview()
			break
		}
		case "cloudButtonClicked": {
			vscode.window.showInformationMessage("Cloud services are disabled in IVOL Code Agent 5.")
			break
		}
		case "rooCloudSignIn": {
			vscode.window.showInformationMessage("Roo cloud sign-in is disabled in IVOL Code Agent 5.")
			break
		}
		case "cloudLandingPageSignIn": {
			vscode.window.showInformationMessage("Cloud sign-in is disabled in IVOL Code Agent 5.")
			break
		}
		case "rooCloudSignOut": {
			provider.postMessageToWebview({ type: "authenticatedUser", userInfo: undefined })
			break
		}
		case "claudeCodeSignIn": {
			try {
				const { claudeCodeOAuthManager } = await import("../../integrations/claude-code/oauth")
				const authUrl = claudeCodeOAuthManager.startAuthorizationFlow()

				// Open the authorization URL in the browser
				await vscode.env.openExternal(vscode.Uri.parse(authUrl))

				// Wait for the callback in a separate promise (non-blocking)
				claudeCodeOAuthManager
					.waitForCallback()
					.then(async () => {
						vscode.window.showInformationMessage("Successfully signed in to Claude Code")
						await provider.postStateToWebview()
					})
					.catch((error) => {
						provider.log(`Claude Code OAuth callback failed: ${error}`)
						if (!String(error).includes("timed out")) {
							vscode.window.showErrorMessage(`Claude Code sign in failed: ${error.message || error}`)
						}
					})
			} catch (error) {
				provider.log(`Claude Code OAuth failed: ${error}`)
				vscode.window.showErrorMessage("Claude Code sign in failed.")
			}
			break
		}
		case "claudeCodeSignOut": {
			try {
				const { claudeCodeOAuthManager } = await import("../../integrations/claude-code/oauth")
				await claudeCodeOAuthManager.clearCredentials()
				vscode.window.showInformationMessage("Signed out from Claude Code")
				await provider.postStateToWebview()
			} catch (error) {
				provider.log(`Claude Code sign out failed: ${error}`)
				vscode.window.showErrorMessage("Claude Code sign out failed.")
			}
			break
		}
		case "openAiCodexSignIn": {
			try {
				const { openAiCodexOAuthManager } = await import("../../integrations/openai-codex/oauth")
				const authUrl = openAiCodexOAuthManager.startAuthorizationFlow()

				// Open the authorization URL in the browser
				await vscode.env.openExternal(vscode.Uri.parse(authUrl))

				// Wait for the callback in a separate promise (non-blocking)
				openAiCodexOAuthManager
					.waitForCallback()
					.then(async () => {
						vscode.window.showInformationMessage("Successfully signed in to OpenAI Codex")
						// kilocode_change start: load the new account's model catalog right after sign-in
						for (const allowInsecureTls of [false, true]) {
							await refreshModels({ provider: "openai-codex", allowInsecureTls }).catch((error) =>
								provider.log(`OpenAI Codex catalog refresh after sign in failed: ${error}`),
							)
						}
						// kilocode_change end
						await provider.postStateToWebview()
					})
					.catch((error) => {
						provider.log(`OpenAI Codex OAuth callback failed: ${error}`)
						if (!String(error).includes("timed out")) {
							vscode.window.showErrorMessage(`OpenAI Codex sign in failed: ${error.message || error}`)
						}
					})
			} catch (error) {
				provider.log(`OpenAI Codex OAuth failed: ${error}`)
				vscode.window.showErrorMessage("OpenAI Codex sign in failed.")
			}
			break
		}
		case "openAiCodexSignOut": {
			try {
				const { openAiCodexOAuthManager } = await import("../../integrations/openai-codex/oauth")
				await openAiCodexOAuthManager.clearCredentials()
				vscode.window.showInformationMessage("Signed out from OpenAI Codex")
				await provider.postStateToWebview()
			} catch (error) {
				provider.log(`OpenAI Codex sign out failed: ${error}`)
				vscode.window.showErrorMessage("OpenAI Codex sign out failed.")
			}
			break
		}
		case "rooCloudManualUrl": {
			vscode.window.showInformationMessage("Roo cloud authentication is disabled in IVOL Code Agent 5.")
			break
		}
		case "clearCloudAuthSkipModel": {
			// Clear the flag that indicates auth completed without model selection
			await provider.context.globalState.update("roo-auth-skip-model", undefined)
			await provider.postStateToWebview()
			break
		}
		case "switchOrganization": {
			await provider.postMessageToWebview({
				type: "organizationSwitchResult",
				success: false,
				error: "Organization cloud services are disabled in IVOL Code Agent 5.",
				organizationId: message.organizationId ?? null,
			})
			break
		}

		case "saveCodeIndexSettingsAtomic": {
			if (!message.codeIndexSettings) {
				break
			}

			const settings = message.codeIndexSettings

			try {
				// Check if embedder provider has changed
				const currentConfig = getGlobalState("codebaseIndexConfig") || {}
				const embedderProviderChanged =
					currentConfig.codebaseIndexEmbedderProvider !== settings.codebaseIndexEmbedderProvider

				// Save global state settings atomically
				const globalStateConfig = {
					...currentConfig,
					codebaseIndexEnabled: settings.codebaseIndexEnabled,
					codebaseIndexQdrantUrl: settings.codebaseIndexQdrantUrl,
					codebaseIndexEmbedderProvider: settings.codebaseIndexEmbedderProvider,
					// kilocode_change start
					codebaseIndexVectorStoreProvider: settings.codebaseIndexVectorStoreProvider,
					codebaseIndexLancedbVectorStoreDirectory: settings.codebaseIndexLancedbVectorStoreDirectory,
					// kilocode_change end
					codebaseIndexEmbedderBaseUrl: settings.codebaseIndexEmbedderBaseUrl,
					codebaseIndexEmbedderModelId: settings.codebaseIndexEmbedderModelId,
					codebaseIndexEmbedderModelDimension: settings.codebaseIndexEmbedderModelDimension, // Generic dimension
					codebaseIndexOpenAiCompatibleBaseUrl: settings.codebaseIndexOpenAiCompatibleBaseUrl,
					codebaseIndexBedrockRegion: settings.codebaseIndexBedrockRegion,
					codebaseIndexBedrockProfile: settings.codebaseIndexBedrockProfile,
					codebaseIndexSearchMaxResults: settings.codebaseIndexSearchMaxResults,
					codebaseIndexSearchMinScore: settings.codebaseIndexSearchMinScore,
					// kilocode_change start
					codebaseIndexEmbeddingBatchSize: settings.codebaseIndexEmbeddingBatchSize,
					codebaseIndexScannerMaxBatchRetries: settings.codebaseIndexScannerMaxBatchRetries,
					// kilocode_change end
					codebaseIndexOpenRouterSpecificProvider: settings.codebaseIndexOpenRouterSpecificProvider,
				}

				// Save global state first
				await updateGlobalState("codebaseIndexConfig", globalStateConfig)

				// kilocode_change start: Update the batch size in the running scanner and file watcher
				if (settings.codebaseIndexEmbeddingBatchSize !== undefined) {
					const currentCodeIndexManager = provider.getCurrentWorkspaceCodeIndexManager()
					if (currentCodeIndexManager) {
						currentCodeIndexManager.updateBatchSegmentThreshold(settings.codebaseIndexEmbeddingBatchSize)
					}
				}
				// kilocode_change end

				// Save secrets directly using context proxy
				if (settings.codeIndexOpenAiKey !== undefined) {
					await provider.contextProxy.storeSecret("codeIndexOpenAiKey", settings.codeIndexOpenAiKey)
				}
				if (settings.codeIndexQdrantApiKey !== undefined) {
					await provider.contextProxy.storeSecret("codeIndexQdrantApiKey", settings.codeIndexQdrantApiKey)
				}
				if (settings.codebaseIndexOpenAiCompatibleApiKey !== undefined) {
					await provider.contextProxy.storeSecret(
						"codebaseIndexOpenAiCompatibleApiKey",
						settings.codebaseIndexOpenAiCompatibleApiKey,
					)
				}
				if (settings.codebaseIndexGeminiApiKey !== undefined) {
					await provider.contextProxy.storeSecret(
						"codebaseIndexGeminiApiKey",
						settings.codebaseIndexGeminiApiKey,
					)
				}
				if (settings.codebaseIndexMistralApiKey !== undefined) {
					await provider.contextProxy.storeSecret(
						"codebaseIndexMistralApiKey",
						settings.codebaseIndexMistralApiKey,
					)
				}
				if (settings.codebaseIndexVercelAiGatewayApiKey !== undefined) {
					await provider.contextProxy.storeSecret(
						"codebaseIndexVercelAiGatewayApiKey",
						settings.codebaseIndexVercelAiGatewayApiKey,
					)
				}
				if (settings.codebaseIndexOpenRouterApiKey !== undefined) {
					await provider.contextProxy.storeSecret(
						"codebaseIndexOpenRouterApiKey",
						settings.codebaseIndexOpenRouterApiKey,
					)
				}
				// kilocode_change start
				if (settings.codebaseIndexVoyageApiKey !== undefined) {
					await provider.contextProxy.storeSecret(
						"codebaseIndexVoyageApiKey",
						settings.codebaseIndexVoyageApiKey,
					)
				}
				// kilocode_change end

				// Send success response first - settings are saved regardless of validation
				await provider.postMessageToWebview({
					type: "codeIndexSettingsSaved",
					success: true,
					settings: globalStateConfig,
				})

				// Update webview state
				await provider.postStateToWebview()

				// Then handle validation and initialization for the current workspace
				const currentCodeIndexManager = provider.getCurrentWorkspaceCodeIndexManager()
				if (currentCodeIndexManager) {
					// If embedder provider changed, perform proactive validation
					if (embedderProviderChanged) {
						try {
							// Force handleSettingsChange which will trigger validation
							await currentCodeIndexManager.handleSettingsChange()
						} catch (error) {
							// Validation failed - the error state is already set by handleSettingsChange
							provider.log(
								`Embedder validation failed after provider change: ${error instanceof Error ? error.message : String(error)}`,
							)
							// Send validation error to webview
							await provider.postMessageToWebview({
								type: "indexingStatusUpdate",
								values: currentCodeIndexManager.getCurrentStatus(),
							})
							// Exit early - don't try to start indexing with invalid configuration
							break
						}
					} else {
						// No provider change, just handle settings normally
						try {
							await currentCodeIndexManager.handleSettingsChange()
						} catch (error) {
							// Log but don't fail - settings are saved
							provider.log(
								`Settings change handling error: ${error instanceof Error ? error.message : String(error)}`,
							)
						}
					}

					// Wait a bit more to ensure everything is ready
					await new Promise((resolve) => setTimeout(resolve, 200))

					// Auto-start indexing if now enabled and configured
					if (currentCodeIndexManager.isFeatureEnabled && currentCodeIndexManager.isFeatureConfigured) {
						if (!currentCodeIndexManager.isInitialized) {
							try {
								await currentCodeIndexManager.initialize(provider.contextProxy)
								provider.log(`Code index manager initialized after settings save`)
							} catch (error) {
								provider.log(
									`Code index initialization failed: ${error instanceof Error ? error.message : String(error)}`,
								)
								// Send error status to webview
								await provider.postMessageToWebview({
									type: "indexingStatusUpdate",
									values: currentCodeIndexManager.getCurrentStatus(),
								})
							}
						}
					}
				} else {
					// No workspace open - send error status
					provider.log("Cannot save code index settings: No workspace folder open")
					await provider.postMessageToWebview({
						type: "indexingStatusUpdate",
						values: {
							systemStatus: "Error",
							message: t("embeddings:orchestrator.indexingRequiresWorkspace"),
							processedItems: 0,
							totalItems: 0,
							currentItemUnit: "items",
						},
					})
				}
			} catch (error) {
				provider.log(`Error saving code index settings: ${error.message || error}`)
				await provider.postMessageToWebview({
					type: "codeIndexSettingsSaved",
					success: false,
					error: error.message || "Failed to save settings",
				})
			}
			break
		}

		case "requestIndexingStatus": {
			const manager = provider.getCurrentWorkspaceCodeIndexManager()
			if (!manager) {
				// No workspace open - send error status
				provider.postMessageToWebview({
					type: "indexingStatusUpdate",
					values: {
						systemStatus: "Error",
						message: t("embeddings:orchestrator.indexingRequiresWorkspace"),
						processedItems: 0,
						totalItems: 0,
						currentItemUnit: "items",
						workerspacePath: undefined,
					},
				})
				return
			}

			const status = manager
				? manager.getCurrentStatus()
				: {
						systemStatus: "Standby",
						message: "No workspace folder open",
						processedItems: 0,
						totalItems: 0,
						currentItemUnit: "items",
						workspacePath: undefined,
					}

			provider.postMessageToWebview({
				type: "indexingStatusUpdate",
				values: status,
			})
			break
		}
		case "requestCodeIndexSecretStatus": {
			// Check if secrets are set using the VSCode context directly for async access
			const hasOpenAiKey = !!(await provider.context.secrets.get("codeIndexOpenAiKey"))
			const hasQdrantApiKey = !!(await provider.context.secrets.get("codeIndexQdrantApiKey"))
			const hasOpenAiCompatibleApiKey = !!(await provider.context.secrets.get(
				"codebaseIndexOpenAiCompatibleApiKey",
			))
			const hasGeminiApiKey = !!(await provider.context.secrets.get("codebaseIndexGeminiApiKey"))
			const hasMistralApiKey = !!(await provider.context.secrets.get("codebaseIndexMistralApiKey"))
			const hasVercelAiGatewayApiKey = !!(await provider.context.secrets.get(
				"codebaseIndexVercelAiGatewayApiKey",
			))
			const hasOpenRouterApiKey = !!(await provider.context.secrets.get("codebaseIndexOpenRouterApiKey"))
			const hasVoyageApiKey = !!(await provider.context.secrets.get("codebaseIndexVoyageApiKey")) // kilocode_change

			provider.postMessageToWebview({
				type: "codeIndexSecretStatus",
				values: {
					hasOpenAiKey,
					hasQdrantApiKey,
					hasOpenAiCompatibleApiKey,
					hasGeminiApiKey,
					hasMistralApiKey,
					hasVercelAiGatewayApiKey,
					hasOpenRouterApiKey,
					hasVoyageApiKey, // kilocode_change
				},
			})
			break
		}
		case "startIndexing": {
			try {
				const manager = provider.getCurrentWorkspaceCodeIndexManager()
				if (!manager) {
					// No workspace open - send error status
					provider.postMessageToWebview({
						type: "indexingStatusUpdate",
						values: {
							systemStatus: "Error",
							message: t("embeddings:orchestrator.indexingRequiresWorkspace"),
							processedItems: 0,
							totalItems: 0,
							currentItemUnit: "items",
						},
					})
					provider.log("Cannot start indexing: No workspace folder open")
					return
				}
				if (manager.isFeatureEnabled && manager.isFeatureConfigured) {
					// Mimic extension startup behavior: initialize first, which will
					// check if Qdrant container is active and reuse existing collection
					await manager.initialize(provider.contextProxy)

					// Only call startIndexing if we're in a state that requires it
					// (e.g., Standby or Error). If already Indexed or Indexing, the
					// initialize() call above will have already started the watcher.
					const currentState = manager.state
					if (currentState === "Standby" || currentState === "Error") {
						// startIndexing now handles error recovery internally
						manager.startIndexing()

						// If startIndexing recovered from error, we need to reinitialize
						if (!manager.isInitialized) {
							await manager.initialize(provider.contextProxy)
							// Try starting again after initialization
							if (manager.state === "Standby" || manager.state === "Error") {
								manager.startIndexing()
							}
						}
					}
				}
			} catch (error) {
				provider.log(`Error starting indexing: ${error instanceof Error ? error.message : String(error)}`)
			}
			break
		}
		// kilocode_change start
		case "cancelIndexing": {
			try {
				const manager = provider.getCurrentWorkspaceCodeIndexManager()
				if (!manager) {
					provider.postMessageToWebview({
						type: "indexingStatusUpdate",
						values: {
							systemStatus: "Error",
							message: t("embeddings:orchestrator.indexingRequiresWorkspace"),
							processedItems: 0,
							totalItems: 0,
							currentItemUnit: "items",
						},
					})
					provider.log("Cannot cancel indexing: No workspace folder open")
					return
				}
				if (manager.isFeatureEnabled && manager.isFeatureConfigured) {
					manager.cancelIndexing()
					// Immediately reflect updated status to UI
					provider.postMessageToWebview({
						type: "indexingStatusUpdate",
						values: manager.getCurrentStatus(),
					})
				}
			} catch (error) {
				provider.log(`Error canceling indexing: ${error instanceof Error ? error.message : String(error)}`)
			}
			break
		}
		// kilocode_change end
		case "clearIndexData": {
			try {
				const manager = provider.getCurrentWorkspaceCodeIndexManager()
				if (!manager) {
					provider.log("Cannot clear index data: No workspace folder open")
					provider.postMessageToWebview({
						type: "indexCleared",
						values: {
							success: false,
							error: t("embeddings:orchestrator.indexingRequiresWorkspace"),
						},
					})
					return
				}

				// kilocode_change start
				// Clear any prior error banner in UI even if config is still invalid.
				manager.clearErrorState()
				provider.postMessageToWebview({
					type: "indexingStatusUpdate",
					values: manager.getCurrentStatus(),
				})
				// kilocode_change end

				await manager.clearIndexData()
				provider.postMessageToWebview({ type: "indexCleared", values: { success: true } })
			} catch (error) {
				provider.log(`Error clearing index data: ${error instanceof Error ? error.message : String(error)}`)
				provider.postMessageToWebview({
					type: "indexCleared",
					values: {
						success: false,
						error: error instanceof Error ? error.message : String(error),
					},
				})
			}
			break
		}
		// kilocode_change start - add clearUsageData
		case "clearUsageData": {
			try {
				const usageTracker = UsageTracker.getInstance()
				await usageTracker.clearAllUsageData()
				vscode.window.showInformationMessage("Usage data has been successfully cleared.")
			} catch (error) {
				const errorMessage = error instanceof Error ? error.message : String(error)
				provider.log(`Error clearing usage data: ${errorMessage}`)
				vscode.window.showErrorMessage(`Failed to clear usage data: ${errorMessage}`)
			}
			break
		}
		// kilocode_change start - add getUsageData
		case "getUsageData": {
			if (message.text) {
				try {
					const usageTracker = UsageTracker.getInstance()
					const usageData = usageTracker.getAllUsage(message.text)
					await provider.postMessageToWebview({
						type: "usageDataResponse",
						text: message.text,
						values: usageData,
					})
				} catch (error) {
					const errorMessage = error instanceof Error ? error.message : String(error)
					provider.log(`Error getting usage data: ${errorMessage}`)
				}
			}
			break
		}
		// kilocode_change end - add getUsageData
		// kilocode_change start - add toggleTaskFavorite
		case "toggleTaskFavorite":
			if (message.text) {
				await provider.toggleTaskFavorite(message.text)
			}
			break
		// kilocode_change start - add fixMermaidSyntax
		case "fixMermaidSyntax":
			if (message.text && message.requestId) {
				try {
					const { apiConfiguration } = await provider.getState()

					const prompt = mermaidFixPrompt(message.values?.error || "Unknown syntax error", message.text)

					const fixedCode = await singleCompletionHandler(apiConfiguration, prompt)

					provider.postMessageToWebview({
						type: "mermaidFixResponse",
						requestId: message.requestId,
						success: true,
						fixedCode: fixedCode?.trim() || null,
					})
				} catch (error) {
					const errorMessage = error instanceof Error ? error.message : "Failed to fix Mermaid syntax"
					provider.log(`Error fixing Mermaid syntax: ${errorMessage}`)

					provider.postMessageToWebview({
						type: "mermaidFixResponse",
						requestId: message.requestId,
						success: false,
						error: errorMessage,
					})
				}
			}
			break
		// kilocode_change end
		case "focusPanelRequest": {
			// Execute the focusPanel command to focus the WebView
			await vscode.commands.executeCommand(getCommand("focusPanel"))
			break
		}
		case "filterMarketplaceItems": {
			// The remote marketplace is disabled in the personal build. A stale
			// webview must receive the same empty local-safe response as a fresh one.
			await provider.fetchMarketplaceData()
			break
		}

		case "fetchMarketplaceData": {
			// Fetch marketplace data on demand
			await provider.fetchMarketplaceData()
			break
		}

		case "installMarketplaceItem": {
			if (marketplaceManager && message.mpItem && message.mpInstallOptions) {
				try {
					const configFilePath = await marketplaceManager.installMarketplaceItem(
						message.mpItem,
						message.mpInstallOptions,
					)
					await provider.postStateToWebview()
					console.log(`Marketplace item installed and config file opened: ${configFilePath}`)

					// Send success message to webview
					provider.postMessageToWebview({
						type: "marketplaceInstallResult",
						success: true,
						slug: message.mpItem.id,
					})
				} catch (error) {
					console.error(`Error installing marketplace item: ${error}`)
					// Send error message to webview
					provider.postMessageToWebview({
						type: "marketplaceInstallResult",
						success: false,
						error: error instanceof Error ? error.message : String(error),
						slug: message.mpItem.id,
					})
				}
			}
			break
		}

		case "removeInstalledMarketplaceItem": {
			if (marketplaceManager && message.mpItem && message.mpInstallOptions) {
				try {
					await marketplaceManager.removeInstalledMarketplaceItem(message.mpItem, message.mpInstallOptions)

					// kilocode_change start: Force skills refresh after skill deletion
					// If the removed item is a skill, force a refresh of the SkillsManager
					// to ensure the cache is updated before sending data to the webview
					if (message.mpItem.type === "skill") {
						const skillsManager = provider.getSkillsManager()
						if (skillsManager) {
							await skillsManager.discoverSkills()
						}
						await provider.postSkillsDataToWebview()
					}
					// kilocode_change end

					await provider.postStateToWebview()

					// Send success message to webview
					provider.postMessageToWebview({
						type: "marketplaceRemoveResult",
						success: true,
						slug: message.mpItem.id,
					})
				} catch (error) {
					console.error(`Error removing marketplace item: ${error}`)

					// Show error message to user
					vscode.window.showErrorMessage(
						`Failed to remove marketplace item: ${error instanceof Error ? error.message : String(error)}`,
					)

					// Send error message to webview
					provider.postMessageToWebview({
						type: "marketplaceRemoveResult",
						success: false,
						error: error instanceof Error ? error.message : String(error),
						slug: message.mpItem.id,
					})
				}
			} else {
				// MarketplaceManager not available or missing required parameters
				const errorMessage = !marketplaceManager
					? "Marketplace manager is not available"
					: "Missing required parameters for marketplace item removal"
				console.error(errorMessage)

				vscode.window.showErrorMessage(errorMessage)

				if (message.mpItem?.id) {
					provider.postMessageToWebview({
						type: "marketplaceRemoveResult",
						success: false,
						error: errorMessage,
						slug: message.mpItem.id,
					})
				}
			}
			break
		}

		case "installMarketplaceItemWithParameters": {
			if (marketplaceManager && message.payload && "item" in message.payload && "parameters" in message.payload) {
				try {
					const configFilePath = await marketplaceManager.installMarketplaceItem(message.payload.item, {
						parameters: message.payload.parameters,
					})
					await provider.postStateToWebview()
					console.log(`Marketplace item with parameters installed and config file opened: ${configFilePath}`)
				} catch (error) {
					console.error(`Error installing marketplace item with parameters: ${error}`)
					vscode.window.showErrorMessage(
						`Failed to install marketplace item: ${error instanceof Error ? error.message : String(error)}`,
					)
				}
			}
			break
		}

		case "switchTab": {
			if (message.tab) {
				// Capture tab shown event for all switchTab messages (which are user-initiated).
				if (TelemetryService.hasInstance()) {
					TelemetryService.instance.captureTabShown(message.tab)
				}

				await provider.postMessageToWebview({
					type: "action",
					action: "switchTab",
					tab: message.tab,
					values: message.values,
				})
			}
			break
		}
		// kilocode_change start
		case "editMessage": {
			await editMessageHandler(provider, message)
			break
		}
		case "dismissNotificationId": {
			if (!message.notificationId) {
				break
			}

			const dismissedNotificationIds = getGlobalState("dismissedNotificationIds") || []

			await updateGlobalState("dismissedNotificationIds", [...dismissedNotificationIds, message.notificationId])
			await provider.postStateToWebview()
			break
		}
		// kilocode_change end
		// kilocode_change start: Type-safe global state handler
		case "updateGlobalState": {
			const { stateKey, stateValue } = message as UpdateGlobalStateMessage
			// YOLO authorization must not be revived by a generic settings save or stale webview snapshot.
			if (YOLO_MODE_STATE_KEYS.some((key) => key === stateKey)) {
				await provider.postStateToWebview()
				break
			}
			if (stateKey !== undefined && stateValue !== undefined && isGlobalStateKey(stateKey)) {
				await updateGlobalState(stateKey, stateValue)
				await provider.postStateToWebview()
			}
			break
		}
		// kilocode_change end: Type-safe global state handler
		// kilocode_change start: STT (Speech-to-Text) handlers
		case "stt:start":
		case "stt:stop":
		case "stt:cancel":
		case "stt:listDevices":
		case "stt:selectDevice":
		case "stt:checkAvailability": {
			const { handleSTTCommand } = await import("./sttHandlers")
			await handleSTTCommand(provider, message as any)
			break
		}
		// kilocode_change end: STT (Speech-to-Text) handlers
		case "insertTextToChatArea":
			provider.postMessageToWebview({ type: "insertTextToChatArea", text: message.text })
			break
		case "requestCommands": {
			try {
				const { getCommands } = await import("../../services/command/commands")
				const commands = await getCommands(getCurrentCwd())

				const commandList = commands.map((command) => ({
					name: command.name,
					source: command.source,
					filePath: command.filePath,
					description: command.description,
					argumentHint: command.argumentHint,
				}))

				await provider.postMessageToWebview({ type: "commands", commands: commandList })
			} catch (error) {
				provider.log(`Error fetching commands: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`)
				await provider.postMessageToWebview({ type: "commands", commands: [] })
			}
			break
		}
		case "requestModes": {
			try {
				const modes = await provider.getModes()
				await provider.postMessageToWebview({ type: "modes", modes })
			} catch (error) {
				provider.log(`Error fetching modes: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`)
				await provider.postMessageToWebview({ type: "modes", modes: [] })
			}
			break
		}
		case "getKeybindings": {
			try {
				const { getKeybindingsForCommands } = await import("../../utils/keybindings")
				const keybindings = await getKeybindingsForCommands(message.commandIds ?? [])

				await provider.postMessageToWebview({ type: "keybindingsResponse", keybindings })
			} catch (error) {
				await provider.postMessageToWebview({ type: "keybindingsResponse", keybindings: {} })
			}
			break
		} // kilocode_change start: Chat text area FIM autocomplete
		case "requestChatCompletion": {
			await handleChatCompletionRequest(
				message as WebviewMessage & { type: "requestChatCompletion" },
				provider,
				getCurrentCwd,
			)
			break
		}
		case "chatCompletionAccepted": {
			handleChatCompletionAccepted(message as WebviewMessage & { type: "chatCompletionAccepted" })
			break
		}
		// kilocode_change end: Chat text area FIM autocomplete
		case "openCommandFile": {
			try {
				if (message.text) {
					const { getCommand } = await import("../../services/command/commands")
					const command = await getCommand(getCurrentCwd(), message.text)

					if (command && command.filePath) {
						openFile(command.filePath)
					} else {
						vscode.window.showErrorMessage(t("common:errors.command_not_found", { name: message.text }))
					}
				}
			} catch (error) {
				provider.log(
					`Error opening command file: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`,
				)
				vscode.window.showErrorMessage(t("common:errors.open_command_file"))
			}
			break
		}
		case "deleteCommand": {
			try {
				if (message.text && message.values?.source) {
					const { getCommand } = await import("../../services/command/commands")
					const command = await getCommand(getCurrentCwd(), message.text)

					if (command && command.filePath) {
						// Delete the command file
						await fs.unlink(command.filePath)
						provider.log(`Deleted command file: ${command.filePath}`)
					} else {
						vscode.window.showErrorMessage(t("common:errors.command_not_found", { name: message.text }))
					}
				}
			} catch (error) {
				provider.log(`Error deleting command: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`)
				vscode.window.showErrorMessage(t("common:errors.delete_command"))
			}
			break
		}
		case "createCommand": {
			try {
				const source = message.values?.source as "global" | "project"
				const fileName = message.text // Custom filename from user input

				if (!source) {
					provider.log("Missing source for createCommand")
					break
				}

				// Determine the commands directory based on source
				let commandsDir: string
				if (source === "global") {
					const globalConfigDir = path.join(os.homedir(), ".kilocode")
					commandsDir = path.join(globalConfigDir, "commands")
				} else {
					if (!vscode.workspace.workspaceFolders?.length) {
						vscode.window.showErrorMessage(t("common:errors.no_workspace"))
						return
					}
					// Project commands
					const workspaceRoot = getCurrentCwd()
					if (!workspaceRoot) {
						vscode.window.showErrorMessage(t("common:errors.no_workspace_for_project_command"))
						break
					}
					commandsDir = path.join(workspaceRoot, ".kilocode", "commands")
				}

				// Ensure the commands directory exists
				await fs.mkdir(commandsDir, { recursive: true })

				// Use provided filename or generate a unique one
				let commandName: string
				if (fileName && fileName.trim()) {
					let cleanFileName = fileName.trim()

					// Strip leading slash if present
					if (cleanFileName.startsWith("/")) {
						cleanFileName = cleanFileName.substring(1)
					}

					// Remove .md extension if present BEFORE slugification
					if (cleanFileName.toLowerCase().endsWith(".md")) {
						cleanFileName = cleanFileName.slice(0, -3)
					}

					// Slugify the command name: lowercase, replace spaces with dashes, remove special characters
					commandName = cleanFileName
						.toLowerCase()
						.replace(/\s+/g, "-") // Replace spaces with dashes
						.replace(/[^a-z0-9-]/g, "") // Remove special characters except dashes
						.replace(/-+/g, "-") // Replace multiple dashes with single dash
						.replace(/^-|-$/g, "") // Remove leading/trailing dashes

					// Ensure we have a valid command name
					if (!commandName || commandName.length === 0) {
						commandName = "new-command"
					}
				} else {
					// Generate a unique command name
					commandName = "new-command"
					let counter = 1
					let filePath = path.join(commandsDir, `${commandName}.md`)

					while (
						await fs
							.access(filePath)
							.then(() => true)
							.catch(() => false)
					) {
						commandName = `new-command-${counter}`
						filePath = path.join(commandsDir, `${commandName}.md`)
						counter++
					}
				}

				const filePath = path.join(commandsDir, `${commandName}.md`)

				// Check if file already exists
				if (
					await fs
						.access(filePath)
						.then(() => true)
						.catch(() => false)
				) {
					vscode.window.showErrorMessage(t("common:errors.command_already_exists", { commandName }))
					break
				}

				// Create the command file with template content
				const templateContent = t("common:errors.command_template_content")

				await fs.writeFile(filePath, templateContent, "utf8")
				provider.log(`Created new command file: ${filePath}`)

				// Open the new file in the editor
				openFile(filePath)

				// Refresh commands list
				const { getCommands } = await import("../../services/command/commands")
				const commands = await getCommands(getCurrentCwd() || "")
				const commandList = commands.map((command) => ({
					name: command.name,
					source: command.source,
					filePath: command.filePath,
					description: command.description,
					argumentHint: command.argumentHint,
				}))
				await provider.postMessageToWebview({
					type: "commands",
					commands: commandList,
				})
			} catch (error) {
				provider.log(`Error creating command: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`)
				vscode.window.showErrorMessage(t("common:errors.create_command_failed"))
			}
			break
		}

		case "insertTextIntoTextarea": {
			const text = message.text
			if (text) {
				// Send message to insert text into the chat textarea
				await provider.postMessageToWebview({
					type: "insertTextIntoTextarea",
					text: text,
				})
			}
			break
		}
		case "showMdmAuthRequiredNotification": {
			// Show notification that organization requires authentication
			vscode.window.showWarningMessage(t("common:mdm.info.organization_requires_auth"))
			break
		}

		// kilocode_change start - Auto-purge settings handlers
		case "autoPurgeEnabled":
			await updateGlobalState("autoPurgeEnabled", message.bool ?? false)
			await provider.postStateToWebview()
			break
		case "autoPurgeDefaultRetentionDays":
			await updateGlobalState("autoPurgeDefaultRetentionDays", message.value ?? 30)
			await provider.postStateToWebview()
			break
		case "autoPurgeFavoritedTaskRetentionDays":
			await updateGlobalState("autoPurgeFavoritedTaskRetentionDays", message.value ?? null)
			await provider.postStateToWebview()
			break
		case "autoPurgeCompletedTaskRetentionDays":
			await updateGlobalState("autoPurgeCompletedTaskRetentionDays", message.value ?? 30)
			await provider.postStateToWebview()
			break
		case "autoPurgeIncompleteTaskRetentionDays":
			await updateGlobalState("autoPurgeIncompleteTaskRetentionDays", message.value ?? 7)
			await provider.postStateToWebview()
			break
		case "manualPurge":
			try {
				const state = await provider.getState()
				const autoPurgeSettings = {
					enabled: state.autoPurgeEnabled ?? false,
					defaultRetentionDays: state.autoPurgeDefaultRetentionDays ?? 30,
					favoritedTaskRetentionDays: state.autoPurgeFavoritedTaskRetentionDays ?? null,
					completedTaskRetentionDays: state.autoPurgeCompletedTaskRetentionDays ?? 30,
					incompleteTaskRetentionDays: state.autoPurgeIncompleteTaskRetentionDays ?? 7,
					lastRunTimestamp: state.autoPurgeLastRunTimestamp,
				}

				if (!autoPurgeSettings.enabled) {
					vscode.window.showWarningMessage("Auto-purge is disabled. Please enable it in settings first.")
					break
				}

				const scheduler = new AutoPurgeScheduler(provider.contextProxy.globalStorageUri.fsPath)
				const currentTaskId = provider.getCurrentTask()?.taskId

				await scheduler.triggerManualPurge(
					autoPurgeSettings,
					provider.getTaskHistory(),
					currentTaskId,
					async (taskId: string) => {
						// Remove task from state when purged
						await provider.deleteTaskFromState(taskId)
					},
				)

				// Update last run timestamp
				await updateGlobalState("autoPurgeLastRunTimestamp", Date.now())
				await provider.postStateToWebview()
			} catch (error) {
				const errorMessage = error instanceof Error ? error.message : String(error)
				provider.log(`Error in manual purge: ${errorMessage}`)
				vscode.window.showErrorMessage(`Manual purge failed: ${errorMessage}`)
			}
			break

		// kilocode_change end

		/**
		 * Chat Message Queue
		 */

		case "queueMessage": {
			// kilocode_change start - bind the message to the task that was active when it was sent,
			// not to whichever task happens to be current after the images are resolved.
			const targetTask = provider.getCurrentTask()
			const resolved = await resolveIncomingImages({ text: message.text, images: message.images })
			if (!targetTask || targetTask.abort) {
				await provider.postMessageToWebview({
					type: "invoke",
					invoke: "setChatBoxMessage",
					text: message.text,
					images: message.images,
				})
				provider.log("[queueMessage] No active task accepted the queued message")
				vscode.window.showWarningMessage(
					"The message could not be queued because the task is no longer running. Please send it again.",
				)
				break
			}
			targetTask.messageQueueService.addMessage(resolved.text, resolved.images)
			// kilocode_change end
			break
		}
		// kilocode_change start: per-task reminder set from the chat toolbar clock.
		case "setTaskSchedule": {
			const taskId = message.taskId
			if (!taskId || provider.getCurrentTask()?.taskId !== taskId) break
			if (!message.taskSchedule) {
				await provider.taskScheduleRunner.setSchedule(taskId, undefined)
				break
			}
			const previous = provider.taskScheduleRunner.getSchedule(taskId)
			const schedule = createTaskSchedule(message.taskSchedule, Date.now(), previous)
			if (!schedule) {
				vscode.window.showWarningMessage("The schedule was not saved: enter text and a valid time.")
				break
			}
			const saved = await provider.taskScheduleRunner.setSchedule(taskId, schedule)
			if (!saved) {
				vscode.window.showWarningMessage(
					"The schedule was not saved: send a first message so the task appears in history.",
				)
			}
			break
		}
		// kilocode_change end
		case "removeQueuedMessage": {
			provider.getCurrentTask()?.messageQueueService.removeMessage(message.text ?? "")
			break
		}
		// kilocode_change start
		case "sendQueuedMessageNow": {
			provider.getCurrentTask()?.messageQueueService.markSendNow(message.text ?? "")
			break
		}
		// kilocode_change end
		case "editQueuedMessage": {
			if (message.payload) {
				const { id, text, images } = message.payload as EditQueuedMessagePayload
				provider.getCurrentTask()?.messageQueueService.updateMessage(id, text, images)
			}

			break
		}

		case "dismissUpsell": {
			if (message.upsellId) {
				try {
					// Get current list of dismissed upsells
					const dismissedUpsells = getGlobalState("dismissedUpsells") || []

					// Add the new upsell ID if not already present
					let updatedList = dismissedUpsells
					if (!dismissedUpsells.includes(message.upsellId)) {
						updatedList = [...dismissedUpsells, message.upsellId]
						await updateGlobalState("dismissedUpsells", updatedList)
					}

					// Send updated list back to webview (use the already computed updatedList)
					await provider.postMessageToWebview({
						type: "dismissedUpsells",
						list: updatedList,
					})
				} catch (error) {
					// Fail silently as per Bruno's comment - it's OK to fail silently in this case
					provider.log(`Failed to dismiss upsell: ${error instanceof Error ? error.message : String(error)}`)
				}
			}
			break
		}
		case "getDismissedUpsells": {
			// Send the current list of dismissed upsells to the webview
			const dismissedUpsells = getGlobalState("dismissedUpsells") || []
			await provider.postMessageToWebview({
				type: "dismissedUpsells",
				list: dismissedUpsells,
			})
			break
		}
		// kilocode_change start
		case "addTaskToHistory": {
			if (message.historyItem) {
				await provider.updateTaskHistory(message.historyItem)
				await provider.postStateToWebview()
			}
			break
		}
		case "sessionShow": {
			vscode.window.showInformationMessage("Kilo cloud sessions are disabled in this personal build.")
			break
		}
		case "sessionShare": {
			vscode.window.showInformationMessage("Kilo cloud session sharing is disabled in this personal build.")
			break
		}
		case "shareTaskSession": {
			vscode.window.showInformationMessage("Kilo cloud session sharing is disabled in this personal build.")
			break
		}
		case "sessionFork": {
			vscode.window.showInformationMessage("Kilo cloud session forking is disabled in this personal build.")
			break
		}
		case "sessionSelect": {
			vscode.window.showInformationMessage("Kilo cloud session restore is disabled in this personal build.")
			break
		}
		case "singleCompletion": {
			try {
				const { text, completionRequestId } = message

				if (!completionRequestId) {
					throw new Error("Missing completionRequestId")
				}

				if (!text) {
					throw new Error("Missing prompt text")
				}

				// Always use current configuration
				const config = (await provider.getState()).apiConfiguration

				// Call the single completion handler
				const result = await singleCompletionHandler(config, text)

				// Send success response
				await provider.postMessageToWebview({
					type: "singleCompletionResult",
					completionRequestId,
					completionText: result,
					success: true,
				})
			} catch (error) {
				// Send error response
				await provider.postMessageToWebview({
					type: "singleCompletionResult",
					completionRequestId: message.completionRequestId,
					completionError: error instanceof Error ? error.message : String(error),
					success: false,
				})
			}
			break
		}
		// kilocode_change end
		// kilocode_change start - ManagedIndexer state
		case "requestManagedIndexerState": {
			ManagedIndexer.getInstance()?.sendStateToWebview()
			break
		}
		// kilocode_change end

		case "openMarkdownPreview": {
			if (message.text) {
				try {
					const tmpDir = os.tmpdir()
					const timestamp = Date.now()
					const tempFileName = `kilo-preview-${timestamp}.md`
					const tempFilePath = path.join(tmpDir, tempFileName)

					await fs.writeFile(tempFilePath, message.text, "utf8")

					const doc = await vscode.workspace.openTextDocument(tempFilePath)
					await vscode.commands.executeCommand("markdown.showPreview", doc.uri)
				} catch (error) {
					const errorMessage = error instanceof Error ? error.message : String(error)
					provider.log(`Error opening markdown preview: ${errorMessage}`)
					vscode.window.showErrorMessage(`Failed to open markdown preview: ${errorMessage}`)
				}
			}
			break
		}

		case "requestClaudeCodeRateLimits": {
			try {
				const { claudeCodeOAuthManager } = await import("../../integrations/claude-code/oauth")
				const accessToken = await claudeCodeOAuthManager.getAccessToken()

				if (!accessToken) {
					provider.postMessageToWebview({
						type: "claudeCodeRateLimits",
						error: "Not authenticated with Claude Code",
					})
					break
				}

				const { fetchRateLimitInfo } = await import("../../integrations/claude-code/streaming-client")
				const rateLimits = await fetchRateLimitInfo(accessToken)

				provider.postMessageToWebview({
					type: "claudeCodeRateLimits",
					values: rateLimits,
				})
			} catch (error) {
				const errorMessage = error instanceof Error ? error.message : String(error)
				provider.log(`Error fetching Claude Code rate limits: ${errorMessage}`)
				provider.postMessageToWebview({
					type: "claudeCodeRateLimits",
					error: errorMessage,
				})
			}
			break
		}

		case "requestOpenAiCodexRateLimits": {
			try {
				const { openAiCodexOAuthManager } = await import("../../integrations/openai-codex/oauth")
				const accessToken = await openAiCodexOAuthManager.getAccessToken()

				if (!accessToken) {
					provider.postMessageToWebview({
						type: "openAiCodexRateLimits",
						error: "Not authenticated with OpenAI Codex",
					})
					break
				}

				const accountId = await openAiCodexOAuthManager.getAccountId()
				const { fetchOpenAiCodexRateLimitInfo } = await import("../../integrations/openai-codex/rate-limits")
				const rateLimits = await fetchOpenAiCodexRateLimitInfo(accessToken, { accountId })

				provider.postMessageToWebview({
					type: "openAiCodexRateLimits",
					values: rateLimits,
				})
			} catch (error) {
				const errorMessage = error instanceof Error ? error.message : String(error)
				provider.log(`Error fetching OpenAI Codex rate limits: ${errorMessage}`)
				provider.postMessageToWebview({
					type: "openAiCodexRateLimits",
					error: errorMessage,
				})
			}
			break
		}

		case "openDebugApiHistory":
		case "openDebugUiHistory": {
			const currentTask = provider.getCurrentTask()
			if (!currentTask) {
				vscode.window.showErrorMessage("No active task to view history for")
				break
			}

			try {
				const { getTaskDirectoryPath } = await import("../../utils/storage")
				const globalStoragePath = provider.contextProxy.globalStorageUri.fsPath
				const taskDirPath = await getTaskDirectoryPath(globalStoragePath, currentTask.taskId)

				const fileName =
					message.type === "openDebugApiHistory" ? "api_conversation_history.json" : "ui_messages.json"
				const sourceFilePath = path.join(taskDirPath, fileName)

				// Check if file exists
				if (!(await fileExistsAtPath(sourceFilePath))) {
					vscode.window.showErrorMessage(`File not found: ${fileName}`)
					break
				}

				// Read the source file
				const content = await fs.readFile(sourceFilePath, "utf8")
				let jsonContent: unknown

				try {
					jsonContent = JSON.parse(content)
				} catch {
					vscode.window.showErrorMessage(`Failed to parse ${fileName}`)
					break
				}

				// Prettify the JSON
				const prettifiedContent = JSON.stringify(jsonContent, null, 2)

				// Create a temporary file
				const tmpDir = os.tmpdir()
				const timestamp = Date.now()
				const tempFileName = `kilo-debug-${message.type === "openDebugApiHistory" ? "api" : "ui"}-${currentTask.taskId.slice(0, 8)}-${timestamp}.json`
				const tempFilePath = path.join(tmpDir, tempFileName)

				await fs.writeFile(tempFilePath, prettifiedContent, "utf8")

				// Open the temp file in VS Code
				const doc = await vscode.workspace.openTextDocument(tempFilePath)
				await vscode.window.showTextDocument(doc, { preview: true })
			} catch (error) {
				const errorMessage = error instanceof Error ? error.message : String(error)
				provider.log(`Error opening debug history: ${errorMessage}`)
				vscode.window.showErrorMessage(`Failed to open debug history: ${errorMessage}`)
			}
			break
		}

		// Legacy Kilo device authentication is disabled in the personal build.
		case "startDeviceAuth": {
			await provider.postMessageToWebview({
				type: "deviceAuthFailed",
				deviceAuthError: "Kilo cloud authentication is disabled in this personal build.",
			})
			break
		}
		case "cancelDeviceAuth": {
			provider.cancelDeviceAuth()
			break
		}
		case "deviceAuthCompleteWithProfile": {
			provider.log("Ignored legacy Kilo device-auth completion in personal build.")
			break
		}
		case "downloadErrorDiagnostics": {
			const currentTask = provider.getCurrentTask()
			if (!currentTask) {
				vscode.window.showErrorMessage("No active task to generate diagnostics for")
				break
			}

			await generateErrorDiagnostics({
				taskId: currentTask.taskId,
				globalStoragePath: provider.contextProxy.globalStorageUri.fsPath,
				values: message.values,
				log: (msg) => provider.log(msg),
			})
			break
		}

		// kilocode_change start: Review mode scope selection
		case "reviewScopeSelected": {
			const scope = message.reviewScope
			if (scope === "uncommitted" || scope === "branch") {
				await provider.handleReviewScopeSelected(scope)
			}
			break
		}
		// kilocode_change end

		default: {
			// console.log(`Unhandled message type: ${message.type}`)
			//
			// Currently unhandled:
			//
			// "currentApiConfigName" |
			// "codebaseIndexEnabled" |
			// "enhancedPrompt" |
			// "systemPrompt" |
			// "exportModeResult" |
			// "importModeResult" |
			// "checkRulesDirectoryResult" |
			// "browserConnectionResult" |
			// "vsCodeSetting" |
			// "indexingStatusUpdate" |
			// "indexCleared" |
			// "marketplaceInstallResult" |
			// "shareTaskSuccess" |
			// "playSound" |
			// "draggedImages" |
			// "setApiConfigPassword" |
			// "setopenAiCustomModelInfo" |
			// "marketplaceButtonClicked" |
			// "cancelMarketplaceInstall" |
			// "imageGenerationSettings"
			break
		}
	}
}
