import { isIntelligentTaskEnabled } from "@roo-code/types" // kilocode_change
import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react"
import { useDeepCompareEffect, useEvent } from "react-use"
import debounce from "debounce"
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso"
import removeMd from "remove-markdown"
import { VSCodeButton as Button } from "@vscode/webview-ui-toolkit/react" // kilocode_change: do not use rounded Roo buttons
import useSound from "use-sound"
import { LRUCache } from "lru-cache"
import { Trans } from "react-i18next"

import { useDebounceEffect } from "@src/utils/useDebounceEffect"
import { appendImages } from "@src/utils/imageUtils"

import type { ClineAsk, ClineSayTool, ClineMessage, ExtensionMessage, AudioType } from "@roo-code/types"

import { findLast } from "@roo/array"
import { safeJsonParse } from "@roo/core" // kilocode_change
import { SuggestionItem } from "@roo-code/types"
import { combineApiRequests } from "@roo/combineApiRequests"
import { combineCommandSequences } from "@roo/combineCommandSequences"
import { getApiMetrics } from "@roo/getApiMetrics"
import { getAllModes } from "@roo/modes"
import { ProfileValidator } from "@roo/ProfileValidator"
import { getLatestTodo } from "@roo/todo"

import { vscode } from "@src/utils/vscode"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import { useExtensionState } from "@src/context/ExtensionStateContext"
import { useSelectedModel } from "@src/components/ui/hooks/useSelectedModel"
// import RooHero from "@src/components/welcome/RooHero" // kilocode_change: unused
// import RooTips from "@src/components/welcome/RooTips" // kilocode_change: unused
import { StandardTooltip } from "@src/components/ui"

// import VersionIndicator from "../common/VersionIndicator" // kilocode_change: unused
// import { useTaskSearch } from "../history/useTaskSearch" // kilocode_change: unused
// import { CloudUpsellDialog } from "@src/components/cloud/CloudUpsellDialog" // kilocode_change: unused

import HistoryPreview from "../history/HistoryPreview"
import Announcement from "./Announcement"
import BrowserActionRow from "./BrowserActionRow"
import BrowserSessionStatusRow from "./BrowserSessionStatusRow"
import ChatRow from "./ChatRow"
import ChatHistorySearch from "./ChatHistorySearch" // kilocode_change
import { ActiveOperation } from "./kilocode/ActiveOperation" // kilocode_change
import { filterAgentActionRows } from "./kilocode/agentActionRows" // kilocode_change
import HistoryIconButton from "./HistoryIconButton" // kilocode_change
import { ChatTextArea } from "./ChatTextArea"
// import TaskHeader from "./TaskHeader"// kilocode_change
import KiloTaskHeader from "../kilocode/KiloTaskHeader" // kilocode_change
// kilocode_change: auto-approval is rendered once in BottomControls.
import BottomControls from "../kilocode/BottomControls" // kilocode_change
import SystemPromptWarning from "./SystemPromptWarning"
// import ProfileViolationWarning from "./ProfileViolationWarning" kilocode_change: unused
import { CheckpointWarning } from "./CheckpointWarning"
import { IdeaSuggestionsBox } from "../kilocode/chat/IdeaSuggestionsBox" // kilocode_change
import { QueuedMessages } from "./QueuedMessages"
import { ReviewScopeSelector, type ReviewScopeInfo } from "./ReviewScopeSelector" // kilocode_change: Review mode
import { buildDocLink } from "@/utils/docLinks"
// import DismissibleUpsell from "../common/DismissibleUpsell" // kilocode_change: unused
// import { useCloudUpsell } from "@src/hooks/useCloudUpsell" // kilocode_change: unused
// import { Cloud } from "lucide-react" // kilocode_change: unused

export interface ChatViewProps {
	isHidden: boolean
	showAnnouncement: boolean
	hideAnnouncement: () => void
}

export interface ChatViewRef {
	acceptInput: () => void
	focusInput: () => void // kilocode_change
}

export const MAX_IMAGES_PER_MESSAGE = 20 // This is the Anthropic limit.
// kilocode_change start: how long a chat may stay without any control before the stalled-task check.
export const STALLED_TASK_FIRST_CHECK_MS = 4_000
export const STALLED_TASK_RECHECK_MS = 10_000
// kilocode_change end

const isMac = navigator.platform.toUpperCase().indexOf("MAC") >= 0

// kilocode_change start: KiloLogo component
const KiloLogo = () => {
	const iconsBaseUri = (window as any).ICONS_BASE_URI || ""
	const isLightTheme =
		document.body.classList.contains("vscode-light") ||
		document.body.classList.contains("vscode-high-contrast-light")
	const iconFile = isLightTheme ? "kilo-light.svg" : "kilo-dark.svg"
	return (
		<div className="flex items-center justify-center" style={{ width: "56px", height: "56px", margin: "0 auto" }}>
			<img
				src={`${iconsBaseUri}/${iconFile}`}
				alt="IVOL Code"
				className="w-full h-full object-contain"
				style={{ opacity: 0.85 }}
			/>
		</div>
	)
}
// kilocode_change end

const ChatViewComponent: React.ForwardRefRenderFunction<ChatViewRef, ChatViewProps> = (
	{ isHidden, showAnnouncement, hideAnnouncement },
	ref,
) => {
	const isMountedRef = useRef(true)

	const [audioBaseUri] = useState(() => {
		const w = window as any
		return w.AUDIO_BASE_URI || ""
	})

	const { t } = useAppTranslation()
	const modeShortcutText = `${isMac ? "⌘" : "Ctrl"} + . ${t("chat:forNextMode")}, ${isMac ? "⌘" : "Ctrl"} + Shift + . ${t("chat:forPreviousMode")}`

	const {
		clineMessages: messages,
		currentTaskItem,
		currentTaskId, // kilocode_change
		chatHistoryPage, // kilocode_change
		currentTaskTokenUsage, // kilocode_change
		currentTaskTodos,
		currentTaskCumulativeCost, // kilocode_change
		taskHistoryFullLength, // kilocode_change
		taskHistoryVersion, // kilocode_change
		apiConfiguration,
		taskDocumentSettings, // kilocode_change: only supported hosts may prepare the experimental persistent task file.
		organizationAllowList,
		mode,
		setMode,
		alwaysAllowModeSwitch,
		enableCheckpoints, // kilocode_change
		customModes,
		hasSystemPromptOverride,
		historyPreviewCollapsed, // kilocode_change
		soundEnabled,
		soundVolume,
		// cloudIsAuthenticated, // kilocode_change
		messageQueue = [],
		sendMessageOnEnter, // kilocode_change
		isBrowserSessionActive,
		currentTaskOperation, // kilocode_change
	} = useExtensionState()
	// kilocode_change start: manual requests use saved extension state, never an unsaved settings draft.
	const intelligentTaskEnabled =
		taskDocumentSettings?.supported === true && isIntelligentTaskEnabled(apiConfiguration?.intelligentTaskEnabled)
	const contextMemoryMode = intelligentTaskEnabled ? "task" : "standard"
	// kilocode_change end

	const messagesRef = useRef(messages)
	// kilocode_change start: progress may arrive after switching tasks or cancelling an old request.
	const currentTaskIdRef = useRef(currentTaskItem?.id)
	useEffect(() => {
		currentTaskIdRef.current = currentTaskItem?.id
	}, [currentTaskItem?.id])
	// kilocode_change end

	useEffect(() => {
		messagesRef.current = messages
	}, [messages])

	// Leaving this less safe version here since if the first message is not a
	// task, then the extension is in a bad state and needs to be debugged (see
	// Cline.abort).
	const task = useMemo(() => messages.at(0), [messages])

	// kilocode_change start
	// Initialize expanded state based on the persisted setting (default to expanded if undefined)
	const [isExpanded, setIsExpanded] = useState(
		historyPreviewCollapsed === undefined ? true : !historyPreviewCollapsed,
	)

	const toggleExpanded = useCallback(() => {
		const newState = !isExpanded
		setIsExpanded(newState)
		// Send message to extension to persist the new collapsed state
		vscode.postMessage({ type: "setHistoryPreviewCollapsed", bool: !newState })
	}, [isExpanded])
	// kilocode_change end

	const latestTodos = useMemo(() => {
		// First check if we have initial todos from the state (for new subtasks)
		if (currentTaskTodos && currentTaskTodos.length > 0) {
			// Check if there are any todo updates in messages
			const messageBasedTodos = getLatestTodo(messages)
			// If there are message-based todos, they take precedence (user has updated them)
			if (messageBasedTodos && messageBasedTodos.length > 0) {
				return messageBasedTodos
			}
			// Otherwise use the initial todos from state
			return currentTaskTodos
		}
		// Fall back to extracting from messages
		return getLatestTodo(messages)
	}, [messages, currentTaskTodos])

	// kilocode_change start: browsing history never replaces the live messages used by approvals.
	const [browsingHistory, setBrowsingHistory] = useState(false)
	const [searchHistory, setSearchHistory] = useState(false) // kilocode_change
	// kilocode_change start: shows commands/tool calls inline in the chat; survives task switches and reloads.
	const [showActionLog, setShowActionLog] = useState(() => {
		try {
			return localStorage.getItem("ivol.showActionLog") !== "0"
		} catch (error) {
			console.warn("Action log preference unavailable", error)
			return true
		}
	})
	const toggleActionLog = () =>
		setShowActionLog((value) => {
			try {
				localStorage.setItem("ivol.showActionLog", value ? "0" : "1")
			} catch (error) {
				console.warn("Action log preference not saved", error)
			}
			return !value
		})
	// kilocode_change end
	useEffect(() => setSearchHistory(false), [currentTaskId]) // kilocode_change
	useEffect(() => setBrowsingHistory(false), [currentTaskId])
	// kilocode_change: keep every loaded row until execution resumes, not just one page.
	const [historyRows, setHistoryRows] = useState<ClineMessage[]>([])
	const historySession = useRef(0)
	const historyRequestPage = useRef<typeof chatHistoryPage>(undefined)
	const latestRequestTs = messages.findLast((message) => message.say === "api_req_started")?.ts
	useEffect(() => {
		setBrowsingHistory(false)
		setHistoryRows([])
		historyRequestPage.current = undefined
		historySession.current += 1
	}, [currentTaskId, latestRequestTs])
	const transcriptMessages = browsingHistory ? historyRows : messages.slice(1)
	// Approval/usage logic keeps using the live list; rendering uses the same pipeline for both.
	const modifiedMessages = useMemo(() => combineApiRequests(combineCommandSequences(messages.slice(1))), [messages])
	const transcriptRows = useMemo(
		() => combineApiRequests(combineCommandSequences(transcriptMessages)),
		[transcriptMessages],
	)
	// kilocode_change: reaching the top only loads history after an explicit upward gesture.
	const historyAtTop = useRef(false)
	const historyUpwardGesture = useRef(false)
	const historyRequestPending = useRef(false)
	const historyDirection = useRef<"before" | "after" | "pinned">("before")
	useEffect(() => {
		if (
			!historyRequestPending.current ||
			!chatHistoryPage ||
			chatHistoryPage.taskId !== currentTaskId ||
			chatHistoryPage === historyRequestPage.current
		)
			return
		historyRequestPending.current = false
		historyUpwardGesture.current = false
		setHistoryRows((previous) => {
			if (historyDirection.current === "pinned") return chatHistoryPage.messages
			const rows = new Map(previous.map((row) => [row.ts, row]))
			for (const row of chatHistoryPage.messages) rows.set(row.ts, row)
			return [...rows.values()].sort((a, b) => a.ts - b.ts)
		})
	}, [currentTaskId, chatHistoryPage])
	useEffect(() => {
		historyAtTop.current = false
		historyRequestPending.current = false
	}, [currentTaskId, latestRequestTs])
	const requestHistory = (direction: "before" | "after" | "pinned") => {
		if (!currentTaskId || historyRequestPending.current) return
		const page = browsingHistory && chatHistoryPage?.taskId === currentTaskId ? chatHistoryPage : undefined
		if (direction === "before" && (page ? page.before === undefined : messages.length < 81)) return
		historyRequestPending.current = true
		historyUpwardGesture.current = false
		historyDirection.current = direction
		historyRequestPage.current = chatHistoryPage
		if (!browsingHistory || direction === "pinned") {
			setHistoryRows(direction === "pinned" ? [] : messages.slice(1))
		}
		setBrowsingHistory(true)
		vscode.postMessage({
			type: "loadChatHistoryPage",
			chatHistoryRequest: {
				taskId: currentTaskId,
				before: direction === "before" ? (page?.before ?? messages[1]?.ts) : undefined,
				after: direction === "after" ? page?.after : undefined,
				pinnedOnly: direction === "pinned" || page?.pinnedOnly,
			},
		})
	}
	// kilocode_change end

	// Has to be after api_req_finished are all reduced into api_req_started messages.
	// kilocode_change start
	const apiMetrics = useMemo(() => {
		const metrics = currentTaskTokenUsage ?? getApiMetrics(modifiedMessages) // kilocode_change
		// use cumulative cost from backend if available, otherwise fall back to calculated cost
		if (currentTaskCumulativeCost !== undefined) {
			return {
				...metrics,
				totalCost: currentTaskCumulativeCost,
			}
		}
		return metrics
	}, [modifiedMessages, currentTaskCumulativeCost, currentTaskTokenUsage])
	// kilocode_change end

	const [inputValue, setInputValue] = useState("")
	const inputValueRef = useRef(inputValue)
	const textAreaRef = useRef<HTMLTextAreaElement>(null)
	const [sendingDisabled, setSendingDisabled] = useState(false)
	const [selectedImages, setSelectedImages] = useState<string[]>([])

	// We need to hold on to the ask because useEffect > lastMessage will always
	// let us know when an ask comes in and handle it, but by the time
	// handleMessage is called, the last message might not be the ask anymore
	// (it could be a say that followed).
	const [clineAsk, setClineAsk] = useState<ClineAsk | undefined>(undefined)
	const [enableButtons, setEnableButtons] = useState<boolean>(false)
	const [primaryButtonText, setPrimaryButtonText] = useState<string | undefined>(undefined)
	const [secondaryButtonText, setSecondaryButtonText] = useState<string | undefined>(undefined)
	const [didClickCancel, setDidClickCancel] = useState(false)
	const [operationExpanded, setOperationExpanded] = useState(false) // kilocode_change
	const virtuosoRef = useRef<VirtuosoHandle>(null)
	const [expandedRows, setExpandedRows] = useState<Record<number, boolean>>({})
	// kilocode_change: newly fetched historical blocks always arrive collapsed.
	useEffect(() => {
		if (!browsingHistory || !chatHistoryPage || chatHistoryPage.taskId !== currentTaskId) return
		setExpandedRows((previous) => {
			const next = { ...previous }
			for (const row of chatHistoryPage.messages) delete next[row.ts]
			return next
		})
	}, [chatHistoryPage, currentTaskId, browsingHistory])
	const prevExpandedRowsRef = useRef<Record<number, boolean>>()
	const scrollContainerRef = useRef<HTMLDivElement>(null)
	const stickyFollowRef = useRef<boolean>(false)
	const [showScrollToBottom, setShowScrollToBottom] = useState(false)
	const [isAtBottom, setIsAtBottom] = useState(false)
	const lastTtsRef = useRef<string>("")
	const [wasStreaming, setWasStreaming] = useState<boolean>(false)
	const [checkpointWarning, setCheckpointWarning] = useState<
		{ type: "WAIT_TIMEOUT" | "INIT_TIMEOUT"; timeout: number } | undefined
	>(undefined)
	const [isCondensing, setIsCondensing] = useState<boolean>(false)
	const [isPreparingContextHandoff, setIsPreparingContextHandoff] = useState(false) // kilocode_change
	const [preparingContextMemoryMode, setPreparingContextMemoryMode] =
		useState<ExtensionMessage["contextMemoryMode"]>(undefined) // kilocode_change: progress belongs to the operation, not later profile edits.
	const isManualContextManagementRef = useRef(false) // kilocode_change: release input even after a terminal row clears progress.
	const [showAnnouncementModal, setShowAnnouncementModal] = useState(false)
	const everVisibleMessagesTsRef = useRef<LRUCache<number, boolean>>(
		new LRUCache({
			max: 100,
			ttl: 1000 * 60 * 5,
		}),
	)
	const autoApproveTimeoutRef = useRef<NodeJS.Timeout | null>(null)
	const userRespondedRef = useRef<boolean>(false)
	const [currentFollowUpTs, setCurrentFollowUpTs] = useState<number | null>(null)
	// kilocode_change: keep map for `taskWithAggregatedCosts` updates (even if not currently displayed)
	const [_aggregatedCostsMap, setAggregatedCostsMap] = useState<
		Map<
			string,
			{
				totalCost: number
				ownCost: number
				childrenCost: number
			}
		>
	>(new Map())

	// kilocode_change start: Review mode state
	const [showReviewScopeSelector, setShowReviewScopeSelector] = useState(false)
	const [reviewScopeInfo, setReviewScopeInfo] = useState<ReviewScopeInfo | null>(null)
	// kilocode_change end: Review mode state

	// kilocode_change start: display-only filter that hides everything except frozen messages
	const [showFrozenOnly, setShowFrozenOnly] = useState(false)
	// kilocode_change end

	const clineAskRef = useRef(clineAsk)
	useEffect(() => {
		clineAskRef.current = clineAsk
	}, [clineAsk])

	// kilocode_change start: unused
	// const {
	// 	isOpen: isUpsellOpen,
	// 	openUpsell,
	// 	closeUpsell,
	// 	handleConnect,
	// } = useCloudUpsell({
	// 	autoOpenOnAuth: false,
	// })
	// kilocode_change end

	// Keep inputValueRef in sync with inputValue state
	useEffect(() => {
		inputValueRef.current = inputValue
	}, [inputValue])

	// Compute whether auto-approval is paused (user is typing in a followup)
	const isFollowUpAutoApprovalPaused = useMemo(() => {
		return !!(inputValue && inputValue.trim().length > 0 && clineAsk === "followup")
	}, [inputValue, clineAsk])

	// Cancel auto-approval timeout when user starts typing
	useEffect(() => {
		// Only send cancel if there's actual input (user is typing)
		// and we have a pending follow-up question
		if (isFollowUpAutoApprovalPaused) {
			vscode.postMessage({ type: "cancelAutoApproval" })
		}
	}, [isFollowUpAutoApprovalPaused])

	useEffect(() => {
		isMountedRef.current = true
		return () => {
			isMountedRef.current = false
		}
	}, [])

	const isProfileDisabled = useMemo(
		() => !!apiConfiguration && !ProfileValidator.isProfileAllowed(apiConfiguration, organizationAllowList),
		[apiConfiguration, organizationAllowList],
	)

	// UI layout depends on the last 2 messages (since it relies on the content
	// of these messages, we are deep comparing) i.e. the button state after
	// hitting button sets enableButtons to false,  and this effect otherwise
	// would have to true again even if messages didn't change.
	const lastMessage = useMemo(() => messages.at(-1), [messages])
	const secondLastMessage = useMemo(() => messages.at(-2), [messages])

	const volume = typeof soundVolume === "number" ? soundVolume : 0.5
	const [playNotification] = useSound(`${audioBaseUri}/notification.wav`, { volume, soundEnabled })
	const [playCelebration] = useSound(`${audioBaseUri}/celebration.wav`, { volume, soundEnabled })
	const [playProgressLoop] = useSound(`${audioBaseUri}/progress_loop.wav`, { volume, soundEnabled })

	const playSound = useCallback(
		(audioType: AudioType) => {
			if (!soundEnabled) {
				return
			}

			switch (audioType) {
				case "notification":
					playNotification()
					break
				case "celebration":
					playCelebration()
					break
				case "progress_loop":
					playProgressLoop()
					break
				default:
					console.warn(`Unknown audio type: ${audioType}`)
			}
		},
		[soundEnabled, playNotification, playCelebration, playProgressLoop],
	)

	function playTts(text: string) {
		vscode.postMessage({ type: "playTts", text })
	}

	useDeepCompareEffect(() => {
		// if last message is an ask, show user ask UI
		// kilocode_change: completed tasks stay open for review and feedback until explicit navigation.
		if (lastMessage) {
			switch (lastMessage.type) {
				case "ask":
					// Reset user response flag when a new ask arrives to allow auto-approval
					userRespondedRef.current = false
					const isPartial = lastMessage.partial === true
					switch (lastMessage.ask) {
						case "api_req_failed":
							playSound("progress_loop")
							setSendingDisabled(true)
							setClineAsk("api_req_failed")
							setEnableButtons(true)
							setPrimaryButtonText(t("chat:retry.title"))
							setSecondaryButtonText(t("chat:startNewTask.title"))
							break
						case "mistake_limit_reached":
							playSound("progress_loop")
							setSendingDisabled(false)
							setClineAsk("mistake_limit_reached")
							setEnableButtons(true)
							setPrimaryButtonText(t("chat:proceedAnyways.title"))
							setSecondaryButtonText(t("chat:startNewTask.title"))
							break
						case "followup":
							setSendingDisabled(isPartial)
							setClineAsk("followup")
							// setting enable buttons to `false` would trigger a focus grab when
							// the text area is enabled which is undesirable.
							// We have no buttons for this tool, so no problem having them "enabled"
							// to workaround this issue.  See #1358.
							setEnableButtons(true)
							setPrimaryButtonText(undefined)
							setSecondaryButtonText(undefined)
							break
						case "tool":
							setSendingDisabled(isPartial)
							setClineAsk("tool")
							setEnableButtons(!isPartial)
							const tool = safeJsonParse<ClineSayTool>(lastMessage.text || "{}") ?? ({} as ClineSayTool) // kilocode_change: streamed previews may contain incomplete JSON.
							switch (tool.tool) {
								case "editedExistingFile":
								case "appliedDiff":
								case "newFileCreated":
								case "generateImage":
									setPrimaryButtonText(t("chat:save.title"))
									setSecondaryButtonText(t("chat:reject.title"))
									break
								case "finishTask":
									setPrimaryButtonText(t("chat:completeSubtaskAndReturn"))
									setSecondaryButtonText(undefined)
									break
								case "readFile":
									if (tool.batchFiles && Array.isArray(tool.batchFiles)) {
										setPrimaryButtonText(t("chat:read-batch.approve.title"))
										setSecondaryButtonText(t("chat:read-batch.deny.title"))
									} else {
										setPrimaryButtonText(t("chat:approve.title"))
										setSecondaryButtonText(t("chat:reject.title"))
									}
									break
								default:
									setPrimaryButtonText(t("chat:approve.title"))
									setSecondaryButtonText(t("chat:reject.title"))
									break
							}
							break
						case "browser_action_launch":
							setSendingDisabled(isPartial)
							setClineAsk("browser_action_launch")
							setEnableButtons(!isPartial)
							setPrimaryButtonText(t("chat:approve.title"))
							setSecondaryButtonText(t("chat:reject.title"))
							break
						case "command":
							setSendingDisabled(isPartial)
							setClineAsk("command")
							setEnableButtons(!isPartial)
							setPrimaryButtonText(t("chat:runCommand.title"))
							setSecondaryButtonText(t("chat:reject.title"))
							break
						case "command_output":
							setSendingDisabled(false)
							setClineAsk("command_output")
							setEnableButtons(true)
							setPrimaryButtonText(t("chat:proceedWhileRunning.title"))
							setSecondaryButtonText(t("chat:killCommand.title"))
							break
						case "use_mcp_server":
							setSendingDisabled(isPartial)
							setClineAsk("use_mcp_server")
							setEnableButtons(!isPartial)
							setPrimaryButtonText(t("chat:approve.title"))
							setSecondaryButtonText(t("chat:reject.title"))
							break
						case "completion_result":
							// Extension waiting for feedback, but we can just present a new task button.
							// Only play celebration sound if there are no queued messages.
							if (!isPartial && messageQueue.length === 0) {
								playSound("celebration")
							}
							setSendingDisabled(isPartial)
							setClineAsk("completion_result")
							setEnableButtons(!isPartial)
							setPrimaryButtonText(t("chat:startNewTask.title"))
							setSecondaryButtonText(undefined)
							break
						case "resume_task":
							setSendingDisabled(false)
							setClineAsk("resume_task")
							setEnableButtons(true)
							// For completed subtasks, show "Start New Task" instead of "Resume"
							// A subtask is considered completed if:
							// - It has a parentTaskId AND
							// - Its messages contain a completion_result (either ask or say)
							const isCompletedSubtask =
								currentTaskItem?.parentTaskId &&
								messages.some(
									(msg) => msg.ask === "completion_result" || msg.say === "completion_result",
								)
							if (isCompletedSubtask) {
								setPrimaryButtonText(t("chat:startNewTask.title"))
								setSecondaryButtonText(undefined)
							} else {
								setPrimaryButtonText(t("chat:resumeTask.title"))
								setSecondaryButtonText(t("chat:terminate.title"))
							}
							setDidClickCancel(false) // special case where we reset the cancel button state
							break
						case "resume_completed_task":
							setSendingDisabled(false)
							setClineAsk("resume_completed_task")
							setEnableButtons(true)
							setPrimaryButtonText(t("chat:startNewTask.title"))
							setSecondaryButtonText(undefined)
							setDidClickCancel(false)
							break
						// kilocode_change begin
						case "report_bug":
							if (!isPartial) {
								playSound("notification")
							}
							setSendingDisabled(isPartial)
							setClineAsk("report_bug")
							setEnableButtons(!isPartial)
							setPrimaryButtonText(t("chat:reportBug.title"))
							break
						case "condense":
							setSendingDisabled(isPartial)
							setClineAsk("condense")
							setEnableButtons(!isPartial)
							setPrimaryButtonText(t("kilocode:chat.condense.condenseConversation"))
							setSecondaryButtonText(undefined)
							break
						// kilocode_change end
					}
					break
				case "say":
					// Don't want to reset since there could be a "say" after
					// an "ask" while ask is waiting for response.
					switch (lastMessage.say) {
						case "api_req_retry_delayed":
						case "api_req_rate_limit_wait":
							setSendingDisabled(true)
							break
						case "api_req_started":
							// Clear button state when a new API request starts
							// This fixes buttons persisting when the task continues
							setSendingDisabled(true)
							setSelectedImages([])
							setClineAsk(undefined)
							setEnableButtons(false)
							setPrimaryButtonText(undefined)
							setSecondaryButtonText(undefined)
							break
						case "api_req_finished":
						case "error":
						case "text":
						case "browser_action":
						case "browser_action_result":
						case "command_output":
						case "mcp_server_request_started":
						case "mcp_server_response":
						case "completion_result":
							break
					}
					break
			}
		}
	}, [lastMessage, secondLastMessage])

	// Update button text when messages change (e.g., completion_result is added) for subtasks in resume_task state
	useEffect(() => {
		if (clineAsk === "resume_task" && currentTaskItem?.parentTaskId) {
			const hasCompletionResult = messages.some(
				(msg) => msg.ask === "completion_result" || msg.say === "completion_result",
			)
			if (hasCompletionResult) {
				setPrimaryButtonText(t("chat:startNewTask.title"))
				setSecondaryButtonText(undefined)
			}
		}
	}, [clineAsk, currentTaskItem?.parentTaskId, messages, t])

	useEffect(() => {
		if (messages.length === 0) {
			setSendingDisabled(false)
			setClineAsk(undefined)
			setEnableButtons(false)
			setPrimaryButtonText(undefined)
			setSecondaryButtonText(undefined)
		}
	}, [messages.length])

	useEffect(() => {
		// Reset UI states only when task changes
		setExpandedRows({})
		setDidClickCancel(false) // kilocode_change
		everVisibleMessagesTsRef.current.clear() // Clear for new task
		setCurrentFollowUpTs(null) // Clear follow-up answered state for new task
		setIsCondensing(false) // Reset condensing state when switching tasks
		setIsPreparingContextHandoff(false) // kilocode_change: never carry live preparation into another task.
		setPreparingContextMemoryMode(undefined) // kilocode_change
		isManualContextManagementRef.current = false // kilocode_change
		// Note: sendingDisabled is not reset here as it's managed by message effects

		// Clear any pending auto-approval timeout from previous task
		if (autoApproveTimeoutRef.current) {
			clearTimeout(autoApproveTimeoutRef.current)
			autoApproveTimeoutRef.current = null
		}
		// Reset user response flag for new task
		userRespondedRef.current = false
	}, [task?.ts])

	// kilocode_change start: completion/error rows are also authoritative if a progress event was missed.
	useEffect(() => {
		if (
			lastMessage &&
			!lastMessage.partial &&
			((lastMessage.say &&
				["condense_context", "condense_context_error", "error", "completion_result"].includes(
					lastMessage.say,
				)) ||
				(lastMessage.ask &&
					["api_req_failed", "resume_task", "resume_completed_task", "completion_result"].includes(
						lastMessage.ask,
					)))
		) {
			setIsPreparingContextHandoff(false)
			setPreparingContextMemoryMode(undefined)
			setIsCondensing(false)
			if (isManualContextManagementRef.current) {
				isManualContextManagementRef.current = false
				setSendingDisabled(false)
			}
		}
	}, [lastMessage])
	// kilocode_change end

	const taskTs = task?.ts

	// Request aggregated costs when task changes and has childIds
	useEffect(() => {
		if (taskTs && currentTaskItem?.childIds && currentTaskItem.childIds.length > 0) {
			vscode.postMessage({
				type: "getTaskWithAggregatedCosts",
				text: currentTaskItem.id,
			})
		}
	}, [taskTs, currentTaskItem?.id, currentTaskItem?.childIds])

	useEffect(() => {
		if (isHidden) {
			everVisibleMessagesTsRef.current.clear()
		}
	}, [isHidden])

	useEffect(() => {
		const cache = everVisibleMessagesTsRef.current
		return () => {
			cache.clear()
		}
	}, [])

	useEffect(() => {
		const prev = prevExpandedRowsRef.current
		let wasAnyRowExpandedByUser = false
		if (prev) {
			// Check if any row transitioned from false/undefined to true
			for (const [tsKey, isExpanded] of Object.entries(expandedRows)) {
				const ts = Number(tsKey)
				if (isExpanded && !(prev[ts] ?? false)) {
					wasAnyRowExpandedByUser = true
					break
				}
			}
		}

		// Expanding a row indicates the user is browsing; disable sticky follow
		if (wasAnyRowExpandedByUser) {
			stickyFollowRef.current = false
		}

		prevExpandedRowsRef.current = expandedRows // Store current state for next comparison
	}, [expandedRows])

	const isStreaming = useMemo(() => {
		// kilocode_change: a retry/resume prompt is terminal UI state, even when the request
		// before it ended with a partial retry/error marker. This guard does not
		// depend on the button-state effect having run yet, so a restored task can
		// never briefly turn its Resume action into a false Cancel action.
		const latestMessage = messages.at(-1)
		// kilocode_change: preparation decisions wait inside an unfinished API request.
		if (
			latestMessage?.ask === "followup" &&
			latestMessage.partial !== true &&
			latestMessage.isAnswered !== true &&
			safeJsonParse<{ contextPreparationDecision?: boolean }>(latestMessage.text)?.contextPreparationDecision ===
				true
		)
			return false
		// kilocode_change: after the decision, summary streaming has no ordinary chat chunks.
		if (isCondensing) return true
		if (
			latestMessage?.type === "ask" &&
			(latestMessage.ask === "resume_task" ||
				latestMessage.ask === "resume_completed_task" ||
				latestMessage.ask === "api_req_failed") &&
			latestMessage.partial !== true
		) {
			return false
		}

		// Checking clineAsk isn't enough since messages effect may be called
		// again for a tool for example, set clineAsk to its value, and if the
		// next message is not an ask then it doesn't reset. This is likely due
		// to how much more often we're updating messages as compared to before,
		// and should be resolved with optimizations as it's likely a rendering
		// bug. But as a final guard for now, the cancel button will show if the
		// last message is not an ask.
		const isLastAsk = !!modifiedMessages.at(-1)?.ask

		const isToolCurrentlyAsking =
			isLastAsk && clineAsk !== undefined && enableButtons && primaryButtonText !== undefined

		if (isToolCurrentlyAsking) {
			return false
		}

		const lastModifiedMessage = modifiedMessages.at(-1)
		const isLastMessagePartial = lastModifiedMessage?.partial === true
		const lastApiReqStarted = findLast(
			modifiedMessages,
			(message: ClineMessage) => message.say === "api_req_started",
		)
		const lastApiReqInfo =
			lastApiReqStarted?.text !== null && lastApiReqStarted?.text !== undefined
				? (JSON.parse(lastApiReqStarted.text) as { cost?: number; cancelReason?: string })
				: undefined

		if (isLastMessagePartial) {
			if (
				(lastModifiedMessage?.say === "api_req_retry_delayed" ||
					lastModifiedMessage?.say === "api_req_rate_limit_wait") &&
				lastApiReqInfo?.cancelReason !== undefined
			) {
				return false
			}

			return true
		}

		if (lastApiReqInfo?.cost === undefined && lastApiReqInfo?.cancelReason === undefined && lastApiReqStarted) {
			return true // API request has not finished yet.
		}

		return false
	}, [messages, modifiedMessages, clineAsk, enableButtons, primaryButtonText, isCondensing])

	// kilocode_change: new tasks and completed runs never reopen the panel automatically.
	const operationActive = !!task && (!!currentTaskOperation || isStreaming)
	useEffect(() => {
		if (!operationActive) setOperationExpanded(false)
	}, [operationActive])
	useEffect(() => setOperationExpanded(false), [currentTaskId])

	// kilocode_change start: a chat left with no question, no request and no Stop asks the
	// extension whether the task is really stalled; only then it offers to reopen the task.
	const [stalledTaskOffer, setStalledTaskOffer] = useState(false)
	// The extension works with no question pending while this chat shows no controls.
	const [workingTaskStop, setWorkingTaskStop] = useState(false)
	const chatWithoutControls =
		!!task &&
		!!currentTaskItem?.id &&
		!clineAsk &&
		!isStreaming &&
		!enableButtons &&
		!primaryButtonText &&
		!secondaryButtonText &&
		!isCondensing &&
		!isPreparingContextHandoff &&
		!currentTaskOperation
	const stalledCheckTaskId = chatWithoutControls ? currentTaskItem?.id : undefined
	useEffect(() => {
		setStalledTaskOffer(false)
		setWorkingTaskStop(false)
		if (!stalledCheckTaskId) return
		const check = () => vscode.postMessage({ type: "checkTaskActivity", text: stalledCheckTaskId })
		const first = setTimeout(check, STALLED_TASK_FIRST_CHECK_MS)
		const repeat = setInterval(check, STALLED_TASK_RECHECK_MS)
		return () => {
			clearTimeout(first)
			clearInterval(repeat)
		}
	}, [stalledCheckTaskId, messages.length, lastMessage?.ts])
	const showRecoverTask = stalledTaskOffer && chatWithoutControls
	const showWorkingTaskStop = workingTaskStop && chatWithoutControls && !showRecoverTask
	// kilocode_change end

	const markFollowUpAsAnswered = useCallback(() => {
		const lastFollowUpMessage = messagesRef.current.findLast((msg: ClineMessage) => msg.ask === "followup")
		if (lastFollowUpMessage) {
			setCurrentFollowUpTs(lastFollowUpMessage.ts)
		}
	}, [])

	const handleChatReset = useCallback(() => {
		// Clear any pending auto-approval timeout
		if (autoApproveTimeoutRef.current) {
			clearTimeout(autoApproveTimeoutRef.current)
			autoApproveTimeoutRef.current = null
		}
		// Reset user response flag for new message
		userRespondedRef.current = false

		// Only reset message-specific state, preserving mode.
		setInputValue("")
		setSendingDisabled(true)
		setSelectedImages([])
		setClineAsk(undefined)
		setEnableButtons(false)
		// Do not reset mode here as it should persist.
		// setPrimaryButtonText(undefined)
		// setSecondaryButtonText(undefined)
	}, [])

	/**
	 * Handles sending messages to the extension
	 * @param text - The message text to send
	 * @param images - Array of image data URLs to send with the message
	 */
	const handleSendMessage = useCallback(
		(text: string, images: string[]) => {
			text = text.trim()

			if (text || images.length > 0) {
				// kilocode_change start: an explicit preparation decision must bypass the queue,
				// including previously queued messages, which cannot authorize compression.
				const latest = messagesRef.current.at(-1)
				if (
					latest?.ask === "followup" &&
					latest.partial !== true &&
					!latest.isAnswered &&
					safeJsonParse<{ contextPreparationDecision?: boolean }>(latest.text)?.contextPreparationDecision ===
						true
				) {
					userRespondedRef.current = true
					vscode.postMessage({ type: "askResponse", askResponse: "messageResponse", text, images })
					handleChatReset()
					return
				}
				// kilocode_change end
				// Queue message if:
				// - Task is busy (sendingDisabled)
				// - API request in progress (isStreaming)
				// - Queue has items (preserve message order during drain)
				if (
					sendingDisabled ||
					isStreaming ||
					(currentTaskOperation && !clineAskRef.current) ||
					messageQueue.length > 0
				) {
					// kilocode_change
					try {
						console.log("queueMessage", text, images)
						vscode.postMessage({ type: "queueMessage", text, images })
						setInputValue("")
						setSelectedImages([])
					} catch (error) {
						console.error(
							`Failed to queue message: ${error instanceof Error ? error.message : String(error)}`,
						)
					}

					return
				}

				// Mark that user has responded - this prevents any pending auto-approvals.
				userRespondedRef.current = true

				if (messagesRef.current.length === 0) {
					vscode.postMessage({ type: "newTask", text, images })
				} else if (clineAskRef.current) {
					if (clineAskRef.current === "followup") {
						markFollowUpAsAnswered()
					}

					// Use clineAskRef.current
					switch (
						clineAskRef.current // Use clineAskRef.current
					) {
						case "followup":
						case "tool":
						case "browser_action_launch":
						case "command": // User can provide feedback to a tool or command use.
						case "command_output": // User can send input to command stdin.
						case "use_mcp_server":
						case "completion_result": // If this happens then the user has feedback for the completion result.
						case "resume_task":
						case "resume_completed_task":
						case "mistake_limit_reached":
							vscode.postMessage({
								type: "askResponse",
								askResponse: "messageResponse",
								text,
								images,
							})
							break
						// There is no other case that a textfield should be enabled.
					}
				} else {
					// This is a new message in an ongoing task.
					vscode.postMessage({ type: "askResponse", askResponse: "messageResponse", text, images })
				}

				handleChatReset()
			}
		},
		[
			handleChatReset,
			markFollowUpAsAnswered,
			sendingDisabled,
			isStreaming,
			currentTaskOperation,
			messageQueue.length,
		], // kilocode_change
	)

	const handleSetChatBoxMessage = useCallback(
		(text: string, images: string[]) => {
			// Avoid nested template literals by breaking down the logic
			let newValue = text

			if (inputValue !== "") {
				newValue = inputValue + " " + text
			}

			setInputValue(newValue)
			setSelectedImages([...selectedImages, ...images])
		},
		[inputValue, selectedImages],
	)

	const startNewTask = useCallback(() => vscode.postMessage({ type: "clearTask" }), [])

	// This logic depends on the useEffect[messages] above to set clineAsk,
	// after which buttons are shown and we then send an askResponse to the
	// extension.
	const handlePrimaryButtonClick = useCallback(
		(text?: string, images?: string[], explicitlyStartNewTask = false) => {
			// kilocode_change start: approval shortcuts are not navigation commands. Also reject a
			// stale callback when an incremental message has already changed the pending ask/task.
			const currentAsk = clineAskRef.current
			const pendingMessage = messagesRef.current.findLast(
				(message) => message.type === "ask" || message.say === "api_req_started",
			)
			if (
				!currentAsk ||
				currentAsk !== clineAsk ||
				currentTaskIdRef.current !== currentTaskItem?.id ||
				pendingMessage?.type !== "ask" ||
				pendingMessage.ask !== currentAsk ||
				pendingMessage.partial === true
			) {
				return
			}
			const isCompletedTask =
				currentAsk === "completion_result" ||
				currentAsk === "resume_completed_task" ||
				(currentAsk === "resume_task" &&
					!!currentTaskItem?.parentTaskId &&
					messagesRef.current.some(
						(message) => message.ask === "completion_result" || message.say === "completion_result",
					))
			if (isCompletedTask) {
				if (explicitlyStartNewTask) {
					startNewTask()
				} else if (text?.trim() || images?.length) {
					handleSendMessage(text ?? "", images ?? [])
				}
				return
			}
			if (explicitlyStartNewTask) {
				return
			}
			// kilocode_change end
			// Mark that user has responded
			userRespondedRef.current = true

			const trimmedInput = text?.trim()

			switch (
				currentAsk // kilocode_change: use the verified current ask, not an old approval closure.
			) {
				case "api_req_failed":
				case "command":
				case "tool":
				case "browser_action_launch":
				case "use_mcp_server":
				case "mistake_limit_reached":
				case "report_bug":
					// Only send text/images if they exist
					if (trimmedInput || (images && images.length > 0)) {
						vscode.postMessage({
							type: "askResponse",
							askResponse: "yesButtonClicked",
							text: trimmedInput,
							images: images,
						})
						// Clear input state after sending
						setInputValue("")
						setSelectedImages([])
					} else {
						vscode.postMessage({ type: "askResponse", askResponse: "yesButtonClicked" })
					}
					break
				case "resume_task":
					// kilocode_change: completed subtasks were handled above without automatic navigation.
					if (trimmedInput || (images && images.length > 0)) {
						vscode.postMessage({
							type: "askResponse",
							askResponse: "yesButtonClicked",
							text: trimmedInput,
							images: images,
						})
						setInputValue("")
						setSelectedImages([])
					} else {
						vscode.postMessage({ type: "askResponse", askResponse: "yesButtonClicked" })
					}
					break
				case "command_output":
					vscode.postMessage({ type: "terminalOperation", terminalOperation: "continue" })
					break
				// kilocode_change start
				case "condense":
					vscode.postMessage({
						type: "condense",
						text: pendingMessage.text,
					})
					break
				default:
					return
				// kilocode_change end
			}

			clineAskRef.current = undefined // kilocode_change: do not replay approval before the state effect runs.
			setSendingDisabled(true)
			setClineAsk(undefined)
			setEnableButtons(false)
			setPrimaryButtonText(undefined)
			setSecondaryButtonText(undefined)
		},
		[clineAsk, startNewTask, handleSendMessage, currentTaskItem?.id, currentTaskItem?.parentTaskId], // kilocode_change
	)

	const handleSecondaryButtonClick = useCallback(
		(text?: string, images?: string[]) => {
			// Mark that user has responded
			userRespondedRef.current = true

			const trimmedInput = text?.trim()

			if (isStreaming) {
				vscode.postMessage({ type: "cancelTask" })
				setDidClickCancel(true)
				return
			}

			switch (clineAsk) {
				case "api_req_failed":
				case "mistake_limit_reached":
				case "resume_task":
					startNewTask()
					break
				case "command":
				case "tool":
				case "browser_action_launch":
				case "use_mcp_server":
					// Only send text/images if they exist
					if (trimmedInput || (images && images.length > 0)) {
						vscode.postMessage({
							type: "askResponse",
							askResponse: "noButtonClicked",
							text: trimmedInput,
							images: images,
						})
						// Clear input state after sending
						setInputValue("")
						setSelectedImages([])
					} else {
						// Responds to the API with a "This operation failed" and lets it try again
						vscode.postMessage({ type: "askResponse", askResponse: "noButtonClicked" })
					}
					break
				case "command_output":
					vscode.postMessage({ type: "terminalOperation", terminalOperation: "abort" })
					break
			}
			setSendingDisabled(true)
			setClineAsk(undefined)
			setEnableButtons(false)
		},
		[clineAsk, startNewTask, isStreaming],
	)

	const handleTaskCloseButtonClick = useCallback(() => startNewTask(), [startNewTask]) // kilocode_change

	const { info: model } = useSelectedModel(apiConfiguration)

	const selectImages = useCallback(() => vscode.postMessage({ type: "selectImages" }), [])

	const shouldDisableImages = !model?.supportsImages || selectedImages.length >= MAX_IMAGES_PER_MESSAGE

	const handleMessage = useCallback(
		(e: MessageEvent) => {
			const message: ExtensionMessage = e.data
			// kilocode_change start: a late old-task event must not change the current task's controls.
			// New tasks can receive progress before their history item is populated; keep that path working.
			if (
				["contextHandoffStarted", "condenseTaskContextStarted", "condenseTaskContextResponse"].includes(
					message.type,
				) &&
				currentTaskIdRef.current &&
				message.text !== currentTaskIdRef.current
			) {
				return
			}
			// kilocode_change end

			switch (message.type) {
				case "action":
					switch (message.action!) {
						case "didBecomeVisible":
							if (!isHidden && !sendingDisabled && !enableButtons) {
								textAreaRef.current?.focus()
							}
							break
						case "focusInput":
							textAreaRef.current?.focus()
							break
					}
					break
				case "selectedImages":
					// Only handle selectedImages if it's not for editing context
					// When context is "edit", ChatRow will handle the images
					if (message.context !== "edit") {
						setSelectedImages((prevImages: string[]) =>
							appendImages(prevImages, message.images, MAX_IMAGES_PER_MESSAGE),
						)
					}
					break
				case "invoke":
					switch (message.invoke!) {
						case "newChat":
							handleChatReset()
							break
						case "sendMessage":
							handleSendMessage(message.text ?? "", message.images ?? [])
							break
						case "setChatBoxMessage":
							handleSetChatBoxMessage(message.text ?? "", message.images ?? [])
							break
						case "primaryButtonClick":
							handlePrimaryButtonClick(message.text ?? "", message.images ?? [])
							break
						case "secondaryButtonClick":
							handleSecondaryButtonClick(message.text ?? "", message.images ?? [])
							break
					}
					break
				// kilocode_change start: file generation is a separate operation, not condensation.
				case "contextHandoffStarted":
					if (message.text) {
						setPreparingContextMemoryMode(
							(previous) => message.contextMemoryMode ?? previous ?? contextMemoryMode,
						)
						setIsPreparingContextHandoff(true)
						setIsCondensing(false)
					}
					break
				// kilocode_change end
				case "condenseTaskContextStarted":
					// kilocode_change: task ownership is checked above for manual and automatic progress.
					if (message.text) {
						setIsPreparingContextHandoff(false) // kilocode_change: file has been saved and verified.
						setPreparingContextMemoryMode(undefined) // kilocode_change
						setIsCondensing(true)
						// Note: sendingDisabled is only set for manual condensation via handleCondenseContext
						// Automatic condensation doesn't disable sending since the task is already running
					}
					break
				case "condenseTaskContextResponse":
					// kilocode_change: only the current task may finish progress or release manual input.
					if (message.text) {
						if (isManualContextManagementRef.current) {
							setSendingDisabled(false)
						}
						isManualContextManagementRef.current = false // kilocode_change
						setIsCondensing(false)
						setIsPreparingContextHandoff(false) // kilocode_change
						setPreparingContextMemoryMode(undefined) // kilocode_change
					}
					break
				case "checkpointInitWarning":
					setCheckpointWarning(message.checkpointWarning)
					break
				case "interactionRequired":
					playSound("notification")
					break
				// kilocode_change start
				case "taskActivity":
					if (message.taskActivity && message.taskActivity.taskId === currentTaskIdRef.current) {
						setStalledTaskOffer(message.taskActivity.stalled)
						setWorkingTaskStop(message.taskActivity.working === true)
					}
					break
				// kilocode_change end
				case "taskWithAggregatedCosts":
					if (message.text && message.aggregatedCosts) {
						setAggregatedCostsMap(
							(prev: Map<string, { totalCost: number; ownCost: number; childrenCost: number }>) => {
								const newMap = new Map(prev)
								newMap.set(message.text!, message.aggregatedCosts!)
								return newMap
							},
						)
					}
					break
				// kilocode_change start: Review mode
				case "askReviewScope":
					setReviewScopeInfo(message.reviewScopeInfo ?? null)
					setShowReviewScopeSelector(true)
					break
				// kilocode_change end: Review mode
			}
			// textAreaRef.current is not explicitly required here since React
			// guarantees that ref will be stable across re-renders, and we're
			// not using its value but its reference.
		},
		[
			isHidden,
			sendingDisabled,
			enableButtons,
			handleChatReset,
			handleSendMessage,
			handleSetChatBoxMessage,
			handlePrimaryButtonClick,
			handleSecondaryButtonClick,
			setCheckpointWarning,
			playSound,
			contextMemoryMode, // kilocode_change: only the fallback for older progress messages without explicit mode.
		],
	)

	useEvent("message", handleMessage)

	const visibleMessages = useMemo(() => {
		// Pre-compute checkpoint hashes that have associated user messages for O(1) lookup
		const userMessageCheckpointHashes = new Set<string>()
		transcriptRows.forEach((msg) => {
			if (
				msg.say === "user_feedback" &&
				msg.checkpoint &&
				(msg.checkpoint as any).type === "user_message" &&
				(msg.checkpoint as any).hash
			) {
				userMessageCheckpointHashes.add((msg.checkpoint as any).hash)
			}
		})

		// Remove the 500-message limit to prevent array index shifting
		// Virtuoso is designed to efficiently handle large lists through virtualization
		const newVisibleMessages = transcriptRows.filter((message) => {
			// Filter out checkpoint_saved messages that should be suppressed
			if (message.say === "checkpoint_saved") {
				// Check if this checkpoint has the suppressMessage flag set
				if (
					message.checkpoint &&
					typeof message.checkpoint === "object" &&
					"suppressMessage" in message.checkpoint &&
					message.checkpoint.suppressMessage
				) {
					return false
				}
				// Also filter out checkpoint messages associated with user messages (legacy behavior)
				if (message.text && userMessageCheckpointHashes.has(message.text)) {
					return false
				}
			}

			if (everVisibleMessagesTsRef.current.has(message.ts)) {
				const alwaysHiddenOnceProcessedAsk: ClineAsk[] = [
					"api_req_failed",
					"resume_task",
					"resume_completed_task",
				]
				const alwaysHiddenOnceProcessedSay = [
					"api_req_finished",
					"api_req_retried",
					"api_req_deleted",
					"mcp_server_request_started",
				]
				if (message.ask && alwaysHiddenOnceProcessedAsk.includes(message.ask)) return false
				if (message.say && alwaysHiddenOnceProcessedSay.includes(message.say)) return false
				if (message.say === "text" && (message.text ?? "") === "" && (message.images?.length ?? 0) === 0) {
					return false
				}
				return true
			}

			switch (message.ask) {
				case "completion_result":
					if (message.text === "") return false
					break
				case "api_req_failed":
				case "resume_task":
				case "resume_completed_task":
					return false
			}
			switch (message.say) {
				case "api_req_finished":
				case "api_req_retried":
				case "api_req_deleted":
					return false
				case "api_req_retry_delayed":
				case "api_req_rate_limit_wait":
					const last1 = transcriptRows.at(-1)
					const last2 = transcriptRows.at(-2)
					if (last1?.ask === "resume_task" && last2 === message) {
						return true
					} else if (message !== last1) {
						return false
					}
					break
				case "text":
					if ((message.text ?? "") === "" && (message.images?.length ?? 0) === 0) return false
					break
				case "mcp_server_request_started":
					return false
			}
			return true
		})

		const viewportStart = Math.max(0, newVisibleMessages.length - 100)
		newVisibleMessages
			.slice(viewportStart)
			.forEach((msg: ClineMessage) => everVisibleMessagesTsRef.current.set(msg.ts, true))

		return newVisibleMessages
	}, [transcriptRows])

	useEffect(() => {
		const cleanupInterval = setInterval(() => {
			const cache = everVisibleMessagesTsRef.current
			const currentMessageIds = new Set(modifiedMessages.map((m: ClineMessage) => m.ts))
			const viewportMessages = visibleMessages.slice(Math.max(0, visibleMessages.length - 100))
			const viewportMessageIds = new Set(viewportMessages.map((m: ClineMessage) => m.ts))

			cache.forEach((_value: boolean, key: number) => {
				if (!currentMessageIds.has(key) && !viewportMessageIds.has(key)) {
					cache.delete(key)
				}
			})
		}, 60000)

		return () => clearInterval(cleanupInterval)
	}, [modifiedMessages, visibleMessages])

	useDebounceEffect(
		() => {
			if (!isHidden && !sendingDisabled && !enableButtons) {
				textAreaRef.current?.focus()
			}
		},
		50,
		[isHidden, sendingDisabled, enableButtons],
	)

	useEffect(() => {
		// This ensures the first message is not read, future user messages are
		// labeled as `user_feedback`.
		if (lastMessage && messages.length > 1) {
			if (
				typeof lastMessage.text === "string" && // has text (must be string for startsWith)
				(lastMessage.say === "text" || lastMessage.say === "completion_result") && // is a text message
				!lastMessage.partial && // not a partial message
				typeof lastMessage.text === "string" && // kilocode_change: is a string
				!lastMessage.text.startsWith("{") // not a json object
			) {
				let text = lastMessage?.text || ""
				const mermaidRegex = /```mermaid[\s\S]*?```/g
				// remove mermaid diagrams from text
				text = text.replace(mermaidRegex, "")
				// remove markdown from text
				text = removeMd(text)

				// ensure message is not a duplicate of last read message
				if (text !== lastTtsRef.current) {
					try {
						playTts(text)
						lastTtsRef.current = text
					} catch (error) {
						console.error("Failed to execute text-to-speech:", error)
					}
				}
			}
		}

		// Update previous value.
		setWasStreaming(isStreaming)
	}, [isStreaming, lastMessage, wasStreaming, messages.length])

	// Compute current browser session messages for the top banner (not grouped into chat stream)
	// Find the FIRST browser session from the beginning to show ALL sessions
	const browserSessionStartIndex = useMemo(() => {
		for (let i = 0; i < messages.length; i++) {
			if (messages[i].ask === "browser_action_launch") {
				return i
			}
		}
		return -1
	}, [messages])

	const _browserSessionMessages = useMemo<ClineMessage[]>(() => {
		if (browserSessionStartIndex === -1) return []
		return messages.slice(browserSessionStartIndex)
	}, [browserSessionStartIndex, messages])

	// Show globe toggle only when in a task that has a browser session (active or inactive)
	const showBrowserDockToggle = useMemo(
		() => Boolean(task && (browserSessionStartIndex !== -1 || isBrowserSessionActive)),
		[task, browserSessionStartIndex, isBrowserSessionActive],
	)

	const isBrowserSessionMessage = useCallback((message: ClineMessage): boolean => {
		// Only the launch ask should be hidden from chat (it's shown in the drawer header)
		if (message.type === "ask" && message.ask === "browser_action_launch") {
			return true
		}
		// browser_action_result messages are paired with browser_action and should not appear independently
		if (message.type === "say" && message.say === "browser_action_result") {
			return true
		}
		return false
	}, [])

	const groupedMessages = useMemo(() => {
		// Only filter out the launch ask and result messages - browser actions appear in chat
		const result: ClineMessage[] = visibleMessages.filter((msg) => !isBrowserSessionMessage(msg))

		// kilocode_change start: only live synthetic rows spin; saved history remains static.
		if (!browsingHistory && isPreparingContextHandoff) {
			result.push({
				type: "say",
				say: "context_handoff",
				ts: Date.now(),
				partial: true,
				text:
					(preparingContextMemoryMode ?? contextMemoryMode) === "task"
						? JSON.stringify({ phase: "preparing", path: "CURRENT_TASK.md" })
						: undefined,
			})
		} else if (!browsingHistory && isCondensing) {
			// kilocode_change end
			result.push({
				type: "say",
				say: "condense_context",
				ts: Date.now(),
				partial: true,
			} as any)
		}
		return result
	}, [
		browsingHistory,
		isCondensing,
		isPreparingContextHandoff,
		visibleMessages,
		isBrowserSessionMessage,
		preparingContextMemoryMode,
		contextMemoryMode,
	]) // kilocode_change

	// kilocode_change start: "only frozen" is a pure display filter, it never touches history or context
	const frozenCount = useMemo(() => groupedMessages.filter((msg) => msg.pinned).length, [groupedMessages])

	// Turn the filter off by itself once the last frozen message is unfrozen, otherwise the chat looks empty.
	useEffect(() => {
		if (showFrozenOnly && frozenCount === 0) {
			setShowFrozenOnly(false)
		}
	}, [showFrozenOnly, frozenCount])

	const displayedMessages = useMemo(
		() =>
			showFrozenOnly
				? groupedMessages.filter((msg) => msg.pinned)
				: filterAgentActionRows(groupedMessages, showActionLog),
		[showFrozenOnly, groupedMessages, showActionLog],
	)
	// kilocode_change: inverse-list indices preserve the visible row when older rows are prepended.
	const historyAnchor = useRef({ taskId: currentTaskId, firstTs: undefined as number | undefined, index: 1_000_000 })
	if (historyAnchor.current.taskId !== currentTaskId || !browsingHistory) {
		historyAnchor.current = { taskId: currentTaskId, firstTs: displayedMessages[0]?.ts, index: 1_000_000 }
	} else if (historyAnchor.current.firstTs !== displayedMessages[0]?.ts) {
		const added = displayedMessages.findIndex((row) => row.ts === historyAnchor.current.firstTs)
		if (added > 0) historyAnchor.current.index -= added
		historyAnchor.current.firstTs = displayedMessages[0]?.ts
	}
	// kilocode_change end

	// scrolling

	const scrollToBottomSmooth = useMemo(
		() =>
			debounce(() => virtuosoRef.current?.scrollTo({ top: Number.MAX_SAFE_INTEGER, behavior: "smooth" }), 10, {
				immediate: true,
			}),
		[],
	)

	useEffect(() => {
		return () => {
			if (scrollToBottomSmooth && typeof (scrollToBottomSmooth as any).cancel === "function") {
				;(scrollToBottomSmooth as any).cancel()
			}
		}
	}, [scrollToBottomSmooth])

	const scrollToBottomAuto = useCallback(() => {
		virtuosoRef.current?.scrollTo({
			top: Number.MAX_SAFE_INTEGER,
			behavior: "auto", // Instant causes crash.
		})
	}, [])

	// kilocode_change start
	// Animated "blink" to highlight a specific message. Used by the TaskTimeline
	const highlightClearTimerRef = useRef<NodeJS.Timeout | undefined>()
	const [highlightedMessageIndex, setHighlightedMessageIndex] = useState<number | null>(null)
	const handleMessageClick = useCallback((index: number) => {
		setHighlightedMessageIndex(index)
		virtuosoRef.current?.scrollToIndex({ index, align: "end", behavior: "smooth" })

		// Clear existing timer if present
		if (highlightClearTimerRef.current) {
			clearTimeout(highlightClearTimerRef.current)
		}
		highlightClearTimerRef.current = setTimeout(() => {
			setHighlightedMessageIndex(null)
			highlightClearTimerRef.current = undefined
		}, 1000)
	}, [])

	// Cleanup highlight timer on unmount
	useEffect(() => {
		return () => {
			if (highlightClearTimerRef.current) {
				clearTimeout(highlightClearTimerRef.current)
			}
		}
	}, [])
	// kilocode_change end

	// kilocode_change: evict per-row UI state alongside the bounded transcript.
	useEffect(() => {
		const ids = new Set([...messages, ...(chatHistoryPage?.messages ?? [])].map((row) => String(row.ts)))
		setExpandedRows((previous) => {
			if (Object.keys(previous).every((id) => ids.has(id))) return previous
			return Object.fromEntries(Object.entries(previous).filter(([id]) => ids.has(id)))
		})
	}, [messages, chatHistoryPage])

	const handleSetExpandedRow = useCallback(
		(ts: number, expand?: boolean) => {
			setExpandedRows((prev: Record<number, boolean>) => ({
				...prev,
				[ts]: expand === undefined ? !prev[ts] : expand,
			}))
		},
		[setExpandedRows], // setExpandedRows is stable
	)

	// Scroll when user toggles certain rows.
	const toggleRowExpansion = useCallback(
		(ts: number) => {
			handleSetExpandedRow(ts)
			// The logic to set disableAutoScrollRef.current = true on expansion
			// is now handled by the useEffect hook that observes expandedRows.
		},
		[handleSetExpandedRow],
	)

	const handleRowHeightChange = useCallback(
		(isTaller: boolean) => {
			if (isAtBottom) {
				if (isTaller) {
					scrollToBottomSmooth()
				} else {
					setTimeout(() => scrollToBottomAuto(), 0)
				}
			}
		},
		[scrollToBottomSmooth, scrollToBottomAuto, isAtBottom],
	)

	// Disable sticky follow when user scrolls up inside the chat container
	const handleWheel = useCallback((event: Event) => {
		const wheelEvent = event as WheelEvent
		if (wheelEvent.deltaY < 0 && scrollContainerRef.current?.contains(wheelEvent.target as Node)) {
			stickyFollowRef.current = false
		}
	}, [])
	useEvent("wheel", handleWheel, window, { passive: true })

	// Also disable sticky follow when the chat container is scrolled away from bottom
	useEffect(() => {
		const el = scrollContainerRef.current
		if (!el) return
		const onScroll = () => {
			// Consider near-bottom within a small threshold consistent with Virtuoso settings
			const nearBottom = Math.abs(el.scrollHeight - el.scrollTop - el.clientHeight) < 10
			if (!nearBottom) {
				stickyFollowRef.current = false
			}
			// Keep UI button state in sync with scroll position
			setShowScrollToBottom(!nearBottom)
		}
		el.addEventListener("scroll", onScroll, { passive: true })
		return () => el.removeEventListener("scroll", onScroll)
	}, [])

	//kilocode_change
	// Effect to clear checkpoint warning when messages appear or task changes
	useEffect(() => {
		if (isHidden || !task) {
			setCheckpointWarning(undefined)
		}
	}, [modifiedMessages.length, isStreaming, isHidden, task])

	const placeholderText = task ? t("chat:typeMessage") : t("chat:typeTask")

	const switchToMode = useCallback(
		(modeSlug: string): void => {
			// Update local state and notify extension to sync mode change.
			setMode(modeSlug)

			// Send the mode switch message.
			vscode.postMessage({ type: "mode", text: modeSlug })
		},
		[setMode],
	)

	const handleSuggestionClickInRow = useCallback(
		(suggestion: SuggestionItem, event?: React.MouseEvent) => {
			// Mark that user has responded if this is a manual click (not auto-approval)
			if (event) {
				userRespondedRef.current = true
			}

			// Mark the current follow-up question as answered when a suggestion is clicked
			if (clineAsk === "followup" && !event?.shiftKey) {
				markFollowUpAsAnswered()
			}

			// kilocode_change start - Handle review mode suggestions from completion.
			// Close the pending completion_result ask, then switch to review mode
			// with a reviewScope so the backend skips the scope dialog and starts
			// the review directly (via handleReviewScopeSelected). The mode switch
			// itself creates a new task, which implicitly clears the old context.
			// Shift+click is a no-op for review suggestions (they can't be appended to text).
			// Guard on clineAsk to ensure this only triggers for completion suggestions,
			// not LLM-generated follow-up suggestions that might also have mode: "review".
			if (suggestion.mode === "review" && clineAsk === "completion_result") {
				if (!event?.shiftKey) {
					const isManualClick = !!event
					if (isManualClick || alwaysAllowModeSwitch) {
						vscode.postMessage({ type: "askResponse", askResponse: "yesButtonClicked" })
						setMode("review")
						vscode.postMessage({ type: "mode", text: "review", reviewScope: "uncommitted" })
					}
				}
				return
			}
			// kilocode_change end

			// Check if we need to switch modes
			if (suggestion.mode) {
				// Only switch modes if it's a manual click (event exists) or auto-approval is allowed
				const isManualClick = !!event
				if (isManualClick || alwaysAllowModeSwitch) {
					// Switch mode without waiting
					switchToMode(suggestion.mode)
				}
			}

			if (event?.shiftKey) {
				// Always append to existing text, don't overwrite
				setInputValue((currentValue: string) => {
					return currentValue !== "" ? `${currentValue} \n${suggestion.answer}` : suggestion.answer
				})
			} else {
				// Don't clear the input value when sending a follow-up choice
				// The message should be sent but the text area should preserve what the user typed
				const preservedInput = inputValueRef.current
				handleSendMessage(suggestion.answer, [])
				// Restore the input value after sending
				setInputValue(preservedInput)
			}
		},
		[
			handleSendMessage,
			setInputValue,
			switchToMode,
			alwaysAllowModeSwitch,
			clineAsk,
			markFollowUpAsAnswered,
			setMode,
		],
	)

	const handleBatchFileResponse = useCallback((response: { [key: string]: boolean }) => {
		// Handle batch file response, e.g., for file uploads
		vscode.postMessage({ type: "askResponse", askResponse: "objectResponse", text: JSON.stringify(response) })
	}, [])

	const itemContent = useCallback(
		(index: number, messageOrGroup: ClineMessage) => {
			const hasCheckpoint = modifiedMessages.some((message) => message.say === "checkpoint_saved")
			// Check if this is a browser action message
			if (messageOrGroup.type === "say" && messageOrGroup.say === "browser_action") {
				// Find the corresponding result message by looking for the next browser_action_result after this action's timestamp
				const nextMessage = modifiedMessages.find(
					(m) => m.ts > messageOrGroup.ts && m.say === "browser_action_result",
				)

				// Calculate action index and total count
				const browserActions = modifiedMessages.filter((m) => m.say === "browser_action")
				const actionIndex = browserActions.findIndex((m) => m.ts === messageOrGroup.ts) + 1
				const totalActions = browserActions.length

				return (
					<BrowserActionRow
						key={messageOrGroup.ts}
						message={messageOrGroup}
						nextMessage={nextMessage}
						actionIndex={actionIndex}
						totalActions={totalActions}
					/>
				)
			}

			// Check if this is a browser session status message
			if (messageOrGroup.type === "say" && messageOrGroup.say === "browser_session_status") {
				return <BrowserSessionStatusRow key={messageOrGroup.ts} message={messageOrGroup} />
			}

			// regular message
			return (
				<div>
					<ChatRow
						key={messageOrGroup.ts}
						message={messageOrGroup}
						isExpanded={expandedRows[messageOrGroup.ts] || false}
						onToggleExpand={toggleRowExpansion} // This was already stabilized
						lastModifiedMessage={modifiedMessages.at(-1)} // Original direct access
						isLast={messageOrGroup.ts === messages.at(-1)?.ts} // kilocode_change: historical tails are not pending approvals.
						onHeightChange={handleRowHeightChange}
						isStreaming={isStreaming}
						onSuggestionClick={handleSuggestionClickInRow} // This was already stabilized
						onBatchFileResponse={handleBatchFileResponse}
						highlighted={highlightedMessageIndex === index} // kilocode_change: add highlight prop
						enableCheckpoints={enableCheckpoints} // kilocode_change
						isFollowUpAnswered={
							messageOrGroup.isAnswered === true || messageOrGroup.ts === currentFollowUpTs
						}
						isFollowUpAutoApprovalPaused={isFollowUpAutoApprovalPaused}
						editable={
							messageOrGroup.type === "ask" &&
							messageOrGroup.ask === "tool" &&
							(() => {
								let tool: any = {}
								try {
									tool = JSON.parse(messageOrGroup.text || "{}")
								} catch (_) {
									if (messageOrGroup.text?.includes("updateTodoList")) {
										tool = { tool: "updateTodoList" }
									}
								}
								return tool.tool === "updateTodoList" && enableButtons && !!primaryButtonText
							})()
						}
						hasCheckpoint={hasCheckpoint}
					/>
				</div>
			)
		},
		[
			expandedRows,
			messages,
			toggleRowExpansion,
			modifiedMessages,
			handleRowHeightChange,
			isStreaming,
			handleSuggestionClickInRow,
			handleBatchFileResponse,
			highlightedMessageIndex, // kilocode_change: add highlightedMessageIndex
			enableCheckpoints, // kilocode_change
			currentFollowUpTs,
			isFollowUpAutoApprovalPaused,
			enableButtons,
			primaryButtonText,
		],
	)

	// Function to handle mode switching
	const switchToNextMode = useCallback(() => {
		const allModes = getAllModes(customModes)
		const currentModeIndex = allModes.findIndex((m) => m.slug === mode)
		const nextModeIndex = (currentModeIndex + 1) % allModes.length
		// Update local state and notify extension to sync mode change
		switchToMode(allModes[nextModeIndex].slug)
	}, [mode, customModes, switchToMode])

	// Function to handle switching to previous mode
	const switchToPreviousMode = useCallback(() => {
		const allModes = getAllModes(customModes)
		const currentModeIndex = allModes.findIndex((m) => m.slug === mode)
		const previousModeIndex = (currentModeIndex - 1 + allModes.length) % allModes.length
		// Update local state and notify extension to sync mode change
		switchToMode(allModes[previousModeIndex].slug)
	}, [mode, customModes, switchToMode])

	// Add keyboard event handler
	const handleKeyDown = useCallback(
		(event: KeyboardEvent) => {
			// Check for Command/Ctrl + Period (with or without Shift)
			// Using event.key to respect keyboard layouts (e.g., Dvorak)
			if ((event.metaKey || event.ctrlKey) && event.key === ".") {
				event.preventDefault() // Prevent default browser behavior

				if (event.shiftKey) {
					// Shift + Period = Previous mode
					switchToPreviousMode()
				} else {
					// Just Period = Next mode
					switchToNextMode()
				}
			}
		},
		[switchToNextMode, switchToPreviousMode],
	)

	useEffect(() => {
		window.addEventListener("keydown", handleKeyDown)
		window.addEventListener("wheel", handleWheel, { passive: true }) // kilocode_change
		return () => {
			window.removeEventListener("keydown", handleKeyDown)
			window.removeEventListener("wheel", handleWheel) // kilocode_change
		}
	}, [handleKeyDown, handleWheel]) // kilocode_change

	useImperativeHandle(ref, () => ({
		acceptInput: () => {
			if (enableButtons && primaryButtonText) {
				handlePrimaryButtonClick(inputValue, selectedImages)
			} else if (!sendingDisabled && !isProfileDisabled && (inputValue.trim() || selectedImages.length > 0)) {
				handleSendMessage(inputValue, selectedImages)
			}
		},
		// kilocode_change start
		focusInput: () => {
			if (textAreaRef.current) {
				textAreaRef.current.focus()
			}
		},
		// kilocode_change end
	}))

	const handleCondenseContext = (taskId: string) => {
		if (isCondensing || isPreparingContextHandoff || sendingDisabled) {
			return
		}
		// kilocode_change start: do not show compression until the continuation file is verified.
		const prepareHandoff = contextMemoryMode !== "standard"
		isManualContextManagementRef.current = true
		setPreparingContextMemoryMode(contextMemoryMode)
		setIsPreparingContextHandoff(prepareHandoff)
		setIsCondensing(!prepareHandoff)
		// kilocode_change end
		setSendingDisabled(true)
		vscode.postMessage({
			type: "condenseTaskContextRequest",
			text: taskId,
			...(taskDocumentSettings?.supported === true ? { contextMemoryMode } : {}), // kilocode_change: preserve the legacy protocol on other editions.
		})
	}

	const areButtonsVisible =
		showScrollToBottom ||
		primaryButtonText ||
		secondaryButtonText ||
		isStreaming ||
		showRecoverTask ||
		showWorkingTaskStop // kilocode_change

	return (
		<div
			data-testid="chat-view"
			className={
				isHidden
					? "hidden"
					: "fixed top-0 left-0 right-0 max-w-5xl mx-auto bottom-0 flex flex-col overflow-hidden" // kilocode_change; add max-w-5xl
			}>
			{(showAnnouncement || showAnnouncementModal) && (
				<Announcement
					hideAnnouncement={() => {
						if (showAnnouncementModal) {
							setShowAnnouncementModal(false)
						}
						if (showAnnouncement) {
							hideAnnouncement()
						}
					}}
				/>
			)}
			{task ? (
				<>
					{/* kilocode_change start */}
					{/* <TaskHeader
						task={task}
						tokensIn={apiMetrics.totalTokensIn}
						tokensOut={apiMetrics.totalTokensOut}
						cacheWrites={apiMetrics.totalCacheWrites}
						cacheReads={apiMetrics.totalCacheReads}
						totalCost={apiMetrics.totalCost}
						aggregatedCost={
							currentTaskItem?.id && aggregatedCostsMap.has(currentTaskItem.id)
								? aggregatedCostsMap.get(currentTaskItem.id)!.totalCost
								: undefined
						}
						hasSubtasks={
							!!(
								currentTaskItem?.id &&
								aggregatedCostsMap.has(currentTaskItem.id) &&
								aggregatedCostsMap.get(currentTaskItem.id)!.childrenCost > 0
							)
						}
						costBreakdown={
							currentTaskItem?.id && aggregatedCostsMap.has(currentTaskItem.id)
								? getCostBreakdownIfNeeded(aggregatedCostsMap.get(currentTaskItem.id)!, {
										own: t("common:costs.own"),
										subtasks: t("common:costs.subtasks"),
									})
								: undefined
						}
						contextTokens={apiMetrics.contextTokens}
						buttonsDisabled={sendingDisabled}
						handleCondenseContext={handleCondenseContext}
						todos={latestTodos}
					/> */}
					<KiloTaskHeader
						task={task}
						tokensIn={apiMetrics.totalTokensIn}
						tokensOut={apiMetrics.totalTokensOut}
						cacheWrites={apiMetrics.totalCacheWrites}
						cacheReads={apiMetrics.totalCacheReads}
						totalCost={apiMetrics.totalCost}
						contextTokens={apiMetrics.contextTokens}
						buttonsDisabled={sendingDisabled}
						handleCondenseContext={handleCondenseContext}
						onClose={handleTaskCloseButtonClick}
						groupedMessages={groupedMessages}
						onMessageClick={handleMessageClick}
						isTaskActive={sendingDisabled}
						todos={latestTodos}
					/>
					{/* kilocode_change start */}

					{hasSystemPromptOverride && (
						<div className="px-3">
							<SystemPromptWarning />
						</div>
					)}

					{checkpointWarning && (
						<div className="px-3">
							<CheckpointWarning warning={checkpointWarning} />
						</div>
					)}
				</>
			) : (
				<div className="flex-1 min-h-0 overflow-y-auto flex flex-col gap-4 relative">
					{/* Moved Task Bar Header Here */}
					<div className="flex items-center justify-between w-full mx-auto px-5 pt-3">
						{taskHistoryFullLength !== 0 && (
							<div className="flex text-vscode-descriptionForeground">
								<div className="flex items-center gap-1 cursor-pointer" onClick={toggleExpanded}>
									{taskHistoryFullLength < 10 && (
										<span className={`font-medium text-xs `}>{t("history:recentTasks")}</span>
									)}
									<span
										className={`codicon  ${isExpanded ? "codicon-eye" : "codicon-eye-closed"} scale-90`}
									/>
								</div>
							</div>
						)}
					</div>
					{/* kilocode_change start: changed the classes to support notifications */}
					<div className="w-full h-full flex flex-col gap-4 px-3.5 transition-all duration-300">
						{/* kilocode_change end */}
						{/* Version indicator in top-right corner - only on welcome screen */}
						{/* kilocode_change: do not show */}
						{/* <VersionIndicator
							onClick={() => setShowAnnouncementModal(true)}
							className="absolute top-2 right-3 z-10"
						/>

						<RooHero /> */}

						{/* kilocode_change start: personal build has no remote upgrade or telemetry banners */}
						<div className="flex flex-grow flex-col justify-center gap-2">
							<KiloLogo />
							{/* kilocode_change end */}
							<p className="text-vscode-editor-foreground leading-normal font-vscode-font-family text-center text-balance max-w-[380px] mx-auto my-0">
								<Trans
									i18nKey="chat:about"
									components={{
										DocsLink: (
											<a
												href={buildDocLink("", "welcome")}
												target="_blank"
												rel="noopener noreferrer">
												the docs
											</a>
										),
									}}
								/>
							</p>
							<IdeaSuggestionsBox /> {/* kilocode_change */}
							{/*<div className="mb-2.5">
								{cloudIsAuthenticated || taskHistory.length < 4 ? <RooTips /> : <RooCloudCTA />}
							</div> kilocode_change: do not show */}
							{/* Show the task history preview if expanded and tasks exist */}
							{taskHistoryFullLength > 0 && isExpanded && (
								<HistoryPreview taskHistoryVersion={taskHistoryVersion} />
							)}
							{/* kilocode_change start: KilocodeNotifications + Layout fixes */}
						</div>
						{/* kilocode_change end */}
					</div>
				</div>
			)}

			{/* kilocode_change: auto-approval moved to the bottom toolbar before search. */}

			{task && (
				<>
					{/* kilocode_change start: toggle between the whole chat and frozen messages only */}
					{frozenCount > 0 && (
						<div className="flex items-center gap-2 px-[15px] pb-1 text-vscode-descriptionForeground">
							<button
								type="button"
								onClick={() => setShowFrozenOnly(!showFrozenOnly)}
								className="flex items-center gap-1 bg-transparent border-0 p-0 cursor-pointer text-inherit hover:text-vscode-foreground">
								<span className="codicon codicon-pin text-xs" />
								<span className="text-xs underline">
									{showFrozenOnly
										? t("chat:contextPinning.showAll")
										: t("chat:contextPinning.showPinnedOnly")}
								</span>
							</button>
							<span className="text-xs">
								{t("chat:contextPinning.pinnedCount", { count: frozenCount })}
							</span>
						</div>
					)}
					{/* kilocode_change end */}
					{/* kilocode_change start: explicit paging keeps just one historical page resident. */}
					<div className="flex items-center gap-1 px-4 py-0.5 shrink-0">
						<HistoryIconButton
							icon={searchHistory ? "close" : "search"}
							label={t(searchHistory ? "chat:historySearch.close" : "chat:historySearch.search")}
							aria-expanded={searchHistory}
							onClick={() => {
								setSearchHistory(!searchHistory)
								setBrowsingHistory(false)
							}}
						/>
						<HistoryIconButton
							icon="pin"
							label={t("chat:historyWindow.pinned")}
							aria-pressed={browsingHistory}
							onClick={() => {
								if (browsingHistory) setBrowsingHistory(false)
								else {
									setSearchHistory(false)
									requestHistory("pinned")
								}
							}}
						/>
						{/* kilocode_change start */}
						<HistoryIconButton
							icon={showActionLog ? "pass-filled" : "circle-large-outline"}
							label={t("chat:actionLog.toggle")}
							aria-pressed={showActionLog}
							onClick={toggleActionLog}
							className={showActionLog ? "text-vscode-textLink-foreground" : ""}
						/>
						{/* kilocode_change end */}
						{browsingHistory && (
							<>
								<HistoryIconButton
									icon="chevron-up"
									label={t("chat:historyWindow.earlier")}
									disabled={!chatHistoryPage?.before}
									onClick={() => requestHistory("before")}
								/>
								<HistoryIconButton
									icon="chevron-down"
									label={t("chat:historyWindow.later")}
									disabled={!chatHistoryPage?.after}
									onClick={() => requestHistory("after")}
								/>
								<HistoryIconButton
									icon="go-to-file"
									label={t("chat:historyWindow.live")}
									onClick={() => setBrowsingHistory(false)}
								/>
							</>
						)}
					</div>
					{/* kilocode_change end */}
					{searchHistory && currentTaskId && <ChatHistorySearch key={currentTaskId} taskId={currentTaskId} />}
					<div className="grow flex flex-col min-h-0" ref={scrollContainerRef}>
						<div className="flex-auto min-h-0">
							<Virtuoso
								ref={virtuosoRef}
								key={`${task.ts}:${historySession.current}`} // kilocode_change: never remount when prepending.
								firstItemIndex={historyAnchor.current.index}
								computeItemKey={(_index, message) => message.ts}
								className="scrollable grow overflow-y-scroll mb-1"
								increaseViewportBy={{ top: 400, bottom: 400 }} // kilocode_change: use more modest numbers to see if they reduce gray screen incidence
								data={displayedMessages} // kilocode_change
								itemContent={(index, message) =>
									itemContent(index - historyAnchor.current.index, message)
								}
								// kilocode_change start: wheel gestures at the top fetch the preceding bounded page.
								onWheel={(event) => {
									historyUpwardGesture.current = event.deltaY < 0
									if (event.deltaY < 0 && historyAtTop.current) requestHistory("before")
								}}
								atTopStateChange={(atTop) => {
									historyAtTop.current = atTop
									if (atTop && historyUpwardGesture.current) requestHistory("before")
								}}
								atTopThreshold={20}
								// kilocode_change end
								followOutput={(isAtBottom: boolean) =>
									!browsingHistory && (isAtBottom || stickyFollowRef.current)
								} // kilocode_change
								atBottomStateChange={(isAtBottom: boolean) => {
									setIsAtBottom(isAtBottom)
									// Only show the scroll-to-bottom button if not at bottom
									setShowScrollToBottom(!isAtBottom)
								}}
								atBottomThreshold={10}
								initialTopMostItemIndex={
									browsingHistory && historyDirection.current !== "before"
										? 0
										: Math.max(0, displayedMessages.length - 1)
								} // kilocode_change
							/>
						</div>
					</div>
					{areButtonsVisible && (
						<div
							className={`flex h-9 items-center mb-1 px-[15px] ${
								showScrollToBottom
									? "opacity-100"
									: enableButtons ||
										  (isStreaming && !didClickCancel) ||
										  showRecoverTask ||
										  (showWorkingTaskStop && !didClickCancel) // kilocode_change
										? "opacity-100"
										: "opacity-50"
							}`}>
							{showScrollToBottom ? (
								<StandardTooltip content={t("chat:scrollToBottom")}>
									<Button
										className="flex-[2]"
										onClick={() => {
											// Engage sticky follow until user scrolls up
											stickyFollowRef.current = true
											// Pin immediately to avoid lag during fast streaming
											scrollToBottomAuto()
											// Hide button immediately to prevent flash
											setShowScrollToBottom(false)
										}}>
										<span className="codicon codicon-chevron-down"></span>
									</Button>
								</StandardTooltip>
							) : (
								<>
									{/* kilocode_change start: reopen a task left with no question, request or Stop */}
									{showRecoverTask && (
										<StandardTooltip content={t("chat:recoverTask.tooltip")}>
											<Button
												className="flex-[2] mr-0"
												onClick={() => {
													vscode.postMessage({
														type: "recoverStalledTask",
														text: currentTaskItem?.id,
													})
													setStalledTaskOffer(false)
												}}>
												{t("chat:recoverTask.title")}
											</Button>
										</StandardTooltip>
									)}
									{/* Stop for a task that works while the chat shows no question and no request */}
									{showWorkingTaskStop && (
										<StandardTooltip content={t("chat:cancel.tooltip")}>
											<Button
												className="flex-[2] ml-0"
												disabled={didClickCancel}
												onClick={() => {
													userRespondedRef.current = true
													vscode.postMessage({ type: "cancelTask" })
													setDidClickCancel(true)
												}}>
												{t("chat:cancel.title")}
											</Button>
										</StandardTooltip>
									)}
									{/* kilocode_change end */}
									{primaryButtonText && !isStreaming && (
										<StandardTooltip
											content={
												primaryButtonText === t("chat:retry.title")
													? t("chat:retry.tooltip")
													: primaryButtonText === t("chat:save.title")
														? t("chat:save.tooltip")
														: primaryButtonText === t("chat:approve.title")
															? t("chat:approve.tooltip")
															: primaryButtonText === t("chat:runCommand.title")
																? t("chat:runCommand.tooltip")
																: primaryButtonText === t("chat:startNewTask.title")
																	? t("chat:startNewTask.tooltip")
																	: primaryButtonText === t("chat:resumeTask.title")
																		? t("chat:resumeTask.tooltip")
																		: primaryButtonText ===
																			  t("chat:proceedAnyways.title")
																			? t("chat:proceedAnyways.tooltip")
																			: primaryButtonText ===
																				  t("chat:proceedWhileRunning.title")
																				? t("chat:proceedWhileRunning.tooltip")
																				: undefined
											}>
											<Button
												disabled={!enableButtons}
												className={secondaryButtonText ? "flex-1 mr-[6px]" : "flex-[2] mr-0"}
												onClick={() =>
													handlePrimaryButtonClick(
														inputValue,
														selectedImages,
														primaryButtonText === t("chat:startNewTask.title"), // kilocode_change: only explicit navigation leaves a completed task.
													)
												}>
												{primaryButtonText}
											</Button>
										</StandardTooltip>
									)}
									{/* kilocode_change start: one consent covers every later command in this project */}
									{clineAsk === "command" && primaryButtonText && !isStreaming && (
										<StandardTooltip content={t("chat:runCommand.allowProjectTooltip")}>
											<Button
												disabled={!enableButtons}
												appearance="secondary"
												data-testid="allow-commands-for-project"
												className="flex-1 whitespace-nowrap"
												onClick={() => {
													vscode.postMessage({
														type: "updateSettings",
														updatedSettings: { alwaysAllowAllCommands: true },
													})
													handlePrimaryButtonClick(inputValue, selectedImages)
												}}>
												{t("chat:runCommand.allowProject")}
											</Button>
										</StandardTooltip>
									)}
									{/* kilocode_change end */}
									{/* kilocode_change start */}
									{(secondaryButtonText || isStreaming) && (
										<StandardTooltip
											content={
												isStreaming
													? t("chat:cancel.tooltip")
													: secondaryButtonText === t("chat:startNewTask.title")
														? t("chat:startNewTask.tooltip")
														: secondaryButtonText === t("chat:reject.title")
															? t("chat:reject.tooltip")
															: secondaryButtonText === t("chat:terminate.title")
																? t("chat:terminate.tooltip")
																: secondaryButtonText === t("chat:killCommand.title")
																	? t("chat:killCommand.tooltip")
																	: undefined
											}>
											<Button
												disabled={!enableButtons && !(isStreaming && !didClickCancel)}
												className={isStreaming ? "flex-[2] ml-0" : "flex-1 ml-[6px]"}
												onClick={() => handleSecondaryButtonClick(inputValue, selectedImages)}>
												{isStreaming ? t("chat:cancel.title") : secondaryButtonText}
											</Button>
										</StandardTooltip>
									)}
									{/* kilocode_change end */}
								</>
							)}
						</div>
					)}
				</>
			)}

			{/* kilocode_change start: never replace Stop with the scroll-to-bottom control. */}
			{operationActive && operationExpanded && (
				<ActiveOperation
					operation={currentTaskOperation}
					stopping={didClickCancel}
					onStop={() => {
						userRespondedRef.current = true
						if (autoApproveTimeoutRef.current) {
							clearTimeout(autoApproveTimeoutRef.current)
							autoApproveTimeoutRef.current = null
						}
						vscode.postMessage({ type: "cancelTask" })
						setDidClickCancel(true)
					}}
				/>
			)}
			{/* kilocode_change end */}
			<QueuedMessages
				queue={messageQueue}
				onRemove={(index) => {
					if (messageQueue[index]) {
						vscode.postMessage({ type: "removeQueuedMessage", text: messageQueue[index].id })
					}
				}}
				onUpdate={(index, newText) => {
					if (messageQueue[index]) {
						vscode.postMessage({
							type: "editQueuedMessage",
							payload: { id: messageQueue[index].id, text: newText, images: messageQueue[index].images },
						})
					}
				}}
				// kilocode_change start
				onSendNow={(index) => {
					if (messageQueue[index]) {
						vscode.postMessage({ type: "sendQueuedMessageNow", text: messageQueue[index].id })
					}
				}}
				// kilocode_change end
			/>
			<ChatTextArea
				ref={textAreaRef}
				operationActive={operationActive} // kilocode_change
				operationExpanded={operationExpanded} // kilocode_change
				onToggleOperation={() => setOperationExpanded((expanded) => !expanded)} // kilocode_change
				inputValue={inputValue}
				setInputValue={setInputValue}
				sendingDisabled={sendingDisabled || isProfileDisabled}
				// kilocode_change: the user may select the next model at any time, regardless of task activity.
				selectApiConfigDisabled={false}
				placeholderText={placeholderText}
				selectedImages={selectedImages}
				setSelectedImages={setSelectedImages}
				onSend={() => handleSendMessage(inputValue, selectedImages)}
				onSelectImages={selectImages}
				shouldDisableImages={shouldDisableImages}
				onHeightChange={() => {
					if (isAtBottom) {
						scrollToBottomAuto()
					}
				}}
				mode={mode}
				setMode={setMode}
				modeShortcutText={modeShortcutText}
				sendMessageOnEnter={sendMessageOnEnter} // kilocode_change
				showBrowserDockToggle={showBrowserDockToggle}
			/>
			{/* kilocode_change: added settings toggle the profile and model selection */}
			<BottomControls showApiConfig />
			{/* kilocode_change: end */}

			{/* kilocode_change: disable {isProfileDisabled && (
				<div className="px-3">
					<ProfileViolationWarning />
				</div>
			)} */}

			<div id="roo-portal" />
			{/* kilocode_change: disable  */}
			{/* <CloudUpsellDialog open={isUpsellOpen} onOpenChange={closeUpsell} onConnect={handleConnect} /> */}

			{/* kilocode_change: Review mode scope selector */}
			<ReviewScopeSelector
				open={showReviewScopeSelector}
				onOpenChange={setShowReviewScopeSelector}
				scopeInfo={reviewScopeInfo}
			/>
		</div>
	)
}

const ChatView = forwardRef(ChatViewComponent)

export default ChatView
