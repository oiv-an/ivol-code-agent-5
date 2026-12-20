import * as fs from "fs"
import { resolvePinnedToolAvailability } from "../kilocode/pinned-tools/resolvePinnedTools" // kilocode_change
import * as path from "path"
import * as vscode from "vscode"
import os from "os"
import crypto from "crypto"
import { v7 as uuidv7 } from "uuid"
import EventEmitter from "events"

import { AskIgnoredError } from "./AskIgnoredError"
// kilocode_change start
import {
	readOrdinaryPreparation,
	readOrdinaryPreparationDocumentHash,
	saveOrdinaryPreparation,
} from "./kilocode/ordinaryPreparationStorage"
import {
	OrdinaryContextPreparation,
	ORDINARY_CONTEXT_PREPARATION_PROMPT,
	ORDINARY_TASK_INSTRUCTIONS,
} from "./kilocode/OrdinaryContextPreparation"
// kilocode_change end
import { resolveContextMemoryMode } from "../task-document/settings" // kilocode_change
import { pickModelSelection } from "../config/kilocode/taskModelSelection" // kilocode_change
import { redactPotentialSecrets } from "../context-management/redact-secrets" // kilocode_change

import { Anthropic } from "@anthropic-ai/sdk"
import OpenAI from "openai"
import debounce from "lodash.debounce"
import delay from "delay"
import pWaitFor from "p-wait-for"
import { serializeError } from "serialize-error"
import { Package } from "../../shared/package"
import { formatToolInvocation } from "../tools/helpers/toolResultFormatting"

import {
	type TaskLike,
	type TaskMetadata,
	type TaskEvents,
	type ProviderSettings,
	type TokenUsage,
	type ToolUsage,
	type ToolName,
	type ContextCondense,
	type ContextHandoffProgress, // kilocode_change
	type ContextTruncation,
	type ClineMessage,
	type ClineSay,
	type ClineAsk,
	type ToolProgressStatus,
	type HistoryItem,
	type CreateTaskOptions,
	type ModelInfo,
	type ToolProtocol,
	type ClineApiReqCancelReason,
	type ClineApiReqInfo,
	RooCodeEventName,
	TelemetryEventName,
	TaskStatus,
	TodoItem,
	getApiProtocol,
	getModelId,
	isIdleAsk,
	isInteractiveAsk,
	isResumableAsk,
	isYoloModeActive, // kilocode_change: enforce the deadline at each approval
	isNativeProtocol,
	QueuedMessage,
	DEFAULT_CONSECUTIVE_MISTAKE_LIMIT,
	DEFAULT_CHECKPOINT_TIMEOUT_SECONDS,
	MAX_CHECKPOINT_TIMEOUT_SECONDS,
	MIN_CHECKPOINT_TIMEOUT_SECONDS,
	TOOL_PROTOCOL,
	ConsecutiveMistakeError,
} from "@roo-code/types"
import { TelemetryService } from "@roo-code/telemetry"
import { CloudService, BridgeOrchestrator } from "@roo-code/cloud"
import { resolveToolProtocol, detectToolProtocolFromHistory } from "../../utils/resolveToolProtocol"

// api
import { ApiHandler, ApiHandlerCreateMessageMetadata, buildApiHandler } from "../../api"
import { ApiStream, GroundingSource } from "../../api/transform/stream"
import { maybeRemoveImageBlocks } from "../../api/transform/image-cleaning"
import { VirtualQuotaFallbackHandler } from "../../api/providers/virtual-quota-fallback" // kilocode_change: Import VirtualQuotaFallbackHandler for model change notifications
// kilocode_change start
import { NonRetryableApiError, isNonRetryableApiError } from "../../api/providers/utils/non-retryable-api-error"
import { OpenAiTransportError, isOpenAiTransportError } from "../../api/providers/utils/openai-transport-error"
// kilocode_change end

// shared
import { findLastIndex } from "../../shared/array"
import { combineApiRequests } from "../../shared/combineApiRequests"
import { combineCommandSequences } from "../../shared/combineCommandSequences"
import { t } from "../../i18n"
import { getApiMetrics, hasTokenUsageChanged, hasToolUsageChanged } from "../../shared/getApiMetrics"
import { ClineAskResponse } from "../../shared/WebviewMessage"
import { defaultModeSlug, getModeBySlug, getGroupName } from "../../shared/modes"
import { DiffStrategy, type ToolUse, type ToolParamName, toolParamNames } from "../../shared/tools"
import { EXPERIMENT_IDS, experiments } from "../../shared/experiments"
import { getModelMaxOutputTokens } from "../../shared/api"

// services
import { UrlContentFetcher } from "../../services/browser/UrlContentFetcher"
import { BrowserSession } from "../../services/browser/BrowserSession"
import { McpHub } from "../../services/mcp/McpHub"
import { McpServerManager } from "../../services/mcp/McpServerManager"
import { RepoPerTaskCheckpointService } from "../../services/checkpoints"

// integrations
import { DiffViewProvider } from "../../integrations/editor/DiffViewProvider"
import { findToolName } from "../../integrations/misc/export-markdown"
import { RooTerminalProcess } from "../../integrations/terminal/types"
import { TerminalRegistry } from "../../integrations/terminal/TerminalRegistry"

// utils
import { calculateApiCostAnthropic, calculateApiCostOpenAI } from "../../shared/cost"
import { waitForOpenRouterPriceCatalog } from "../../api/providers/kilocode/openrouter-pricing" // kilocode_change
import { getWorkspacePath } from "../../utils/path"
import { sanitizeToolUseId } from "../../utils/tool-id"

// prompts
import { formatResponse } from "../prompts/responses"
import { SYSTEM_PROMPT } from "../prompts/system"
import { buildNativeToolsArrayWithRestrictions } from "./build-tools"

// core modules
import { ToolRepetitionDetector } from "../tools/ToolRepetitionDetector"
import { restoreTodoListForTask } from "../tools/UpdateTodoListTool"
import { FileContextTracker } from "../context-tracking/FileContextTracker"
import { RooIgnoreController } from "../ignore/RooIgnoreController"
import { RooProtectedController } from "../protect/RooProtectedController"
import { type AssistantMessageContent, presentAssistantMessage } from "../assistant-message"
import { AssistantMessageParser } from "../assistant-message/AssistantMessageParser"
import { NativeToolCallParser } from "../assistant-message/NativeToolCallParser"
import { manageContext, willManageContext, type ContextManagementOptions } from "../context-management" // kilocode_change
import { ClineProvider } from "../webview/ClineProvider"
import { MultiSearchReplaceDiffStrategy } from "../diff/strategies/multi-search-replace"
import { MultiFileSearchReplaceDiffStrategy } from "../diff/strategies/multi-file-search-replace"
import {
	type ApiMessage,
	readApiMessages,
	saveApiMessages,
	readTaskMessages,
	saveTaskMessages,
	taskMetadata,
} from "../task-persistence"
import { saveQueuedMessages } from "../task-persistence/queuedMessages" // kilocode_change
import { getTaskDirectoryPath } from "../../utils/storage"
import { resolveProjectTaskDirectory } from "../../services/kilocode/project-task-storage" // kilocode_change
import { getEnvironmentDetails } from "../environment/getEnvironmentDetails"
import { checkContextWindowExceededError } from "../context/context-management/context-error-handling"
import {
	type CheckpointDiffOptions,
	type CheckpointRestoreOptions,
	getCheckpointService,
	checkpointSave,
	checkpointRestore,
	checkpointDiff,
} from "../checkpoints"
import { processKiloUserContentMentions } from "../mentions/processKiloUserContentMentions" // kilocode_change
import { refreshWorkflowToggles } from "../context/instructions/workflows" // kilocode_change
import { parseMentions } from "../mentions" // kilocode_change
import { parseKiloSlashCommands } from "../slash-commands/kilo" // kilocode_change
import { GlobalFileNames } from "../../shared/globalFileNames" // kilocode_change
import { ensureLocalKilorulesDirExists } from "../context/instructions/kilo-rules" // kilocode_change
import { processUserContentMentions } from "../mentions/processUserContentMentions"
import {
	type SummarizeResponse,
	getMessagesSinceLastSummary,
	summarizeConversation,
	getEffectiveApiHistory,
	uncondenseForExtendedThinking,
} from "../condense"
// kilocode_change start: explicit keep marks that survive context compaction
import { type PinChange, type PinnedBy, pinMessages, unpinMessages } from "../kilocode/context-pinning"
import { findChatMessageTarget } from "../kilocode/context-pinning/chat-message-target" // kilocode_change
import {
	compactMessageImages,
	findLastUserMessageIndex,
	historyImageOptions,
	requestImageOptions,
} from "../kilocode/image-compaction/imageCompaction" // kilocode_change
// kilocode_change end
import { MessageQueueService } from "../message-queue/MessageQueueService"

import {
	isAnyRecognizedKiloCodeError,
	isPaymentRequiredError,
	isUnauthorizedGenericError,
	isUnauthorizedPaidModelError,
	isUnauthorizedPromotionLimitError,
} from "../../shared/kilocode/errorUtils"
import { getAppUrl } from "@roo-code/types"
import { getKilocodeDefaultModel } from "../../api/providers/kilocode/getKilocodeDefaultModel" // kilocode_change
import { addOrMergeUserContent } from "./kilocode"
import { correctInflatedPromptTokens, findPreviousPromptTokens } from "./kilocode/usageSanity" // kilocode_change
import { collectLoadedMcpServers } from "./kilocode/lazyMcp" // kilocode_change
import { AutoApprovalHandler, checkAutoApproval, getOutsideWorkspaceBlock } from "../auto-approval" // kilocode_change
import { MessageManager } from "../message-manager"
import { validateAndFixToolResultIds } from "./validateToolResultIds"
import { deduplicateToolUseBlocks } from "./deduplicateToolUseBlocks"

const MAX_EXPONENTIAL_BACKOFF_SECONDS = 600 // 10 minutes
const DEFAULT_USAGE_COLLECTION_TIMEOUT_MS = 5000 // 5 seconds
const FORCED_CONTEXT_REDUCTION_PERCENT = 75 // Keep 75% of context (remove 25%) on context window errors
const MAX_CONTEXT_WINDOW_RETRIES = 3 // Maximum retries for context window errors
// kilocode_change start
const MAX_CHUTES_TERMINATED_RETRY_ATTEMPTS = 2 // Allow up to 2 retries (3 total attempts) before failing fast
const MAX_OPENAI_TRANSPORT_RETRY_ATTEMPTS = 2 // First-chunk failures: initial request plus two automatic retries.
// A provider that rejects the request itself (HTTP 400) usually rejects an identical
// replay too, so automatic retries stop after the same small budget and the user decides.
const MAX_BAD_REQUEST_RETRY_ATTEMPTS = 2
// A response that used (almost) the whole output budget, or a stream the provider ended
// before the model message was complete, was cut by the output token limit.
const OUTPUT_LIMIT_TRUNCATION_RATIO = 0.95
const OUTPUT_LIMIT_ERROR_PATTERN = /complete model message|max_tokens/i
const OUTPUT_LIMIT_TRUNCATED_ASSISTANT_TEXT = "[Response truncated: output limit reached]"
const OUTPUT_LIMIT_TRUNCATION_HINT =
	"Your previous response hit the output token limit before finishing (no tool call was completed). Do not rewrite whole files. Edit existing files with apply_diff in small hunks; create large new files in parts of ≤300 lines (write_to_file first part, then append/insert). Keep reasoning short and act."
const OUTPUT_LIMIT_TRUNCATION_NOTICE =
	"The response hit the output token limit before finishing. The request is not repeated as is: the model was asked to continue in smaller steps."
const OUTPUT_LIMIT_REPEATED_ERROR =
	"The model hit the output token limit twice in a row. Retry to let it continue in smaller steps, or change the task (for example, ask for smaller edits)."
const REQUEST_CLEANUP_ABORT_REASON = Symbol("completed request cleanup")
/**
 * The user pressed Retry after a failed request. The ordinary request loop starts a fresh
 * attempt with its own request row, so Stop and Resume behave exactly as for any request.
 */
export class ManualApiRetryRequested extends Error {
	constructor() {
		super("The user requested a fresh API attempt")
		this.name = "ManualApiRetryRequested"
	}
}
// kilocode_change end

const CONFIGURED_SECRET_KEY_PATTERN =
	/(?:api.?key|token|password|secret|authorization|cookie|credential|client.?secret|refresh.?token|access.?token)/i

function collectConfiguredSecrets(value: unknown): string[] {
	const secrets = new Set<string>()
	const visited = new WeakSet<object>()

	const visit = (current: unknown, secretContext = false): void => {
		if (typeof current === "string") {
			const candidate = current.trim()
			if (secretContext && candidate.length >= 4) {
				secrets.add(candidate)
			}
			return
		}
		if (!current || typeof current !== "object") {
			return
		}
		if (visited.has(current)) {
			return
		}
		visited.add(current)

		if (Array.isArray(current)) {
			for (const item of current) {
				visit(item, secretContext)
			}
			return
		}

		const record = current as Record<string, unknown>
		const headerName = [record.key, record.name, record.header].find(
			(candidate): candidate is string => typeof candidate === "string",
		)
		if (headerName && CONFIGURED_SECRET_KEY_PATTERN.test(headerName)) {
			visit(record.value, true)
		}

		for (const [key, nestedValue] of Object.entries(record)) {
			visit(nestedValue, secretContext || CONFIGURED_SECRET_KEY_PATTERN.test(key))
		}
	}

	visit(value)
	return [...secrets].sort((a, b) => b.length - a.length)
}
export interface TaskOptions extends CreateTaskOptions {
	context: vscode.ExtensionContext // kilocode_change
	provider: ClineProvider
	apiConfiguration: ProviderSettings
	enableDiff?: boolean
	enableCheckpoints?: boolean
	checkpointTimeout?: number
	enableBridge?: boolean
	fuzzyMatchThreshold?: number
	consecutiveMistakeLimit?: number
	task?: string
	images?: string[]
	historyItem?: HistoryItem
	experiments?: Record<string, boolean>
	startTask?: boolean
	rootTask?: Task
	parentTask?: Task
	taskNumber?: number
	onCreated?: (task: Task) => void
	initialTodos?: TodoItem[]
	initialQueuedMessages?: QueuedMessage[] // kilocode_change
	workspacePath?: string
	/** Initial status for the task's history item (e.g., "active" for child tasks) */
	initialStatus?: "active" | "delegated" | "completed"
}

type UserContent = Array<Anthropic.ContentBlockParam> // kilocode_change

// kilocode_change: why a summary-based context reduction was started.
export type ContextPreparationTrigger = "automatic" | "manual" | "tool" | "extended-thinking" | "forced"

export class Task extends EventEmitter<TaskEvents> implements TaskLike {
	private context: vscode.ExtensionContext // kilocode_change

	readonly taskId: string
	private taskIsFavorited?: boolean // kilocode_change
	readonly rootTaskId?: string
	readonly parentTaskId?: string
	childTaskId?: string
	pendingNewTaskToolCallId?: string

	readonly instanceId: string
	readonly metadata: TaskMetadata

	todoList?: TodoItem[]

	readonly rootTask: Task | undefined
	readonly parentTask: Task | undefined
	readonly taskNumber: number
	readonly workspacePath: string

	/**
	 * The mode associated with this task. Persisted across sessions
	 * to maintain user context when reopening tasks from history.
	 *
	 * ## Lifecycle
	 *
	 * ### For new tasks:
	 * 1. Initially `undefined` during construction
	 * 2. Asynchronously initialized from provider state via `initializeTaskMode()`
	 * 3. Falls back to `defaultModeSlug` if provider state is unavailable
	 *
	 * ### For history items:
	 * 1. Immediately set from `historyItem.mode` during construction
	 * 2. Falls back to `defaultModeSlug` if mode is not stored in history
	 *
	 * ## Important
	 * This property should NOT be accessed directly until `taskModeReady` promise resolves.
	 * Use `getTaskMode()` for async access or `taskMode` getter for sync access after initialization.
	 *
	 * @private
	 * @see {@link getTaskMode} - For safe async access
	 * @see {@link taskMode} - For sync access after initialization
	 * @see {@link waitForModeInitialization} - To ensure initialization is complete
	 */
	private _taskMode: string | undefined

	/**
	 * The tool protocol locked to this task. Once set, the task will continue
	 * using this protocol even if user settings change.
	 *
	 * ## Why This Matters
	 * When NTC (Native Tool Calling) is enabled, XML parsing does NOT occur.
	 * If a task previously used XML tools, resuming it with NTC enabled would
	 * break because the tool calls in the history would not be parseable.
	 *
	 * ## Lifecycle
	 *
	 * ### For new tasks:
	 * 1. Set immediately in constructor via `resolveToolProtocol()`
	 * 2. Locked for the lifetime of the task
	 *
	 * ### For history items:
	 * 1. If `historyItem.toolProtocol` exists, use it
	 * 2. Otherwise, detect from API history via `detectToolProtocolFromHistory()`
	 * 3. If no tools in history, use `resolveToolProtocol()` from current settings
	 *
	 * @private
	 */
	private _taskToolProtocol: ToolProtocol | undefined

	/**
	 * Promise that resolves when the task mode has been initialized.
	 * This ensures async mode initialization completes before the task is used.
	 *
	 * ## Purpose
	 * - Prevents race conditions when accessing task mode
	 * - Ensures provider state is properly loaded before mode-dependent operations
	 * - Provides a synchronization point for async initialization
	 *
	 * ## Resolution timing
	 * - For history items: Resolves immediately (sync initialization)
	 * - For new tasks: Resolves after provider state is fetched (async initialization)
	 *
	 * @private
	 * @see {@link waitForModeInitialization} - Public method to await this promise
	 */
	private taskModeReady: Promise<void>

	/**
	 * The API configuration name (provider profile) associated with this task.
	 * Persisted across sessions to maintain the provider profile when reopening tasks from history.
	 *
	 * ## Lifecycle
	 *
	 * ### For new tasks:
	 * 1. Initially `undefined` during construction
	 * 2. Asynchronously initialized from provider state via `initializeTaskApiConfigName()`
	 * 3. Falls back to "default" if provider state is unavailable
	 *
	 * ### For history items:
	 * 1. Immediately set from `historyItem.apiConfigName` during construction
	 * 2. Falls back to undefined if not stored in history (for backward compatibility)
	 *
	 * ## Important
	 * If you need a non-`undefined` provider profile (e.g., for profile-dependent operations),
	 * wait for `taskApiConfigReady` first (or use `getTaskApiConfigName()`).
	 * The sync `taskApiConfigName` getter may return `undefined` for backward compatibility.
	 *
	 * @private
	 * @see {@link getTaskApiConfigName} - For safe async access
	 * @see {@link taskApiConfigName} - For sync access after initialization
	 */
	private _taskApiConfigName: string | undefined

	// kilocode_change: chat-footer model/reasoning/preset choice that belongs to this task only
	private _taskModelSelection: HistoryItem["modelSelection"]

	/**
	 * Promise that resolves when the task API config name has been initialized.
	 * This ensures async API config name initialization completes before the task is used.
	 *
	 * ## Purpose
	 * - Prevents race conditions when accessing task API config name
	 * - Ensures provider state is properly loaded before profile-dependent operations
	 * - Provides a synchronization point for async initialization
	 *
	 * ## Resolution timing
	 * - For history items: Resolves immediately (sync initialization)
	 * - For new tasks: Resolves after provider state is fetched (async initialization)
	 *
	 * @private
	 */
	private taskApiConfigReady: Promise<void>

	providerRef: WeakRef<ClineProvider>
	private readonly globalStoragePath: string
	abort: boolean = false
	currentRequestAbortController?: AbortController
	skipPrevResponseIdOnce: boolean = false

	// TaskStatus
	idleAsk?: ClineMessage
	resumableAsk?: ClineMessage
	interactiveAsk?: ClineMessage

	didFinishAbortingStream = false
	abandoned = false
	abortReason?: ClineApiReqCancelReason
	isInitialized = false
	isPaused: boolean = false

	// API
	apiConfiguration: ProviderSettings
	api: ApiHandler
	private static lastGlobalApiRequestTime?: number
	private autoApprovalHandler: AutoApprovalHandler

	/**
	 * Reset the global API request timestamp. This should only be used for testing.
	 * @internal
	 */
	static resetGlobalApiRequestTime(): void {
		Task.lastGlobalApiRequestTime = undefined
	}

	toolRepetitionDetector: ToolRepetitionDetector
	rooIgnoreController?: RooIgnoreController
	rooProtectedController?: RooProtectedController
	fileContextTracker: FileContextTracker
	urlContentFetcher: UrlContentFetcher
	terminalProcess?: RooTerminalProcess
	// kilocode_change start: live operation state is transient, never restored from history.
	public currentOperation: { name: string; details: string; startedAt: number } | null = null
	public readonly toolAbortController = new AbortController()

	public async setCurrentOperation(operation: typeof this.currentOperation): Promise<void> {
		if (this.abort || this.abandoned) return
		this.currentOperation = operation
		await this.providerRef.deref()?.postMessageToWebview({
			type: "currentTaskStateUpdated",
			taskId: this.taskId,
			taskState: { currentTaskOperation: operation },
		})
	}
	// kilocode_change end

	// Computer User
	browserSession: BrowserSession

	// Editing
	diffViewProvider: DiffViewProvider
	diffStrategy?: DiffStrategy
	diffEnabled: boolean = false
	fuzzyMatchThreshold: number
	didEditFile: boolean = false

	// LLM Messages & Chat Messages
	apiConversationHistory: ApiMessage[] = []
	clineMessages: ClineMessage[] = []

	/**
	 * cumulative cost of API calls from messages that were deleted during this session.
	 * this ensures the total cost displayed to the user reflects all API usage,
	 * even if messages are removed from the conversation history.
	 */
	private _deletedApiCost: number = 0 // kilocode_change

	// Ask
	private askResponse?: ClineAskResponse
	private askResponseText?: string
	private askResponseImages?: string[]
	public lastMessageTs?: number
	private autoApprovalTimeoutRef?: NodeJS.Timeout
	private remotePendingAsk?: { ts: number; invocation: symbol } // kilocode_change

	// Tool Use
	consecutiveMistakeCount: number = 0
	consecutiveMistakeLimit: number
	consecutiveMistakeCountForApplyDiff: Map<string, number> = new Map()
	consecutiveMistakeCountForEditFile: Map<string, number> = new Map()
	consecutiveNoToolUseCount: number = 0
	consecutiveNoAssistantMessagesCount: number = 0
	consecutiveOutputLimitTruncations: number = 0 // kilocode_change
	toolUsage: ToolUsage = {}
	// kilocode_change start: lazy MCP — servers whose tool schemas are sent (append-only)
	loadedMcpServers: Set<string> = new Set()

	/** Undefined when lazy MCP loading is disabled (all MCP schemas sent eagerly). */
	getLazyMcpServers(): Set<string> | undefined {
		const enabled = vscode.workspace.getConfiguration?.(Package.name)?.get<boolean>("lazyMcpTools", true) ?? true
		if (!enabled) return undefined
		const provider = this.providerRef?.deref() as { getMcpHub?: () => any } | undefined
		collectLoadedMcpServers(
			this.apiConversationHistory as any[],
			typeof provider?.getMcpHub === "function" ? provider.getMcpHub() : undefined,
			this.loadedMcpServers,
		)
		return this.loadedMcpServers
	}
	// kilocode_change end

	// Checkpoints
	enableCheckpoints: boolean
	checkpointTimeout: number
	checkpointService?: RepoPerTaskCheckpointService
	checkpointServiceInitializing = false

	// Task Bridge
	enableBridge: boolean

	// Message Queue Service
	public readonly messageQueueService: MessageQueueService
	private stoppedQueuedMessages?: QueuedMessage[] // kilocode_change: retain pending input for same-task rehydration.
	private messageQueueStateChangedHandler: (() => void) | undefined

	// Streaming
	isWaitingForFirstChunk = false
	isStreaming = false
	currentStreamingContentIndex = 0
	currentStreamingDidCheckpoint = false
	assistantMessageContent: AssistantMessageContent[] = []
	presentAssistantMessageLocked = false
	presentAssistantMessageHasPendingUpdates = false
	userMessageContent: (
		| Anthropic.TextBlockParam
		| Anthropic.ImageBlockParam
		| Anthropic.ToolResultBlockParam // kilocode_change
	)[] = []
	userMessageContentReady = false

	/**
	 * Push a tool_result block to userMessageContent, preventing duplicates.
	 * This is critical for native tool protocol where duplicate tool_use_ids cause API errors.
	 *
	 * @param toolResult - The tool_result block to add
	 * @returns true if added, false if duplicate was skipped
	 */
	public pushToolResultToUserContent(toolResult: Anthropic.ToolResultBlockParam): boolean {
		const existingResult = this.userMessageContent.find(
			(block): block is Anthropic.ToolResultBlockParam =>
				block.type === "tool_result" && block.tool_use_id === toolResult.tool_use_id,
		)
		if (existingResult) {
			console.warn(
				`[Task#pushToolResultToUserContent] Skipping duplicate tool_result for tool_use_id: ${toolResult.tool_use_id}`,
			)
			return false
		}
		this.userMessageContent.push(toolResult)
		return true
	}
	didRejectTool = false
	didAlreadyUseTool = false
	didToolFailInCurrentTurn = false
	didCompleteReadingStream = false
	assistantMessageParser?: AssistantMessageParser
	private providerProfileChangeListener?: (config: { name: string; provider?: string }) => void

	// Native tool call streaming state (track which index each tool is at)
	private streamingToolCallIndices: Map<string, number> = new Map()

	// Cached model info for current streaming session (set at start of each API request)
	// This prevents excessive getModel() calls during tool execution
	cachedStreamingModel?: { id: string; info: ModelInfo }

	// Token Usage Cache
	private tokenUsageSnapshot?: TokenUsage
	private tokenUsageSnapshotAt?: number

	// Tool Usage Cache
	private toolUsageSnapshot?: ToolUsage

	// Token Usage Throttling - Debounced emit function
	private readonly TOKEN_USAGE_EMIT_INTERVAL_MS = 2000 // 2 seconds
	private debouncedEmitTokenUsage: ReturnType<typeof debounce>

	// Cloud Sync Tracking
	private cloudSyncedMessageTimestamps: Set<number> = new Set()

	// Initial status for the task's history item (set at creation time to avoid race conditions)
	private readonly initialStatus?: "active" | "delegated" | "completed"

	// MessageManager for high-level message operations (lazy initialized)
	private _messageManager?: MessageManager

	// kilocode_change start: CURRENT_TASK.md must be updated before the history shrinks.
	private contextPreparation?: {
		controller: AbortController
		historyHash: string
		memoryMode?: ReturnType<typeof resolveContextMemoryMode>
		configuration?: ProviderSettings
	}
	private manualContextCondensationInProgress = false
	private ordinaryContextPreparation?: OrdinaryContextPreparation
	private ordinaryPreparationDecision = false
	private ordinaryRequestLoopActive = false
	// kilocode_change end

	constructor({
		context, // kilocode_change
		provider,
		apiConfiguration,
		enableDiff = false,
		enableCheckpoints = true,
		checkpointTimeout = DEFAULT_CHECKPOINT_TIMEOUT_SECONDS,
		enableBridge = false,
		fuzzyMatchThreshold = 1.0,
		consecutiveMistakeLimit = DEFAULT_CONSECUTIVE_MISTAKE_LIMIT,
		task,
		images,
		historyItem,
		experiments: experimentsConfig,
		startTask = true,
		rootTask,
		parentTask,
		taskNumber = -1,
		onCreated,
		initialTodos,
		initialQueuedMessages, // kilocode_change
		workspacePath,
		initialStatus,
	}: TaskOptions) {
		super()
		this.context = context // kilocode_change

		if (startTask && !task && !images && !historyItem) {
			throw new Error("Either historyItem or task/images must be provided")
		}

		if (
			!checkpointTimeout ||
			checkpointTimeout > MAX_CHECKPOINT_TIMEOUT_SECONDS ||
			checkpointTimeout < MIN_CHECKPOINT_TIMEOUT_SECONDS
		) {
			throw new Error(
				"checkpointTimeout must be between " +
					MIN_CHECKPOINT_TIMEOUT_SECONDS +
					" and " +
					MAX_CHECKPOINT_TIMEOUT_SECONDS +
					" seconds",
			)
		}

		this.taskId = historyItem ? historyItem.id : uuidv7()
		this.taskIsFavorited = historyItem?.isFavorited // kilocode_change
		this.rootTaskId = historyItem ? historyItem.rootTaskId : rootTask?.taskId
		this.parentTaskId = historyItem ? historyItem.parentTaskId : parentTask?.taskId
		this.childTaskId = undefined

		this.metadata = {
			task: historyItem ? historyItem.task : task,
			images: historyItem ? [] : images,
		}

		// Normal use-case is usually retry similar history task with new workspace.
		this.workspacePath = parentTask
			? parentTask.workspacePath
			: (workspacePath ?? getWorkspacePath(path.join(os.homedir(), "Documents"))) // kilocode_change: use Documents instead of Desktop as default

		resolveProjectTaskDirectory(this.taskId, this.workspacePath, !historyItem) // kilocode_change: pin new tasks before the first save.
		this.instanceId = crypto.randomUUID().slice(0, 8)
		this.taskNumber = -1

		this.rooIgnoreController = new RooIgnoreController(this.cwd)
		this.rooProtectedController = new RooProtectedController(this.cwd)
		this.fileContextTracker = new FileContextTracker(provider, this.taskId)

		this.rooIgnoreController.initialize().catch((error) => {
			console.error("Failed to initialize RooIgnoreController:", error)
		})

		this.apiConfiguration = apiConfiguration
		this.api = buildApiHandler(this.apiConfiguration)
		// kilocode_change start: Listen for model changes in virtual quota fallback
		if (this.api instanceof VirtualQuotaFallbackHandler) {
			this.api.on("handlerChanged", () => {
				this.emit("modelChanged")
			})
		}
		// kilocode_change end
		this.autoApprovalHandler = new AutoApprovalHandler()

		this.urlContentFetcher = new UrlContentFetcher(provider.context)
		this.browserSession = new BrowserSession(provider.context, (isActive: boolean) => {
			// Add a message to indicate browser session status change
			this.say("browser_session_status", isActive ? "Browser session opened" : "Browser session closed")
			// Broadcast to browser panel
			this.broadcastBrowserSessionUpdate()

			// When a browser session becomes active, automatically open/reveal the Browser Session tab
			if (isActive) {
				try {
					// Lazy-load to avoid circular imports at module load time
					const { BrowserSessionPanelManager } = require("../webview/BrowserSessionPanelManager")
					const providerRef = this.providerRef.deref()
					if (providerRef) {
						BrowserSessionPanelManager.getInstance(providerRef)
							.show()
							.catch(() => {})
					}
				} catch (err) {
					console.error("[Task] Failed to auto-open Browser Session panel:", err)
				}
			}
		})
		// kilocode_change: command freshness is separate from host-scoped browser consent.
		this.browserSession.setCallerGuard?.(
			() => !this.abandoned && this.providerRef.deref()?.getCurrentTask() === this,
		)
		this.diffEnabled = enableDiff
		this.fuzzyMatchThreshold = fuzzyMatchThreshold
		this.consecutiveMistakeLimit = consecutiveMistakeLimit ?? DEFAULT_CONSECUTIVE_MISTAKE_LIMIT
		this.providerRef = new WeakRef(provider)
		// kilocode_change start: Handle CLI mode where globalStorageUri might not be properly set
		this.globalStoragePath = provider.context?.globalStorageUri?.fsPath ?? this.getCliGlobalStoragePath()
		// kilocode_change end
		this.diffViewProvider = new DiffViewProvider(this.cwd, this)
		this.enableCheckpoints = enableCheckpoints
		this.checkpointTimeout = checkpointTimeout
		this.enableBridge = enableBridge

		this.parentTask = parentTask
		this.taskNumber = taskNumber
		this.initialStatus = initialStatus

		// Store the task's mode and API config name when it's created.
		// For history items, use the stored values; for new tasks, we'll set them
		// after getting state.
		if (historyItem) {
			this._taskMode = historyItem.mode || defaultModeSlug
			this._taskApiConfigName = historyItem.apiConfigName
			this._taskModelSelection = pickModelSelection(apiConfiguration) // kilocode_change: includes restored choices or legacy defaults.
			this.taskModeReady = Promise.resolve()
			this.taskApiConfigReady = Promise.resolve()
			TelemetryService.instance.captureTaskRestarted(this.taskId)

			// For history items, use the persisted tool protocol if available.
			// If not available (old tasks), it will be detected in resumeTaskFromHistory.
			this._taskToolProtocol = historyItem.toolProtocol
		} else {
			// For new tasks, don't set the mode/apiConfigName yet - wait for async initialization.
			this._taskMode = undefined
			this._taskApiConfigName = undefined
			this._taskModelSelection = pickModelSelection(apiConfiguration) // kilocode_change: freeze before the first request.
			this.taskModeReady = this.initializeTaskMode(provider)
			this.taskApiConfigReady = this.initializeTaskApiConfigName(provider)
			TelemetryService.instance.captureTaskCreated(this.taskId)

			// For new tasks, resolve and lock the tool protocol immediately.
			// This ensures the task will continue using this protocol even if
			// user settings change.
			const modelInfo = this.api.getModel().info
			this._taskToolProtocol = resolveToolProtocol(this.apiConfiguration, modelInfo)
		}

		// Initialize the assistant message parser based on the locked tool protocol.
		// For native protocol, tool calls come as tool_call chunks, not XML.
		// For history items without a persisted protocol, we default to XML parser
		// and will update it in resumeTaskFromHistory after detection.
		const effectiveProtocol = this._taskToolProtocol || "xml"
		this.assistantMessageParser = effectiveProtocol !== "native" ? new AssistantMessageParser() : undefined

		this.messageQueueService = new MessageQueueService(initialQueuedMessages) // kilocode_change

		this.messageQueueStateChangedHandler = () => {
			this.emit(RooCodeEventName.TaskUserMessage, this.taskId)
			// kilocode_change start: queue changes only need a small task delta, not the full conversation
			void this.postCurrentTaskStateToWebview().catch((error) => {
				console.warn("Failed to post current task state:", error)
			})
			this.persistQueuedMessages()
			// kilocode_change end
		}

		this.messageQueueService.on("stateChanged", this.messageQueueStateChangedHandler)

		// Listen for provider profile changes to update parser state
		this.setupProviderProfileChangeListener(provider)

		// Only set up diff strategy if diff is enabled.
		if (this.diffEnabled) {
			// Default to old strategy, will be updated if experiment is enabled.
			this.diffStrategy = new MultiSearchReplaceDiffStrategy(this.fuzzyMatchThreshold)

			// Check experiment asynchronously and update strategy if needed.
			provider.getState().then((state) => {
				const isMultiFileApplyDiffEnabled = experiments.isEnabled(
					state.experiments ?? {},
					EXPERIMENT_IDS.MULTI_FILE_APPLY_DIFF,
				)

				if (isMultiFileApplyDiffEnabled) {
					this.diffStrategy = new MultiFileSearchReplaceDiffStrategy(this.fuzzyMatchThreshold)
				}
			})
		}

		this.toolRepetitionDetector = new ToolRepetitionDetector(this.consecutiveMistakeLimit)

		// Initialize todo list if provided
		if (initialTodos && initialTodos.length > 0) {
			this.todoList = initialTodos
		}

		// Initialize debounced token usage emit function
		// Uses debounce with maxWait to achieve throttle-like behavior:
		// - leading: true  - Emit immediately on first call
		// - trailing: true - Emit final state when updates stop
		// - maxWait        - Ensures at most one emit per interval during rapid updates (throttle behavior)
		this.debouncedEmitTokenUsage = debounce(
			(tokenUsage: TokenUsage, toolUsage: ToolUsage) => {
				const tokenChanged = hasTokenUsageChanged(tokenUsage, this.tokenUsageSnapshot)
				const toolChanged = hasToolUsageChanged(toolUsage, this.toolUsageSnapshot)

				if (tokenChanged || toolChanged) {
					this.emit(RooCodeEventName.TaskTokenUsageUpdated, this.taskId, tokenUsage, toolUsage)
					this.tokenUsageSnapshot = tokenUsage
					this.tokenUsageSnapshotAt = this.clineMessages.at(-1)?.ts
					// Deep copy tool usage for snapshot
					this.toolUsageSnapshot = JSON.parse(JSON.stringify(toolUsage))
				}
			},
			this.TOKEN_USAGE_EMIT_INTERVAL_MS,
			{ leading: true, trailing: true, maxWait: this.TOKEN_USAGE_EMIT_INTERVAL_MS },
		)

		onCreated?.(this)

		if (startTask) {
			if (task || images) {
				void this.startTask(task, images).catch((error) => this.reportLifecycleFailure(error)) // kilocode_change
			} else if (historyItem) {
				void this.resumeTaskFromHistory().catch((error) => this.reportLifecycleFailure(error)) // kilocode_change
			} else {
				throw new Error("Either historyItem or task/images must be provided")
			}
		}
	}

	// kilocode_change start
	/**
	 * True when nothing in this task can move it forward: no question waits for the user,
	 * no request or tool loop runs and no context work is in progress. The chat then has no
	 * buttons and no Stop, so the webview offers to reopen the task from its saved history.
	 */
	public isStalledWithoutPrompt(): boolean {
		return (
			!this.abort &&
			!this.abandoned &&
			this.remotePendingAsk === undefined &&
			!this.ordinaryRequestLoopActive &&
			!this.isStreaming &&
			!this.isWaitingForFirstChunk &&
			!this.contextPreparation &&
			!this.manualContextCondensationInProgress
		)
	}

	/**
	 * True while the request loop works with no question pending: only Stop can interrupt it.
	 * The webview offers Stop from this answer when its own message-based state shows no controls.
	 */
	public isWorkingWithoutPrompt(): boolean {
		return (
			!this.abort &&
			!this.abandoned &&
			this.remotePendingAsk === undefined &&
			(this.ordinaryRequestLoopActive || this.isStreaming || this.isWaitingForFirstChunk)
		)
	}

	public lifecycleFailed = false

	private async reportLifecycleFailure(error: unknown): Promise<void> {
		if (this.abort || this.abandoned) return
		// A newer message replaced this instance's pending ask (for example, a
		// checkpoint restore rewinds history and rehydrates the task). The owner of
		// that newer message continues the lifecycle, so this is not a failure.
		if (error instanceof AskIgnoredError) {
			console.log(`[Task ${this.taskId}.${this.instanceId}] Startup ask superseded: ${error.message}`)
			return
		}
		this.abort = true
		this.lifecycleFailed = true
		this.isStreaming = false
		this.isWaitingForFirstChunk = false
		const message = error instanceof Error ? error.message : String(error)
		console.error(`[Task ${this.taskId}] Could not start or resume:`, error)
		// Do not write another message to the storage that just failed. The native
		// action remains usable even when the webview has no pending ask/buttons.
		try {
			const retry = "Retry"
			const answer = await vscode.window.showErrorMessage(
				`Could not start or resume task ${this.taskId}: ${message}`,
				{
					modal: true,
					detail: "The task has stopped. Retry reloads its saved history; no browser or IDE restart is needed.",
				},
				retry,
			)
			const provider = this.providerRef.deref()
			if (answer === retry && !this.abandoned && provider?.getCurrentTask() === this) {
				await provider.showTaskWithId(this.taskId)
			}
		} catch (recoveryError) {
			console.error(`[Task ${this.taskId}] Could not recover startup:`, recoveryError)
		}
	}

	private getContext(): vscode.ExtensionContext {
		const context = this.context
		if (!context) {
			throw new Error("Unable to access extension context")
		}
		return context
	}

	/**
	 * Get global storage path for CLI mode when vscode context is not available.
	 * Uses KiloCodePaths utility if available, otherwise falls back to home directory.
	 */
	private getCliGlobalStoragePath(): string {
		// Try to use home directory based path for CLI mode
		const homeDir = process.env.HOME || process.env.USERPROFILE || "/tmp"
		const cliStoragePath = path.join(homeDir, ".kilocode", "cli", "global")

		// Ensure directory exists
		try {
			if (!fs.existsSync(cliStoragePath)) {
				fs.mkdirSync(cliStoragePath, { recursive: true })
			}
		} catch (error) {
			console.error(`[Task] Failed to create CLI storage path ${cliStoragePath}:`, error)
		}

		return cliStoragePath
	}
	// kilocode_change end
	/**
	 * Initialize the task mode from the provider state.
	 * This method handles async initialization with proper error handling.
	 *
	 * ## Flow
	 * 1. Attempts to fetch the current mode from provider state
	 * 2. Sets `_taskMode` to the fetched mode or `defaultModeSlug` if unavailable
	 * 3. Handles errors gracefully by falling back to default mode
	 * 4. Logs any initialization errors for debugging
	 *
	 * ## Error handling
	 * - Network failures when fetching provider state
	 * - Provider not yet initialized
	 * - Invalid state structure
	 *
	 * All errors result in fallback to `defaultModeSlug` to ensure task can proceed.
	 *
	 * @private
	 * @param provider - The ClineProvider instance to fetch state from
	 * @returns Promise that resolves when initialization is complete
	 */
	private async initializeTaskMode(provider: ClineProvider): Promise<void> {
		try {
			const state = await provider.getState()
			this._taskMode = state?.mode || defaultModeSlug
		} catch (error) {
			// If there's an error getting state, use the default mode
			this._taskMode = defaultModeSlug
			// Use the provider's log method for better error visibility
			const errorMessage = `Failed to initialize task mode: ${error instanceof Error ? error.message : String(error)}`
			provider.log(errorMessage)
		}
	}

	/**
	 * Initialize the task API config name from the provider state.
	 * This method handles async initialization with proper error handling.
	 *
	 * ## Flow
	 * 1. Attempts to fetch the current API config name from provider state
	 * 2. Sets `_taskApiConfigName` to the fetched name or "default" if unavailable
	 * 3. Handles errors gracefully by falling back to "default"
	 * 4. Logs any initialization errors for debugging
	 *
	 * ## Error handling
	 * - Network failures when fetching provider state
	 * - Provider not yet initialized
	 * - Invalid state structure
	 *
	 * All errors result in fallback to "default" to ensure task can proceed.
	 *
	 * @private
	 * @param provider - The ClineProvider instance to fetch state from
	 * @returns Promise that resolves when initialization is complete
	 */
	private async initializeTaskApiConfigName(provider: ClineProvider): Promise<void> {
		try {
			const state = await provider.getState()

			// Avoid clobbering a newer value that may have been set while awaiting provider state
			// (e.g., user switches provider profile immediately after task creation).
			if (this._taskApiConfigName === undefined) {
				this._taskApiConfigName = state?.currentApiConfigName ?? "default"
			}
		} catch (error) {
			// If there's an error getting state, use the default profile (unless a newer value was set).
			if (this._taskApiConfigName === undefined) {
				this._taskApiConfigName = "default"
			}
			// Use the provider's log method for better error visibility
			const errorMessage = `Failed to initialize task API config name: ${error instanceof Error ? error.message : String(error)}`
			provider.log(errorMessage)
		}
	}

	/**
	 * Sets up a listener for provider profile changes to automatically update the parser state.
	 * This ensures the XML/native protocol parser stays synchronized with the current model.
	 *
	 * @private
	 * @param provider - The ClineProvider instance to listen to
	 */
	private setupProviderProfileChangeListener(provider: ClineProvider): void {
		// Only set up listener if provider has the on method (may not exist in test mocks)
		if (typeof provider.on !== "function") {
			return
		}

		this.providerProfileChangeListener = async () => {
			try {
				const newState = await provider.getState()
				if (provider.getCurrentTask() !== this) return // kilocode_change: another task's profile is not ours.
				if (newState?.apiConfiguration) {
					this.updateApiConfiguration(newState.apiConfiguration)
				}
			} catch (error) {
				console.error(
					`[Task#${this.taskId}.${this.instanceId}] Failed to update API configuration on profile change:`,
					error,
				)
			}
		}

		provider.on(RooCodeEventName.ProviderProfileChanged, this.providerProfileChangeListener)
	}

	/**
	 * Wait for the task mode to be initialized before proceeding.
	 * This method ensures that any operations depending on the task mode
	 * will have access to the correct mode value.
	 *
	 * ## When to use
	 * - Before accessing mode-specific configurations
	 * - When switching between tasks with different modes
	 * - Before operations that depend on mode-based permissions
	 *
	 * ## Example usage
	 * ```typescript
	 * // Wait for mode initialization before mode-dependent operations
	 * await task.waitForModeInitialization();
	 * const mode = task.taskMode; // Now safe to access synchronously
	 *
	 * // Or use with getTaskMode() for a one-liner
	 * const mode = await task.getTaskMode(); // Internally waits for initialization
	 * ```
	 *
	 * @returns Promise that resolves when the task mode is initialized
	 * @public
	 */
	public async waitForModeInitialization(): Promise<void> {
		return this.taskModeReady
	}

	/**
	 * Get the task mode asynchronously, ensuring it's properly initialized.
	 * This is the recommended way to access the task mode as it guarantees
	 * the mode is available before returning.
	 *
	 * ## Async behavior
	 * - Internally waits for `taskModeReady` promise to resolve
	 * - Returns the initialized mode or `defaultModeSlug` as fallback
	 * - Safe to call multiple times - subsequent calls return immediately if already initialized
	 *
	 * ## Example usage
	 * ```typescript
	 * // Safe async access
	 * const mode = await task.getTaskMode();
	 * console.log(`Task is running in ${mode} mode`);
	 *
	 * // Use in conditional logic
	 * if (await task.getTaskMode() === 'architect') {
	 *   // Perform architect-specific operations
	 * }
	 * ```
	 *
	 * @returns Promise resolving to the task mode string
	 * @public
	 */
	public async getTaskMode(): Promise<string> {
		await this.taskModeReady
		return this._taskMode || defaultModeSlug
	}

	/**
	 * Get the task mode synchronously. This should only be used when you're certain
	 * that the mode has already been initialized (e.g., after waitForModeInitialization).
	 *
	 * ## When to use
	 * - In synchronous contexts where async/await is not available
	 * - After explicitly waiting for initialization via `waitForModeInitialization()`
	 * - In event handlers or callbacks where mode is guaranteed to be initialized
	 *
	 * ## Example usage
	 * ```typescript
	 * // After ensuring initialization
	 * await task.waitForModeInitialization();
	 * const mode = task.taskMode; // Safe synchronous access
	 *
	 * // In an event handler after task is started
	 * task.on('taskStarted', () => {
	 *   console.log(`Task started in ${task.taskMode} mode`); // Safe here
	 * });
	 * ```
	 *
	 * @throws {Error} If the mode hasn't been initialized yet
	 * @returns The task mode string
	 * @public
	 */
	public get taskMode(): string {
		if (this._taskMode === undefined) {
			throw new Error("Task mode accessed before initialization. Use getTaskMode() or wait for taskModeReady.")
		}

		return this._taskMode
	}

	/**
	 * Wait for the task API config name to be initialized before proceeding.
	 * This method ensures that any operations depending on the task's provider profile
	 * will have access to the correct value.
	 *
	 * ## When to use
	 * - Before accessing provider profile-specific configurations
	 * - When switching between tasks with different provider profiles
	 * - Before operations that depend on the provider profile
	 *
	 * @returns Promise that resolves when the task API config name is initialized
	 * @public
	 */
	public async waitForApiConfigInitialization(): Promise<void> {
		return this.taskApiConfigReady
	}

	/**
	 * Get the task API config name asynchronously, ensuring it's properly initialized.
	 * This is the recommended way to access the task's provider profile as it guarantees
	 * the value is available before returning.
	 *
	 * ## Async behavior
	 * - Internally waits for `taskApiConfigReady` promise to resolve
	 * - Returns the initialized API config name or undefined as fallback
	 * - Safe to call multiple times - subsequent calls return immediately if already initialized
	 *
	 * @returns Promise resolving to the task API config name string or undefined
	 * @public
	 */
	public async getTaskApiConfigName(): Promise<string | undefined> {
		await this.taskApiConfigReady
		return this._taskApiConfigName
	}

	/**
	 * Get the task API config name synchronously. This should only be used when you're certain
	 * that the value has already been initialized (e.g., after waitForApiConfigInitialization).
	 *
	 * ## When to use
	 * - In synchronous contexts where async/await is not available
	 * - After explicitly waiting for initialization via `waitForApiConfigInitialization()`
	 * - In event handlers or callbacks where API config name is guaranteed to be initialized
	 *
	 * Note: Unlike taskMode, this getter does not throw if uninitialized since the API config
	 * name can legitimately be undefined (backward compatibility with tasks created before
	 * this feature was added).
	 *
	 * @returns The task API config name string or undefined
	 * @public
	 */
	public get taskApiConfigName(): string | undefined {
		return this._taskApiConfigName
	}

	/**
	 * Update the task's API config name. This is called when the user switches
	 * provider profiles while a task is active, allowing the task to remember
	 * its new provider profile.
	 *
	 * @param apiConfigName - The new API config name to set
	 * @internal
	 */
	public setTaskApiConfigName(apiConfigName: string | undefined): void {
		this._taskApiConfigName = apiConfigName
	}

	// kilocode_change start: task-scoped model selection
	public get taskModelSelection(): HistoryItem["modelSelection"] {
		return this._taskModelSelection
	}

	public setTaskModelSelection(selection: HistoryItem["modelSelection"]): void {
		this._taskModelSelection = selection ? pickModelSelection(selection) : undefined
	}
	// kilocode_change end

	static create(options: TaskOptions): [Task, Promise<void>] {
		const instance = new Task({ ...options, startTask: false })
		const { images, task, historyItem } = options
		let promise

		if (images || task) {
			promise = instance.startTask(task, images)
		} else if (historyItem) {
			promise = instance.resumeTaskFromHistory()
		} else {
			throw new Error("Either historyItem or task/images must be provided")
		}

		return [instance, promise]
	}

	// API Messages

	private async getSavedApiConversationHistory(mustExist = false): Promise<ApiMessage[]> {
		return readApiMessages({ taskId: this.taskId, globalStoragePath: this.globalStoragePath, mustExist }) // kilocode_change
	}

	private async addToApiConversationHistory(message: Anthropic.MessageParam, reasoning?: string) {
		const previousHistoryLength = this.apiConversationHistory.length // kilocode_change
		// Capture the encrypted_content / thought signatures from the provider (e.g., OpenAI Responses API, Google GenAI) if present.
		// We only persist data reported by the current response body.
		const handler = this.api as ApiHandler & {
			getResponseId?: () => string | undefined
			getEncryptedContent?: () => { encrypted_content: string; id?: string } | undefined
			getThoughtSignature?: () => string | undefined
			getSummary?: () => any[] | undefined
			getReasoningDetails?: () => any[] | undefined
		}

		if (message.role === "assistant") {
			const responseId = handler.getResponseId?.()
			const reasoningData = handler.getEncryptedContent?.()
			const thoughtSignature = handler.getThoughtSignature?.()
			const reasoningSummary = handler.getSummary?.()
			const reasoningDetails = handler.getReasoningDetails?.()

			// Only Anthropic's API expects/validates the special `thinking` content block signature.
			// Other providers (notably Gemini 3) use different signature semantics (e.g. `thoughtSignature`)
			// and require round-tripping the signature in their own format.
			const modelId = getModelId(this.apiConfiguration)
			const apiProtocol = getApiProtocol(this.apiConfiguration.apiProvider, modelId)
			const isAnthropicProtocol = apiProtocol === "anthropic"

			// Start from the original assistant message
			const messageWithTs: any = {
				...message,
				...(responseId ? { id: responseId } : {}),
				ts: Date.now(),
			}

			// Store reasoning_details array if present (for models like Gemini 3)
			if (reasoningDetails) {
				messageWithTs.reasoning_details = reasoningDetails
			}

			// Store reasoning: Anthropic thinking (with signature), plain text (most providers), or encrypted (OpenAI Native)
			// Skip if reasoning_details already contains the reasoning (to avoid duplication)
			if (isAnthropicProtocol && reasoning && thoughtSignature && !reasoningDetails) {
				// Anthropic provider with extended thinking: Store as proper `thinking` block
				// This format passes through anthropic-filter.ts and is properly round-tripped
				// for interleaved thinking with tool use (required by Anthropic API)
				const thinkingBlock = {
					type: "thinking",
					thinking: reasoning,
					signature: thoughtSignature,
				}

				if (typeof messageWithTs.content === "string") {
					messageWithTs.content = [
						thinkingBlock,
						{ type: "text", text: messageWithTs.content } satisfies Anthropic.Messages.TextBlockParam,
					]
				} else if (Array.isArray(messageWithTs.content)) {
					messageWithTs.content = [thinkingBlock, ...messageWithTs.content]
				} else if (!messageWithTs.content) {
					messageWithTs.content = [thinkingBlock]
				}
			} else if (reasoning && !reasoningDetails) {
				// Other providers (non-Anthropic): Store as generic reasoning block
				const reasoningBlock = {
					type: "reasoning",
					text: reasoning,
					summary: reasoningSummary ?? ([] as any[]),
				}

				if (typeof messageWithTs.content === "string") {
					messageWithTs.content = [
						reasoningBlock,
						{ type: "text", text: messageWithTs.content } satisfies Anthropic.Messages.TextBlockParam,
					]
				} else if (Array.isArray(messageWithTs.content)) {
					messageWithTs.content = [reasoningBlock, ...messageWithTs.content]
				} else if (!messageWithTs.content) {
					messageWithTs.content = [reasoningBlock]
				}
			} else if (reasoningData?.encrypted_content) {
				// OpenAI Native encrypted reasoning
				const reasoningBlock = {
					type: "reasoning",
					summary: [] as any[],
					encrypted_content: reasoningData.encrypted_content,
					...(reasoningData.id ? { id: reasoningData.id } : {}),
				}

				if (typeof messageWithTs.content === "string") {
					messageWithTs.content = [
						reasoningBlock,
						{ type: "text", text: messageWithTs.content } satisfies Anthropic.Messages.TextBlockParam,
					]
				} else if (Array.isArray(messageWithTs.content)) {
					messageWithTs.content = [reasoningBlock, ...messageWithTs.content]
				} else if (!messageWithTs.content) {
					messageWithTs.content = [reasoningBlock]
				}
			}

			// For non-Anthropic providers (e.g., Gemini 3), persist the thought signature as its own
			// content block so converters can attach it back to the correct provider-specific fields.
			// Note: For Anthropic extended thinking, the signature is already included in the thinking block above.
			if (thoughtSignature && !isAnthropicProtocol) {
				const thoughtSignatureBlock = {
					type: "thoughtSignature",
					thoughtSignature,
				}

				if (typeof messageWithTs.content === "string") {
					messageWithTs.content = [
						{ type: "text", text: messageWithTs.content } satisfies Anthropic.Messages.TextBlockParam,
						thoughtSignatureBlock,
					]
				} else if (Array.isArray(messageWithTs.content)) {
					messageWithTs.content = [...messageWithTs.content, thoughtSignatureBlock]
				} else if (!messageWithTs.content) {
					messageWithTs.content = [thoughtSignatureBlock]
				}
			}

			this.apiConversationHistory.push(messageWithTs)
		} else {
			// For user messages, validate and fix tool_result IDs against the previous assistant message
			const validatedMessage = validateAndFixToolResultIds(message, this.apiConversationHistory)
			const messageWithTs = { ...validatedMessage, ts: Date.now() }
			this.apiConversationHistory.push(messageWithTs)
		}

		// kilocode_change start: a failed durable write must not look like a saved message.
		const historyWasSaved = await this.saveApiConversationHistory()
		if (!historyWasSaved) {
			this.apiConversationHistory.splice(previousHistoryLength)
			throw new Error("API conversation history could not be saved")
		}
		// kilocode_change end
	}

	async overwriteApiConversationHistory(newHistory: ApiMessage[]) {
		// kilocode_change start: callers perform rewind/handoff file effects only
		// after this returns, so a failed durable write must abort and restore the
		// in-memory history instead of looking like a successful transaction.
		const previousHistory = this.apiConversationHistory
		this.apiConversationHistory = newHistory
		const historyWasSaved = await this.saveApiConversationHistory()
		if (!historyWasSaved) {
			this.apiConversationHistory = previousHistory
			throw new Error("API conversation history could not be saved")
		}
		// kilocode_change end
	}

	/**
	 * Flush any pending tool results to the API conversation history.
	 *
	 * This is critical for native tool protocol when the task is about to be
	 * delegated (e.g., via new_task). Before delegation, if other tools were
	 * called in the same turn before new_task, their tool_result blocks are
	 * accumulated in `userMessageContent` but haven't been saved to the API
	 * history yet. If we don't flush them before the parent is disposed,
	 * the API conversation will be incomplete and cause 400 errors when
	 * the parent resumes (missing tool_result for tool_use blocks).
	 *
	 * NOTE: The assistant message is typically already in history by the time
	 * tools execute (added in recursivelyMakeClineRequests after streaming completes).
	 * So we usually only need to flush the pending user message with tool_results.
	 */
	public async flushPendingToolResultsToHistory(): Promise<void> {
		// Only flush if there's actually pending content to save
		if (this.userMessageContent.length === 0) {
			return
		}

		// Save the user message with tool_result blocks
		const userMessage: Anthropic.MessageParam = {
			role: "user",
			content: this.userMessageContent,
		}

		// Validate and fix tool_result IDs against the previous assistant message
		const validatedMessage = validateAndFixToolResultIds(userMessage, this.apiConversationHistory)
		const userMessageWithTs = { ...validatedMessage, ts: Date.now() }
		// kilocode_change start: do not lose pending results on a failed durable write
		const previousHistoryLength = this.apiConversationHistory.length
		this.apiConversationHistory.push(userMessageWithTs as ApiMessage)

		const historyWasSaved = await this.saveApiConversationHistory()
		if (!historyWasSaved) {
			this.apiConversationHistory.splice(previousHistoryLength)
			throw new Error("Pending tool results could not be saved to API conversation history")
		}
		// kilocode_change end

		// Clear the pending content since it's now saved
		this.userMessageContent = []
	}

	// kilocode_change start
	/**
	 * Keeps images in the API history small: the newest (not yet answered) user turn is capped
	 * to the provider-safe request size, every earlier image the model has already seen is
	 * shrunk to a compact JPEG. The compressed copy replaces the stored one.
	 */
	private async compactHistoryImages(): Promise<void> {
		try {
			const history = this.apiConversationHistory
			const lastUserIndex = findLastUserMessageIndex(history)
			const seen = compactMessageImages(
				lastUserIndex >= 0 ? history.slice(0, lastUserIndex) : history,
				historyImageOptions,
			)
			const pending = compactMessageImages(
				lastUserIndex >= 0 ? history.slice(lastUserIndex) : [],
				requestImageOptions,
			)
			if (!seen.changed && !pending.changed) return
			this.apiConversationHistory = [...seen.messages, ...pending.messages]
			await this.saveApiConversationHistory()
		} catch (error) {
			console.warn(`[Task#${this.taskId}] Image compaction failed:`, error)
		}
	}
	// kilocode_change end

	private async saveApiConversationHistory(): Promise<boolean> {
		try {
			await saveApiMessages({
				messages: this.apiConversationHistory,
				taskId: this.taskId,
				globalStoragePath: this.globalStoragePath,
			})

			// kilocode_change start
			// Post directly to webview for CLI to react to file save.
			// This must not prevent saving history or emitting usage events if
			// storage is unavailable (e.g., during unit tests).
			try {
				const taskDir = await getTaskDirectoryPath(this.globalStoragePath, this.taskId)
				const filePath = path.join(taskDir, GlobalFileNames.apiConversationHistory)
				const provider = this.providerRef.deref()
				if (provider) {
					await provider.postMessageToWebview({
						type: "apiMessagesSaved",
						payload: [this.taskId, filePath],
					})
				}
			} catch (error) {
				console.warn("Failed to notify webview about saved API messages:", error)
			}
			// kilocode_change end
			return true
		} catch (error) {
			// In the off chance this fails, we don't want to stop the task.
			console.error("Failed to save API conversation history:", error)
			return false
		}
	}

	// Cline Messages

	private async getSavedClineMessages(mustExist = false): Promise<ClineMessage[]> {
		return readTaskMessages({ taskId: this.taskId, globalStoragePath: this.globalStoragePath, mustExist }) // kilocode_change
	}

	// kilocode_change start: incremental webview updates keep long tasks from repeatedly cloning the full chat
	private async postCurrentTaskStateToWebview() {
		await this.providerRef.deref()?.postMessageToWebview({
			type: "currentTaskStateUpdated",
			taskId: this.taskId,
			taskState: {
				currentTaskTodos: this.todoList,
				currentTaskCumulativeCost: this.getCumulativeTotalCost(),
				currentTaskTokenUsage: this.getTokenUsage(), // kilocode_change: totals must not depend on the loaded UI page.
				messageQueue: this.messageQueueService?.messages,
			},
		})
	}
	// kilocode_change end

	private async addToClineMessages(message: ClineMessage) {
		this.clineMessages.push(message)
		const provider = this.providerRef.deref()
		// kilocode_change start: append one message instead of retransmitting the complete conversation
		await provider?.postMessageToWebview({ type: "messageCreated", taskId: this.taskId, clineMessage: message })
		// kilocode_change end
		this.emit(RooCodeEventName.Message, { action: "created", message })
		await this.saveClineMessages()

		// kilocode_change start: no cloud service
		// const shouldCaptureMessage = message.partial !== true && CloudService.isEnabled()

		// if (shouldCaptureMessage) {
		// 	CloudService.instance.captureEvent({
		// 		event: TelemetryEventName.TASK_MESSAGE,
		// 		properties: { taskId: this.taskId, message },
		// 	})
		// }
		// kilocode_change end
	}

	// kilocode_change start: explicit keep marks.
	/**
	 * Marks or unmarks a message so context compaction leaves it alone.
	 *
	 * Freezing is the user's own decision, made with the button in the chat - the model cannot set
	 * or clear a mark. Pinning a message that condensing or truncation had already hidden brings it
	 * back, together with the other half of its tool_use/tool_result pair. Both histories are
	 * updated so the chat shows the state and the API request reflects it.
	 */
	public async setMessagePinned(
		messageTs: number,
		pinned: boolean,
		by: PinnedBy,
		note?: string,
	): Promise<PinChange | undefined> {
		const row = this.clineMessages.find((message) => message.ts === messageTs)
		if (!row) throw new Error("The chat message is no longer available")
		let target = findChatMessageTarget(row, this.clineMessages, this.apiConversationHistory)
		// Presentation can finish just before the ordinary loop saves the assistant response.
		// Wait for that save, but never manufacture an API message or attach to another turn.
		if (!target && (this.isStreaming || this.isWaitingForFirstChunk)) {
			await pWaitFor(
				() => {
					target = findChatMessageTarget(row, this.clineMessages, this.apiConversationHistory)
					return !!target || this.abort
				},
				{ interval: 50, timeout: 5000 },
			).catch((error) => {
				console.warn("Waiting for the message to be saved before freezing:", error)
			})
		}
		if (target?.ts === undefined) {
			throw new Error(
				"This message cannot be matched to saved context yet. Wait for the response to finish and retry freezing.",
			)
		}
		const apiTs = target.ts

		const apiResult = pinned
			? pinMessages(this.apiConversationHistory, [{ ts: apiTs, ...(note ? { note } : {}) }], by)
			: unpinMessages(this.apiConversationHistory, [apiTs])

		// Several visible text rows can belong to one API response. Reflect the existing
		// mark instead of silently ignoring an already-pinned target.
		const change = apiResult.changes[0] ?? { ts: apiTs, restored: false, restoredPartners: [] }

		await this.overwriteApiConversationHistory(apiResult.messages)

		const pinnedApiMessage = apiResult.messages.find((message) => message.ts === apiTs)
		const updatedChatMessages = this.clineMessages.map((message) =>
			message.ts === messageTs ||
			findChatMessageTarget(message, this.clineMessages, this.apiConversationHistory)?.ts === apiTs
				? pinned
					? {
							...message,
							pinned: true,
							pinnedBy: by,
							pinnedAt: pinnedApiMessage?.pinnedAt ?? Date.now(),
							...(note ? { pinnedNote: note } : {}),
							...(change.restored ? { pinRestored: true } : {}),
						}
					: (({ pinned: _p, pinnedBy: _b, pinnedNote: _n, pinnedAt: _a, ...rest }) => rest)(message)
				: message,
		)
		await this.overwriteClineMessages(updatedChatMessages)

		return change
	}
	// kilocode_change end

	public async overwriteClineMessages(newMessages: ClineMessage[]) {
		this.clineMessages = newMessages
		restoreTodoListForTask(this)
		await this.saveClineMessages()

		// When overwriting messages (e.g., during task resume), repopulate the cloud sync tracking Set
		// with timestamps from all non-partial messages to prevent re-syncing previously synced messages
		this.cloudSyncedMessageTimestamps.clear()
		for (const msg of newMessages) {
			if (msg.partial !== true) {
				this.cloudSyncedMessageTimestamps.add(msg.ts)
			}
		}
	}

	private async updateClineMessage(message: ClineMessage) {
		const provider = this.providerRef.deref()
		await provider?.postMessageToWebview({ type: "messageUpdated", taskId: this.taskId, clineMessage: message }) // kilocode_change
		this.emit(RooCodeEventName.Message, { action: "updated", message })

		// Check if we should sync to cloud and haven't already synced this message
		const shouldCaptureMessage = message.partial !== true && CloudService.isEnabled()
		const hasNotBeenSynced = !this.cloudSyncedMessageTimestamps.has(message.ts)

		// kilocode_change start: no cloud service
		// if (shouldCaptureMessage && hasNotBeenSynced) {
		// 	CloudService.instance.captureEvent({
		// 		event: TelemetryEventName.TASK_MESSAGE,
		// 		properties: { taskId: this.taskId, message },
		// 	})
		// 	// Track that this message has been synced to cloud
		// 	this.cloudSyncedMessageTimestamps.add(message.ts)
		// }
		// kilocode_change end
	}

	private async saveClineMessages() {
		try {
			await saveTaskMessages({
				messages: this.clineMessages,
				taskId: this.taskId,
				globalStoragePath: this.globalStoragePath,
			})

			if (this._taskApiConfigName === undefined) {
				await this.taskApiConfigReady
			}

			// kilocode_change start
			// Post directly to webview for CLI to react to file save.
			// Keep this isolated so filesystem issues don't prevent token usage
			// updates (important for unit tests and degraded environments).
			try {
				const taskDir = await getTaskDirectoryPath(this.globalStoragePath, this.taskId)
				const filePath = path.join(taskDir, GlobalFileNames.uiMessages)
				const provider = this.providerRef.deref()
				if (provider) {
					await provider.postMessageToWebview({
						type: "taskMessagesSaved",
						payload: [this.taskId, filePath],
					})
				}
			} catch (error) {
				console.warn("Failed to notify webview about saved task messages:", error)
			}
			// kilocode_change end

			const { historyItem, tokenUsage } = await taskMetadata({
				taskId: this.taskId,
				rootTaskId: this.rootTaskId,
				parentTaskId: this.parentTaskId,
				taskNumber: this.taskNumber,
				messages: this.clineMessages,
				globalStoragePath: this.globalStoragePath,
				workspace: this.cwd,
				mode: this._taskMode || defaultModeSlug, // Use the task's own mode, not the current provider mode.
				apiConfigName: this._taskApiConfigName, // Use the task's own provider profile, not the current provider profile.
				initialStatus: this.initialStatus,
				toolProtocol: this._taskToolProtocol, // Persist the locked tool protocol.
				cumulativeTotalCost: this.getCumulativeTotalCost(), // kilocode_change: include deleted message costs.
				modelSelection: this._taskModelSelection, // kilocode_change
			})

			// Emit token/tool usage updates using debounced function
			// The debounce with maxWait ensures:
			// - Immediate first emit (leading: true)
			// - At most one emit per interval during rapid updates (maxWait)
			// - Final state is emitted when updates stop (trailing: true)
			this.debouncedEmitTokenUsage(tokenUsage, this.toolUsage)

			// kilocode_change: metadata calculation awaits disk work; retain the latest footer selection.
			historyItem.modelSelection = this._taskModelSelection
			historyItem.apiConfigName = this._taskApiConfigName
			await this.providerRef.deref()?.updateTaskHistory(historyItem)
		} catch (error) {
			console.error("Failed to save messages:", error)
		}
	}

	private findMessageByTimestamp(ts: number): ClineMessage | undefined {
		for (let i = this.clineMessages.length - 1; i >= 0; i--) {
			if (this.clineMessages[i].ts === ts) {
				return this.clineMessages[i]
			}
		}

		return undefined
	}

	async nextClineMessageTimestamp_kilocode() {
		let ts = Date.now()
		while (ts <= (this.clineMessages?.at(-1)?.ts ?? 0)) {
			console.warn("nextClineMessageTimeStamp: timestamp already taken", ts)
			await new Promise<void>((resolve) => setTimeout(() => resolve(), 1))
			ts = Date.now()
		}
		return ts
	}

	// Note that `partial` has three valid states true (partial message),
	// false (completion of partial message), undefined (individual complete
	// message).
	// kilocode_change start: remote approvals expire with the actual ask promise, not its visible row.
	async ask(
		type: ClineAsk,
		text?: string,
		partial?: boolean,
		progressStatus?: ToolProgressStatus,
		isProtected?: boolean,
	): Promise<{ response: ClineAskResponse; text?: string; images?: string[] }> {
		const invocation = Symbol("pendingAsk")
		try {
			return await this.askInternal(type, text, partial, progressStatus, isProtected, invocation)
		} finally {
			if (this.remotePendingAsk?.invocation === invocation) this.remotePendingAsk = undefined
		}
	}

	// kilocode_change start: YOLO approvals skip ask(), so the streamed preview must still become a visible, complete row.
	public async finalizeApprovedAsk(type: ClineAsk, text?: string, isProtected?: boolean): Promise<void> {
		if (this.abort) return
		const lastMessage = this.clineMessages.at(-1)
		if (lastMessage?.partial && lastMessage.type === "ask" && lastMessage.ask === type) {
			lastMessage.text = text
			lastMessage.partial = false
			lastMessage.isProtected = isProtected
			this.lastMessageTs = lastMessage.ts
			await this.saveClineMessages()
			await this.updateClineMessage(lastMessage)
			return
		}
		const ts = await this.nextClineMessageTimestamp_kilocode()
		this.lastMessageTs = ts
		await this.addToClineMessages({ ts, type: "ask", ask: type, text, isProtected })
	}
	// kilocode_change end

	public getRemotePendingAsk(): ClineMessage | undefined {
		const pending = this.remotePendingAsk
		if (
			!pending ||
			this.abort ||
			this.abandoned ||
			this.askResponse !== undefined ||
			this.lastMessageTs !== pending.ts
		)
			return
		const message = this.clineMessages[findLastIndex(this.clineMessages, (item) => item.ts === pending.ts)]
		return message?.type === "ask" && !message.partial ? message : undefined
	}

	public respondToRemoteText(text: string, images?: string[]): boolean {
		const pending = this.getRemotePendingAsk()
		if (!pending || !["followup", "condense"].includes(pending.ask ?? "")) return false
		this.handleWebviewAskResponse("messageResponse", text, images)
		return true
	}

	public respondToRemoteAsk(ts: number, approved: boolean): boolean {
		if (this.getRemotePendingAsk()?.ts !== ts) return false
		this.handleWebviewAskResponse(approved ? "yesButtonClicked" : "noButtonClicked")
		return true
	}
	// kilocode_change end

	private async askInternal(
		type: ClineAsk,
		text: string | undefined,
		partial: boolean | undefined,
		progressStatus: ToolProgressStatus | undefined,
		isProtected: boolean | undefined,
		invocation: symbol,
	): Promise<{ response: ClineAskResponse; text?: string; images?: string[] }> {
		// If this Cline instance was aborted by the provider, then the only
		// thing keeping us alive is a promise still running in the background,
		// in which case we don't want to send its result to the webview as it
		// is attached to a new instance of Cline now. So we can safely ignore
		// the result of any active promises, and this class will be
		// deallocated. (Although we set Cline = undefined in provider, that
		// simply removes the reference to this instance, but the instance is
		// still alive until this promise resolves or rejects.)
		if (this.abort) {
			throw new Error(`[KiloCode#ask] task ${this.taskId}.${this.instanceId} aborted`)
		}

		let askTs: number

		if (partial !== undefined) {
			const lastMessage = this.clineMessages.at(-1)

			const isUpdatingPreviousPartial =
				lastMessage && lastMessage.partial && lastMessage.type === "ask" && lastMessage.ask === type

			if (partial) {
				if (isUpdatingPreviousPartial) {
					// Existing partial message, so update it.
					lastMessage.text = text
					lastMessage.partial = partial
					lastMessage.progressStatus = progressStatus
					lastMessage.isProtected = isProtected
					// TODO: Be more efficient about saving and posting only new
					// data or one whole message at a time so ignore partial for
					// saves, and only post parts of partial message instead of
					// whole array in new listener.
					this.updateClineMessage(lastMessage)
					// console.log("Task#ask: current ask promise was ignored (#1)")
					throw new AskIgnoredError("updating existing partial")
				} else {
					// This is a new partial message, so add it with partial
					// state.
					askTs = await this.nextClineMessageTimestamp_kilocode()
					this.lastMessageTs = askTs
					await this.addToClineMessages({ ts: askTs, type: "ask", ask: type, text, partial, isProtected })
					// console.log("Task#ask: current ask promise was ignored (#2)")
					throw new AskIgnoredError("new partial")
				}
			} else {
				if (isUpdatingPreviousPartial) {
					// This is the complete version of a previously partial
					// message, so replace the partial with the complete version.
					this.askResponse = undefined
					this.askResponseText = undefined
					this.askResponseImages = undefined

					// Bug for the history books:
					// In the webview we use the ts as the chatrow key for the
					// virtuoso list. Since we would update this ts right at the
					// end of streaming, it would cause the view to flicker. The
					// key prop has to be stable otherwise react has trouble
					// reconciling items between renders, causing unmounting and
					// remounting of components (flickering).
					// The lesson here is if you see flickering when rendering
					// lists, it's likely because the key prop is not stable.
					// So in this case we must make sure that the message ts is
					// never altered after first setting it.
					askTs = lastMessage.ts
					this.lastMessageTs = askTs
					lastMessage.text = text
					lastMessage.partial = false
					lastMessage.progressStatus = progressStatus
					lastMessage.isProtected = isProtected
					await this.saveClineMessages()
					this.updateClineMessage(lastMessage)
				} else {
					// This is a new and complete message, so add it like normal.
					this.askResponse = undefined
					this.askResponseText = undefined
					this.askResponseImages = undefined
					askTs = await this.nextClineMessageTimestamp_kilocode() // kilocode_change
					this.lastMessageTs = askTs
					await this.addToClineMessages({ ts: askTs, type: "ask", ask: type, text, isProtected })
				}
			}
		} else {
			// This is a new non-partial message, so add it like normal.
			this.askResponse = undefined
			this.askResponseText = undefined
			this.askResponseImages = undefined
			askTs = await this.nextClineMessageTimestamp_kilocode() // kilocode_change
			this.lastMessageTs = askTs
			await this.addToClineMessages({ ts: askTs, type: "ask", ask: type, text, isProtected })
		}

		this.remotePendingAsk = { ts: askTs, invocation } // kilocode_change

		// kilocode_change start: YOLO mode auto-answer for follow-up questions
		// Check if this is a follow-up question with suggestions in YOLO mode
		if (type === "followup" && text && !partial && !this.ordinaryPreparationDecision) {
			try {
				const state = await this.providerRef.deref()?.getState()
				if (isYoloModeActive(state)) {
					// Parse the follow-up JSON to extract suggestions
					const followUpData = JSON.parse(text)
					if (
						followUpData.suggest &&
						Array.isArray(followUpData.suggest) &&
						followUpData.suggest.length > 0
					) {
						// Auto-select the first suggestion
						const firstSuggestion = followUpData.suggest[0]
						const autoAnswer = firstSuggestion.answer || firstSuggestion

						// Immediately set the response as if the user clicked the first suggestion
						this.handleWebviewAskResponse("messageResponse", autoAnswer, undefined)

						// Return immediately with the auto-selected answer
						const result = { response: this.askResponse!, text: autoAnswer, images: undefined }
						this.askResponse = undefined
						this.askResponseText = undefined
						this.askResponseImages = undefined
						return result
					}
				}
			} catch (error) {
				// If parsing fails or YOLO check fails, continue with normal flow
				console.warn("Failed to auto-answer follow-up question in YOLO mode:", error)
			}
		}
		// kilocode_change end
		let timeouts: NodeJS.Timeout[] = []

		// Automatically approve if the ask according to the user's settings.
		const provider = this.providerRef.deref()
		const state = provider ? await provider.getState() : undefined
		// kilocode_change start: project bans on outside paths win over every other decision
		const outsideBlock = getOutsideWorkspaceBlock(state, type, text)
		const approval = outsideBlock
			? ({ decision: "deny", reason: outsideBlock } as const)
			: this.ordinaryPreparationDecision
				? ({ decision: "ask" } as const)
				: await checkAutoApproval({ state, ask: type, text, isProtected })
		// kilocode_change end

		if (approval.decision === "approve") {
			this.approveAsk()
		} else if (approval.decision === "deny") {
			this.denyAsk(approval.reason ? { text: approval.reason } : undefined) // kilocode_change
		} else if (approval.decision === "timeout") {
			// Store the auto-approval timeout so it can be cancelled if user interacts
			this.autoApprovalTimeoutRef = setTimeout(() => {
				const { askResponse, text, images } = approval.fn()
				this.handleWebviewAskResponse(askResponse, text, images)
				this.autoApprovalTimeoutRef = undefined
			}, approval.timeout)
			timeouts.push(this.autoApprovalTimeoutRef)
		}

		// The state is mutable if the message is complete and the task will
		// block (via the `pWaitFor`).
		const isBlocking = !(this.askResponse !== undefined || this.lastMessageTs !== askTs)
		// kilocode_change start - button-only decisions must never consume queued user context.
		const acceptsQueuedText = [
			"followup",
			"tool",
			"command",
			"command_output",
			"browser_action_launch",
			"use_mcp_server",
			"completion_result",
			"resume_task",
			"resume_completed_task",
			"mistake_limit_reached",
		].includes(type)
		const canConsumeQueuedText = () =>
			acceptsQueuedText &&
			!this.ordinaryPreparationDecision &&
			!(
				(this.messageQueueService.messages[0]?.source === "telegram" ||
					this.messageQueueService.messages[0]?.source === "schedule") && // kilocode_change
				["tool", "command", "browser_action_launch", "use_mcp_server"].includes(type)
			)
		const isMessageQueued = canConsumeQueuedText() && !this.messageQueueService.isEmpty()
		// kilocode_change end
		const isStatusMutable = !partial && isBlocking && !isMessageQueued && approval.decision === "ask"

		if (isStatusMutable) {
			const statusMutationTimeout = 2_000

			if (isInteractiveAsk(type)) {
				timeouts.push(
					setTimeout(() => {
						const message = this.findMessageByTimestamp(askTs)

						if (message) {
							this.interactiveAsk = message
							this.emit(RooCodeEventName.TaskInteractive, this.taskId)
							provider?.postMessageToWebview({ type: "interactionRequired" })
						}
					}, statusMutationTimeout),
				)
			} else if (isResumableAsk(type)) {
				timeouts.push(
					setTimeout(() => {
						const message = this.findMessageByTimestamp(askTs)

						if (message) {
							this.resumableAsk = message
							this.emit(RooCodeEventName.TaskResumable, this.taskId)
						}
					}, statusMutationTimeout),
				)
			} else if (isIdleAsk(type)) {
				timeouts.push(
					setTimeout(() => {
						const message = this.findMessageByTimestamp(askTs)

						if (message) {
							this.idleAsk = message
							this.emit(RooCodeEventName.TaskIdle, this.taskId)
						}
					}, statusMutationTimeout),
				)
			}
		} else if (isMessageQueued && isBlocking) {
			// kilocode_change: never dequeue after auto-approval already answered.
			const message = this.messageQueueService.dequeueMessage()

			if (message) {
				// Check if this is a tool approval ask that needs to be handled.
				if (
					type === "tool" ||
					type === "command" ||
					type === "browser_action_launch" ||
					type === "use_mcp_server"
				) {
					// For tool approvals, we need to approve first, then send
					// the message if there's text/images.
					this.handleWebviewAskResponse("yesButtonClicked", message.text, message.images)
				} else {
					// For other ask types (like followup or command_output), fulfill the ask
					// directly.
					this.handleWebviewAskResponse("messageResponse", message.text, message.images)
				}
			}
		}

		// Wait for askResponse to be set
		await pWaitFor(
			() => {
				// kilocode_change: a stopped preparation must not retain a live question forever.
				if (this.abort) {
					timeouts.forEach((timeout) => clearTimeout(timeout))
					throw new Error("Task was cancelled while waiting for a response")
				}
				if (this.askResponse !== undefined || this.lastMessageTs !== askTs) {
					return true
				}

				// If a queued message arrives while we're blocked on an ask (e.g. a follow-up
				// suggestion click that was incorrectly queued due to UI state), consume it
				// immediately so the task doesn't hang.
				if (canConsumeQueuedText() && !this.messageQueueService.isEmpty()) {
					// kilocode_change
					const message = this.messageQueueService.dequeueMessage()
					if (message) {
						// If this is a tool approval ask, we need to approve first (yesButtonClicked)
						// and include any queued text/images.
						if (
							type === "tool" ||
							type === "command" ||
							type === "browser_action_launch" ||
							type === "use_mcp_server"
						) {
							this.handleWebviewAskResponse("yesButtonClicked", message.text, message.images)
						} else {
							this.handleWebviewAskResponse("messageResponse", message.text, message.images)
						}
					}
				}

				return false
			},
			{ interval: 100 },
		)

		if (this.lastMessageTs !== askTs) {
			// Could happen if we send multiple asks in a row i.e. with
			// command_output. It's important that when we know an ask could
			// fail, it is handled gracefully.
			throw new AskIgnoredError("superseded")
		}

		const result = { response: this.askResponse!, text: this.askResponseText, images: this.askResponseImages }
		this.askResponse = undefined
		this.askResponseText = undefined
		this.askResponseImages = undefined

		// Cancel the timeouts if they are still running.
		timeouts.forEach((timeout) => clearTimeout(timeout))

		// Switch back to an active state.
		if (this.idleAsk || this.resumableAsk || this.interactiveAsk) {
			this.idleAsk = undefined
			this.resumableAsk = undefined
			this.interactiveAsk = undefined
			this.emit(RooCodeEventName.TaskActive, this.taskId)
		}

		this.emit(RooCodeEventName.TaskAskResponded)
		return result
	}

	// kilocode_change start: UI state can lag behind the running task, especially while media is resolved.
	public receiveWebviewAskResponse(askResponse: ClineAskResponse, text?: string, images?: string[]) {
		if (askResponse === "messageResponse" && (text || images?.length) && !this.getRemotePendingAsk()) {
			this.messageQueueService.addMessage(text ?? "", images)
			return
		}
		this.handleWebviewAskResponse(askResponse, text, images)
	}
	// kilocode_change end

	handleWebviewAskResponse(askResponse: ClineAskResponse, text?: string, images?: string[]) {
		this.remotePendingAsk = undefined // kilocode_change: consume remote authorization synchronously.
		// Clear any pending auto-approval timeout when user responds
		this.cancelAutoApprovalTimeout()

		// this.askResponse = askResponse kilocode_change
		this.askResponseText = text
		this.askResponseImages = images

		// kilocode_change start
		// the askResponse assignment needs to happen last to avoid the async
		// callbacks triggering before we assign the data above
		this.askResponse = askResponse // this triggers async callbacks
		// kilocode_change end

		// Create a checkpoint whenever the user sends a message.
		// Use allowEmpty=true to ensure a checkpoint is recorded even if there are no file changes.
		// Suppress the checkpoint_saved chat row for this particular checkpoint to keep the timeline clean.
		if (askResponse === "messageResponse") {
			void this.checkpointSave(false, true)
		}

		// Mark the last follow-up question as answered
		if (askResponse === "messageResponse" || askResponse === "yesButtonClicked") {
			// Find the last unanswered follow-up message using findLastIndex
			const lastFollowUpIndex = findLastIndex(
				this.clineMessages,
				(msg) => msg.type === "ask" && msg.ask === "followup" && !msg.isAnswered,
			)

			if (lastFollowUpIndex !== -1) {
				// Mark this follow-up as answered
				// kilocode_change start: publish the answered state through the incremental channel
				const answeredMessage = this.clineMessages[lastFollowUpIndex]
				answeredMessage.isAnswered = true
				// Persist and notify the incremental webview so it does not retain the
				// previous unanswered version of this message.
				void Promise.all([this.updateClineMessage(answeredMessage), this.saveClineMessages()]).catch(
					(error) => {
						console.error("Failed to save answered follow-up state:", error)
					},
				)
				// kilocode_change end
			}
		}
	}

	/**
	 * Cancel any pending auto-approval timeout.
	 * Called when user interacts (types, clicks buttons, etc.) to prevent the timeout from firing.
	 */
	public cancelAutoApprovalTimeout(): void {
		if (this.autoApprovalTimeoutRef) {
			clearTimeout(this.autoApprovalTimeoutRef)
			this.autoApprovalTimeoutRef = undefined
		}
	}

	public approveAsk({ text, images }: { text?: string; images?: string[] } = {}) {
		this.handleWebviewAskResponse("yesButtonClicked", text, images)
	}

	public denyAsk({ text, images }: { text?: string; images?: string[] } = {}) {
		this.handleWebviewAskResponse("noButtonClicked", text, images)
	}

	public supersedePendingAsk(): void {
		this.remotePendingAsk = undefined // kilocode_change
		this.lastMessageTs = Date.now()
	}

	/**
	 * Updates the API configuration but preserves the locked tool protocol.
	 * The task's tool protocol is locked at creation time and should NOT change
	 * even when switching between models/profiles with different settings.
	 *
	 * @param newApiConfiguration - The new API configuration to use
	 */
	public updateApiConfiguration(newApiConfiguration: ProviderSettings): void {
		// Update the configuration and rebuild the API handler
		this.apiConfiguration = newApiConfiguration
		this.api = buildApiHandler(this.apiConfiguration)

		// IMPORTANT: Do NOT change the parser based on the new configuration!
		// The task's tool protocol is locked at creation time and must remain
		// consistent throughout the task's lifetime to ensure history can be
		// properly resumed.
	}

	// kilocode_change start: expose one resolved configuration to every
	// summary-based entry point, including the model-invoked condense tool.
	public async getIntelligentContextResetConfig(): Promise<{
		enabled: boolean
		useNativeTools: boolean
	}> {
		return {
			enabled: this.getContextMemoryMode() === "task",
			useNativeTools: isNativeProtocol(this._taskToolProtocol ?? "xml"),
		}
	}

	private getContextMemoryMode() {
		const supported =
			this.providerRef.deref()?.getTaskDocumentSettings?.(this.apiConfiguration, this.cwd).supported === true
		return resolveContextMemoryMode(this.apiConfiguration, supported)
	}

	// This is the actual task sent to the active model, not a fabricated tool call.
	// Only the editable instruction is exposed, never the attached raw history.
	public readonly notifyTaskDocumentPreparing = async (prompt: string): Promise<void> => {
		this.assertContextPreparationCurrent()
		const progress: ContextHandoffProgress = {
			phase: "preparing",
			path: "CURRENT_TASK.md",
			prompt: redactPotentialSecrets(prompt, collectConfiguredSecrets(this.apiConfiguration)),
		}
		await this.providerRef.deref()?.postMessageToWebview({
			type: "contextHandoffStarted",
			text: this.taskId,
			contextMemoryMode: this.getContextMemoryMode(), // kilocode_change: report the actual preparation route.
		})
		await this.say("context_handoff", JSON.stringify(progress), undefined, false, undefined, undefined, {
			isNonInteractive: true,
		})
	}

	public async finishContextCondensation(): Promise<void> {
		await this.providerRef.deref()?.postMessageToWebview({ type: "condenseTaskContextResponse", text: this.taskId })
	}

	/** Each preparation owns its cancellation and the exact history it summarizes. */
	public async runContextPreparation<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
		if (this.getContextMemoryMode() === "task" && this.ordinaryContextPreparation?.phase !== "ready") {
			throw new Error("CURRENT_TASK.md must be updated with ordinary file tools before context compression")
		}
		if (this.contextPreparation) {
			throw new Error("Context preparation is already running for this task")
		}
		const preparation: NonNullable<Task["contextPreparation"]> = {
			controller: new AbortController(),
			historyHash: crypto.createHash("sha256").update(JSON.stringify(this.apiConversationHistory)).digest("hex"),
			memoryMode: this.getContextMemoryMode(),
		}
		this.contextPreparation = preparation
		try {
			preparation.configuration = this.apiConfiguration
			this.assertContextPreparationCurrent()
			return await operation(preparation.controller.signal)
		} finally {
			preparation.controller.abort()
			if (this.contextPreparation === preparation) this.contextPreparation = undefined
		}
	}

	private assertContextPreparationCurrent(): void {
		if (this.abort || this.contextPreparation?.controller.signal.aborted) {
			throw new Error("Context preparation was cancelled")
		}
		if (this.contextPreparation?.memoryMode && this.contextPreparation.memoryMode !== this.getContextMemoryMode()) {
			throw new Error("Context memory mode changed during preparation; context was not reset")
		}
		if (this.contextPreparation?.configuration && this.contextPreparation.configuration !== this.apiConfiguration) {
			throw new Error("Provider settings changed during intelligent task preparation; context was not reset")
		}
		if (
			this.contextPreparation &&
			this.contextPreparation.historyHash !==
				crypto.createHash("sha256").update(JSON.stringify(this.apiConversationHistory)).digest("hex")
		) {
			throw new Error("Task history changed during context preparation; the newer history was preserved")
		}
	}

	private async prepareManagedContext(options: ContextManagementOptions, trigger: ContextPreparationTrigger) {
		return this.runContextPreparation(async (signal) => {
			const result = await manageContext({
				...options,
				contextPreparationSignal: signal,
			})
			if (result.truncationId && this.getContextMemoryMode() !== "task" && (result.messagesRemoved ?? 0) > 0) {
				this.assertContextPreparationCurrent()
				await this.overwriteApiConversationHistory(result.messages)
				await this.say(
					"sliding_window_truncation",
					undefined,
					undefined,
					false,
					undefined,
					undefined,
					{ isNonInteractive: true },
					undefined,
					{
						truncationId: result.truncationId,
						messagesRemoved: result.messagesRemoved!,
						prevContextTokens: result.prevContextTokens,
						newContextTokens: result.newContextTokensAfterTruncation ?? 0,
					},
				)
				return { ...result, error: undefined }
			}
			if (result.error) throw new Error(result.error)
			if (result.summary) {
				await this.commitContextCondensation(result, trigger, result.prevContextTokens)
			}
			return result
		})
	}
	// kilocode_change end

	public async submitUserMessage(
		text: string,
		images?: string[],
		mode?: string,
		providerProfile?: string,
	): Promise<void> {
		try {
			text = (text ?? "").trim()
			images = images ?? []

			if (text.length === 0 && images.length === 0) {
				return
			}

			const provider = this.providerRef.deref()

			if (provider) {
				if (mode) {
					await provider.setMode(mode)
				}

				if (providerProfile) {
					await provider.setProviderProfile(providerProfile)

					// Update this task's API configuration to match the new profile
					// This ensures the parser state is synchronized with the selected model
					const newState = await provider.getState()
					if (newState?.apiConfiguration) {
						this.updateApiConfiguration(newState.apiConfiguration)
					}
				}

				this.emit(RooCodeEventName.TaskUserMessage, this.taskId)

				provider.postMessageToWebview({ type: "invoke", invoke: "sendMessage", text, images })
			} else {
				console.error("[Task#submitUserMessage] Provider reference lost")
			}
		} catch (error) {
			console.error("[Task#submitUserMessage] Failed to submit user message:", error)
		}
	}

	async handleTerminalOperation(terminalOperation: "continue" | "abort") {
		if (terminalOperation === "continue") {
			this.terminalProcess?.continue()
		} else if (terminalOperation === "abort") {
			this.terminalProcess?.abort()
		}
	}

	public get isContextCondensationInProgress(): boolean {
		return (
			!!this.ordinaryContextPreparation ||
			!!this.contextPreparation ||
			this.manualContextCondensationInProgress === true
		)
	}

	// kilocode_change start: the existing request loop owns preparation and tool execution.
	public get isOrdinaryContextPreparationEditing(): boolean {
		return this.ordinaryContextPreparation?.phase === "editing"
	}

	public get canResumeContextPreparation(): boolean {
		return this.ordinaryContextPreparation?.phase === "waiting" && !this.ordinaryRequestLoopActive && !this.abort
	}

	// kilocode_change start: the configured condensation threshold owns preparation timing.

	// kilocode_change start: a checkpoint restore rewinds history to before any
	// pending preparation, so that intent must not resurface after rehydration.
	public async discardOrdinaryContextPreparation(): Promise<void> {
		this.ordinaryContextPreparation = undefined
		await saveOrdinaryPreparation(this.globalStoragePath, this.taskId, null)
	}
	// kilocode_change end

	private async restoreOrdinaryContextPreparation(): Promise<void> {
		if (this.ordinaryContextPreparation) return
		const pending = await readOrdinaryPreparation(this.globalStoragePath, this.taskId)
		if (!pending) return
		// Version 5.17.85 could persist automatic intent below the configured threshold,
		// then fail before starting any maintenance. Clear only that unstarted intent.
		// Actual interrupted preparation (including unknown tool outcomes) still needs a decision.
		const effectiveHistory = getEffectiveApiHistory(this.apiConversationHistory)
		const hasPreparationPrompt = effectiveHistory.some((message) =>
			typeof message.content === "string"
				? message.content.includes(ORDINARY_CONTEXT_PREPARATION_PROMPT)
				: message.content.some(
						(block) => block.type === "text" && block.text.includes(ORDINARY_CONTEXT_PREPARATION_PROMPT),
					),
		)
		if (pending === "automatic" && !hasPreparationPrompt) {
			const state = await this.providerRef.deref()?.getState()
			const lastContent = effectiveHistory.at(-1)?.content
			const lastMessageTokens = lastContent
				? await this.api.countTokens(
						Array.isArray(lastContent) ? lastContent : [{ type: "text", text: lastContent }],
					)
				: 0
			if (
				!willManageContext({
					totalTokens: this.getTokenUsage().contextTokens ?? 0,
					contextWindow: this.api.contextWindow ?? this.api.getModel().info.contextWindow,
					autoCondenseContext: state?.autoCondenseContext ?? true,
					autoCondenseContextPercent: state?.autoCondenseContextPercent ?? 90,
					profileThresholds: state?.profileThresholds ?? {},
					currentProfileId: this.getCurrentProfileId(state),
					lastMessageTokens,
				})
			) {
				await saveOrdinaryPreparation(this.globalStoragePath, this.taskId, null)
				return
			}
		}
		const restored = new OrdinaryContextPreparation(pending)
		this.ordinaryContextPreparation = restored
		// kilocode_change start: an interrupted compression keeps a verified update while the file is unchanged.
		const savedHash = await readOrdinaryPreparationDocumentHash(this.globalStoragePath, this.taskId)
		if (savedHash && savedHash === (await this.hashTaskDocument())) {
			restored.fail("The previous compression was interrupted after CURRENT_TASK.md was updated.")
			restored.documentUpdated = true
			return
		}
		// kilocode_change end
		restored.fail("The previous preparation was interrupted. Review saved tool outcomes before retrying.")
	}

	// kilocode_change start: a reply to the saved preparation question can arrive
	// through the resume prompt. Consume it as a decision, not as model input.
	private async applyRestoredPreparationDecision(message: ClineMessage | undefined, text?: string): Promise<boolean> {
		const preparation = this.ordinaryContextPreparation
		if (preparation?.phase !== "waiting" || message?.ask !== "followup" || !text) return false
		let question: { contextPreparationDecision?: boolean; suggest?: { answer: string }[] }
		try {
			question = JSON.parse(message.text ?? "{}")
		} catch {
			// Ordinary or malformed saved questions are not preparation authorization.
			return false
		}
		if (!question?.contextPreparationDecision || !question.suggest?.some((item) => item.answer === text))
			return false
		// Consume obsolete skip buttons without bypassing mandatory compression.
		if (text === "Continue without compression" || text === "Continue without updating") return true
		if (this.getContextMemoryMode() !== "task") return false
		if (text === "Retry compression" && preparation.documentUpdated) {
			preparation.retryCompression()
			return true
		}
		if (text === "Retry update") {
			this.ordinaryContextPreparation = new OrdinaryContextPreparation(preparation.trigger)
			return true
		}
		return false
	}
	// kilocode_change end

	// kilocode_change start
	private async hashTaskDocument(): Promise<string | undefined> {
		try {
			const content = await fs.promises.readFile(path.join(this.cwd, "CURRENT_TASK.md"))
			return crypto.createHash("sha256").update(content).digest("hex")
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				console.warn("[Task] Could not hash CURRENT_TASK.md", error)
			}
			return undefined
		}
	}
	// kilocode_change end
	// kilocode_change end

	public async queueOrdinaryContextPreparation(trigger: ContextPreparationTrigger): Promise<void> {
		if (this.ordinaryContextPreparation) return
		const preparation = new OrdinaryContextPreparation(trigger)
		this.ordinaryContextPreparation = preparation
		try {
			await saveOrdinaryPreparation(this.globalStoragePath, this.taskId, trigger)
		} catch (error) {
			preparation.fail("Could not persist context preparation; history was preserved")
			throw error
		}
	}

	// kilocode_change start: keep exactly one preparation prompt in the request history.
	/**
	 * Returns true when the last user message already contains the preparation prompt
	 * (resume "New instructions" or a feedback reply). Every other copy in earlier user
	 * messages is replaced by a short marker, so repeated rewind + retry does not grow the request.
	 * The caller saves the history afterwards.
	 */
	private collapseEarlierPreparationPrompts(): boolean {
		const history = this.apiConversationHistory
		let lastUserIndex = -1
		for (let i = history.length - 1; i >= 0; i--) {
			if (history[i].role === "user") {
				lastUserIndex = i
				break
			}
		}
		const contains = (text: unknown) =>
			typeof text === "string" && text.includes(ORDINARY_CONTEXT_PREPARATION_PROMPT)
		const lastUser = lastUserIndex >= 0 ? history[lastUserIndex] : undefined
		const alreadySent = lastUser
			? typeof lastUser.content === "string"
				? contains(lastUser.content)
				: lastUser.content.some((block) => block.type === "text" && contains(block.text))
			: false

		const marker = "[Earlier CURRENT_TASK.md preparation request omitted; the current one follows later.]"
		const replace = (text: string) => text.split(ORDINARY_CONTEXT_PREPARATION_PROMPT).join(marker)
		for (let i = 0; i < history.length; i++) {
			const message = history[i]
			if (message.role !== "user" || i === lastUserIndex) continue
			if (typeof message.content === "string") {
				if (contains(message.content)) history[i] = { ...message, content: replace(message.content) }
				continue
			}
			if (!message.content.some((block) => block.type === "text" && contains(block.text))) continue
			history[i] = {
				...message,
				content: message.content.map((block) =>
					block.type === "text" && contains(block.text) ? { ...block, text: replace(block.text) } : block,
				),
			}
		}
		return alreadySent
	}
	// kilocode_change end

	private async ordinaryPreparationBoundary(): Promise<void> {
		let preparation = this.ordinaryContextPreparation
		if (!preparation) return
		// kilocode_change: a file save cannot authorize dropping an outstanding native result.
		const pendingToolCalls = new Set<string>()
		for (const message of getEffectiveApiHistory(this.apiConversationHistory)) {
			if (!Array.isArray(message.content)) continue
			for (const block of message.content) {
				if (block.type === "tool_use") pendingToolCalls.add(block.id)
				else if (block.type === "tool_result") pendingToolCalls.delete(block.tool_use_id)
			}
		}
		if (pendingToolCalls.size > 0) {
			throw new NonRetryableApiError("Pending tool results must be saved before context preparation")
		}
		if (!(await this.saveApiConversationHistory())) {
			preparation.fail("Could not save tool results; context compression was stopped")
			throw new NonRetryableApiError("Could not save tool results; history was preserved")
		}
		if (!preparation.continuedWithoutUpdate) {
			if (this.getContextMemoryMode() !== "task") {
				preparation.fail(
					"Current Task is disabled or unavailable in this workspace. Enable it before retrying, or continue without updating.",
				)
			}
		}
		if (preparation.phase === "editing" && preparation.completedTurn) {
			preparation.completedTurn = false
			preparation.settle()
		}
		if (preparation.phase === "waiting") {
			this.ordinaryPreparationDecision = true
			try {
				while (preparation.phase === "waiting" && !this.abort) {
					// A restored pending intent can outlive an opt-out, and an unsupported
					// workspace cannot write the file at all. Offer only answers that this
					// task can actually carry out, so every choice ends the wait.
					const disabledByProfile =
						this.getContextMemoryMode() !== "task" &&
						this.providerRef.deref()?.getTaskDocumentSettings?.(this.apiConfiguration, this.cwd)
							.supported === true
					const enableAnswer = "Enable Current Task and retry"
					// kilocode_change start: retry only the missing step; never bypass compression.
					const retryCompressionAnswer = "Retry compression"
					const canRetryCompression = preparation.documentUpdated && this.getContextMemoryMode() === "task"
					const { text } = await this.ask(
						"followup",
						JSON.stringify({
							contextPreparationDecision: true,
							question: canRetryCompression
								? `CURRENT_TASK.md was updated, but history has not been compressed. ${preparation.failure ?? ""}`
								: `CURRENT_TASK.md was not updated. History has not been compressed. ${preparation.failure ?? ""}`,
							suggest: canRetryCompression
								? [{ answer: retryCompressionAnswer }]
								: [
										...(disabledByProfile ? [{ answer: enableAnswer }] : []),
										...(this.getContextMemoryMode() === "task" ? [{ answer: "Retry update" }] : []),
									],
						}),
						false,
					)
					if (text === retryCompressionAnswer && canRetryCompression) preparation.retryCompression()
					// kilocode_change end
					else if (text === enableAnswer && disabledByProfile) {
						// Turning the feature on is the user's explicit answer here, never implicit.
						await this.providerRef.deref()?.enableIntelligentTaskForCurrentProfile()
						preparation = new OrdinaryContextPreparation(preparation.trigger)
						this.ordinaryContextPreparation = preparation
					} else if (text === "Retry update" && this.getContextMemoryMode() === "task") {
						preparation = new OrdinaryContextPreparation(preparation.trigger)
						this.ordinaryContextPreparation = preparation
					}
				}
			} finally {
				this.ordinaryPreparationDecision = false
			}
		}
		if (this.abort) throw new Error("Context preparation was cancelled")
		if (preparation.phase === "queued") {
			preparation.start(this.fileContextTracker.observeTaskDocumentWrites(this.cwd))
			await this.notifyTaskDocumentPreparing(ORDINARY_CONTEXT_PREPARATION_PROMPT)
			// kilocode_change start: a resume or feedback reply may already carry the prompt in the
			// last user message; never send it twice. Earlier copies (left before a rewind point) are
			// collapsed so every retry does not grow the request.
			const promptAlreadySent = this.collapseEarlierPreparationPrompts()
			if (!promptAlreadySent) {
				await this.addToApiConversationHistory({
					role: "user",
					content: [{ type: "text", text: ORDINARY_CONTEXT_PREPARATION_PROMPT }],
				})
			}
			// kilocode_change end
			if (!(await this.saveApiConversationHistory())) {
				preparation.fail("Could not save the preparation request")
				throw new NonRetryableApiError("Could not save the preparation request; history was preserved")
			}
		} else if (preparation.phase === "ready") {
			try {
				// kilocode_change start: record the verified file so a restart retries only compression.
				if (preparation.documentUpdated) {
					const documentHash = await this.hashTaskDocument()
					if (documentHash) {
						await saveOrdinaryPreparation(
							this.globalStoragePath,
							this.taskId,
							preparation.trigger,
							documentHash,
						)
					}
				}
				// kilocode_change end
				await this.runContextPreparation((signal) => this.performContextCondensation(signal))
				await saveOrdinaryPreparation(this.globalStoragePath, this.taskId, null)
				preparation.dispose()
				this.ordinaryContextPreparation = undefined
			} catch (error) {
				preparation.failCompression(error instanceof Error ? error.message : String(error)) // kilocode_change
				if (this.abort) throw error
			} finally {
				await this.finishContextCondensation()
			}
			// kilocode_change start: keep the decision attached to a live request instead of
			// aborting the task and leaving its buttons targeting a dead message queue.
			// The waiting boundary requires an explicit answer before another paid request.
			if (this.ordinaryContextPreparation === preparation) {
				await this.ordinaryPreparationBoundary()
			}
			// kilocode_change end
		}
	}
	// kilocode_change end

	public async condenseContext(expectedMemoryMode?: ReturnType<typeof resolveContextMemoryMode>): Promise<void> {
		// Repeated clicks must not clear the first operation's spinner or start a second request.
		if (this.isContextCondensationInProgress) {
			if (this.canResumeContextPreparation) {
				// kilocode_change start: the user's explicit compression click skips an already verified file step.
				const preparation = this.ordinaryContextPreparation
				if (preparation?.documentUpdated && this.getContextMemoryMode() === "task") {
					preparation.retryCompression()
				}
				// kilocode_change end
				await this.flushPendingToolResultsToHistory()
				await this.recursivelyMakeClineRequests([])
			}
			return
		}
		if (this.getContextMemoryMode() === "task") {
			if (expectedMemoryMode !== undefined && expectedMemoryMode !== "task") {
				await this.say(
					"condense_context_error",
					"The selected context mode changed. Save the profile settings and try again.",
				)
				await this.finishContextCondensation()
				return
			}
			try {
				await this.queueOrdinaryContextPreparation("manual")
				// Wake only conversational waits, never approve a pending tool on the user's behalf.
				const last = this.clineMessages.at(-1)
				if (
					last?.type === "ask" &&
					["completion_result", "followup", "resume_task", "resume_completed_task"].includes(last.ask ?? "")
				) {
					this.handleWebviewAskResponse("messageResponse", ORDINARY_CONTEXT_PREPARATION_PROMPT)
				} else if (!this.ordinaryRequestLoopActive && !this.isStreaming && !this.isWaitingForFirstChunk) {
					await this.flushPendingToolResultsToHistory()
					await this.recursivelyMakeClineRequests([
						{ type: "text", text: ORDINARY_CONTEXT_PREPARATION_PROMPT },
					])
				} else {
					await this.say(
						"condense_context_error",
						"Context compression is queued. Resolve the pending request normally; no tool or command has been approved.",
					)
				}
			} catch (error) {
				this.ordinaryContextPreparation?.fail(error instanceof Error ? error.message : String(error))
				if (!this.abort)
					await this.say(
						"condense_context_error",
						`Context preparation stopped. ${error instanceof Error ? error.message : String(error)}`,
					)
				await this.finishContextCondensation()
			}
			return
		}
		this.manualContextCondensationInProgress = true
		// kilocode_change start: always release preparation/compression progress,
		// including unexpected provider failures and direct/manual entry points.
		try {
			await this.flushPendingToolResultsToHistory()
			await this.runContextPreparation((signal) => {
				// kilocode_change: never silently run another algorithm than the one the manual button selected.
				if (expectedMemoryMode !== undefined && this.getContextMemoryMode() !== expectedMemoryMode) {
					throw new Error("The selected context mode changed. Save the profile settings and try again.")
				}
				return this.performContextCondensation(signal)
			})
		} catch (error) {
			if (!this.abort)
				await this.say(
					"condense_context_error",
					`Context compression was cancelled: ${error instanceof Error ? error.message : String(error)}`,
				)
		} finally {
			this.manualContextCondensationInProgress = false
			await this.finishContextCondensation()
			if (!this.abort) this.processQueuedMessages()
		}
	}

	private async performContextCondensation(signal: AbortSignal): Promise<void> {
		// Restored preparations reach this path without the automatic threshold notification.
		await this.providerRef.deref()?.postMessageToWebview({
			type: "condenseTaskContextStarted",
			text: this.taskId,
		})
		// kilocode_change end
		// CRITICAL: Flush any pending tool results before condensing
		// to ensure tool_use/tool_result pairs are complete in history

		const systemPrompt = await this.getSystemPrompt()

		// Keep the user's prompt customization, but the mandatory restart state is
		// generated by the active model that owns the current task.
		const state = await this.providerRef.deref()?.getState()
		const customCondensingPrompt = state?.customCondensingPrompt
		const memoryMode = this.getContextMemoryMode() // kilocode_change: "task" or "standard"

		const { contextTokens: prevContextTokens } = this.getTokenUsage()

		// Determine if we're using native tool protocol for proper message handling
		// Use the task's locked protocol, NOT the current settings (fallback to xml if not set)
		const useNativeTools = isNativeProtocol(this._taskToolProtocol ?? "xml")

		const condenseResult = await summarizeConversation(
			this.apiConversationHistory,
			this.api, // Main API handler (fallback)
			systemPrompt, // Default summarization prompt (fallback)
			this.taskId,
			prevContextTokens,
			this.ordinaryContextPreparation !== undefined &&
				!["manual", "tool"].includes(this.ordinaryContextPreparation.trigger), // kilocode_change
			customCondensingPrompt, // User's custom prompt
			undefined, // The active task model must create its own continuation state.
			useNativeTools, // Pass native tools flag for proper message handling
			// kilocode_change start
			{
				signal,
				manualTaskCompaction: this.ordinaryContextPreparation?.trigger === "manual",
			},
			// kilocode_change end
		)
		const { cost, newContextTokens, error, condenseId } = condenseResult
		if (error) {
			await this.say(
				"condense_context_error",
				error,
				undefined /* images */,
				false /* partial */,
				undefined /* checkpoint */,
				undefined /* progressStatus */,
				{ isNonInteractive: true } /* options */,
			)
			throw new Error(error)
		}
		try {
			await this.commitContextCondensation(
				condenseResult,
				this.ordinaryContextPreparation?.trigger ?? "manual",
				prevContextTokens,
			)
		} catch (preparationError) {
			await this.say(
				"condense_context_error",
				`Context compression was cancelled: ${preparationError instanceof Error ? preparationError.message : String(preparationError)}`,
				undefined,
				false,
				undefined,
				undefined,
				{ isNonInteractive: true },
			)
			throw preparationError
		}

		const contextCondense: ContextCondense = {
			summary: condenseResult.summary,
			cost,
			newContextTokens: condenseResult.newContextTokens ?? newContextTokens ?? 0,
			prevContextTokens,
			condenseId: condenseId!,
		}
		await this.say(
			"condense_context",
			undefined /* text */,
			undefined /* images */,
			false /* partial */,
			undefined /* checkpoint */,
			undefined /* progressStatus */,
			{ isNonInteractive: true } /* options */,
			contextCondense,
		)
	}

	/**
	 * Transaction boundary shared by every summary-based context reduction.
	 * kilocode_change: CURRENT_TASK.md is written and verified before history is changed.
	 */
	public async commitContextCondensation(
		result: SummarizeResponse,
		trigger: ContextPreparationTrigger,
		previousContextTokens?: number,
	): Promise<void> {
		this.assertContextPreparationCurrent()
		if (result.error) {
			throw new Error(result.error)
		}
		// kilocode_change start: validate the replacement before touching durable history.
		const summaryMessage = result.messages?.find(
			(message) =>
				message.role === "assistant" && message.isSummary === true && message.condenseId === result.condenseId,
		)
		if (!result.summary?.trim() || !result.condenseId || !summaryMessage) {
			throw new Error("The model did not produce a valid continuation state")
		}
		const summaryText =
			typeof summaryMessage.content === "string"
				? summaryMessage.content
				: summaryMessage.content
						.filter((block) => block.type === "text")
						.map((block) => block.text)
						.join("\n")
		if (!summaryText.trim()) {
			throw new Error("The model did not produce a valid continuation state")
		}
		// The configured window triggers compression; it is not a local admission limit.
		// Accept the model's valid summary and let the provider judge the next request.
		// kilocode_change end

		// kilocode_change: preparation is an ordinary tool turn; never replace the summary or write it to disk.
		if (this.getContextMemoryMode() === "task" && this.ordinaryContextPreparation?.phase !== "ready") {
			throw new Error("CURRENT_TASK.md preparation is not ready; history was preserved")
		}

		// kilocode_change: with the task document off, this is ordinary condensing.
		await this.overwriteApiConversationHistory(result.messages)

		// kilocode_change start: task memory must be reread after every compaction.
		// Standard-mode manual summaries retain their existing hand-back behavior.
		const rereadTaskMemory = this.getContextMemoryMode() === "task"
		if (
			(rereadTaskMemory || (trigger !== "manual" && trigger !== "tool")) &&
			this.canAppendCondenseContinuation()
		) {
			await this.addToApiConversationHistory({
				role: "user",
				content: [{ type: "text", text: formatResponse.condenseContinuation(rereadTaskMemory) }],
			})
		}
		// kilocode_change end
	}

	/**
	 * kilocode_change: an outstanding tool_use must be answered by its tool_result, never by
	 * a plain user note. Inserting text before the result would break native tool pairing,
	 * so the reminder is skipped in that case; the prompt instructions still apply.
	 */
	private canAppendCondenseContinuation(): boolean {
		const pending = new Set<string>()
		for (const message of getEffectiveApiHistory(this.apiConversationHistory)) {
			if (!Array.isArray(message.content)) continue
			for (const block of message.content) {
				if (block.type === "tool_use") pending.add(block.id)
				else if (block.type === "tool_result") pending.delete(block.tool_use_id)
			}
		}
		return pending.size === 0
	}

	async say(
		type: ClineSay,
		text?: string,
		images?: string[],
		partial?: boolean,
		checkpoint?: Record<string, unknown>,
		progressStatus?: ToolProgressStatus,
		options: {
			isNonInteractive?: boolean
			metadata?: Record<string, unknown> // kilocode_change
		} = {},
		contextCondense?: ContextCondense,
		contextTruncation?: ContextTruncation,
	): Promise<undefined> {
		if (this.abort) {
			throw new Error(`[IVOL Code#say] task ${this.taskId}.${this.instanceId} aborted`)
		}

		if (partial !== undefined) {
			const lastMessage = this.clineMessages.at(-1)

			const isUpdatingPreviousPartial =
				lastMessage && lastMessage.partial && lastMessage.type === "say" && lastMessage.say === type

			if (partial) {
				if (isUpdatingPreviousPartial) {
					// Existing partial message, so update it.
					lastMessage.text = text
					lastMessage.images = images
					lastMessage.partial = partial
					lastMessage.progressStatus = progressStatus
					this.updateClineMessage(lastMessage)
				} else {
					// This is a new partial message, so add it with partial state.
					const sayTs = await this.nextClineMessageTimestamp_kilocode()

					if (!options.isNonInteractive) {
						this.lastMessageTs = sayTs
					}

					await this.addToClineMessages({
						ts: sayTs,
						type: "say",
						say: type,
						text,
						images,
						partial,
						contextCondense,
						contextTruncation,
					})
				}
			} else {
				// New now have a complete version of a previously partial message.
				// This is the complete version of a previously partial
				// message, so replace the partial with the complete version.
				if (isUpdatingPreviousPartial) {
					if (!options.isNonInteractive) {
						this.lastMessageTs = lastMessage.ts
					}

					lastMessage.text = text
					lastMessage.images = images
					lastMessage.partial = false
					lastMessage.progressStatus = progressStatus
					// kilocode_change start
					if (options.metadata) {
						lastMessage.metadata = Object.assign(lastMessage.metadata ?? {}, options.metadata)
					}
					// kilocode_change end

					// Instead of streaming partialMessage events, we do a save
					// and post like normal to persist to disk.
					await this.saveClineMessages()

					// More performant than an entire `postStateToWebview`.
					this.updateClineMessage(lastMessage)
				} else {
					// This is a new and complete message, so add it like normal.
					const sayTs = await this.nextClineMessageTimestamp_kilocode()

					if (!options.isNonInteractive) {
						this.lastMessageTs = sayTs
					}

					await this.addToClineMessages({
						ts: sayTs,
						type: "say",
						say: type,
						text,
						images,
						contextCondense,
						metadata: options.metadata, // kilocode_csouhange
						contextTruncation,
					})
				}
			}
		} else {
			// This is a new non-partial message, so add it like normal.
			const sayTs = await this.nextClineMessageTimestamp_kilocode()

			// A "non-interactive" message is a message is one that the user
			// does not need to respond to. We don't want these message types
			// to trigger an update to `lastMessageTs` since they can be created
			// asynchronously and could interrupt a pending ask.
			if (!options.isNonInteractive) {
				this.lastMessageTs = sayTs
			}

			await this.addToClineMessages({
				ts: sayTs,
				type: "say",
				say: type,
				text,
				images,
				checkpoint,
				contextCondense,
				metadata: options.metadata, // kilocode_change
				contextTruncation,
			})
		}

		// Broadcast browser session updates to panel when browser-related messages are added
		if (type === "browser_action" || type === "browser_action_result" || type === "browser_session_status") {
			this.broadcastBrowserSessionUpdate()
		}
	}

	async sayAndCreateMissingParamError(toolName: ToolName, paramName: string, relPath?: string) {
		const kilocodeExtraText = (() => {
			switch (toolName) {
				case "apply_diff":
					return t("kilocode:task.disableApplyDiff") + " "
				case "fast_edit_file":
					return t("kilocode:task.disableEditFile") + " "
				default:
					return ""
			}
		})()
		await this.say(
			"error",
			`IVOL Code tried to use ${toolName}${
				relPath ? ` for '${relPath.toPosix()}'` : ""
			} without value for required parameter '${paramName}'. ${kilocodeExtraText}Retrying...`,
		)
		// Use the task's locked protocol, NOT the current settings (fallback to xml if not set)
		return formatResponse.toolError(
			formatResponse.missingToolParameterError(paramName, this._taskToolProtocol ?? "xml"),
		)
	}

	// Lifecycle
	// Start / Resume / Abort / Dispose

	private async startTask(task?: string, images?: string[]): Promise<void> {
		if (this.enableBridge) {
			try {
				await BridgeOrchestrator.subscribeToTask(this)
			} catch (error) {
				console.error(
					`[Task#startTask] BridgeOrchestrator.subscribeToTask() failed: ${error instanceof Error ? error.message : String(error)}`,
				)
			}
		}

		// `conversationHistory` (for API) and `clineMessages` (for webview)
		// need to be in sync.
		// If the extension process were killed, then on restart the
		// `clineMessages` might not be empty, so we need to set it to [] when
		// we create a new Cline client (otherwise webview would show stale
		// messages from previous session).
		this.clineMessages = []
		this.apiConversationHistory = []

		// kilocode_change start: persist the seed before publishing the task in history.
		// Environment/mention preparation can take minutes or be interrupted. Keep
		// the in-memory history empty so the normal first request enriches (rather
		// than duplicates) this durable seed. A reopened task reads it from disk.
		await saveApiMessages({
			taskId: this.taskId,
			globalStoragePath: this.globalStoragePath,
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: `<task>\n${task}\n</task>` },
						...formatResponse.imageBlocks(images),
					],
					ts: Date.now(),
				},
			],
		})
		if (this.abort || this.abandoned) return
		// kilocode_change end

		// The todo list is already set in the constructor if initialTodos were provided
		// No need to add any messages - the todoList property is already set

		await this.say("text", task, images)
		this.isInitialized = true

		// The initial user message is the authoritative task title. Hydrate only
		// after it exists so a host cannot register an empty task and then accept
		// api_req_started as message zero if the earlier incremental delta races.
		await this.providerRef.deref()?.postStateToWebview()

		let imageBlocks: Anthropic.ImageBlockParam[] = formatResponse.imageBlocks(images)

		// Task starting

		await this.initiateTaskLoop([
			{
				type: "text",
				text: `<task>\n${task}\n</task>`,
			},
			...imageBlocks,
		]).catch((error) => {
			// Swallow loop rejection when the task was intentionally abandoned/aborted
			// during delegation or user cancellation to prevent unhandled rejections.
			if (this.abandoned === true || this.abortReason === "user_cancelled") {
				return
			}
			throw error
		})
	}

	// kilocode_change: resume steps in the plugin log locate a rebuild that stops before Resume.
	private logResumeStep(step: string) {
		this.providerRef.deref()?.log?.(`[resume] ${this.taskId}.${this.instanceId} ${step}`)
	}

	private async resumeTaskFromHistory() {
		if (this.enableBridge) {
			try {
				await BridgeOrchestrator.subscribeToTask(this)
			} catch (error) {
				console.error(
					`[Task#resumeTaskFromHistory] BridgeOrchestrator.subscribeToTask() failed: ${error instanceof Error ? error.message : String(error)}`,
				)
			}
		}

		// kilocode_change: validate both histories before any resume write.
		const modifiedClineMessages = await this.getSavedClineMessages(true)
		const savedApiHistory = await this.getSavedApiConversationHistory(true)

		// Remove any resume messages that may have been added before.
		const lastRelevantMessageIndex = findLastIndex(
			modifiedClineMessages,
			(m) => !(m.ask === "resume_task" || m.ask === "resume_completed_task"),
		)

		if (lastRelevantMessageIndex !== -1) {
			modifiedClineMessages.splice(lastRelevantMessageIndex + 1)
		}

		// Remove any trailing reasoning-only UI messages that were not part of the persisted API conversation
		while (modifiedClineMessages.length > 0) {
			const last = modifiedClineMessages[modifiedClineMessages.length - 1]
			if (last.type === "say" && last.say === "reasoning") {
				modifiedClineMessages.pop()
			} else {
				break
			}
		}

		// Since we don't use `api_req_finished` anymore, we need to check if the
		// last `api_req_started` has a cost value, if it doesn't and no
		// cancellation reason to present, then we remove it since it indicates
		// an api request without any partial content streamed.
		const lastApiReqStartedIndex = findLastIndex(
			modifiedClineMessages,
			(m) => m.type === "say" && m.say === "api_req_started",
		)

		if (lastApiReqStartedIndex !== -1) {
			const lastApiReqStarted = modifiedClineMessages[lastApiReqStartedIndex]
			const { cost, cancelReason }: ClineApiReqInfo = JSON.parse(lastApiReqStarted.text || "{}")

			if (cost === undefined && cancelReason === undefined) {
				modifiedClineMessages.splice(lastApiReqStartedIndex, 1)
			}
		}

		await this.overwriteClineMessages(modifiedClineMessages)
		this.clineMessages = await this.getSavedClineMessages()
		this.logResumeStep("chat history saved") // kilocode_change

		// Now present the cline messages to the user and ask if they want to
		// resume (NOTE: we ran into a bug before where the
		// apiConversationHistory wouldn't be initialized when opening a old
		// task, and it was because we were waiting for resume).
		// This is important in case the user deletes messages without resuming
		// the task first.
		this.apiConversationHistory = savedApiHistory // kilocode_change: already validated before UI writes
		// kilocode_change: recovery needs loaded history and usage, never empty constructor state.
		await this.restoreOrdinaryContextPreparation()

		// If we don't have a persisted tool protocol (old tasks before this feature),
		// detect it from the API history. This ensures tasks that previously used
		// XML tools will continue using XML even if NTC is now enabled.
		if (!this._taskToolProtocol) {
			const detectedProtocol = detectToolProtocolFromHistory(this.apiConversationHistory)
			if (detectedProtocol) {
				// Found tool calls in history - lock to that protocol
				this._taskToolProtocol = detectedProtocol
			} else {
				// No tool calls in history yet - use current settings
				const modelInfo = this.api.getModel().info
				this._taskToolProtocol = resolveToolProtocol(this.apiConfiguration, modelInfo)
			}

			// Update parser state to match the detected/resolved protocol
			const shouldUseXmlParser = this._taskToolProtocol === "xml"
			if (shouldUseXmlParser && !this.assistantMessageParser) {
				this.assistantMessageParser = new AssistantMessageParser()
			} else if (!shouldUseXmlParser && this.assistantMessageParser) {
				this.assistantMessageParser.reset()
				this.assistantMessageParser = undefined
			}
		} else {
		}

		const lastClineMessage = this.clineMessages
			.slice()
			.reverse()
			.find((m) => !(m.ask === "resume_task" || m.ask === "resume_completed_task")) // Could be multiple resume tasks.

		let askType: ClineAsk
		if (lastClineMessage?.ask === "completion_result") {
			askType = "resume_completed_task"
		} else {
			askType = "resume_task"
		}

		this.isInitialized = true

		// kilocode_change start: hydrate the webview once before incremental resume updates
		// The saved conversation is loaded directly into this task. The following
		// resume ask is sent as a lightweight messageCreated delta, so the webview
		// must first know the active task id and the existing conversation.
		await this.providerRef.deref()?.postStateToWebview()
		this.logResumeStep(`state sent, showing ${askType}`)
		const { response, text, images } = await this.ask(askType)
		// kilocode_change end

		let responseText: string | undefined
		let responseImages: string[] | undefined

		if (response === "messageResponse") {
			// kilocode_change: carry a saved preparation choice across task rehydration.
			const preparationDecision =
				!images?.length && (await this.applyRestoredPreparationDecision(lastClineMessage, text))
			await this.say("user_feedback", text, images)
			if (!preparationDecision) {
				responseText = text
				responseImages = images
			}
		}

		// Make sure that the api conversation history can be resumed by the API,
		// even if it goes out of sync with cline messages.
		let existingApiConversationHistory: ApiMessage[] = await this.getSavedApiConversationHistory(true) // kilocode_change

		// v2.0 xml tags refactor caveat: since we don't use tools anymore for XML protocol,
		// we need to replace all tool use blocks with a text block since the API disallows
		// conversations with tool uses and no tool schema.
		// For native protocol, we preserve tool_use and tool_result blocks as they're expected by the API.
		// IMPORTANT: Use the task's locked protocol, NOT the current settings!
		const useNative = isNativeProtocol(this._taskToolProtocol)

		// Only convert tool blocks to text for XML protocol
		// For native protocol, the API expects proper tool_use/tool_result structure
		if (!useNative) {
			// kilocode_change start
			// const conversationWithoutToolBlocks = existingApiConversationHistory.map((message) => {
			// 	if (Array.isArray(message.content)) {
			// 		const newContent = message.content.map((block) => {
			// 			if (block.type === "tool_use") {
			// 				// Format tool invocation based on protocol
			// 				const params = block.input as Record<string, any>
			// 				const formattedText = formatToolInvocation(block.name, params, protocol)
			// 				return {
			// 					type: "text",
			// 					text: formattedText,
			// 				} as Anthropic.Messages.TextBlockParam
			// 			} else if (block.type === "tool_result") {
			// 				// Convert block.content to text block array, removing images
			// 				const contentAsTextBlocks = Array.isArray(block.content)
			// 					? block.content.filter((item) => item.type === "text")
			// 					: [{ type: "text", text: block.content }]
			// 				const textContent = contentAsTextBlocks.map((item) => item.text).join("\n\n")
			// 				const toolName = findToolName(block.tool_use_id, existingApiConversationHistory)
			// 				return {
			// 					type: "text",
			// 					text: `[${toolName} Result]\n\n${textContent}`,
			// 				} as Anthropic.Messages.TextBlockParam
			// 			}
			// 			return block
			// 		})
			// 		return { ...message, content: newContent }
			// 	}
			// 	return message
			// })
			// existingApiConversationHistory = conversationWithoutToolBlocks
			// kilocode_change end
		}

		// FIXME: remove tool use blocks altogether

		// if the last message is an assistant message, we need to check if there's tool use since every tool use has to have a tool response
		// if there's no tool use and only a text block, then we can just add a user message
		// (note this isn't relevant anymore since we use custom tool prompts instead of tool use blocks, but this is here for legacy purposes in case users resume old tasks)

		// if the last message is a user message, we can need to get the assistant message before it to see if it made tool calls, and if so, fill in the remaining tool responses with 'interrupted'

		let modifiedOldUserContent: Anthropic.Messages.ContentBlockParam[] // either the last message if its user message, or the user message before the last (assistant) message
		let modifiedApiConversationHistory: ApiMessage[] // need to remove the last user message to replace with new modified user message
		if (existingApiConversationHistory.length > 0) {
			const lastMessage = existingApiConversationHistory[existingApiConversationHistory.length - 1]

			if (lastMessage.role === "assistant") {
				const content = Array.isArray(lastMessage.content)
					? lastMessage.content
					: [{ type: "text", text: lastMessage.content }]
				const hasToolUse = content.some((block) => block.type === "tool_use")

				if (hasToolUse) {
					const toolUseBlocks = content.filter(
						(block) => block.type === "tool_use",
					) as Anthropic.Messages.ToolUseBlock[]
					const toolResponses: Anthropic.ToolResultBlockParam[] = toolUseBlocks.map((block) => ({
						type: "tool_result",
						tool_use_id: block.id,
						content: "Task was interrupted before this tool call could be completed.",
					}))
					modifiedApiConversationHistory = [...existingApiConversationHistory] // no changes
					modifiedOldUserContent = [...toolResponses]
				} else {
					modifiedApiConversationHistory = [...existingApiConversationHistory]
					modifiedOldUserContent = []
				}
			} else if (lastMessage.role === "user") {
				const previousAssistantMessage: ApiMessage | undefined =
					existingApiConversationHistory[existingApiConversationHistory.length - 2]

				const existingUserContent: Anthropic.Messages.ContentBlockParam[] = Array.isArray(lastMessage.content)
					? lastMessage.content
					: [{ type: "text", text: lastMessage.content }]
				if (previousAssistantMessage && previousAssistantMessage.role === "assistant") {
					const assistantContent = Array.isArray(previousAssistantMessage.content)
						? previousAssistantMessage.content
						: [{ type: "text", text: previousAssistantMessage.content }]

					const toolUseBlocks = assistantContent.filter(
						(block) => block.type === "tool_use",
					) as Anthropic.Messages.ToolUseBlock[]

					if (toolUseBlocks.length > 0) {
						const existingToolResults = existingUserContent.filter(
							(block) => block.type === "tool_result",
						) as Anthropic.ToolResultBlockParam[]

						const missingToolResponses: Anthropic.ToolResultBlockParam[] = toolUseBlocks
							.filter(
								(toolUse) => !existingToolResults.some((result) => result.tool_use_id === toolUse.id),
							)
							.map((toolUse) => ({
								type: "tool_result",
								tool_use_id: toolUse.id,
								content: "Task was interrupted before this tool call could be completed.",
							}))

						modifiedApiConversationHistory = existingApiConversationHistory.slice(0, -1) // removes the last user message
						modifiedOldUserContent = [...existingUserContent, ...missingToolResponses]
					} else {
						modifiedApiConversationHistory = existingApiConversationHistory.slice(0, -1)
						modifiedOldUserContent = [...existingUserContent]
					}
				} else {
					modifiedApiConversationHistory = existingApiConversationHistory.slice(0, -1)
					modifiedOldUserContent = [...existingUserContent]
				}
			} else {
				throw new Error("Unexpected: Last message is not a user or assistant message")
			}
			// kilocode_change start: Handle empty API conversation history for CLI session restoration
		} else {
			// Empty API conversation history - this can happen when restoring an empty session
			// (e.g., a session created but not yet used). Treat it like a fresh start.
			modifiedApiConversationHistory = []
			modifiedOldUserContent = []
		}
		// kilocode_change end

		let newUserContent: Anthropic.Messages.ContentBlockParam[] = [...modifiedOldUserContent]

		const agoText = ((): string => {
			const timestamp = lastClineMessage?.ts ?? Date.now()
			const now = Date.now()
			const diff = now - timestamp
			const minutes = Math.floor(diff / 60000)
			const hours = Math.floor(minutes / 60)
			const days = Math.floor(hours / 24)

			if (days > 0) {
				return `${days} day${days > 1 ? "s" : ""} ago`
			}
			if (hours > 0) {
				return `${hours} hour${hours > 1 ? "s" : ""} ago`
			}
			if (minutes > 0) {
				return `${minutes} minute${minutes > 1 ? "s" : ""} ago`
			}
			return "just now"
		})()

		if (responseText) {
			// kilocode_change start
			newUserContent = addOrMergeUserContent(newUserContent, [
				{
					type: "text",
					text: `\n\nNew instructions for task continuation:\n<user_message>\n${responseText}\n</user_message>`,
				},
			])
			// kilocode_change end
		}

		if (responseImages && responseImages.length > 0) {
			newUserContent = addOrMergeUserContent(newUserContent, formatResponse.imageBlocks(responseImages)) // kilocode_change
		}

		// Ensure we have at least some content to send to the API.
		// If newUserContent is empty, add a minimal resumption message.
		if (newUserContent.length === 0) {
			newUserContent.push({
				type: "text",
				text: "[TASK RESUMPTION] Resuming task...",
			})
		}

		await this.overwriteApiConversationHistory(modifiedApiConversationHistory)

		// Task resuming from history item.
		await this.initiateTaskLoop(newUserContent)
	}

	/**
	 * Cancels the current HTTP request if one is in progress.
	 * This immediately aborts the underlying stream rather than waiting for the next chunk.
	 */
	public cancelCurrentRequest(): void {
		this.ordinaryContextPreparation?.fail(
			"Context preparation was cancelled; review completed tool results before retrying",
		) // kilocode_change
		this.contextPreparation?.controller.abort()
		if (this.currentRequestAbortController) {
			console.log(`[Task#${this.taskId}.${this.instanceId}] Aborting current HTTP request`)
			this.currentRequestAbortController.abort()
			this.currentRequestAbortController = undefined
		}
	}

	/**
	 * Force emit a final token usage update, ignoring throttle.
	 * Called before task completion or abort to ensure final stats are captured.
	 * Triggers the debounce with current values and immediately flushes to ensure emit.
	 */
	public emitFinalTokenUsageUpdate(): void {
		const tokenUsage = this.getTokenUsage()
		this.debouncedEmitTokenUsage(tokenUsage, this.toolUsage)
		this.debouncedEmitTokenUsage.flush()
	}

	public async abortTask(isAbandoned = false) {
		// Aborting task

		// Will stop any autonomously running promises.
		if (isAbandoned) {
			this.abandoned = true
		}

		this.abort = true

		// Reset consecutive error counters on abort (manual intervention)
		this.consecutiveNoToolUseCount = 0
		this.consecutiveNoAssistantMessagesCount = 0
		this.consecutiveOutputLimitTruncations = 0 // kilocode_change

		// Force final token usage update before abort event
		this.emitFinalTokenUsageUpdate()

		this.emit(RooCodeEventName.TaskAborted)

		try {
			this.dispose() // Call the centralized dispose method
		} catch (error) {
			console.error(`Error during task ${this.taskId}.${this.instanceId} disposal:`, error)
			// Don't rethrow - we want abort to always succeed
		}
		// Save the countdown message in the automatic retry or other content.
		try {
			// Save the countdown message in the automatic retry or other content.
			await this.saveClineMessages()
		} catch (error) {
			console.error(`Error saving messages during abort for task ${this.taskId}.${this.instanceId}:`, error)
		}
	}

	public dispose(): void {
		console.log(`[Task#dispose] disposing task ${this.taskId}.${this.instanceId}`)
		this.providerRef.deref()?.getMcpHub?.()?.browserOSAccess?.endTask(this) // kilocode_change: cancel stale work, retain host consent

		// kilocode_change start: stop waiting for tools without disconnecting shared MCP servers.
		this.toolAbortController.abort()
		this.currentOperation = null
		try {
			const process = this.terminalProcess
			this.terminalProcess = undefined
			process?.abort()
		} catch (error) {
			console.error("Error stopping task terminal process:", error)
		}
		// kilocode_change end

		// Cancel any in-progress HTTP request
		try {
			this.cancelCurrentRequest()
		} catch (error) {
			console.error("Error cancelling current request:", error)
		}

		// Remove provider profile change listener
		try {
			if (this.providerProfileChangeListener) {
				const provider = this.providerRef.deref()
				if (provider) {
					provider.off(RooCodeEventName.ProviderProfileChanged, this.providerProfileChangeListener)
				}
				this.providerProfileChangeListener = undefined
			}
		} catch (error) {
			console.error("Error removing provider profile change listener:", error)
		}

		// Dispose message queue and remove event listeners.
		try {
			if (this.messageQueueStateChangedHandler) {
				this.messageQueueService.removeListener("stateChanged", this.messageQueueStateChangedHandler)
				this.messageQueueStateChangedHandler = undefined
			}

			// kilocode_change: abort/dispose can run twice before the provider rehydrates this task.
			this.stoppedQueuedMessages ??= this.messageQueueService.messages.map((message) => ({
				...message,
				images: message.images ? [...message.images] : undefined,
			}))
			this.messageQueueService.dispose()
		} catch (error) {
			console.error("Error disposing message queue:", error)
		}

		// Remove all event listeners to prevent memory leaks.
		try {
			this.removeAllListeners()
		} catch (error) {
			console.error("Error removing event listeners:", error)
		}

		if (this.enableBridge) {
			BridgeOrchestrator.getInstance()
				?.unsubscribeFromTask(this.taskId)
				.catch((error) =>
					console.error(
						`[Task#dispose] BridgeOrchestrator#unsubscribeFromTask() failed: ${error instanceof Error ? error.message : String(error)}`,
					),
				)
		}

		// Release any terminals associated with this task.
		try {
			// Release any terminals associated with this task.
			TerminalRegistry.releaseTerminalsForTask(this.taskId)
		} catch (error) {
			console.error("Error releasing terminals:", error)
		}

		try {
			this.urlContentFetcher.closeBrowser()
		} catch (error) {
			console.error("Error closing URL content fetcher browser:", error)
		}

		try {
			// kilocode_change: disposal is synchronous, but browser cleanup can reject asynchronously.
			void Promise.resolve(this.browserSession.disposeTask()).catch((error) => {
				console.error("Error closing browser session:", error)
			})
		} catch (error) {
			console.error("Error closing browser session:", error)
		}
		// Also close the Browser Session panel when the task is disposed
		try {
			const provider = this.providerRef.deref()
			if (provider) {
				const { BrowserSessionPanelManager } = require("../webview/BrowserSessionPanelManager")
				BrowserSessionPanelManager.getInstance(provider).dispose()
			}
		} catch (error) {
			console.error("Error closing browser session panel:", error)
		}

		try {
			if (this.rooIgnoreController) {
				this.rooIgnoreController.dispose()
				this.rooIgnoreController = undefined
			}
		} catch (error) {
			console.error("Error disposing RooIgnoreController:", error)
			// This is the critical one for the leak fix.
		}

		try {
			this.fileContextTracker.dispose()
		} catch (error) {
			console.error("Error disposing file context tracker:", error)
		}

		try {
			// If we're not streaming then `abortStream` won't be called.
			if (this.isStreaming && this.diffViewProvider.isEditing) {
				this.diffViewProvider.revertChanges().catch(console.error)
			}
		} catch (error) {
			console.error("Error reverting diff changes:", error)
		}
	}

	// Subtasks
	// Spawn / Wait / Complete

	public async startSubtask(message: string, initialTodos: TodoItem[], mode: string) {
		const provider = this.providerRef.deref()

		if (!provider) {
			throw new Error("Provider not available")
		}

		const child = await (provider as any).delegateParentAndOpenChild({
			parentTaskId: this.taskId,
			message,
			initialTodos,
			mode,
		})
		return child
	}

	/**
	 * Resume parent task after delegation completion without showing resume ask.
	 * Used in metadata-driven subtask flow.
	 *
	 * This method:
	 * - Clears any pending ask states
	 * - Resets abort and streaming flags
	 * - Ensures next API call includes full context
	 * - Immediately continues task loop without user interaction
	 */
	public async resumeAfterDelegation(): Promise<void> {
		// Clear any ask states that might have been set during history load
		this.idleAsk = undefined
		this.resumableAsk = undefined
		this.interactiveAsk = undefined

		// Reset abort and streaming state to ensure clean continuation
		this.abort = false
		this.abandoned = false
		this.abortReason = undefined
		this.didFinishAbortingStream = false
		this.isStreaming = false
		this.isWaitingForFirstChunk = false

		// Ensure next API call includes full context after delegation
		this.skipPrevResponseIdOnce = true

		// Mark as initialized and active
		this.isInitialized = true
		this.emit(RooCodeEventName.TaskActive, this.taskId)

		// Load conversation history if not already loaded
		if (this.apiConversationHistory.length === 0) {
			this.apiConversationHistory = await this.getSavedApiConversationHistory()
		}

		// kilocode_change: delegation must not silently reset a pending preparation.
		await this.restoreOrdinaryContextPreparation()

		// Add environment details to the existing last user message (which contains the tool_result)
		// This avoids creating a new user message which would cause consecutive user messages
		const environmentDetails = await getEnvironmentDetails(this, true)
		let lastUserMsgIndex = -1
		for (let i = this.apiConversationHistory.length - 1; i >= 0; i--) {
			if (this.apiConversationHistory[i].role === "user") {
				lastUserMsgIndex = i
				break
			}
		}
		if (lastUserMsgIndex >= 0) {
			const lastUserMsg = this.apiConversationHistory[lastUserMsgIndex]
			if (Array.isArray(lastUserMsg.content)) {
				// Remove any existing environment_details blocks before adding fresh ones
				const contentWithoutEnvDetails = lastUserMsg.content.filter(
					(block: Anthropic.Messages.ContentBlockParam) => {
						if (block.type === "text" && typeof block.text === "string") {
							const isEnvironmentDetailsBlock =
								block.text.trim().startsWith("<environment_details>") &&
								block.text.trim().endsWith("</environment_details>")
							return !isEnvironmentDetailsBlock
						}
						return true
					},
				)
				// Add fresh environment details
				lastUserMsg.content = [...contentWithoutEnvDetails, { type: "text" as const, text: environmentDetails }]
			}
		}

		// Save the updated history
		await this.saveApiConversationHistory()

		// Continue task loop - pass empty array to signal no new user content needed
		// The initiateTaskLoop will handle this by skipping user message addition
		await this.initiateTaskLoop([])
	}

	// Task Loop

	private async initiateTaskLoop(userContent: Anthropic.Messages.ContentBlockParam[]): Promise<void> {
		// Kicks off the checkpoints initialization process in the background.
		getCheckpointService(this)

		let nextUserContent = userContent
		let includeFileDetails = true

		this.emit(RooCodeEventName.TaskStarted)

		while (!this.abort) {
			const didEndLoop = await this.recursivelyMakeClineRequests(nextUserContent, includeFileDetails)
			includeFileDetails = false // We only need file details the first time.

			// The way this agentic loop works is that cline will be given a
			// task that he then calls tools to complete. Unless there's an
			// attempt_completion call, we keep responding back to him with his
			// tool's responses until he either attempt_completion or does not
			// use anymore tools. If he does not use anymore tools, we ask him
			// to consider if he's completed the task and then call
			// attempt_completion, otherwise proceed with completing the task.
			// There is a MAX_REQUESTS_PER_TASK limit to prevent infinite
			// requests, but Cline is prompted to finish the task as efficiently
			// as he can.

			if (didEndLoop) {
				// For now a task never 'completes'. This will only happen if
				// the user hits max requests and denies resetting the count.
				break
			} else {
				// Use the task's locked protocol, NOT the current settings (fallback to xml if not set)
				nextUserContent = [{ type: "text", text: formatResponse.noToolsUsed(this._taskToolProtocol ?? "xml") }]
			}
		}
	}

	public async recursivelyMakeClineRequests(
		userContent: Anthropic.Messages.ContentBlockParam[],
		includeFileDetails: boolean = false,
	): Promise<boolean> {
		// kilocode_change: one owner for the parser, stream and tool-result stack.
		if (this.ordinaryRequestLoopActive) throw new Error("The task request loop is already running")
		this.ordinaryRequestLoopActive = true
		try {
			return await this.runOrdinaryRequestLoop(userContent, includeFileDetails)
		} finally {
			this.ordinaryRequestLoopActive = false
		}
	}

	private async runOrdinaryRequestLoop(
		userContent: Anthropic.Messages.ContentBlockParam[],
		includeFileDetails: boolean,
	): Promise<boolean> {
		interface StackItem {
			userContent: Anthropic.Messages.ContentBlockParam[]
			includeFileDetails: boolean
			retryAttempt?: number
			userMessageWasRemoved?: boolean // Track if user message was removed due to empty response
			freshApiRetryBudget?: boolean // kilocode_change: a manual Retry restarts the automatic budget
		}

		const stack: StackItem[] = [{ userContent, includeFileDetails, retryAttempt: 0 }]

		while (stack.length > 0) {
			const currentItem = stack.pop()!
			const currentUserContent = currentItem.userContent
			const currentIncludeFileDetails = currentItem.includeFileDetails

			if (this.abort) {
				throw new Error(
					`[KiloCode#recursivelyMakeClineRequests] task ${this.taskId}.${this.instanceId} aborted`,
				)
			}

			if (this.consecutiveMistakeLimit > 0 && this.consecutiveMistakeCount >= this.consecutiveMistakeLimit) {
				// Track consecutive mistake errors in telemetry via event and PostHog exception tracking.
				// The reason is "no_tools_used" because this limit is reached via initiateTaskLoop
				// which increments consecutiveMistakeCount when the model doesn't use any tools.
				TelemetryService.instance.captureConsecutiveMistakeError(this.taskId)
				TelemetryService.instance.captureException(
					new ConsecutiveMistakeError(
						`Task reached consecutive mistake limit (${this.consecutiveMistakeLimit})`,
						this.taskId,
						this.consecutiveMistakeCount,
						this.consecutiveMistakeLimit,
						"no_tools_used",
						this.apiConfiguration.apiProvider,
						getModelId(this.apiConfiguration),
					),
				)

				const { response, text, images } = await this.ask(
					"mistake_limit_reached",
					t("common:errors.mistake_limit_guidance"),
				)

				if (response === "messageResponse") {
					currentUserContent.push(
						...[
							{ type: "text" as const, text: formatResponse.tooManyMistakes(text) },
							...formatResponse.imageBlocks(images),
						],
					)

					await this.say("user_feedback", text, images)
				}

				this.consecutiveMistakeCount = 0
			}

			// Getting verbose details is an expensive operation, it uses ripgrep to
			// top-down build file structure of project which for large projects can
			// take a few seconds. For the best UX we show a placeholder api_req_started
			// message with a loading spinner as this happens.

			// Determine API protocol based on provider and model
			const modelId = getModelId(this.apiConfiguration)
			const apiProtocol = getApiProtocol(this.apiConfiguration.apiProvider, modelId)

			// Respect user-configured provider rate limiting BEFORE we emit api_req_started.
			// This prevents the UI from showing an "API Request..." spinner while we are
			// intentionally waiting due to the rate limit slider.
			//
			// NOTE: We also set Task.lastGlobalApiRequestTime here to reserve this slot
			// before we build environment details (which can take time).
			// This ensures subsequent requests (including subtasks) still honour the
			// provider rate-limit window.
			await this.maybeWaitForProviderRateLimit(currentItem.retryAttempt ?? 0)
			Task.lastGlobalApiRequestTime = performance.now()

			await this.say(
				"api_req_started",
				JSON.stringify({
					apiProtocol,
				}),
			)

			const {
				showRooIgnoredFiles = false,
				includeDiagnosticMessages = true,
				maxDiagnosticMessages = 50,
				maxReadFileLine = 500 /*kilocode_change*/,
			} = (await this.providerRef.deref()?.getState()) ?? {}

			// kilocode_change start - queued messages marked "Send now" join the next request.
			if ((currentItem.retryAttempt ?? 0) === 0 && currentUserContent.length > 0) {
				for (const queued of this.messageQueueService.takeSendNowMessages()) {
					currentUserContent.push(
						{
							type: "text" as const,
							text: `The user sent this message while you were working. Take it into account now:\n<user_message>\n${queued.text}\n</user_message>`,
						},
						...formatResponse.imageBlocks(queued.images),
					)
					await this.say("user_feedback", queued.text, queued.images)
				}
			}
			// kilocode_change end

			// kilocode_change start
			const [parsedUserContent, needsRulesFileCheck] = await processKiloUserContentMentions({
				context: this.getContext(),
				userContent: currentUserContent,
				cwd: this.cwd,
				urlContentFetcher: this.urlContentFetcher,
				fileContextTracker: this.fileContextTracker,
				rooIgnoreController: this.rooIgnoreController,
				showRooIgnoredFiles,
				includeDiagnosticMessages,
				maxDiagnosticMessages,
				maxReadFileLine,
			})

			if (needsRulesFileCheck) {
				await this.say(
					"error",
					"Issue with processing the /newrule command. Double check that, if '.kilocode/rules' already exists, it's a directory and not a file. Otherwise there was an issue referencing this file/directory",
				)
			}
			// kilocode_change end

			const environmentDetails = await getEnvironmentDetails(this, currentIncludeFileDetails)
			// kilocode_change: a replaced task must not overwrite the resumed history.
			if (this.abort || this.abandoned) return true

			// Remove any existing environment_details blocks before adding fresh ones.
			// This prevents duplicate environment details when resuming tasks with XML tool calls,
			// where the old user message content may already contain environment details from the previous session.
			// We check for both opening and closing tags to ensure we're matching complete environment detail blocks,
			// not just mentions of the tag in regular content.
			const contentWithoutEnvDetails = parsedUserContent.filter((block) => {
				if (block.type === "text" && typeof block.text === "string") {
					// Check if this text block is a complete environment_details block
					// by verifying it starts with the opening tag and ends with the closing tag
					const isEnvironmentDetailsBlock =
						block.text.trim().startsWith("<environment_details>") &&
						block.text.trim().endsWith("</environment_details>")
					return !isEnvironmentDetailsBlock
				}
				return true
			})

			// Add environment details as its own text block, separate from tool
			// results.
			// kilocode_change start: support interleaved thinking for environment details
			const finalUserContent = addOrMergeUserContent(contentWithoutEnvDetails, [
				{ type: "text" as const, text: environmentDetails },
			])
			// kilocode_change end

			// Only add user message to conversation history if:
			// 1. This is the first attempt (retryAttempt === 0), AND
			// 2. The original userContent was not empty (empty signals delegation resume where
			//    the user message with tool_result and env details is already in history), OR
			// 3. The message was removed in a previous iteration (userMessageWasRemoved === true)
			// This prevents consecutive user messages while allowing re-add when needed
			const isEmptyUserContent = currentUserContent.length === 0
			const shouldAddUserMessage =
				((currentItem.retryAttempt ?? 0) === 0 && !isEmptyUserContent) || currentItem.userMessageWasRemoved
			if (shouldAddUserMessage) {
				await this.addToApiConversationHistory({ role: "user", content: finalUserContent })
				TelemetryService.instance.captureConversationMessage(this.taskId, "user")
			}

			// Since we sent off a placeholder api_req_started message to update the
			// webview while waiting to actually start the API request (to load
			// potential details for example), we need to update the text of that
			// message.
			const lastApiReqIndex = findLastIndex(this.clineMessages, (m) => m.say === "api_req_started")

			this.clineMessages[lastApiReqIndex].text = JSON.stringify({
				apiProtocol,
			} satisfies ClineApiReqInfo)

			await this.saveClineMessages()
			// kilocode_change start: only the placeholder changed
			await this.updateClineMessage(this.clineMessages[lastApiReqIndex])
			// kilocode_change end

			try {
				let cacheWriteTokens = 0
				let cacheReadTokens = 0
				let inputTokens = 0
				let outputTokens = 0
				let totalCost: number | undefined
				let stoppedByMaxTokens = false // kilocode_change

				// kilocode_change start
				let inferenceProvider: string | undefined
				let usageMissing = false
				const apiRequestStartTime = performance.now()
				// kilocode_change end

				// We can't use `api_req_finished` anymore since it's a unique case
				// where it could come after a streaming message (i.e. in the middle
				// of being updated or executed).
				// Fortunately `api_req_finished` was always parsed out for the GUI
				// anyways, so it remains solely for legacy purposes to keep track
				// of prices in tasks from history (it's worth removing a few months
				// from now).
				const updateApiReqMsg = (cancelReason?: ClineApiReqCancelReason, streamingFailedMessage?: string) => {
					if (lastApiReqIndex < 0 || !this.clineMessages[lastApiReqIndex]) {
						return
					}

					const existingData = JSON.parse(this.clineMessages[lastApiReqIndex].text || "{}")

					// Calculate total tokens and cost using provider-aware function
					const modelId = getModelId(this.apiConfiguration)
					const apiProtocol = getApiProtocol(this.apiConfiguration.apiProvider, modelId)

					const costResult =
						apiProtocol === "anthropic"
							? calculateApiCostAnthropic(
									streamModelInfo,
									inputTokens,
									outputTokens,
									cacheWriteTokens,
									cacheReadTokens,
								)
							: calculateApiCostOpenAI(
									streamModelInfo,
									// kilocode_change start: drop gateway-inflated prompt counts on cache hits
									correctInflatedPromptTokens({
										inputTokens,
										cacheReadTokens,
										cacheWriteTokens,
										previousInputTokens: findPreviousPromptTokens(
											this.clineMessages,
											lastApiReqIndex,
										),
									}),
									// kilocode_change end
									outputTokens,
									cacheWriteTokens,
									cacheReadTokens,
								)

					this.clineMessages[lastApiReqIndex].text = JSON.stringify({
						...existingData,
						tokensIn: costResult.totalInputTokens,
						tokensOut: costResult.totalOutputTokens,
						cacheWrites: cacheWriteTokens,
						cacheReads: cacheReadTokens,
						cost: totalCost ?? costResult.totalCost,
						// kilocode_change start
						usageMissing,
						inferenceProvider,
						// kilocode_change end
						cancelReason,
						streamingFailedMessage,
					} satisfies ClineApiReqInfo)
				}

				const abortStream = async (cancelReason: ClineApiReqCancelReason, streamingFailedMessage?: string) => {
					if (this.diffViewProvider.isEditing) {
						await this.diffViewProvider.revertChanges() // closes diff view
					}

					// if last message is a partial we need to update and save it
					const lastMessage = this.clineMessages.at(-1)

					if (lastMessage && lastMessage.partial) {
						// lastMessage.ts = Date.now() DO NOT update ts since it is used as a key for virtuoso list
						lastMessage.partial = false
						// instead of streaming partialMessage events, we do a save and post like normal to persist to disk
					}

					// Update `api_req_started` to have cancelled and cost, so that
					// we can display the cost of the partial stream and the cancellation reason
					updateApiReqMsg(cancelReason, streamingFailedMessage)
					await this.saveClineMessages()

					// Signals to provider that it can retrieve the saved messages
					// from disk, as abortTask can not be awaited on in nature.
					this.didFinishAbortingStream = true
				}

				// Reset streaming state for each new API request
				this.currentStreamingContentIndex = 0
				this.currentStreamingDidCheckpoint = false
				this.assistantMessageContent = []
				this.didCompleteReadingStream = false
				this.userMessageContent = []
				this.userMessageContentReady = false
				this.didRejectTool = false
				this.didAlreadyUseTool = false
				// Reset tool failure flag for each new assistant turn - this ensures that tool failures
				// only prevent attempt_completion within the same assistant message, not across turns
				// (e.g., if a tool fails, then user sends a message saying "just complete anyway")
				this.didToolFailInCurrentTurn = false
				this.presentAssistantMessageLocked = false
				this.presentAssistantMessageHasPendingUpdates = false
				this.assistantMessageParser?.reset()
				this.streamingToolCallIndices.clear()
				// Clear any leftover streaming tool call state from previous interrupted streams
				NativeToolCallParser.clearAllStreamingToolCalls()
				NativeToolCallParser.clearRawChunkState()

				await this.diffViewProvider.reset()

				// kilocode_change start: unpriced OpenAI-compatible models take prices from OpenRouter
				if (this.apiConfiguration.apiProvider === "openai") {
					await waitForOpenRouterPriceCatalog()
				}
				// kilocode_change end
				// Cache model info once per API request to avoid repeated calls during streaming
				// This is especially important for tools and background usage collection
				this.cachedStreamingModel = this.api.getModel()
				const streamModelInfo = this.cachedStreamingModel.info
				const cachedModelId = this.cachedStreamingModel.id
				// Use the task's locked protocol instead of resolving fresh.
				// This ensures task resumption works correctly even if NTC settings changed.
				// Fallback to resolving if somehow _taskToolProtocol is not set (should not happen).
				const streamProtocol = resolveToolProtocol(
					this.apiConfiguration,
					streamModelInfo,
					this._taskToolProtocol,
				)
				const shouldUseXmlParser = streamProtocol === "xml"

				// Yields only if the first chunk is successful, otherwise will
				// allow the user to retry the request (most likely due to rate
				// limit error, which gets thrown on the first chunk).
				const stream = this.attemptApiRequest(
					currentItem.freshApiRetryBudget ? 0 : (currentItem.retryAttempt ?? 0), // kilocode_change
					{ skipProviderRateLimit: true },
				)
				let assistantMessage = ""
				let reasoningMessage = ""
				let pendingGroundingSources: GroundingSource[] = []
				let unprocessedAssistantText = "" // kilocode_change: preserve the chunk awaiting lookahead if that read fails
				this.isStreaming = true

				// kilocode_change start
				const antThinkingContent = new Array<
					Anthropic.Messages.RedactedThinkingBlock | Anthropic.Messages.ThinkingBlock
				>()
				// kilocode_change end

				let streamAbortSignal: AbortSignal | undefined
				let streamAbortListener: (() => void) | undefined
				let streamAbortPromise: Promise<never> | undefined
				let receivedFirstChunk = false // kilocode_change

				try {
					const iterator = stream[Symbol.asyncIterator]()

					const ensureAbortPromise = (): void => {
						if (streamAbortPromise || !this.currentRequestAbortController) {
							return
						}

						streamAbortSignal = this.currentRequestAbortController.signal
						streamAbortPromise = new Promise<never>((_, reject) => {
							if (streamAbortSignal!.aborted) {
								reject(new Error("Request cancelled by user"))
							} else {
								// kilocode_change: internal cleanup must not turn a real
								// transport error or successful EOF into user cancellation.
								streamAbortListener = () => {
									if (streamAbortSignal!.reason !== REQUEST_CLEANUP_ABORT_REASON) {
										reject(new Error("Request cancelled by user"))
									}
								}
								streamAbortSignal!.addEventListener("abort", streamAbortListener)
							}
						})
					}

					// Helper to race iterator.next() with abort signal
					const nextChunkWithAbort = async () => {
						const nextPromise = iterator.next()
						// kilocode_change start: attemptApiRequest owns cancellation
						// before its first yield. Only then can we bind to this
						// attempt's controller, not a previous background usage drain.
						if (!receivedFirstChunk) {
							const result = await nextPromise
							receivedFirstChunk = true
							ensureAbortPromise()
							return result
						}
						// kilocode_change end

						// If we have an abort controller, race it with the next chunk.
						// Reuse a single abort promise/listener across all chunks to avoid accumulating listeners.
						ensureAbortPromise()
						if (streamAbortPromise) {
							return await Promise.race([nextPromise, streamAbortPromise])
						}

						// No abort controller, just return the next chunk normally
						return await nextPromise
					}

					let item = await nextChunkWithAbort()
					while (!item.done) {
						const chunk = item.value
						unprocessedAssistantText = chunk?.type === "text" ? chunk.text : "" // kilocode_change
						item = await nextChunkWithAbort()
						unprocessedAssistantText = "" // kilocode_change
						if (!chunk) {
							// Sometimes chunk is undefined, no idea that can cause
							// it, but this workaround seems to fix it.
							continue
						}

						switch (chunk.type) {
							case "reasoning": {
								reasoningMessage += chunk.text
								// Only apply formatting if the message contains sentence-ending punctuation followed by **
								let formattedReasoning = reasoningMessage
								if (reasoningMessage.includes("**")) {
									// Add line breaks before **Title** patterns that appear after sentence endings
									// This targets section headers like "...end of sentence.**Title Here**"
									// Handles periods, exclamation marks, and question marks
									formattedReasoning = reasoningMessage.replace(
										/([.!?])\*\*([^*\n]+)\*\*/g,
										"$1\n\n**$2**",
									)
								}
								await this.say("reasoning", formattedReasoning, undefined, true)
								break
							}
							// kilocode_change start
							case "stop":
								if (chunk.reason === "length") stoppedByMaxTokens = true
								break
							// kilocode_change end
							case "usage":
								inputTokens += chunk.inputTokens
								outputTokens += chunk.outputTokens
								cacheWriteTokens += chunk.cacheWriteTokens ?? 0
								cacheReadTokens += chunk.cacheReadTokens ?? 0
								totalCost = chunk.totalCost
								inferenceProvider = chunk.inferenceProvider // kilocode_change
								break
							case "grounding":
								// Handle grounding sources separately from regular content
								// to prevent state persistence issues - store them separately
								if (chunk.sources && chunk.sources.length > 0) {
									pendingGroundingSources.push(...chunk.sources)
								}
								break
							// kilocode_change start
							case "ant_thinking":
								antThinkingContent.push({
									type: "thinking",
									thinking: chunk.thinking,
									signature: chunk.signature,
								})
								break
							case "ant_redacted_thinking":
								antThinkingContent.push({
									type: "redacted_thinking",
									data: chunk.data,
								})
								break
							// kilocode_change end
							case "tool_call_partial": {
								// Process raw tool call chunk through NativeToolCallParser
								// which handles tracking, buffering, and emits events
								const events = NativeToolCallParser.processRawChunk({
									index: chunk.index,
									id: chunk.id,
									name: chunk.name,
									arguments: chunk.arguments,
									extra_content: chunk.extra_content,
								})

								for (const event of events) {
									if (event.type === "tool_call_start") {
										// Guard against duplicate tool_call_start events for the same tool ID.
										// This can occur due to stream retry, reconnection, or API quirks.
										// Without this check, duplicate tool_use blocks with the same ID would
										// be added to assistantMessageContent, causing API 400 errors:
										// "tool_use ids must be unique"
										if (this.streamingToolCallIndices.has(event.id)) {
											console.warn(
												`[Task#${this.taskId}] Ignoring duplicate tool_call_start for ID: ${event.id} (tool: ${event.name})`,
											)
											continue
										}

										// Initialize streaming in NativeToolCallParser
										NativeToolCallParser.startStreamingToolCall(
											event.id,
											event.name as ToolName,
											event.extra_content,
										)

										// Before adding a new tool, finalize any preceding text block
										// This prevents the text block from blocking tool presentation
										const lastBlock =
											this.assistantMessageContent[this.assistantMessageContent.length - 1]
										if (lastBlock?.type === "text" && lastBlock.partial) {
											lastBlock.partial = false
										}

										// Track the index where this tool will be stored
										const toolUseIndex = this.assistantMessageContent.length
										this.streamingToolCallIndices.set(event.id, toolUseIndex)

										// Create initial partial tool use
										const partialToolUse: ToolUse = {
											type: "tool_use",
											name: event.name as ToolName,
											params: {},
											partial: true,
										}

										// Store the ID for native protocol
										;(partialToolUse as any).id = event.id

										// Preserve extra_content for Gemini 3 thought_signature support
										if (event.extra_content) {
											partialToolUse.extra_content = event.extra_content
										}

										// Add to content and present
										this.assistantMessageContent.push(partialToolUse)
										this.userMessageContentReady = false
										presentAssistantMessage(this)
									} else if (event.type === "tool_call_delta") {
										// Process chunk using streaming JSON parser
										const partialToolUse = NativeToolCallParser.processStreamingChunk(
											event.id,
											event.delta,
										)

										if (partialToolUse) {
											// Get the index for this tool call
											const toolUseIndex = this.streamingToolCallIndices.get(event.id)
											if (toolUseIndex !== undefined) {
												// Store the ID for native protocol
												;(partialToolUse as any).id = event.id

												// Preserve extra_content from the original tool use (Gemini 3 thought_signature)
												const existingToolUse = this.assistantMessageContent[
													toolUseIndex
												] as any
												if (existingToolUse?.extra_content && !partialToolUse.extra_content) {
													partialToolUse.extra_content = existingToolUse.extra_content
												}

												// Update the existing tool use with new partial data
												this.assistantMessageContent[toolUseIndex] = partialToolUse

												// Present updated tool use
												presentAssistantMessage(this)
											}
										}
									} else if (event.type === "tool_call_end") {
										// Finalize the streaming tool call
										const finalToolUse = NativeToolCallParser.finalizeStreamingToolCall(event.id)

										// Get the index for this tool call
										const toolUseIndex = this.streamingToolCallIndices.get(event.id)

										if (finalToolUse) {
											// Store the tool call ID
											;(finalToolUse as any).id = event.id

											// Preserve extra_content from the original tool use (Gemini 3 thought_signature)
											if (toolUseIndex !== undefined) {
												const existingToolUse = this.assistantMessageContent[
													toolUseIndex
												] as any
												if (existingToolUse?.extra_content && !finalToolUse.extra_content) {
													finalToolUse.extra_content = existingToolUse.extra_content
												}
											}

											// Get the index and replace partial with final
											if (toolUseIndex !== undefined) {
												this.assistantMessageContent[toolUseIndex] = finalToolUse
											}

											// Clean up tracking
											this.streamingToolCallIndices.delete(event.id)

											// Mark that we have new content to process
											this.userMessageContentReady = false

											// Present the finalized tool call
											presentAssistantMessage(this)
										} else if (toolUseIndex !== undefined) {
											// finalizeStreamingToolCall returned null (malformed JSON or missing args)
											// We still need to mark the tool as non-partial so it gets executed
											// The tool's validation will catch any missing required parameters
											const existingToolUse = this.assistantMessageContent[toolUseIndex]
											if (existingToolUse && existingToolUse.type === "tool_use") {
												existingToolUse.partial = false
												// Ensure it has the ID for native protocol
												;(existingToolUse as any).id = event.id
											}

											// Clean up tracking
											this.streamingToolCallIndices.delete(event.id)

											// Mark that we have new content to process
											this.userMessageContentReady = false

											// Present the tool call - validation will handle missing params
											presentAssistantMessage(this)
										}
									}
								}
								break
							}

							case "tool_call": {
								// Legacy: Handle complete tool calls (for backward compatibility)
								// Convert native tool call to ToolUse format
								const toolUse = NativeToolCallParser.parseToolCall({
									id: chunk.id,
									name: chunk.name as ToolName,
									arguments: chunk.arguments,
								})

								if (!toolUse) {
									console.error(`Failed to parse tool call for task ${this.taskId}:`, chunk)
									break
								}

								// Store the tool call ID on the ToolUse object for later reference
								// This is needed to create tool_result blocks that reference the correct tool_use_id
								toolUse.id = chunk.id

								// Add the tool use to assistant message content
								this.assistantMessageContent.push(toolUse)

								// Mark that we have new content to process
								this.userMessageContentReady = false

								// Present the tool call to user - presentAssistantMessage will execute
								// tools sequentially and accumulate all results in userMessageContent
								presentAssistantMessage(this)
								break
							}
							case "text": {
								assistantMessage += chunk.text

								// Use the protocol determined at the start of streaming
								// Don't rely solely on parser existence - parser might exist from previous state
								if (shouldUseXmlParser && this.assistantMessageParser) {
									// XML protocol: Parse raw assistant message chunk into content blocks
									const prevLength = this.assistantMessageContent.length
									this.assistantMessageContent = this.assistantMessageParser.processChunk(chunk.text)

									if (this.assistantMessageContent.length > prevLength) {
										// New content we need to present, reset to
										// false in case previous content set this to true.
										this.userMessageContentReady = false
									}

									// Present content to user.
									presentAssistantMessage(this)
								} else {
									// Native protocol: Text chunks are plain text, not XML tool calls
									// Create or update a text content block directly
									const lastBlock =
										this.assistantMessageContent[this.assistantMessageContent.length - 1]

									if (lastBlock?.type === "text" && lastBlock.partial) {
										// Update existing partial text block
										lastBlock.content = assistantMessage
									} else {
										// Create new text block
										this.assistantMessageContent.push({
											type: "text",
											content: assistantMessage,
											partial: true,
										})
										this.userMessageContentReady = false
									}

									// Present content to user
									presentAssistantMessage(this)
								}
								break
							}
						}

						if (this.abort) {
							console.log(`aborting stream, this.abandoned = ${this.abandoned}`)

							if (!this.abandoned) {
								// Only need to gracefully abort if this instance
								// isn't abandoned (sometimes OpenRouter stream
								// hangs, in which case this would affect future
								// instances of Cline).
								await abortStream("user_cancelled")
							}

							break // Aborts the stream.
						}

						if (this.didRejectTool) {
							// `userContent` has a tool rejection, so interrupt the
							// assistant's response to present the user's feedback.
							assistantMessage += "\n\n[Response interrupted by user feedback]"
							// Instead of setting this preemptively, we allow the
							// present iterator to finish and set
							// userMessageContentReady when its ready.
							// this.userMessageContentReady = true
							break
						}

						if (this.didAlreadyUseTool) {
							assistantMessage +=
								"\n\n[Response interrupted by a tool use result. Only one tool may be used at a time and should be placed at the end of the message.]"
							break
						}
					}

					// Finalize any remaining streaming tool calls that weren't explicitly ended
					// This is critical for MCP tools which need tool_call_end events to be properly
					// converted from ToolUse to McpToolUse via finalizeStreamingToolCall()
					const finalizeEvents = NativeToolCallParser.finalizeRawChunks()
					for (const event of finalizeEvents) {
						if (event.type === "tool_call_end") {
							// Finalize the streaming tool call
							const finalToolUse = NativeToolCallParser.finalizeStreamingToolCall(event.id)

							// Get the index for this tool call
							const toolUseIndex = this.streamingToolCallIndices.get(event.id)

							if (finalToolUse) {
								// Store the tool call ID
								;(finalToolUse as any).id = event.id

								// Get the index and replace partial with final
								if (toolUseIndex !== undefined) {
									this.assistantMessageContent[toolUseIndex] = finalToolUse
								}

								// Clean up tracking
								this.streamingToolCallIndices.delete(event.id)

								// Mark that we have new content to process
								this.userMessageContentReady = false

								// Present the finalized tool call
								presentAssistantMessage(this)
							} else if (toolUseIndex !== undefined) {
								// finalizeStreamingToolCall returned null (malformed JSON or missing args)
								// We still need to mark the tool as non-partial so it gets executed
								// The tool's validation will catch any missing required parameters
								const existingToolUse = this.assistantMessageContent[toolUseIndex]
								if (existingToolUse && existingToolUse.type === "tool_use") {
									existingToolUse.partial = false
									// Ensure it has the ID for native protocol
									;(existingToolUse as any).id = event.id
								}

								// Clean up tracking
								this.streamingToolCallIndices.delete(event.id)

								// Mark that we have new content to process
								this.userMessageContentReady = false

								// Present the tool call - validation will handle missing params
								presentAssistantMessage(this)
							}
						}
					}

					// Create a copy of current token values to avoid race conditions
					const currentTokens = {
						input: inputTokens,
						output: outputTokens,
						cacheWrite: cacheWriteTokens,
						cacheRead: cacheReadTokens,
						total: totalCost,
					}

					const drainStreamInBackgroundToFindAllUsage = async (apiReqIndex: number) => {
						const timeoutMs = DEFAULT_USAGE_COLLECTION_TIMEOUT_MS
						const startTime = performance.now()
						const modelId = getModelId(this.apiConfiguration)

						// Local variables to accumulate usage data without affecting the main flow
						let bgInputTokens = currentTokens.input
						let bgOutputTokens = currentTokens.output
						let bgCacheWriteTokens = currentTokens.cacheWrite
						let bgCacheReadTokens = currentTokens.cacheRead
						let bgTotalCost = currentTokens.total

						// kilocode_change start
						const refreshApiReqMsg = async (messageIndex: number) => {
							// Update the API request message with the latest usage data
							updateApiReqMsg()
							await this.saveClineMessages()

							// Update the specific message in the webview
							const apiReqMessage = this.clineMessages[messageIndex]
							if (apiReqMessage) {
								await this.updateClineMessage(apiReqMessage)
							}
						}
						// kilocode_change end

						// Helper function to capture telemetry and update messages
						const captureUsageData = async (
							tokens: {
								input: number
								output: number
								cacheWrite: number
								cacheRead: number
								total?: number
							},
							messageIndex: number = apiReqIndex,
						) => {
							if (
								tokens.input > 0 ||
								tokens.output > 0 ||
								tokens.cacheWrite > 0 ||
								tokens.cacheRead > 0
							) {
								// Update the shared variables atomically
								inputTokens = tokens.input
								outputTokens = tokens.output
								cacheWriteTokens = tokens.cacheWrite
								cacheReadTokens = tokens.cacheRead
								totalCost = tokens.total

								// Update the API request message with the latest usage data
								updateApiReqMsg()
								await this.saveClineMessages()

								// Update the specific message in the webview
								const apiReqMessage = this.clineMessages[messageIndex]
								if (apiReqMessage) {
									await this.updateClineMessage(apiReqMessage)
								}

								// Capture telemetry with provider-aware cost calculation
								const modelId = getModelId(this.apiConfiguration)
								const apiProtocol = getApiProtocol(this.apiConfiguration.apiProvider, modelId)

								// Use the appropriate cost function based on the API protocol
								const costResult =
									apiProtocol === "anthropic"
										? calculateApiCostAnthropic(
												streamModelInfo,
												tokens.input,
												tokens.output,
												tokens.cacheWrite,
												tokens.cacheRead,
											)
										: calculateApiCostOpenAI(
												streamModelInfo,
												tokens.input,
												tokens.output,
												tokens.cacheWrite,
												tokens.cacheRead,
											)

								TelemetryService.instance.captureLlmCompletion(this.taskId, {
									inputTokens: costResult.totalInputTokens,
									outputTokens: costResult.totalOutputTokens,
									cacheWriteTokens: tokens.cacheWrite,
									cacheReadTokens: tokens.cacheRead,
									cost: tokens.total ?? costResult.totalCost,
									// kilocode_change start
									completionTime: performance.now() - apiRequestStartTime,
									inferenceProvider,
									// kilocode_change end
								})
							}
						}

						try {
							// Continue processing the original stream from where the main loop left off
							let usageFound = false
							let chunkCount = 0

							// Use the same iterator that the main loop was using
							while (!item.done) {
								// Check for timeout
								if (performance.now() - startTime > timeoutMs) {
									console.warn(
										`[Background Usage Collection] Timed out after ${timeoutMs}ms for model: ${modelId}, processed ${chunkCount} chunks`,
									)
									// kilocode_change: an incomplete tail cannot authorize compaction.
									if (this.ordinaryContextPreparation) {
										throw new Error(
											"Context preparation stream did not finish before the usage timeout",
										)
									}
									// Clean up the iterator before breaking
									if (iterator.return) {
										await iterator.return(undefined)
									}
									break
								}

								const chunk = item.value
								// kilocode_change start: retain unexecuted native calls if the tail is interrupted.
								if (
									this.ordinaryContextPreparation &&
									(chunk?.type === "tool_call_partial" || chunk?.type === "tool_call") &&
									chunk.id &&
									chunk.name &&
									!this.assistantMessageContent.some(
										(block) => block.type === "tool_use" && block.id === chunk.id,
									)
								) {
									this.assistantMessageContent.push({
										type: "tool_use",
										id: chunk.id,
										name: chunk.name as ToolName,
										params: {},
										partial: true,
									})
								}
								item = this.ordinaryContextPreparation
									? await nextChunkWithAbort()
									: await iterator.next()
								// kilocode_change end
								chunkCount++

								if (chunk && chunk.type === "usage") {
									usageFound = true
									bgInputTokens += chunk.inputTokens
									bgOutputTokens += chunk.outputTokens
									bgCacheWriteTokens += chunk.cacheWriteTokens ?? 0
									bgCacheReadTokens += chunk.cacheReadTokens ?? 0
									bgTotalCost = chunk.totalCost
									inferenceProvider = chunk.inferenceProvider // kilocode_change
								}
							}

							if (
								usageFound ||
								bgInputTokens > 0 ||
								bgOutputTokens > 0 ||
								bgCacheWriteTokens > 0 ||
								bgCacheReadTokens > 0
							) {
								// We have usage data either from a usage chunk or accumulated tokens
								await captureUsageData(
									{
										input: bgInputTokens,
										output: bgOutputTokens,
										cacheWrite: bgCacheWriteTokens,
										cacheRead: bgCacheReadTokens,
										total: bgTotalCost,
									},
									lastApiReqIndex,
								)
							} else {
								console.warn(
									`[Background Usage Collection] Suspicious: request ${apiReqIndex} is complete, but no usage info was found. Model: ${modelId}`,
								)
								// kilocode_change start
								usageMissing = true
								await refreshApiReqMsg(apiReqIndex)
								// kilocode_change end
							}
						} catch (error) {
							console.error("Error draining stream for usage data:", error)
							// Still try to capture whatever usage data we have collected so far
							if (
								bgInputTokens > 0 ||
								bgOutputTokens > 0 ||
								bgCacheWriteTokens > 0 ||
								bgCacheReadTokens > 0
							) {
								await captureUsageData(
									{
										input: bgInputTokens,
										output: bgOutputTokens,
										cacheWrite: bgCacheWriteTokens,
										cacheRead: bgCacheReadTokens,
										total: bgTotalCost,
									},
									lastApiReqIndex,
								)
								// kilocode_change start
							} else {
								usageMissing = true
								await refreshApiReqMsg(apiReqIndex)
								// kilocode_change end
							}
							// kilocode_change: an interrupted preparation is not a completed turn.
							if (this.ordinaryContextPreparation) throw error
						}
					}

					// kilocode_change start: settle preparation only after the entire request succeeds.
					if (this.ordinaryContextPreparation) {
						await drainStreamInBackgroundToFindAllUsage(lastApiReqIndex)
					} else {
						drainStreamInBackgroundToFindAllUsage(lastApiReqIndex).catch((error) => {
							console.error("Background usage collection failed:", error)
						})
					}
					// kilocode_change end
				} catch (error) {
					// kilocode_change start: Retry after a failed request is a new ordinary attempt.
					// The failed attempt keeps its row; the user message is already in history.
					if (error instanceof ManualApiRetryRequested && !this.abort && !this.abandoned) {
						stack.push({
							userContent: currentUserContent,
							includeFileDetails: false,
							retryAttempt: (currentItem.retryAttempt ?? 0) + 1,
							freshApiRetryBudget: true,
						})
						continue
					}
					// kilocode_change end
					// Abandoned happens when extension is no longer waiting for the
					// Cline instance to finish aborting (error is thrown here when
					// any function in the for loop throws due to this.abort).
					if (!this.abandoned) {
						// kilocode_change start: freeze queued tool presentation
						// before even the first asynchronous cleanup/storage operation.
						const stopInterruptedOpenAiRequest =
							!this.abort &&
							(!!this.ordinaryContextPreparation || this.isOpenAiRequestTransportError(error))
						if (stopInterruptedOpenAiRequest) {
							this.abort = true
							this.cancelCurrentRequest()
						}
						// kilocode_change end
						// Determine cancellation reason
						const cancelReason: ClineApiReqCancelReason =
							this.abort && !stopInterruptedOpenAiRequest ? "user_cancelled" : "streaming_failed" // kilocode_change

						const rawErrorMessage = error.message ?? JSON.stringify(serializeError(error), null, 2)
						const streamingFailedMessage =
							this.abort && !stopInterruptedOpenAiRequest // kilocode_change
								? undefined
								: `${t("common:interruption.streamTerminatedByProvider")}: ${rawErrorMessage}`

						// Clean up partial state
						await abortStream(cancelReason, streamingFailedMessage)
						// kilocode_change start
						if (stopInterruptedOpenAiRequest) {
							// Once any chunk was yielded, the request may already have
							// executed tools. Persist it and use manual Resume, never
							// replay the original user input through the retry stack.
							await this.stopAfterOpenAiStreamInterruption(
								assistantMessage + unprocessedAssistantText,
								reasoningMessage || undefined,
							)
							return true
						}
						if (isNonRetryableApiError(error)) {
							console.error(
								`[Task#${this.taskId}.${this.instanceId}] Provider marked the completed request as non-retryable.`,
							)
							throw error
						}

						// Bound retries for repeated Chutes "terminated" stream failures
						// to prevent indefinite thinking/retry loops.
						const retryAttempt = currentItem.retryAttempt ?? 0
						if (this.hasExceededChutesTerminatedRetryLimit(error, retryAttempt)) {
							console.error(
								`[Task#${this.taskId}.${this.instanceId}] Chutes stream terminated repeatedly. Stopping retries after attempt ${retryAttempt}.`,
							)
							throw error
						}
						// kilocode_change end

						if (this.abort) {
							// User cancelled - abort the entire task
							this.abortReason = cancelReason
							await this.abortTask()
							// kilocode_change start: a response cut by the output limit is not replayed as is
						} else if (this.isOutputLimitTruncation(stoppedByMaxTokens, outputTokens, error)) {
							const nextItem = await this.handleOutputLimitTruncation()
							if (nextItem) {
								stack.push(nextItem)
								continue
							}
							return false
							// kilocode_change end
						} else {
							// Stream failed - log the error and retry with the same content
							// The existing rate limiting will prevent rapid retries
							console.error(
								`[Task#${this.taskId}.${this.instanceId}] Stream failed, will retry: ${streamingFailedMessage}`,
							)

							// Apply exponential backoff similar to first-chunk errors when auto-resubmit is enabled
							const stateForBackoff = await this.providerRef.deref()?.getState()
							if (stateForBackoff?.autoApprovalEnabled) {
								await this.backoffAndAnnounce(currentItem.retryAttempt ?? 0, error)

								// Check if task was aborted during the backoff
								if (this.abort) {
									console.log(
										`[Task#${this.taskId}.${this.instanceId}] Task aborted during mid-stream retry backoff`,
									)
									// Abort the entire task
									this.abortReason = "user_cancelled"
									await this.abortTask()
									break
								}
							}

							// Push the same content back onto the stack to retry, incrementing the retry attempt counter
							stack.push({
								userContent: currentUserContent,
								includeFileDetails: false,
								retryAttempt: (currentItem.retryAttempt ?? 0) + 1,
							})

							// Continue to retry the request
							continue
						}
					}
				} finally {
					this.isStreaming = false
					if (streamAbortSignal && streamAbortListener) {
						streamAbortSignal.removeEventListener("abort", streamAbortListener)
					}
					// kilocode_change: each attempt owns its controller and cleanup;
					// never clear a newer request or a background usage drain here.
				}

				// Need to call here in case the stream was aborted.
				if (this.abort || this.abandoned) {
					throw new Error(
						`[KiloCode#recursivelyMakeClineRequests] task ${this.taskId}.${this.instanceId} aborted`,
					)
				}

				this.didCompleteReadingStream = true

				// Set any blocks to be complete to allow `presentAssistantMessage`
				// to finish and set `userMessageContentReady` to true.
				// (Could be a text block that had no subsequent tool uses, or a
				// text block at the very end, or an invalid tool use, etc. Whatever
				// the case, `presentAssistantMessage` relies on these blocks either
				// to be completed or the user to reject a block in order to proceed
				// and eventually set userMessageContentReady to true.)
				const partialBlocks = this.assistantMessageContent.filter((block) => block.partial)
				partialBlocks.forEach((block) => (block.partial = false))

				// Can't just do this b/c a tool could be in the middle of executing.
				// this.assistantMessageContent.forEach((e) => (e.partial = false))

				// Now that the stream is complete, finalize any remaining partial content blocks (XML protocol only)
				// Use the protocol determined at the start of streaming
				if (shouldUseXmlParser && this.assistantMessageParser) {
					this.assistantMessageParser.finalizeContentBlocks()
					const parsedBlocks = this.assistantMessageParser.getContentBlocks()
					// For XML protocol: Use only parsed blocks (includes both text and tool_use parsed from XML)
					this.assistantMessageContent = parsedBlocks
				}

				// Present any partial blocks that were just completed
				// For XML protocol: includes both text and tool_use blocks parsed from the text stream
				// For native protocol: tool_use blocks were already presented during streaming via
				// tool_call_partial events, but we still need to present them if they exist (e.g., malformed)
				if (partialBlocks.length > 0) {
					// If there is content to update then it will complete and
					// update `this.userMessageContentReady` to true, which we
					// `pWaitFor` before making the next request.
					presentAssistantMessage(this)
				}

				// Note: updateApiReqMsg() is now called from within drainStreamInBackgroundToFindAllUsage
				// to ensure usage data is captured even when the stream is interrupted. The background task
				// uses local variables to accumulate usage data before atomically updating the shared state.

				// Complete the reasoning message if it exists
				// We can't use say() here because the reasoning message may not be the last message
				// (other messages like text blocks or tool uses may have been added after it during streaming)
				if (reasoningMessage) {
					const lastReasoningIndex = findLastIndex(
						this.clineMessages,
						(m) => m.type === "say" && m.say === "reasoning",
					)

					if (lastReasoningIndex !== -1 && this.clineMessages[lastReasoningIndex].partial) {
						this.clineMessages[lastReasoningIndex].partial = false
						await this.updateClineMessage(this.clineMessages[lastReasoningIndex])
					}
				}

				await this.saveClineMessages()
				// kilocode_change start: update the changed request row and lightweight task totals only
				const completedApiRequestMessage = this.clineMessages[lastApiReqIndex]
				if (completedApiRequestMessage) {
					await this.updateClineMessage(completedApiRequestMessage)
				}
				await this.postCurrentTaskStateToWebview()
				// kilocode_change end

				// Reset parser after each complete conversation round (XML protocol only)
				this.assistantMessageParser?.reset()

				// Now add to apiConversationHistory.
				// Need to save assistant responses to file before proceeding to
				// tool use since user can exit at any moment and we wouldn't be
				// able to save the assistant's response.

				// Check if we have any content to process (text or tool uses)
				const hasTextContent = assistantMessage.length > 0

				const hasToolUses = this.assistantMessageContent.some(
					(block) => block.type === "tool_use" || block.type === "mcp_tool_use",
				)

				if (hasTextContent || hasToolUses) {
					// Reset counter when we get a successful response with content
					this.consecutiveNoAssistantMessagesCount = 0
					this.consecutiveOutputLimitTruncations = 0 // kilocode_change
					// Display grounding sources to the user if they exist
					if (pendingGroundingSources.length > 0) {
						const citationLinks = pendingGroundingSources.map((source, i) => `[${i + 1}](${source.url})`)
						const sourcesText = `${t("common:gemini.sources")} ${citationLinks.join(", ")}`

						await this.say("text", sourcesText, undefined, false, undefined, undefined, {
							isNonInteractive: true,
						})
					}

					// Build the assistant message content array
					// kilocode_change start: preserve Anthropic reasoning
					const assistantContent: Array<Anthropic.ContentBlockParam> = []
					assistantContent.push(...antThinkingContent)
					// kilocode_change end

					// Add text content if present
					if (assistantMessage) {
						assistantContent.push({
							type: "text" as const,
							text: assistantMessage,
						})
					}

					// Add tool_use blocks with their IDs for native protocol
					// This handles both regular ToolUse and McpToolUse types
					// IMPORTANT: Track seen IDs to prevent duplicates in the API request.
					// Duplicate tool_use IDs cause Anthropic API 400 errors:
					// "tool_use ids must be unique"
					const seenToolUseIds = new Set<string>()
					const toolUseBlocks = this.assistantMessageContent.filter(
						(block) => block.type === "tool_use" || block.type === "mcp_tool_use",
					)
					for (const block of toolUseBlocks) {
						if (block.type === "mcp_tool_use") {
							// McpToolUse already has the original tool name (e.g., "mcp_serverName_toolName")
							// The arguments are the raw tool arguments (matching the simplified schema)
							const mcpBlock = block as import("../../shared/tools").McpToolUse
							if (mcpBlock.id) {
								const sanitizedId = sanitizeToolUseId(mcpBlock.id)
								// Pre-flight deduplication: Skip if we've already added this ID
								if (seenToolUseIds.has(sanitizedId)) {
									console.warn(
										`[Task#${this.taskId}] Pre-flight deduplication: Skipping duplicate MCP tool_use ID: ${sanitizedId} (tool: ${mcpBlock.name})`,
									)
									continue
								}
								seenToolUseIds.add(sanitizedId)
								const toolUseBlock: any = {
									type: "tool_use" as const,
									id: sanitizedId,
									name: mcpBlock.name, // Original dynamic name
									input: mcpBlock.arguments, // Direct tool arguments
								}
								// Preserve extra_content for Gemini 3 thought_signature support
								if (mcpBlock.extra_content) {
									toolUseBlock.extra_content = mcpBlock.extra_content
								}
								assistantContent.push(toolUseBlock)
							}
						} else {
							// Regular ToolUse
							const toolUse = block as import("../../shared/tools").ToolUse
							const toolCallId = toolUse.id
							if (toolCallId) {
								const sanitizedId = sanitizeToolUseId(toolCallId)
								// Pre-flight deduplication: Skip if we've already added this ID
								if (seenToolUseIds.has(sanitizedId)) {
									console.warn(
										`[Task#${this.taskId}] Pre-flight deduplication: Skipping duplicate tool_use ID: ${sanitizedId} (tool: ${toolUse.name})`,
									)
									continue
								}
								seenToolUseIds.add(sanitizedId)
								// nativeArgs is already in the correct API format for all tools
								const input = toolUse.nativeArgs || toolUse.params

								// Use originalName (alias) if present for API history consistency.
								// When tool aliases are used (e.g., "edit_file" -> "search_and_replace"),
								// we want the alias name in the conversation history to match what the model
								// was told the tool was named, preventing confusion in multi-turn conversations.
								const toolNameForHistory = toolUse.originalName ?? toolUse.name

								const toolUseBlock: any = {
									type: "tool_use" as const,
									id: sanitizedId,
									name: toolNameForHistory,
									input,
								}
								// Preserve extra_content for Gemini 3 thought_signature support
								if (toolUse.extra_content) {
									toolUseBlock.extra_content = toolUse.extra_content
								}
								assistantContent.push(toolUseBlock)
							}
						}
					}

					// Deduplicate tool_use blocks to prevent "unexpected tool_use_id" API errors
					// This handles edge cases like long waits during orchestrator sessions
					// Skip deduplication if 0-1 tool_use blocks (no duplicates possible)
					const assistantApiMessage: Anthropic.MessageParam = {
						role: "assistant",
						content: assistantContent,
					}

					const deduplicatedAssistantMessage =
						toolUseBlocks.length > 1
							? deduplicateToolUseBlocks(assistantApiMessage) // Deduplicate if multiple tools
							: assistantApiMessage

					await this.addToApiConversationHistory(
						deduplicatedAssistantMessage,
						reasoningMessage || undefined, // Include reasoning if present
					)

					TelemetryService.instance.captureConversationMessage(this.taskId, "assistant")

					// NOTE: This comment is here for future reference - this was a
					// workaround for `userMessageContent` not getting set to true.
					// It was due to it not recursively calling for partial blocks
					// when `didRejectTool`, so it would get stuck waiting for a
					// partial block to complete before it could continue.
					// In case the content blocks finished it may be the api stream
					// finished after the last parsed content block was executed, so
					// we are able to detect out of bounds and set
					// `userMessageContentReady` to true (note you should not call
					// `presentAssistantMessage` since if the last block i
					//  completed it will be presented again).
					// const completeBlocks = this.assistantMessageContent.filter((block) => !block.partial) // If there are any partial blocks after the stream ended we can consider them invalid.
					// if (this.currentStreamingContentIndex >= completeBlocks.length) {
					// 	this.userMessageContentReady = true
					// }

					await pWaitFor(() => this.userMessageContentReady)

					// kilocode_change: transport retries cannot settle an incomplete assistant turn.
					if (this.isOrdinaryContextPreparationEditing && this.ordinaryContextPreparation) {
						this.ordinaryContextPreparation.completedTurn = true
						if (this.didRejectTool || this.didToolFailInCurrentTurn) {
							this.ordinaryContextPreparation.fail("A preparation tool was rejected or failed")
						}
					}

					// If the model did not tool use, then we need to tell it to
					// either use a tool or attempt_completion.
					const didToolUse = this.assistantMessageContent.some(
						(block) => block.type === "tool_use" || block.type === "mcp_tool_use",
					)

					if (!didToolUse && this.isOrdinaryContextPreparationEditing) {
						this.ordinaryContextPreparation?.fail("The model returned without using file tools")
					}
					if (!didToolUse) {
						// Check for hallucinated tool use pattern
						const hallucinatedTool = this.assistantMessageContent.find(
							(block) => block.type === "text" && block.content.trim().match(/^\[Tool Use: .+\]/i),
						)

						// Increment consecutive no-tool-use counter
						this.consecutiveNoToolUseCount++

						// Only show error and count toward mistake limit after 2 consecutive failures
						if (this.consecutiveNoToolUseCount >= 2) {
							await this.say("error", "MODEL_NO_TOOLS_USED")
							// Only count toward mistake limit after second consecutive failure
							this.consecutiveMistakeCount++
						}

						let responseText = formatResponse.noToolsUsed(this._taskToolProtocol ?? "xml")

						if (hallucinatedTool) {
							responseText +=
								"\n\n[ERROR] You are outputting tool calls as text (e.g. '[Tool Use: ...]'). This is invalid. You MUST use the native tool calling capability provided by the API. Do not write the tool use in the text response."
						}

						// Use the task's locked protocol for consistent behavior
						this.userMessageContent.push({
							type: "text",
							text: responseText,
						})
					} else {
						// Reset counter when tools are used successfully
						this.consecutiveNoToolUseCount = 0
					}

					// Push to stack if there's content OR if we're paused waiting for a subtask.
					// When paused, we push an empty item so the loop continues to the pause check.
					if (this.userMessageContent.length > 0 || this.isPaused) {
						stack.push({
							userContent: [...this.userMessageContent], // Create a copy to avoid mutation issues
							includeFileDetails: false, // Subsequent iterations don't need file details
						})

						// Add periodic yielding to prevent blocking
						await new Promise((resolve) => setImmediate(resolve))
					}

					continue
				} else {
					// If there's no assistant_responses, that means we got no text
					// or tool_use content blocks from API which we should assume is
					// an error.

					// kilocode_change start
					if (this.ordinaryContextPreparation) {
						this.ordinaryContextPreparation.fail("The provider returned an empty response")
						await this.ordinaryPreparationBoundary()
						stack.push({ userContent: [], includeFileDetails: false })
						continue
					}
					TelemetryService.instance.captureEvent(TelemetryEventName.NO_ASSISTANT_MESSAGES)
					// A response that spent the whole output budget (e.g. one huge tool call)
					// fails the same way when replayed; tell the model to work in smaller steps.
					if (this.isOutputLimitTruncation(stoppedByMaxTokens, outputTokens)) {
						const nextItem = await this.handleOutputLimitTruncation()
						if (nextItem) {
							stack.push(nextItem)
							continue
						}
						return false
					}
					// kilocode_change end
					// Increment consecutive no-assistant-messages counter
					this.consecutiveNoAssistantMessagesCount++

					// Only show error and count toward mistake limit after 2 consecutive failures
					// This provides a "grace retry" - first failure retries silently
					if (this.consecutiveNoAssistantMessagesCount >= 2) {
						await this.say("error", "MODEL_NO_ASSISTANT_MESSAGES")
					}

					// IMPORTANT: For native tool protocol, we already added the user message to
					// apiConversationHistory at line 1876. Since the assistant failed to respond,
					// we need to remove that message before retrying to avoid having two consecutive
					// user messages (which would cause tool_result validation errors).
					let state = await this.providerRef.deref()?.getState()
					// Use the task's locked protocol, NOT current settings
					if (isNativeProtocol(this._taskToolProtocol ?? "xml") && this.apiConversationHistory.length > 0) {
						const lastMessage = this.apiConversationHistory[this.apiConversationHistory.length - 1]
						if (lastMessage.role === "user") {
							// Remove the last user message that we added earlier
							this.apiConversationHistory.pop()
						}
					}

					// Check if we should auto-retry or prompt the user
					// Reuse the state variable from above
					if (state?.autoApprovalEnabled) {
						// Auto-retry with backoff - don't persist failure message when retrying
						await this.backoffAndAnnounce(
							currentItem.retryAttempt ?? 0,
							new Error(
								"Unexpected API Response: The language model did not provide any assistant messages. This may indicate an issue with the API or the model's output.",
							),
						)

						// Check if task was aborted during the backoff
						if (this.abort) {
							console.log(
								`[Task#${this.taskId}.${this.instanceId}] Task aborted during empty-assistant retry backoff`,
							)
							break
						}

						// Push the same content back onto the stack to retry, incrementing the retry attempt counter
						// Mark that user message was removed so it gets re-added on retry
						stack.push({
							userContent: currentUserContent,
							includeFileDetails: false,
							retryAttempt: (currentItem.retryAttempt ?? 0) + 1,
							userMessageWasRemoved: true,
						})

						// Continue to retry the request
						continue
					} else {
						// Prompt the user for retry decision
						const { response } = await this.ask(
							"api_req_failed",
							"The model returned no assistant messages. This may indicate an issue with the API or the model's output.",
						)

						if (response === "yesButtonClicked") {
							await this.say("api_req_retried")

							// Push the same content back to retry
							stack.push({
								userContent: currentUserContent,
								includeFileDetails: false,
								retryAttempt: (currentItem.retryAttempt ?? 0) + 1,
							})

							// Continue to retry the request
							continue
						} else {
							// User declined to retry
							// For native protocol, re-add the user message we removed
							// Use the task's locked protocol, NOT current settings
							if (isNativeProtocol(this._taskToolProtocol ?? "xml")) {
								await this.addToApiConversationHistory({
									role: "user",
									content: currentUserContent,
								})
							}

							await this.say(
								"error",
								"Unexpected API Response: The language model did not provide any assistant messages. This may indicate an issue with the API or the model's output.",
							)

							await this.addToApiConversationHistory({
								role: "assistant",
								content: [{ type: "text", text: "Failure: I did not provide a response." }],
							})
						}
					}
				}

				// If we reach here without continuing, return false (will always be false for now)
				return false
			} catch (error) {
				// This should never happen since the only thing that can throw an
				// error is the attemptApiRequest, which is wrapped in a try catch
				// that sends an ask where if noButtonClicked, will clear current
				// task and destroy this instance. However to avoid unhandled
				// promise rejection, we will end this loop which will end execution
				// of this instance (see `startTask`).
				return true // Needs to be true so parent loop knows to end task.
			}
		}

		// If we exit the while loop normally (stack is empty), return false
		return false
	}

	// kilocode_change start
	async loadContext(
		userContent: UserContent,
		includeFileDetails: boolean = false,
	): Promise<[UserContent, string, boolean]> {
		// Track if we need to check clinerulesFile
		let needsClinerulesFileCheck = false

		// bookmark
		const { localWorkflowToggles, globalWorkflowToggles } = await refreshWorkflowToggles(
			this.getContext(),
			this.cwd,
		)

		const processUserContent = async () => {
			// This is a temporary solution to dynamically load context mentions from tool results. It checks for the presence of tags that indicate that the tool was rejected and feedback was provided (see formatToolDeniedFeedback, attemptCompletion, executeCommand, and consecutiveMistakeCount >= 3) or "<answer>" (see askFollowupQuestion), we place all user generated content in these tags so they can effectively be used as markers for when we should parse mentions). However if we allow multiple tools responses in the future, we will need to parse mentions specifically within the user content tags.
			// (Note: this caused the @/ import alias bug where file contents were being parsed as well, since v2 converted tool results to text blocks)
			return await Promise.all(
				userContent.map(async (block) => {
					if (block.type === "text") {
						// We need to ensure any user generated content is wrapped in one of these tags so that we know to parse mentions
						// FIXME: Only parse text in between these tags instead of the entire text block which may contain other tool results. This is part of a larger issue where we shouldn't be using regex to parse mentions in the first place (ie for cases where file paths have spaces)
						if (
							block.text.includes("<feedback>") ||
							block.text.includes("<answer>") ||
							block.text.includes("<task>") ||
							block.text.includes("<user_message>")
						) {
							const parsedText = await parseMentions(
								block.text,
								this.cwd,
								this.urlContentFetcher,
								this.fileContextTracker,
							)

							// when parsing slash commands, we still want to allow the user to provide their desired context
							const { processedText, needsRulesFileCheck: needsCheck } = await parseKiloSlashCommands(
								parsedText.text,
								localWorkflowToggles,
								globalWorkflowToggles,
							)

							if (needsCheck) {
								needsClinerulesFileCheck = true
							}

							return {
								...block,
								text: processedText,
							}
						}
					}
					return block
				}),
			)
		}

		// Run initial promises in parallel
		const [processedUserContent, environmentDetails] = await Promise.all([
			processUserContent(),
			getEnvironmentDetails(this, includeFileDetails),
		])
		// const [parsedUserContent, environmentDetails, clinerulesError] = await this.loadContext(
		// 	userContent,
		// 	includeFileDetails,
		// )

		// After processing content, check clinerulesData if needed
		let clinerulesError = false
		if (needsClinerulesFileCheck) {
			clinerulesError = await ensureLocalKilorulesDirExists(this.cwd, GlobalFileNames.kiloRules)
		}

		// Return all results
		return [processedUserContent, environmentDetails, clinerulesError]
	}
	// kilocode_change end

	/*private kilocode_change*/ async getSystemPrompt(): Promise<string> {
		const { mcpEnabled } = (await this.providerRef.deref()?.getState()) ?? {}
		let mcpHub: McpHub | undefined
		if (mcpEnabled ?? true) {
			const provider = this.providerRef.deref()

			if (!provider) {
				throw new Error("Provider reference lost during view transition")
			}

			// Wait for MCP hub initialization through McpServerManager
			mcpHub = await McpServerManager.getInstance(provider.context, provider)

			if (!mcpHub) {
				throw new Error("Failed to get MCP hub from server manager")
			}

			// Wait for MCP servers to be connected before generating system prompt
			await pWaitFor(() => !mcpHub!.isConnecting, { timeout: 10_000 }).catch(() => {
				console.error("MCP servers failed to connect in time")
			})
		}

		const rooIgnoreInstructions = this.rooIgnoreController?.getInstructions()

		const state = await this.providerRef.deref()?.getState()

		const {
			browserViewportSize,
			mode,
			customModes,
			customModePrompts,
			customInstructions,
			experiments,
			enableMcpServerCreation,
			browserToolEnabled,
			language,
			maxConcurrentFileReads,
			maxReadFileLine,
			apiConfiguration,
			enableSubfolderRules,
		} = state ?? {}

		return await (async () => {
			const provider = this.providerRef.deref()

			if (!provider) {
				throw new Error("Provider not available")
			}

			// Align browser tool enablement with generateSystemPrompt: require model image support,
			// mode to include the browser group, and the user setting to be enabled.
			const modeConfig = getModeBySlug(mode ?? defaultModeSlug, customModes)
			const modeSupportsBrowser = modeConfig?.groups.some((group) => getGroupName(group) === "browser") ?? false

			// Check if model supports browser capability (images)
			const modelInfo = this.api.getModel().info
			const modelSupportsBrowser = (modelInfo as any)?.supportsImages === true

			const canUseBrowserTool = modelSupportsBrowser && modeSupportsBrowser && (browserToolEnabled ?? true)

			// Use the task's locked protocol for system prompt consistency.
			// This ensures the system prompt matches the protocol the task was started with,
			// even if user settings have changed since then.
			const toolProtocol = resolveToolProtocol(
				apiConfiguration ?? this.apiConfiguration,
				modelInfo,
				this._taskToolProtocol,
			)

			const taskInstructions = this.getContextMemoryMode() === "task" ? ORDINARY_TASK_INSTRUCTIONS : undefined // kilocode_change
			const systemPrompt = await SYSTEM_PROMPT(
				provider.context,
				this.cwd,
				canUseBrowserTool,
				mcpHub,
				this.diffStrategy,
				browserViewportSize ?? "900x600",
				mode ?? defaultModeSlug,
				customModePrompts,
				customModes,
				customInstructions,
				this.diffEnabled,
				experiments,
				enableMcpServerCreation,
				language,
				rooIgnoreInstructions,
				maxReadFileLine !== -1,
				{
					maxConcurrentFileReads: maxConcurrentFileReads ?? 5,
					todoListEnabled: apiConfiguration?.todoListEnabled ?? true, // kilocode_change: independent of task memory
					useAgentRules:
						vscode.workspace.getConfiguration(Package.name).get<boolean>("useAgentRules") ?? true,
					enableSubfolderRules: enableSubfolderRules ?? false,
					newTaskRequireTodos: vscode.workspace
						.getConfiguration(Package.name)
						.get<boolean>("newTaskRequireTodos", false),
					toolProtocol,
					isStealthModel: modelInfo?.isStealthModel,
					lazyMcpTools: this.getLazyMcpServers() !== undefined, // kilocode_change
				},
				undefined, // todoList
				this.api.getModel().id,
				provider.getSkillsManager(),
				state, // kilocode_change
			)
			return taskInstructions ? `${taskInstructions}\n\n${systemPrompt}` : systemPrompt // kilocode_change
		})()
	}

	private getCurrentProfileId(state: any): string {
		return (
			state?.listApiConfigMeta?.find((profile: any) => profile.name === state?.currentApiConfigName)?.id ??
			"default"
		)
	}

	private async handleContextWindowExceededError(): Promise<void> {
		if (this.getContextMemoryMode() === "task") {
			await this.queueOrdinaryContextPreparation("forced")
			return
		}
		const state = await this.providerRef.deref()?.getState()
		const { profileThresholds = {} } = state ?? {}
		const taskDocumentEnabled = this.getContextMemoryMode() === "task"

		const { contextTokens } = this.getTokenUsage()
		// kilocode_change start: Initialize virtual quota fallback handler
		if (this.api instanceof VirtualQuotaFallbackHandler) {
			await this.api.initialize()
		}
		// kilocode_change end
		const modelInfo = this.api.getModel().info

		// kilocode_change start: Responses may send a dedicated web-search model,
		// so reserve the handler's actual request budget instead of the primary
		// model's saved sentinel value.
		const maxTokens =
			this.api.contextManagementMaxOutputTokens ??
			getModelMaxOutputTokens({
				modelId: this.api.getModel().id,
				model: modelInfo,
				settings: this.apiConfiguration,
			})
		// kilocode_change end

		const contextWindow = this.api.contextWindow ?? modelInfo.contextWindow // kilocode_change: Use contextWindow from API handler if available

		// Get the current profile ID using the helper method
		const currentProfileId = this.getCurrentProfileId(state)

		// Log the context window error for debugging
		console.warn(
			`[Task#${this.taskId}] Context window exceeded for model ${this.api.getModel().id}. ` +
				`Current tokens: ${contextTokens}, Context window: ${contextWindow}. ` +
				`Forcing truncation to ${FORCED_CONTEXT_REDUCTION_PERCENT}% of current context.`,
		)

		// Determine if we're using native tool protocol for proper message handling
		// Use the task's locked protocol, NOT the current settings
		const useNativeTools = isNativeProtocol(this._taskToolProtocol ?? "xml")

		// kilocode_change: preparation has its own event; compression starts only after the verified file.
		if (!taskDocumentEnabled) {
			await this.providerRef
				.deref()
				?.postMessageToWebview({ type: "condenseTaskContextStarted", text: this.taskId })
		}

		// Force aggressive truncation by keeping only 75% of the conversation history
		try {
			const truncateResult = await this.prepareManagedContext(
				{
					messages: this.apiConversationHistory,
					totalTokens: contextTokens || 0,
					maxTokens,
					contextWindow,
					apiHandler: this.api,
					autoCondenseContext: true,
					autoCondenseContextPercent: FORCED_CONTEXT_REDUCTION_PERCENT,
					systemPrompt: await this.getSystemPrompt(),
					taskId: this.taskId,
					profileThresholds,
					currentProfileId,
					useNativeTools,
				},
				"forced",
			)

			if (truncateResult.summary) {
				const { summary, cost, prevContextTokens, newContextTokens = 0, condenseId } = truncateResult
				const contextCondense: ContextCondense = {
					summary,
					cost,
					newContextTokens,
					prevContextTokens,
					condenseId,
				}
				await this.say(
					"condense_context",
					undefined /* text */,
					undefined /* images */,
					false /* partial */,
					undefined /* checkpoint */,
					undefined /* progressStatus */,
					{ isNonInteractive: true } /* options */,
					contextCondense,
				)
			}
		} finally {
			await this.finishContextCondensation()
		}
	}

	/**
	 * Enforce the user-configured provider rate limit.
	 *
	 * NOTE: This is intentionally treated as expected behavior and is surfaced via
	 * the `api_req_rate_limit_wait` say type (not an error).
	 */
	private async maybeWaitForProviderRateLimit(retryAttempt: number): Promise<void> {
		const state = await this.providerRef.deref()?.getState()
		const rateLimitSeconds =
			state?.apiConfiguration?.rateLimitSeconds ?? this.apiConfiguration?.rateLimitSeconds ?? 0

		if (rateLimitSeconds <= 0 || !Task.lastGlobalApiRequestTime) {
			return
		}

		const now = performance.now()
		const timeSinceLastRequest = now - Task.lastGlobalApiRequestTime
		const rateLimitDelay = Math.ceil(
			Math.min(rateLimitSeconds, Math.max(0, rateLimitSeconds * 1000 - timeSinceLastRequest) / 1000),
		)

		// Only show the countdown UX on the first attempt. Retry flows have their own delay messaging.
		if (rateLimitDelay > 0 && retryAttempt === 0) {
			for (let i = rateLimitDelay; i > 0; i--) {
				// Send structured JSON data for i18n-safe transport
				const delayMessage = JSON.stringify({ seconds: i })
				await this.say("api_req_rate_limit_wait", delayMessage, undefined, true)
				await delay(1000)
			}
			// Finalize the partial message so the UI doesn't keep rendering an in-progress spinner.
			await this.say("api_req_rate_limit_wait", undefined, undefined, false)
		}
	}

	// kilocode_change start
	private isChutesTerminatedError(error: unknown): boolean {
		if (this.apiConfiguration?.apiProvider !== "chutes") {
			return false
		}

		const message =
			error instanceof Error ? error.message : typeof error === "string" ? error : JSON.stringify(error)
		return /\bterminated\b/i.test(message || "")
	}

	private hasExceededChutesTerminatedRetryLimit(error: unknown, retryAttempt: number): boolean {
		return this.isChutesTerminatedError(error) && retryAttempt >= MAX_CHUTES_TERMINATED_RETRY_ATTEMPTS
	}

	private isOpenAiRequestTransportError(error: unknown): boolean {
		// A quota-fallback profile can wrap OpenAiHandler without changing the
		// task's provider id. Only normalized errors identify that case safely.
		return (
			error instanceof OpenAiTransportError ||
			(this.apiConfiguration.apiProvider === "openai" && isOpenAiTransportError(error))
		)
	}

	private isBadRequestError(error: unknown): boolean {
		// Providers wrap SDK errors but preserve the HTTP status (see handleProviderError).
		const status = (error as { status?: unknown } | null | undefined)?.status
		return status === 400 || status === "400"
	}

	// kilocode_change start
	private isOutputLimitTruncation(stoppedByMaxTokens: boolean, outputTokens: number, error?: unknown): boolean {
		if (stoppedByMaxTokens) return true
		if (error !== undefined) {
			const message = error instanceof Error ? error.message : typeof error === "string" ? error : ""
			if (OUTPUT_LIMIT_ERROR_PATTERN.test(message || "")) return true
		}
		if (outputTokens <= 0) return false
		try {
			const model = this.api.getModel()
			const maxTokens =
				this.api.contextManagementMaxOutputTokens ??
				getModelMaxOutputTokens({ modelId: model.id, model: model.info, settings: this.apiConfiguration })
			return !!maxTokens && maxTokens > 0 && outputTokens >= maxTokens * OUTPUT_LIMIT_TRUNCATION_RATIO
		} catch (error) {
			console.error(`[Task#${this.taskId}.${this.instanceId}] Could not resolve max output tokens:`, error)
			return false
		}
	}

	/**
	 * The last response was cut off by the output token limit before any tool call completed.
	 * Replaying the same request makes the model repeat the same oversized attempt, so record
	 * the truncation and ask the model to work in smaller steps. A second consecutive truncation
	 * stops and lets the user decide. Returns the next stack item, or undefined to stop.
	 */
	private async handleOutputLimitTruncation(): Promise<
		| { userContent: Anthropic.Messages.ContentBlockParam[]; includeFileDetails: boolean; retryAttempt: number }
		| undefined
	> {
		this.consecutiveOutputLimitTruncations++
		console.warn(
			`[Task#${this.taskId}.${this.instanceId}] Response hit the output token limit (${this.consecutiveOutputLimitTruncations} in a row)`,
		)

		// The user message of the failed request is already in history; keep roles alternating.
		if (this.apiConversationHistory.at(-1)?.role === "user") {
			await this.addToApiConversationHistory({
				role: "assistant",
				content: [{ type: "text", text: OUTPUT_LIMIT_TRUNCATED_ASSISTANT_TEXT }],
			})
		}

		const nextItem = {
			userContent: [{ type: "text" as const, text: OUTPUT_LIMIT_TRUNCATION_HINT }],
			includeFileDetails: false,
			retryAttempt: 0,
		}

		if (this.consecutiveOutputLimitTruncations < 2) {
			await this.say("error", OUTPUT_LIMIT_TRUNCATION_NOTICE)
			return nextItem
		}

		if (await this.askToRetryApiRequest(new Error(OUTPUT_LIMIT_REPEATED_ERROR))) {
			this.consecutiveOutputLimitTruncations = 0
			return nextItem
		}
		return undefined
	}
	// kilocode_change end

	private async askToRetryApiRequest(error: unknown): Promise<boolean> {
		this.isWaitingForFirstChunk = false
		this.isStreaming = false
		const message = error instanceof Error ? error.message : JSON.stringify(serializeError(error), null, 2)
		const requestMessage =
			this.clineMessages[findLastIndex(this.clineMessages, (item) => item.say === "api_req_started")]
		if (requestMessage) {
			requestMessage.text = JSON.stringify({
				...JSON.parse(requestMessage.text || "{}"),
				cancelReason: "streaming_failed",
				streamingFailedMessage: message,
			} satisfies ClineApiReqInfo)
			await this.saveClineMessages()
			await this.updateClineMessage(requestMessage)
		}

		// api_req_failed is always interactive, including auto-approval/YOLO.
		const { response } = await this.ask("api_req_failed", message)
		if (this.abort || response !== "yesButtonClicked") {
			return false
		}

		// The failed attempt keeps its row; the ordinary loop adds a new row for the retry.
		await this.say("api_req_retried")
		return true
	}

	private async stopAfterOpenAiStreamInterruption(assistantText: string, reasoning?: string): Promise<void> {
		// Do not finalize partial tools, replay the request, or let subsequent
		// presentation callbacks start another tool while history is persisted.
		this.abort = true
		this.cancelCurrentRequest()
		this.isStreaming = false
		this.isWaitingForFirstChunk = false

		const assistantContent: Anthropic.Messages.ContentBlockParam[] = []
		if (assistantText) {
			assistantContent.push({ type: "text", text: assistantText })
		}
		const toolResults = [...this.userMessageContent]
		const savedToolIds = new Set<string>()
		for (const block of this.assistantMessageContent) {
			if ((block.type !== "tool_use" && block.type !== "mcp_tool_use") || !block.id) {
				continue
			}
			const id = sanitizeToolUseId(block.id)
			if (savedToolIds.has(id)) {
				continue
			}
			savedToolIds.add(id)
			assistantContent.push({
				type: "tool_use",
				id,
				name: block.type === "mcp_tool_use" ? block.name : (block.originalName ?? block.name),
				input: block.type === "mcp_tool_use" ? block.arguments : (block.nativeArgs ?? block.params),
			})
			if (
				!toolResults.some(
					(result) => result.type === "tool_result" && sanitizeToolUseId(result.tool_use_id) === id,
				)
			) {
				toolResults.push({
					type: "tool_result",
					tool_use_id: id,
					is_error: true,
					content:
						"The connection was interrupted before this tool's completion was recorded. Its outcome is unknown. Verify the current state before retrying; do not repeat completed actions.",
				})
			}
		}
		if (assistantContent.length === 0) {
			assistantContent.push({ type: "text", text: "The response was interrupted by a connection failure." })
		}
		await this.addToApiConversationHistory({ role: "assistant", content: assistantContent }, reasoning)
		await this.addToApiConversationHistory({
			role: "user",
			content: [
				...toolResults,
				{
					type: "text",
					text: "The previous response was interrupted. Preserve completed work and recorded tool results. Check any operation whose outcome is unknown before continuing; do not blindly replay the interrupted request.",
				},
			],
		})

		// ClineProvider's existing streaming_failed event handler rehydrates the
		// durable history and presents Resume task, without submitting a request.
		this.abortReason = "streaming_failed"
		await this.abortTask()
	}
	// kilocode_change end

	public async *attemptApiRequest(
		retryAttempt: number = 0,
		options: { skipProviderRateLimit?: boolean } = {},
	): ApiStream {
		const state = await this.providerRef.deref()?.getState()

		const {
			apiConfiguration,
			autoApprovalEnabled,
			requestDelaySeconds,
			mode,
			autoCondenseContext = true,
			autoCondenseContextPercent = 90,
			profileThresholds = {},
		} = state ?? {}

		// kilocode_change: the active task model writes CURRENT_TASK.md itself;
		// only the custom wording is retained from the condensing settings.
		const customCondensingPrompt = state?.customCondensingPrompt
		const taskDocumentEnabled = this.getContextMemoryMode() === "task"
		// kilocode_change: user/tool results have already been appended by the ordinary loop.
		const preparationAtEntry = !!this.ordinaryContextPreparation
		await this.ordinaryPreparationBoundary()

		if (!options.skipProviderRateLimit) {
			await this.maybeWaitForProviderRateLimit(retryAttempt)
		}

		// Update last request time right before making the request so that subsequent
		// requests — even from new subtasks — will honour the provider's rate-limit.
		//
		// NOTE: When recursivelyMakeClineRequests handles rate limiting, it sets the
		// timestamp earlier to include the environment details build. We still set it
		// here for direct callers (tests) and for the case where we didn't rate-limit
		// in the caller.
		Task.lastGlobalApiRequestTime = performance.now()

		let systemPrompt = await this.getSystemPrompt()
		const { contextTokens } = this.getTokenUsage()

		if (contextTokens && !preparationAtEntry) {
			// kilocode_change start: Initialize and adjust virtual quota fallback handler
			if (this.api instanceof VirtualQuotaFallbackHandler) {
				await this.api.initialize()
				await this.api.adjustActiveHandler("Pre-Request Adjustment")
			}
			// kilocode_change end
			const modelInfo = this.api.getModel().info

			// kilocode_change start: use the output reserve for the exact model that
			// the handler will send (including a dedicated Responses search model).
			const maxTokens =
				this.api.contextManagementMaxOutputTokens ??
				getModelMaxOutputTokens({
					modelId: this.api.getModel().id,
					model: modelInfo,
					settings: this.apiConfiguration,
				})
			// kilocode_change end

			const contextWindow = this.api.contextWindow ?? modelInfo.contextWindow // kilocode_change

			// Get the current profile ID using the helper method
			const currentProfileId = this.getCurrentProfileId(state)

			// Determine if we're using native tool protocol for proper message handling
			// Use the task's locked protocol, NOT the current settings
			const useNativeTools = isNativeProtocol(this._taskToolProtocol ?? "xml")

			// Check if context management will likely run (threshold check)
			// This allows us to show an in-progress indicator to the user
			// We use the centralized willManageContext helper to avoid duplicating threshold logic
			const lastMessage = this.apiConversationHistory[this.apiConversationHistory.length - 1]
			const lastMessageContent = lastMessage?.content
			let lastMessageTokens = 0
			if (lastMessageContent) {
				lastMessageTokens = Array.isArray(lastMessageContent)
					? await this.api.countTokens(lastMessageContent)
					: await this.api.countTokens([{ type: "text", text: lastMessageContent as string }])
			}

			// kilocode_change: use one threshold; task memory must not force early condensation.
			const contextManagementWillRun = willManageContext({
				totalTokens: contextTokens,
				contextWindow,
				maxTokens,
				autoCondenseContext,
				autoCondenseContextPercent,
				profileThresholds,
				currentProfileId,
				lastMessageTokens,
			})

			// Send condenseTaskContextStarted BEFORE manageContext to show in-progress indicator
			// This notification must be sent here (not earlier) because the early check uses stale token count
			// (before user message is added to history), which could incorrectly skip showing the indicator
			if (contextManagementWillRun && !taskDocumentEnabled) {
				await this.providerRef
					.deref()
					?.postMessageToWebview({ type: "condenseTaskContextStarted", text: this.taskId })
			}

			if (contextManagementWillRun && taskDocumentEnabled) {
				await this.queueOrdinaryContextPreparation("automatic")
				await this.ordinaryPreparationBoundary()
			}
			if (contextManagementWillRun && !taskDocumentEnabled) {
				let contextManagementError: unknown
				try {
					const truncateResult = await this.prepareManagedContext(
						{
							messages: this.apiConversationHistory,
							totalTokens: contextTokens,
							maxTokens,
							contextWindow,
							apiHandler: this.api,
							autoCondenseContext,
							autoCondenseContextPercent,
							systemPrompt,
							taskId: this.taskId,
							customCondensingPrompt,
							condensingApiHandler: undefined, // The active task model must create its own continuation state.
							profileThresholds,
							currentProfileId,
							useNativeTools,
						},
						"automatic",
					)
					if (truncateResult.summary) {
						const { summary, cost, prevContextTokens, newContextTokens = 0, condenseId } = truncateResult
						const contextCondense: ContextCondense = {
							summary,
							cost,
							newContextTokens,
							prevContextTokens,
							condenseId,
						}
						await this.say(
							"condense_context",
							undefined /* text */,
							undefined /* images */,
							false /* partial */,
							undefined /* checkpoint */,
							undefined /* progressStatus */,
							{ isNonInteractive: true } /* options */,
							contextCondense,
						)
					}
				} catch (error) {
					contextManagementError = error
				} finally {
					if (contextManagementWillRun) await this.finishContextCondensation()
				}
				if (contextManagementError) {
					if (this.abort) throw contextManagementError
					const message = `Context compression was cancelled: ${contextManagementError instanceof Error ? contextManagementError.message : String(contextManagementError)}`
					await this.say("condense_context_error", message)
					// Never send the oversized original context or start another paid preparation automatically.
					if (await this.askToRetryApiRequest(new Error(message))) {
						yield* this.attemptApiRequest(0, options)
						return
					}
					throw new NonRetryableApiError(message)
				}
			}
		}

		// kilocode_change start
		// Check if history has summary messages that are incompatible with extended thinking.
		// This can happen when a conversation was condensed with a different model and is now
		// being used with an Anthropic extended thinking model. If so, uncondense by removing
		// the invalid summary and restoring the condensed messages, then re-condense with the
		// current model (which will produce valid thinking blocks).
		const currentModelInfo = this.api.getModel().info
		const uncondenseResult = uncondenseForExtendedThinking(this.apiConversationHistory, currentModelInfo)
		if (uncondenseResult.didUncondense && !this.ordinaryContextPreparation) {
			console.log(
				`[Task#${this.taskId}] Uncondensed history for extended thinking compatibility - removed invalid summary`,
			)
			await this.overwriteApiConversationHistory(uncondenseResult.messages)

			// After uncondensing, immediately re-condense with the current model to avoid context overflow.
			// The current model (with extended thinking) will produce valid thinking blocks.
			const prevContextTokens = await this.api.countTokens(
				this.apiConversationHistory.flatMap((m) =>
					typeof m.content === "string" ? [{ type: "text" as const, text: m.content }] : m.content,
				),
			)
			console.log(`[Task#${this.taskId}] Re-condensing after uncondense - context tokens: ${prevContextTokens}`)

			if (taskDocumentEnabled) {
				await this.queueOrdinaryContextPreparation("extended-thinking")
				await this.ordinaryPreparationBoundary()
			} else
				try {
					const recondenseResult = await this.runContextPreparation(async (signal) => {
						const result = await summarizeConversation(
							this.apiConversationHistory,
							this.api,
							await this.getSystemPrompt(),
							this.taskId,
							prevContextTokens,
							true, // isAutomaticTrigger
							undefined, // customCondensingPrompt - use default
							undefined, // condensingApiHandler - use main handler (current model with extended thinking)
							isNativeProtocol(this._taskToolProtocol ?? "xml"),
							{
								signal,
								// kilocode_change start

								// kilocode_change end
							},
						)
						if (result.error) throw new Error(result.error)
						await this.commitContextCondensation(result, "extended-thinking", prevContextTokens)
						return result
					})
					await this.say(
						"condense_context",
						undefined,
						undefined,
						false,
						undefined,
						undefined,
						{ isNonInteractive: true },
						{
							summary: recondenseResult.summary,
							cost: recondenseResult.cost,
							newContextTokens: recondenseResult.newContextTokens ?? 0,
							prevContextTokens,
							condenseId: recondenseResult.condenseId,
						},
					)
					console.log(
						`[Task#${this.taskId}] Re-condensation successful - new context tokens: ${recondenseResult.newContextTokens}`,
					)
				} catch (error) {
					if (this.abort) throw error
					const message = `Re-condensation was cancelled: ${
						error instanceof Error ? error.message : String(error)
					}`
					console.error(`[Task#${this.taskId}] ${message}`)
					await this.say("condense_context_error", message)
					throw new NonRetryableApiError(message)
				} finally {
					await this.finishContextCondensation()
				}
		}
		// kilocode_change end

		// kilocode_change: reload the authoritative file after any compaction/approval wait.
		if (taskDocumentEnabled) systemPrompt = await this.getSystemPrompt()

		await this.compactHistoryImages() // kilocode_change

		// Get the effective API history by filtering out condensed messages
		// This allows non-destructive condensing where messages are tagged but not deleted,
		// enabling accurate rewind operations while still sending condensed history to the API.
		const effectiveHistory = getEffectiveApiHistory(this.apiConversationHistory)
		const messagesSinceLastSummary = getMessagesSinceLastSummary(effectiveHistory)
		const messagesWithoutImages = maybeRemoveImageBlocks(messagesSinceLastSummary, this.api)
		const cleanConversationHistory = this.buildCleanConversationHistory(messagesWithoutImages as ApiMessage[])

		// kilocode_change start
		// Fetch project properties for KiloCode provider tracking
		const kiloConfig = this.providerRef.deref()?.getKiloConfig()
		// kilocode_change end

		// Check auto-approval limits
		const approvalResult = await this.autoApprovalHandler.checkAutoApprovalLimits(
			state,
			this.combineMessages(this.clineMessages.slice(1)),
			async (type, data) => this.ask(type, data),
		)

		if (!approvalResult.shouldProceed) {
			// User did not approve, task should be aborted
			throw new Error("Auto-approval limit reached and user did not approve continuation")
		}

		// Determine if we should include native tools based on:
		// 1. Task's locked tool protocol is set to NATIVE
		// 2. Model supports native tools
		// CRITICAL: Use the task's locked protocol to ensure tasks that started with XML
		// tools continue using XML even if NTC settings have since changed.
		const modelInfo = this.api.getModel().info
		const taskProtocol = this._taskToolProtocol ?? "xml"
		const shouldIncludeTools = taskProtocol === TOOL_PROTOCOL.NATIVE && (modelInfo.supportsNativeTools ?? false)

		// Build complete tools array: native tools + dynamic MCP tools
		// When includeAllToolsWithRestrictions is true, returns all tools but provides
		// allowedFunctionNames for providers (like Gemini) that need to see all tool
		// definitions in history while restricting callable tools for the current mode.
		// Only Gemini currently supports this - other providers filter tools normally.
		let allTools: OpenAI.Chat.ChatCompletionTool[] = []
		let allowedFunctionNames: string[] | undefined

		// Gemini requires all tool definitions to be present for history compatibility,
		// but uses allowedFunctionNames to restrict which tools can be called.
		// Other providers (Anthropic, OpenAI, etc.) don't support this feature yet,
		// so they continue to receive only the filtered tools for the current mode.
		const supportsAllowedFunctionNames = apiConfiguration?.apiProvider === "gemini"

		if (shouldIncludeTools) {
			const provider = this.providerRef.deref()
			if (!provider) {
				throw new Error("Provider reference lost during tool building")
			}

			const toolsResult = await buildNativeToolsArrayWithRestrictions({
				provider,
				cwd: this.cwd,
				mode,
				customModes: state?.customModes,
				experiments: state?.experiments,
				apiConfiguration,
				maxReadFileLine: state?.maxReadFileLine ?? 500 /*kilocode_change*/,
				maxConcurrentFileReads: state?.maxConcurrentFileReads ?? 5,
				browserToolEnabled: state?.browserToolEnabled ?? true,
				// kilocode_change start
				state,
				// kilocode_change end
				modelInfo,
				diffEnabled: this.diffEnabled,
				includeAllToolsWithRestrictions: supportsAllowedFunctionNames,
				loadedMcpServers: this.getLazyMcpServers(), // kilocode_change
			})
			allTools = toolsResult.tools
			allowedFunctionNames = toolsResult.allowedFunctionNames
		}

		// Parallel tool calls are disabled - feature is on hold
		// Previously resolved from experiments.isEnabled(..., EXPERIMENT_IDS.MULTIPLE_NATIVE_TOOL_CALLS)
		const parallelToolCallsEnabled = false

		// kilocode_change start: the same signal must reach the HTTP transport,
		// not merely stop the UI's wait for its first chunk.
		if (this.abort) {
			throw new NonRetryableApiError("Request cancelled by user")
		}
		const requestAbortController = new AbortController()
		this.currentRequestAbortController = requestAbortController
		const abortSignal = requestAbortController.signal
		let firstChunkAbortListener: (() => void) | undefined
		const releaseRequest = () => {
			if (firstChunkAbortListener) {
				abortSignal.removeEventListener("abort", firstChunkAbortListener)
				firstChunkAbortListener = undefined
			}
			requestAbortController.abort(REQUEST_CLEANUP_ABORT_REASON)
			// An older attempt's finally must not clear a newer request's signal.
			if (this.currentRequestAbortController === requestAbortController) {
				this.currentRequestAbortController = undefined
			}
		}
		try {
			const metadata: ApiHandlerCreateMessageMetadata = {
				signal: abortSignal,
				mode: mode,
				taskId: this.taskId,
				suppressPreviousResponseId: this.skipPrevResponseIdOnce,
				// Include tools and tool protocol when using native protocol and model supports it
				...(shouldIncludeTools
					? {
							tools: allTools,
							tool_choice: "auto",
							toolProtocol: taskProtocol,
							parallelToolCalls: parallelToolCallsEnabled,
							// When mode restricts tools, provide allowedFunctionNames so providers
							// like Gemini can see all tools in history but only call allowed ones
							...(allowedFunctionNames ? { allowedFunctionNames } : {}),
						}
					: {}),
				projectId: (await kiloConfig)?.project?.id, // kilocode_change: pass projectId for backend tracking (ignored by other providers)
				// kilocode_change: web search / image generation may be pinned to another saved profile
				...(shouldIncludeTools && this.apiConfiguration.apiProvider === "openai"
					? {
							providerLocalTools: await resolvePinnedToolAvailability(
								this.apiConfiguration,
								this.providerRef.deref(),
							),
						}
					: {}),
				// kilocode_change: child tasks (spawned via new_task tool) are parallel agents
				...(this.parentTaskId ? { feature: "parallel-agent" } : {}),
			}

			// Reset the flag after using it
			this.skipPrevResponseIdOnce = false

			let iterator: ApiStream

			// Create a single abort promise/listener for racing with first chunk
			// to avoid accumulating listeners per attempt
			const abortPromise = new Promise<never>((_, reject) => {
				if (abortSignal.aborted) {
					reject(new Error("Request cancelled by user"))
				} else {
					firstChunkAbortListener = () => reject(new Error("Request cancelled by user"))
					abortSignal.addEventListener("abort", firstChunkAbortListener)
				}
			})

			try {
				// Awaiting first chunk to see if it will throw an error.
				this.isWaitingForFirstChunk = true
				// The provider accepts reasoning items alongside standard messages.
				const stream = this.api.createMessage(
					systemPrompt,
					cleanConversationHistory as unknown as Anthropic.Messages.MessageParam[],
					metadata,
				)
				iterator = stream[Symbol.asyncIterator]()

				// Race between the first chunk and the abort signal
				const firstChunkPromise = iterator.next()

				const firstChunk = await Promise.race([firstChunkPromise, abortPromise])
				this.isWaitingForFirstChunk = false
				if (!firstChunk.done) {
					yield firstChunk.value
				}
			} catch (error) {
				this.isWaitingForFirstChunk = false
				// kilocode_change start
				const requestWasCancelled = this.abort || abortSignal.aborted
				// End the old HTTP request before backoff, an interactive wait, or a
				// recursive retry; a previous request must never survive its retry.
				releaseRequest()
				// kilocode_change: stop even when the configured window exceeds the provider's real limit.
				if (!this.abort && checkContextWindowExceededError(error) && this.ordinaryContextPreparation) {
					const message =
						"The provider rejected the context size during preparation. History was preserved. Start a new independent task using CURRENT_TASK.md and saved artifacts; do not repeat preparation in this oversized conversation."
					this.ordinaryContextPreparation.fail(message)
					throw new NonRetryableApiError(message)
				}
				if (this.isOrdinaryContextPreparationEditing && !this.abort) {
					this.ordinaryContextPreparation?.fail(error instanceof Error ? error.message : String(error))
					yield* this.attemptApiRequest(0, options)
					return
				}
				if (!this.abort && checkContextWindowExceededError(error) && this.getContextMemoryMode() === "task") {
					// kilocode_change: a rejected payload cannot prepare memory using that same payload.
					await this.queueOrdinaryContextPreparation("forced")
					const message =
						"The provider rejected the context size. History was preserved; automatic preparation was stopped. Start a new independent task using CURRENT_TASK.md and saved artifacts instead of retrying or delegating this oversized conversation."
					this.ordinaryContextPreparation?.fail(message)
					throw new NonRetryableApiError(message)
				}
				if (requestWasCancelled) {
					throw new NonRetryableApiError("Request cancelled by user")
				}
				if (autoApprovalEnabled && isNonRetryableApiError(error)) {
					throw error
				}

				if (apiConfiguration?.apiProvider === "kilocode" && isAnyRecognizedKiloCodeError(error)) {
					const defaultFreeModel = (
						await getKilocodeDefaultModel(
							apiConfiguration.kilocodeToken,
							apiConfiguration.kilocodeOrganizationId,
						)
					).defaultFreeModel

					let askResponse: { response: string }

					if (isPaymentRequiredError(error)) {
						askResponse = await this.ask(
							"payment_required_prompt",
							JSON.stringify({
								title: error.error?.title ?? t("kilocode:lowCreditWarning.title"),
								message: error.error?.message ?? t("kilocode:lowCreditWarning.message"),
								balance: error.error?.balance ?? "0.00",
								buyCreditsUrl: error.error?.buyCreditsUrl ?? getAppUrl("/profile"),
								defaultFreeModel,
							}),
						)
					} else if (isUnauthorizedPromotionLimitError(error)) {
						askResponse = await this.ask(
							"promotion_model_sign_up_required_prompt",
							JSON.stringify({
								modelId: apiConfiguration.kilocodeModel,
							}),
						)
					} else if (isUnauthorizedPaidModelError(error) || isUnauthorizedGenericError(error)) {
						askResponse = await this.ask(
							"unauthorized_prompt",
							JSON.stringify({
								modelId: apiConfiguration.kilocodeModel,
							}),
						)
					} else {
						askResponse = await this.ask(
							"invalid_model",
							JSON.stringify({
								modelId: apiConfiguration.kilocodeModel,
								error: {
									status: error.status,
									message: error.message,
								},
							}),
						)
					}

					const { response } = askResponse

					const isContextWindowExceededError = checkContextWindowExceededError(error)

					if (response === "retry_clicked") {
						yield* this.attemptApiRequest(retryAttempt + 1)
					} else {
						// Handle other responses or cancellations if necessary
						// If the user cancels the dialog, we should probably abort.
						throw error // Rethrow to signal failure upwards
					}
					return
				}
				// kilocode_change end
				// kilocode_change start
				// Chutes can occasionally terminate streams abruptly; avoid recursive
				// first-chunk auto-retries here and delegate retry policy to the
				// outer request loop, which applies a bounded retry cap.
				if (this.isChutesTerminatedError(error)) {
					throw error
				}
				// kilocode_change end
				// note that this api_req_failed ask is unique in that we only present this option if the api hasn't streamed any content yet (ie it fails on the first chunk due), as it would allow them to hit a retry button. However if the api failed mid-stream, it could be in any arbitrary state where some tools may have executed, so that error is handled differently and requires cancelling the task entirely.
				// kilocode_change: rejected requests get a bounded automatic budget, then a manual decision.
				const isBadRequest = this.isBadRequestError(error)
				// kilocode_change: timeouts share the transport budget: the third failure in a row stops.
				if (
					autoApprovalEnabled &&
					(!this.isOpenAiRequestTransportError(error) ||
						retryAttempt < MAX_OPENAI_TRANSPORT_RETRY_ATTEMPTS) &&
					(!isBadRequest || retryAttempt < MAX_BAD_REQUEST_RETRY_ATTEMPTS) // kilocode_change
				) {
					// Apply shared exponential backoff and countdown UX
					await this.backoffAndAnnounce(retryAttempt, error)

					// CRITICAL: Check if task was aborted during the backoff countdown
					// This prevents infinite loops when users cancel during auto-retry
					// Without this check, the recursive call below would continue even after abort
					if (this.abort) {
						throw new Error(
							`[Task#attemptApiRequest] task ${this.taskId}.${this.instanceId} aborted during retry`,
						)
					}

					// Delegate generator output from the recursive call with
					// incremented retry count.
					yield* this.attemptApiRequest(retryAttempt + 1)

					return
				} else {
					// kilocode_change start: every manual decision after a failed first chunk
					// (bounded transport failures, rejected requests, no auto-approval) uses one
					// path. The failed attempt keeps its row; Retry hands a fresh attempt to the
					// ordinary request loop instead of replaying it inside this failed one.
					if (!(await this.askToRetryApiRequest(error))) {
						throw new NonRetryableApiError("API request failed; automatic retries stopped")
					}
					throw new ManualApiRetryRequested()
					// kilocode_change end
				}
				// kilocode_change start
			} finally {
				// Clean up abort listeners to prevent memory leaks.
				// Both listeners are only needed during the first-chunk phase,
				// so it's safe to remove them here before consuming the rest of the stream.
				if (firstChunkAbortListener) {
					abortSignal.removeEventListener("abort", firstChunkAbortListener)
					firstChunkAbortListener = undefined
				}
			}
			// kilocode_change end

			// No error, so we can continue to yield all remaining chunks.
			// (Needs to be placed outside of try/catch since it we want caller to
			// handle errors not with api_req_failed as that is reserved for first
			// chunk failures only.)
			// This delegates to another generator or iterable object. In this case,
			// it's saying "yield all remaining values from this iterator". This
			// effectively passes along all subsequent chunks from the original
			// stream.
			yield* iterator

			// kilocode_change start
			if (apiConfiguration?.rateLimitAfter) {
				Task.lastGlobalApiRequestTime = performance.now()
			}
		} finally {
			releaseRequest()
		}
		// kilocode_change end
	}

	// Shared exponential backoff for retries (first-chunk and mid-stream)
	private async backoffAndAnnounce(retryAttempt: number, error: any): Promise<void> {
		try {
			const state = await this.providerRef.deref()?.getState()
			const baseDelay = state?.requestDelaySeconds || 5

			let exponentialDelay = Math.min(
				Math.ceil(baseDelay * Math.pow(2, retryAttempt)),
				MAX_EXPONENTIAL_BACKOFF_SECONDS,
			)

			// Respect provider rate limit window
			let rateLimitDelay = 0
			const rateLimit = (state?.apiConfiguration ?? this.apiConfiguration)?.rateLimitSeconds || 0
			if (Task.lastGlobalApiRequestTime && rateLimit > 0) {
				const elapsed = performance.now() - Task.lastGlobalApiRequestTime
				rateLimitDelay = Math.ceil(Math.min(rateLimit, Math.max(0, rateLimit * 1000 - elapsed) / 1000))
			}

			// Prefer RetryInfo on 429 if present
			if (error?.status === 429) {
				const retryInfo = error?.errorDetails?.find(
					(d: any) => d["@type"] === "type.googleapis.com/google.rpc.RetryInfo",
				)
				const match = retryInfo?.retryDelay?.match?.(/^(\d+)s$/)
				if (match) {
					exponentialDelay = Number(match[1]) + 1
				}
			}

			const finalDelay = Math.max(exponentialDelay, rateLimitDelay)
			if (finalDelay <= 0) {
				return
			}

			// Build header text; fall back to error message if none provided
			let headerText
			if (error.status) {
				// Include both status code (for ChatRow parsing) and detailed message (for error details)
				// Format: "<status>\n<message>" allows ChatRow to extract status via parseInt(text.substring(0,3))
				// while preserving the full error message in errorDetails for debugging
				const errorMessage = error?.message || "Unknown error"
				headerText = `${error.status}\n${errorMessage}`
			} else if (error?.message) {
				headerText = error.message
			} else {
				headerText = "Unknown error"
			}

			headerText = headerText ? `${headerText}\n` : ""

			// Show countdown timer with exponential backoff
			for (let i = finalDelay; i > 0; i--) {
				// Check abort flag during countdown to allow early exit
				if (this.abort) {
					throw new Error(`[Task#${this.taskId}] Aborted during retry countdown`)
				}

				await this.say("api_req_retry_delayed", `${headerText}<retry_timer>${i}</retry_timer>`, undefined, true)
				await delay(1000)
			}

			await this.say("api_req_retry_delayed", headerText, undefined, false)
		} catch (err) {
			console.error("Exponential backoff failed:", err)
		}
	}

	// Checkpoints

	public async checkpointSave(force: boolean = false, suppressMessage: boolean = false) {
		return checkpointSave(this, force, suppressMessage)
	}

	private buildCleanConversationHistory(
		messages: ApiMessage[],
	): Array<
		Anthropic.Messages.MessageParam | { type: "reasoning"; encrypted_content: string; id?: string; summary?: any[] }
	> {
		type ReasoningItemForRequest = {
			type: "reasoning"
			encrypted_content: string
			id?: string
			summary?: any[]
		}

		const cleanConversationHistory: (Anthropic.Messages.MessageParam | ReasoningItemForRequest)[] = []
		for (const msg of messages) {
			// Standalone reasoning: send encrypted, skip plain text
			if (msg.type === "reasoning") {
				if (msg.encrypted_content) {
					cleanConversationHistory.push({
						type: "reasoning",
						summary: msg.summary,
						encrypted_content: msg.encrypted_content!,
						...(msg.id ? { id: msg.id } : {}),
					})
				}
				continue
			}

			// Preferred path: assistant message with embedded reasoning as first content block
			if (msg.role === "assistant") {
				const rawContent = msg.content

				const contentArray: Anthropic.Messages.ContentBlockParam[] = Array.isArray(rawContent)
					? (rawContent as Anthropic.Messages.ContentBlockParam[])
					: rawContent !== undefined
						? ([
								{ type: "text", text: rawContent } satisfies Anthropic.Messages.TextBlockParam,
							] as Anthropic.Messages.ContentBlockParam[])
						: []

				const [first, ...rest] = contentArray

				// Check if this message has reasoning_details (OpenRouter format for Gemini 3, etc.)
				const msgWithDetails = msg
				if (msgWithDetails.reasoning_details && Array.isArray(msgWithDetails.reasoning_details)) {
					// Build the assistant message with reasoning_details
					let assistantContent: Anthropic.Messages.MessageParam["content"]

					if (contentArray.length === 0) {
						assistantContent = ""
					} else if (contentArray.length === 1 && contentArray[0].type === "text") {
						assistantContent = (contentArray[0] as Anthropic.Messages.TextBlockParam).text
					} else {
						assistantContent = contentArray
					}

					// Create message with reasoning_details property
					cleanConversationHistory.push({
						role: "assistant",
						content: assistantContent,
						reasoning_details: msgWithDetails.reasoning_details,
					} as any)

					continue
				}

				// Embedded reasoning: encrypted (send) or plain text (skip)
				const hasEncryptedReasoning =
					first && (first as any).type === "reasoning" && typeof (first as any).encrypted_content === "string"
				const hasPlainTextReasoning =
					first && (first as any).type === "reasoning" && typeof (first as any).text === "string"

				if (hasEncryptedReasoning) {
					const reasoningBlock = first as any

					// Send as separate reasoning item (OpenAI Native)
					cleanConversationHistory.push({
						type: "reasoning",
						summary: reasoningBlock.summary ?? [],
						encrypted_content: reasoningBlock.encrypted_content,
						...(reasoningBlock.id ? { id: reasoningBlock.id } : {}),
					})

					// Send assistant message without reasoning
					let assistantContent: Anthropic.Messages.MessageParam["content"]

					if (rest.length === 0) {
						assistantContent = ""
					} else if (rest.length === 1 && rest[0].type === "text") {
						assistantContent = (rest[0] as Anthropic.Messages.TextBlockParam).text
					} else {
						assistantContent = rest
					}

					cleanConversationHistory.push({
						role: "assistant",
						content: assistantContent,
					} satisfies Anthropic.Messages.MessageParam)

					continue
				} else if (hasPlainTextReasoning) {
					// Check if the model's preserveReasoning flag is set
					// If true, include the reasoning block in API requests
					// If false/undefined, strip it out (stored for history only, not sent back to API)
					const shouldPreserveForApi = this.api.getModel().info.preserveReasoning === true
					let assistantContent: Anthropic.Messages.MessageParam["content"]

					if (shouldPreserveForApi) {
						// Include reasoning block in the content sent to API
						assistantContent = contentArray
					} else {
						// Strip reasoning out - stored for history only, not sent back to API
						if (rest.length === 0) {
							assistantContent = ""
						} else if (rest.length === 1 && rest[0].type === "text") {
							assistantContent = (rest[0] as Anthropic.Messages.TextBlockParam).text
						} else {
							assistantContent = rest
						}
					}

					cleanConversationHistory.push({
						role: "assistant",
						content: assistantContent,
					} satisfies Anthropic.Messages.MessageParam)

					continue
				}
			}

			// Default path for regular messages (no embedded reasoning)
			if (msg.role) {
				cleanConversationHistory.push({
					role: msg.role,
					content: msg.content as Anthropic.Messages.ContentBlockParam[] | string,
				})
			}
		}

		return cleanConversationHistory
	}
	public async checkpointRestore(options: CheckpointRestoreOptions) {
		return checkpointRestore(this, options)
	}

	public async checkpointDiff(options: CheckpointDiffOptions) {
		return checkpointDiff(this, options)
	}

	// Metrics

	public combineMessages(messages: ClineMessage[]) {
		return combineApiRequests(combineCommandSequences(messages))
	}

	// kilocod_change start
	public getTokenUsage(): TokenUsage {
		const metrics = getApiMetrics(this.combineMessages(this.clineMessages.slice(1)))
		// add deleted API costs to the total cost
		return {
			...metrics,
			totalCost: metrics.totalCost + this._deletedApiCost,
		}
	}

	/**
	 * get cumulative total cost including deleted messages.
	 * this is the cost that should be persisted in history.
	 */
	public getCumulativeTotalCost(): number {
		const metrics = getApiMetrics(this.combineMessages(this.clineMessages.slice(1)))
		return metrics.totalCost + this._deletedApiCost
	}

	/**
	 * add cost from deleted messages to the cumulative total.
	 * called by message deletion handlers to preserve true session cost.
	 */
	public addDeletedApiCost(cost: number): void {
		if (cost > 0) {
			this._deletedApiCost += cost
		}
	}
	// kilocod_change end

	public recordToolUsage(toolName: ToolName) {
		if (!this.toolUsage[toolName]) {
			this.toolUsage[toolName] = { attempts: 0, failures: 0 }
		}

		this.toolUsage[toolName].attempts++
	}

	public recordToolError(toolName: ToolName, error?: string) {
		if (!this.toolUsage[toolName]) {
			this.toolUsage[toolName] = { attempts: 0, failures: 0 }
		}

		this.toolUsage[toolName].failures++

		if (error) {
			this.emit(RooCodeEventName.TaskToolFailed, this.taskId, toolName, error)
		}
		TelemetryService.instance.captureEvent(TelemetryEventName.TOOL_ERROR, { toolName, error }) // kilocode_change
	}

	// Getters

	public get taskStatus(): TaskStatus {
		if (this.interactiveAsk) {
			return TaskStatus.Interactive
		}

		if (this.resumableAsk) {
			return TaskStatus.Resumable
		}

		if (this.idleAsk) {
			return TaskStatus.Idle
		}

		return TaskStatus.Running
	}

	public get taskAsk(): ClineMessage | undefined {
		return this.idleAsk || this.resumableAsk || this.interactiveAsk
	}

	public get queuedMessages(): QueuedMessage[] {
		return this.stoppedQueuedMessages ?? this.messageQueueService.messages // kilocode_change
	}

	// kilocode_change start: queued input survives a hung window, Reload Window or a closed panel.
	private queuedMessagesWrite: Promise<void> = Promise.resolve()

	/** Writes the current queue to the task directory; writes are serialized so the last state wins. */
	private persistQueuedMessages(): void {
		const snapshot = this.messageQueueService.messages.map((message) => ({
			...message,
			images: message.images ? [...message.images] : undefined,
		}))
		this.queuedMessagesWrite = this.queuedMessagesWrite
			.then(() => saveQueuedMessages(this.globalStoragePath, this.taskId, snapshot))
			.catch((error) => {
				console.error(`[Task ${this.taskId}] Failed to save queued messages:`, error)
			})
	}

	/** Waits for pending queue writes (used by tests and before the task is reopened). */
	public flushQueuedMessages(): Promise<void> {
		return this.queuedMessagesWrite
	}
	// kilocode_change end

	public get tokenUsage(): TokenUsage | undefined {
		if (this.tokenUsageSnapshot && this.tokenUsageSnapshotAt) {
			return this.tokenUsageSnapshot
		}

		this.tokenUsageSnapshot = this.getTokenUsage()
		this.tokenUsageSnapshotAt = this.clineMessages.at(-1)?.ts

		return this.tokenUsageSnapshot
	}

	public get cwd() {
		return this.workspacePath
	}

	/**
	 * Get the tool protocol locked to this task.
	 * Returns undefined only if the task hasn't been fully initialized yet.
	 *
	 * @see {@link _taskToolProtocol} for lifecycle details
	 */
	public get taskToolProtocol() {
		return this._taskToolProtocol
	}

	/**
	 * Provides convenient access to high-level message operations.
	 * Uses lazy initialization - the MessageManager is only created when first accessed.
	 * Subsequent accesses return the same cached instance.
	 *
	 * ## Important: Single Coordination Point
	 *
	 * **All MessageManager operations must go through this getter** rather than
	 * instantiating `new MessageManager(task)` directly. This ensures:
	 * - A single shared instance for consistent behavior
	 * - Centralized coordination of all rewind/message operations
	 * - Ability to add internal state or instrumentation in the future
	 *
	 * @example
	 * ```typescript
	 * // Correct: Use the getter
	 * await task.messageManager.rewindToTimestamp(ts)
	 *
	 * // Incorrect: Do NOT create new instances directly
	 * // const manager = new MessageManager(task) // Don't do this!
	 * ```
	 */
	get messageManager(): MessageManager {
		if (!this._messageManager) {
			this._messageManager = new MessageManager(this)
		}
		return this._messageManager
	}

	/**
	 * Broadcast browser session updates to the browser panel (if open)
	 */
	private broadcastBrowserSessionUpdate(): void {
		const provider = this.providerRef.deref()
		if (!provider) {
			return
		}

		try {
			const { BrowserSessionPanelManager } = require("../webview/BrowserSessionPanelManager")
			const panelManager = BrowserSessionPanelManager.getInstance(provider)

			// Get browser session messages
			const browserSessionStartIndex = this.clineMessages.findIndex(
				(m) =>
					m.ask === "browser_action_launch" ||
					(m.say === "browser_session_status" && m.text?.includes("opened")),
			)

			const browserSessionMessages =
				browserSessionStartIndex !== -1 ? this.clineMessages.slice(browserSessionStartIndex) : []

			const isBrowserSessionActive = this.browserSession?.isSessionActive() ?? false

			// Update the panel asynchronously
			panelManager.updateBrowserSession(browserSessionMessages, isBrowserSessionActive).catch((error: Error) => {
				console.error("Failed to broadcast browser session update:", error)
			})
		} catch (error) {
			// Silently fail if panel manager is not available
			console.debug("Browser panel not available for update:", error)
		}
	}

	/**
	 * Process any queued messages by dequeuing and submitting them.
	 * This ensures that queued user messages are sent when appropriate,
	 * preventing them from getting stuck in the queue.
	 *
	 * @param context - Context string for logging (e.g., the calling tool name)
	 */
	public processQueuedMessages(): void {
		// kilocode_change start - queued input is delivered only by the task itself.
		// It used to be removed from the queue and bounced through the webview, where
		// it was re-queued, sent while no question was pending (and then wiped by the
		// next ask), or dropped when the panel was not listening. Now it stays queued
		// and visible until ask() removes it and hands it to the model in one step:
		// immediately when a question that accepts text is pending (the wait loop
		// polls the queue), otherwise at the next such question.
		// kilocode_change end
	}
}
