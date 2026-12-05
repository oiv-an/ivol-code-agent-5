import * as vscode from "vscode"
import { ZodError } from "zod"
import { EventEmitter } from "events"

import {
	PROVIDER_SETTINGS_KEYS,
	GLOBAL_SETTINGS_KEYS,
	SECRET_STATE_KEYS,
	GLOBAL_STATE_KEYS,
	GLOBAL_SECRET_KEYS,
	type ProviderSettings,
	type GlobalSettings,
	type SecretState,
	type GlobalState,
	type RooCodeSettings,
	providerSettingsSchema,
	globalSettingsSchema,
	isSecretStateKey,
	isProviderName,
} from "@roo-code/types"
import { TelemetryService } from "@roo-code/telemetry"

import { logger } from "../../utils/logging"
// kilocode_change start
import {
	mergeProjectTaskHistory,
	updateProjectTaskHistory,
	hasProjectTaskStorage,
	getLocalTaskIds,
} from "../../services/kilocode/project-task-storage"
import type { HistoryItem } from "@roo-code/types"
import { capHistoryItemTitle } from "../../shared/kilocode/historyTitle" // kilocode_change
// kilocode_change end

// kilocode_change start: Configuration change event types
export interface ManagedIndexerConfig {
	kilocodeToken: string | null
	kilocodeOrganizationId: string | null
	kilocodeTesterWarningsDisabledUntil: number | null
}
// kilocode_change end

type GlobalStateKey = keyof GlobalState
type SecretStateKey = keyof SecretState
type RooCodeSettingsKey = keyof RooCodeSettings

const PASS_THROUGH_STATE_KEYS = ["taskHistory"]
// kilocode_change start
const YOLO_STATE_KEYS = [
	"yoloMode",
	"yoloModeExpiresAt",
	"yoloModeTimerMinutes",
	"yoloModeRevocationId",
	"yoloModeGrant",
]
// kilocode_change end
// kilocode_change start: selections that belong to the open project, not to every window
const PROJECT_SCOPED_STATE_KEYS = ["mode"]
const PROJECT_PROVIDER_PROFILE_KEY = "ivolProjectProviderProfile"
// Auto-approve choices are remembered per project. The shared value is only the default for
// projects that never changed them, or that were reset by "save for all projects".
export const PROJECT_AUTO_APPROVE_KEYS: readonly string[] = [
	"autoApprovalEnabled",
	"alwaysAllowReadOnly",
	"alwaysAllowWrite",
	"alwaysAllowDelete",
	"alwaysAllowBrowser",
	"alwaysAllowMcp",
	"alwaysAllowModeSwitch",
	"alwaysAllowSubtasks",
	"alwaysAllowExecute",
	"alwaysAllowFollowupQuestions",
	"allowedMaxRequests",
	"allowedMaxCost",
	"blockReadOutsideWorkspace",
	"blockWriteOutsideWorkspace",
	"alwaysAllowAllCommands",
]
const AUTO_APPROVE_DEFAULTS_AT_KEY = "ivolAutoApproveDefaultsAt" // globalState: last "save for all projects"
const AUTO_APPROVE_PROJECT_AT_KEY = "ivolAutoApproveProjectAt" // workspaceState: first own change after it
// kilocode_change end

export const isPassThroughStateKey = (key: string) => PASS_THROUGH_STATE_KEYS.includes(key)

const globalSettingsExportSchema = globalSettingsSchema.omit({
	taskHistory: true,
	listApiConfigMeta: true,
	currentApiConfigName: true,
})

export class ContextProxy {
	private readonly originalContext: vscode.ExtensionContext

	private taskHistorySnapshot: HistoryItem[] = [] // kilocode_change
	private stateCache: GlobalState
	private secretCache: SecretState
	private _isInitialized = false
	// kilocode_change: active conversation settings are process-local, never global defaults.
	private runtimeProviderSettings?: { name: string; settings: ProviderSettings }
	// kilocode_change start: permissions read through the host storage; failed writes stay locally disabled
	private pendingYoloWrites = 0
	private yoloWriteFailed = false
	// kilocode_change end
	// kilocode_change start: Event emitter for configuration changes
	private readonly configEmitter = new EventEmitter()
	// kilocode_change end

	constructor(context: vscode.ExtensionContext) {
		this.originalContext = context
		this.stateCache = {}
		this.secretCache = {}
		this._isInitialized = false
	}

	public get isInitialized() {
		return this._isInitialized
	}

	public get rawContext(): vscode.ExtensionContext {
		return this.originalContext
	}

	public async initialize() {
		for (const key of GLOBAL_STATE_KEYS) {
			try {
				// Revert to original assignment
				this.stateCache[key] = this.originalContext.globalState.get(key)
			} catch (error) {
				logger.error(`Error loading global ${key}: ${error instanceof Error ? error.message : String(error)}`)
			}
		}

		const promises = [
			...SECRET_STATE_KEYS.map(async (key) => {
				try {
					this.secretCache[key] = await this.originalContext.secrets.get(key)
				} catch (error) {
					logger.error(
						`Error loading secret ${key}: ${error instanceof Error ? error.message : String(error)}`,
					)
				}
			}),
			...GLOBAL_SECRET_KEYS.map(async (key) => {
				try {
					this.secretCache[key] = await this.originalContext.secrets.get(key)
				} catch (error) {
					logger.error(
						`Error loading global secret ${key}: ${error instanceof Error ? error.message : String(error)}`,
					)
				}
			}),
		]

		await Promise.all(promises)

		// Migration: Check for old nested image generation settings and migrate them
		await this.migrateImageGenerationSettings()

		// Migration: Sanitize invalid/removed API providers
		await this.migrateInvalidApiProvider()

		this._isInitialized = true
	}

	/**
	 * Migrates invalid/removed apiProvider values by clearing them from storage.
	 * This handles cases where a user had a provider selected that was later removed
	 * from the extension (e.g., "glama").
	 */
	private async migrateInvalidApiProvider() {
		try {
			const apiProvider = this.stateCache.apiProvider
			if (apiProvider !== undefined && !isProviderName(apiProvider)) {
				logger.info(`[ContextProxy] Found invalid provider "${apiProvider}" in storage - clearing it`)
				// Clear the invalid provider from both cache and storage
				this.stateCache.apiProvider = undefined
				await this.originalContext.globalState.update("apiProvider", undefined)
			}
		} catch (error) {
			logger.error(
				`Error during invalid API provider migration: ${error instanceof Error ? error.message : String(error)}`,
			)
		}
	}

	/**
	 * Migrates old nested openRouterImageGenerationSettings to the new flattened structure
	 */
	private async migrateImageGenerationSettings() {
		try {
			// Check if there's an old nested structure
			const oldNestedSettings = this.originalContext.globalState.get<any>("openRouterImageGenerationSettings")

			if (oldNestedSettings && typeof oldNestedSettings === "object") {
				logger.info("Migrating old nested image generation settings to flattened structure")

				// Migrate the API key if it exists and we don't already have one
				if (oldNestedSettings.openRouterApiKey && !this.secretCache.openRouterImageApiKey) {
					await this.originalContext.secrets.store(
						"openRouterImageApiKey",
						oldNestedSettings.openRouterApiKey,
					)
					this.secretCache.openRouterImageApiKey = oldNestedSettings.openRouterApiKey
					logger.info("Migrated openRouterImageApiKey to secrets")
				}

				// Migrate the selected model if it exists and we don't already have one
				if (oldNestedSettings.selectedModel && !this.stateCache.openRouterImageGenerationSelectedModel) {
					await this.originalContext.globalState.update(
						"openRouterImageGenerationSelectedModel",
						oldNestedSettings.selectedModel,
					)
					this.stateCache.openRouterImageGenerationSelectedModel = oldNestedSettings.selectedModel
					logger.info("Migrated openRouterImageGenerationSelectedModel to global state")
				}

				// Clean up the old nested structure
				await this.originalContext.globalState.update("openRouterImageGenerationSettings", undefined)
				logger.info("Removed old nested openRouterImageGenerationSettings")
			}
		} catch (error) {
			logger.error(
				`Error during image generation settings migration: ${error instanceof Error ? error.message : String(error)}`,
			)
		}
	}

	public get extensionUri() {
		return this.originalContext.extensionUri
	}

	public get extensionPath() {
		return this.originalContext.extensionPath
	}

	public get globalStorageUri() {
		return this.originalContext.globalStorageUri
	}

	public get logUri() {
		return this.originalContext.logUri
	}

	public get extension() {
		return this.originalContext.extension
	}

	public get extensionMode() {
		return this.originalContext.extensionMode
	}

	/**
	 * ExtensionContext.globalState
	 * https://code.visualstudio.com/api/references/vscode-api#ExtensionContext.globalState
	 */

	getGlobalState<K extends GlobalStateKey>(key: K): GlobalState[K]
	getGlobalState<K extends GlobalStateKey>(key: K, defaultValue: GlobalState[K]): GlobalState[K]
	getGlobalState<K extends GlobalStateKey>(key: K, defaultValue?: GlobalState[K]): GlobalState[K] {
		// kilocode_change start
		if (this.runtimeProviderSettings) {
			if (key === "currentApiConfigName") return this.runtimeProviderSettings.name as GlobalState[K]
			if (PROVIDER_SETTINGS_KEYS.includes(key as keyof ProviderSettings)) {
				const value = this.runtimeProviderSettings.settings[key as keyof ProviderSettings]
				return (value === undefined ? defaultValue : value) as GlobalState[K]
			}
		}
		// kilocode_change end
		// kilocode_change start: project indexes travel with the workspace, not the IDE profile.
		if (key === "taskHistory") {
			let hasLocal = false
			try {
				hasLocal = hasProjectTaskStorage()
			} catch (error) {
				logger.error(
					`[ContextProxy] Failed to read project task storage config: ${error instanceof Error ? error.message : String(error)}`,
				)
			}
			if (hasLocal) {
				try {
					const history = mergeProjectTaskHistory(
						this.originalContext.globalState.get<HistoryItem[]>(key) ?? [],
					)
					this.taskHistorySnapshot = structuredClone(history)
					return history as GlobalState[K]
				} catch (error) {
					logger.error(
						`[ContextProxy] Failed to read project task history: ${error instanceof Error ? error.message : String(error)}`,
					)
				}
			}
		}
		// kilocode_change end
		// kilocode_change start: the project's own choice wins; the shared value is only the first-open default
		if (PROJECT_SCOPED_STATE_KEYS.includes(key)) {
			const projectValue = this.originalContext.workspaceState?.get<unknown>(key)
			if (typeof projectValue === "string") return projectValue as GlobalState[K]
		}
		if (PROJECT_AUTO_APPROVE_KEYS.includes(key) && this.originalContext.workspaceState) {
			if (this.hasCurrentProjectAutoApprove()) {
				const projectValue = this.originalContext.workspaceState.get<unknown>(key)
				// null records an explicit "unset" (for example an unlimited Max Count) in this project
				if (projectValue === null) return defaultValue as GlobalState[K]
				if (projectValue !== undefined) return projectValue as GlobalState[K]
			}
			// Read the shared default live: another window may have saved it for all projects.
			const value = this.originalContext.globalState.get<GlobalState[K]>(key)
			return value === undefined || value === null ? (defaultValue as GlobalState[K]) : value
		}
		// kilocode_change end
		// kilocode_change start: another window's timer/stop must not be hidden by the startup cache
		if (YOLO_STATE_KEYS.includes(key)) {
			if (key === "yoloMode" && (this.pendingYoloWrites > 0 || this.yoloWriteFailed)) {
				return false as GlobalState[K]
			}
			const value = this.originalContext.globalState.get<GlobalState[K]>(key)
			// Null expiry is deliberately preserved: it is invalid, not legacy unlimited mode.
			return value === undefined ? defaultValue : value
		}
		// kilocode_change end
		if (isPassThroughStateKey(key)) {
			const value = this.originalContext.globalState.get<GlobalState[K]>(key)
			// kilocode_change start: oversized legacy titles are capped; the next history save persists them short
			if (key === "taskHistory" && Array.isArray(value)) {
				const items = value as HistoryItem[]
				if (items.some((item) => capHistoryItemTitle(item) !== item))
					return items.map(capHistoryItemTitle) as GlobalState[K]
			}
			// kilocode_change end
			return value === undefined || value === null ? defaultValue : value
		}

		const value = this.stateCache[key]
		return value !== undefined ? value : defaultValue
	}

	updateGlobalState<K extends GlobalStateKey>(key: K, value: GlobalState[K]) {
		if (key === "taskHistory" && hasProjectTaskStorage())
			return this.updateTaskStorageHistory((value ?? []) as HistoryItem[]) // kilocode_change
		if (YOLO_STATE_KEYS.includes(key)) return this.updateYoloGlobalState(key, value) // kilocode_change
		// kilocode_change start: a project's selection never changes other projects
		if (PROJECT_SCOPED_STATE_KEYS.includes(key) && this.originalContext.workspaceState) {
			this.stateCache[key] = value // window-local cache only; shared storage stays untouched
			return this.originalContext.workspaceState.update(key, value)
		}
		if (PROJECT_AUTO_APPROVE_KEYS.includes(key) && this.originalContext.workspaceState) {
			return this.updateProjectAutoApprove(key, value)
		}
		// kilocode_change end
		if (isPassThroughStateKey(key)) {
			// kilocode_change start: keep the IDE memento small; oversized titles slowed every save
			if (key === "taskHistory" && Array.isArray(value))
				return this.originalContext.globalState.update(key, (value as HistoryItem[]).map(capHistoryItemTitle))
			// kilocode_change end
			return this.originalContext.globalState.update(key, value)
		}

		this.stateCache[key] = value
		return this.originalContext.globalState.update(key, value)
	}

	// kilocode_change start
	private async updateTaskStorageHistory(next: HistoryItem[]) {
		const previous = this.taskHistorySnapshot
		const globalNext = await updateProjectTaskHistory(previous, next)
		const localIds = getLocalTaskIds()
		const before = new Map(previous.filter((item) => !localIds.has(item.id)).map((item) => [item.id, item]))
		const after = new Map(globalNext.map((item) => [item.id, item]))
		const changes = [...new Set([...before.keys(), ...after.keys()])].filter(
			(id) => JSON.stringify(before.get(id)) !== JSON.stringify(after.get(id)),
		)
		// Local-only saves must never rewrite an unrelated/global snapshot. Preserve backup originals.
		if (changes.length) {
			const latest = new Map(
				(this.originalContext.globalState.get<HistoryItem[]>("taskHistory") ?? []).map((item) => [
					item.id,
					item,
				]),
			)
			for (const id of changes) {
				const item = after.get(id)
				if (item) latest.set(id, item)
				else latest.delete(id)
			}
			await this.originalContext.globalState.update("taskHistory", [...latest.values()].map(capHistoryItemTitle))
		}
	}

	/** Project values count only when they were changed after the last "save for all projects". */
	private hasCurrentProjectAutoApprove(): boolean {
		const workspaceState = this.originalContext.workspaceState
		if (!workspaceState) return false
		const projectAt = workspaceState.get<unknown>(AUTO_APPROVE_PROJECT_AT_KEY)
		if (typeof projectAt !== "number") return false
		const defaultsAt = this.originalContext.globalState.get<unknown>(AUTO_APPROVE_DEFAULTS_AT_KEY)
		return projectAt >= (typeof defaultsAt === "number" ? defaultsAt : 0)
	}

	private async updateProjectAutoApprove(key: string, value: unknown) {
		const workspaceState = this.originalContext.workspaceState
		if (!this.hasCurrentProjectAutoApprove()) {
			// Values from before the last "save for all projects" are obsolete: start from the new defaults.
			const stale = PROJECT_AUTO_APPROVE_KEYS.filter((name) => name !== key)
			await Promise.all([
				workspaceState.update(AUTO_APPROVE_PROJECT_AT_KEY, Date.now()),
				...stale.map((name) => workspaceState.update(name, undefined)),
			])
		}
		await workspaceState.update(key, value === undefined ? null : value)
	}

	/** Makes the current project's auto-approve choices the starting point of every project. */
	public async saveAutoApproveForAllProjects(): Promise<void> {
		const values = PROJECT_AUTO_APPROVE_KEYS.map(
			(key) => [key, this.getGlobalState(key as GlobalStateKey)] as const,
		)
		for (const [key, value] of values) {
			this.stateCache[key as GlobalStateKey] = value as never
			await this.originalContext.globalState.update(key, value)
		}
		await this.originalContext.globalState.update(AUTO_APPROVE_DEFAULTS_AT_KEY, Date.now())
		const workspaceState = this.originalContext.workspaceState
		if (workspaceState) {
			await Promise.all(PROJECT_AUTO_APPROVE_KEYS.map((name) => workspaceState.update(name, undefined)))
			await workspaceState.update(AUTO_APPROVE_PROJECT_AT_KEY, undefined)
		}
	}

	private async updateYoloGlobalState<K extends GlobalStateKey>(key: K, value: GlobalState[K]) {
		this.stateCache[key] = value
		this.pendingYoloWrites++
		try {
			await this.originalContext.globalState.update(key, value)
			// Only a completely persisted explicit enable can lift a local persistence-error denial.
			if (key === "yoloMode" && value === true) this.yoloWriteFailed = false
		} catch (error) {
			this.yoloWriteFailed = true
			throw error
		} finally {
			this.pendingYoloWrites--
		}
	}
	// kilocode_change end

	private getAllGlobalState(): GlobalState {
		return Object.fromEntries(GLOBAL_STATE_KEYS.map((key) => [key, this.getGlobalState(key)]))
	}

	/**
	 * ExtensionContext.secrets
	 * https://code.visualstudio.com/api/references/vscode-api#ExtensionContext.secrets
	 */

	getSecret(key: SecretStateKey) {
		// kilocode_change: read the selected conversation's credentials without rewriting shared storage.
		if (this.runtimeProviderSettings && PROVIDER_SETTINGS_KEYS.includes(key as keyof ProviderSettings)) {
			return this.runtimeProviderSettings.settings[key as keyof ProviderSettings] as string | undefined
		}
		return this.secretCache[key]
	}

	storeSecret(key: SecretStateKey, value?: string) {
		// Update cache.
		this.secretCache[key] = value

		// Write directly to context.
		return value === undefined
			? this.originalContext.secrets.delete(key)
			: this.originalContext.secrets.store(key, value)
	}

	/**
	 * Refresh secrets from storage and update cache
	 * This is useful when you need to ensure the cache has the latest values
	 */
	async refreshSecrets(): Promise<void> {
		const promises = [
			...SECRET_STATE_KEYS.map(async (key) => {
				try {
					this.secretCache[key] = await this.originalContext.secrets.get(key)
				} catch (error) {
					logger.error(
						`Error refreshing secret ${key}: ${error instanceof Error ? error.message : String(error)}`,
					)
				}
			}),
			...GLOBAL_SECRET_KEYS.map(async (key) => {
				try {
					this.secretCache[key] = await this.originalContext.secrets.get(key)
				} catch (error) {
					logger.error(
						`Error refreshing global secret ${key}: ${error instanceof Error ? error.message : String(error)}`,
					)
				}
			}),
		]
		await Promise.all(promises)
	}

	private getAllSecretState(): SecretState {
		return Object.fromEntries([
			...SECRET_STATE_KEYS.map((key) => [key, this.getSecret(key as SecretStateKey)]),
			...GLOBAL_SECRET_KEYS.map((key) => [key, this.getSecret(key as SecretStateKey)]),
		])
	}

	// kilocode_change start
	/**
	 * WorkspaceState
	 */
	async updateWorkspaceState(context: vscode.ExtensionContext, key: string, value: any) {
		await context.workspaceState.update(key, value)
	}

	async getWorkspaceState(context: vscode.ExtensionContext, key: string) {
		return await context.workspaceState.get(key)
	}

	/** Provider profile last selected in this project (window-independent, project-specific). */
	public getProjectProviderProfileName(): string | undefined {
		const name = this.originalContext.workspaceState?.get<unknown>(PROJECT_PROVIDER_PROFILE_KEY)
		return typeof name === "string" ? name : undefined
	}

	public async setProjectProviderProfileName(name: string | undefined): Promise<void> {
		await this.originalContext.workspaceState?.update(PROJECT_PROVIDER_PROFILE_KEY, name)
	}
	// kilocode_change end

	/**
	 * GlobalSettings
	 */

	public getGlobalSettings(): GlobalSettings {
		const values = this.getValues()

		try {
			return globalSettingsSchema.parse(values)
		} catch (error) {
			if (error instanceof ZodError) {
				TelemetryService.instance.captureSchemaValidationError({ schemaName: "GlobalSettings", error })
			}

			return GLOBAL_SETTINGS_KEYS.reduce((acc, key) => ({ ...acc, [key]: values[key] }), {} as GlobalSettings)
		}
	}

	/**
	 * ProviderSettings
	 */

	public getProviderSettings(): ProviderSettings {
		const values = this.getValues()

		// Sanitize invalid/removed apiProvider values before parsing
		// This handles cases where a user had a provider selected that was later removed
		// from the extension (e.g., "glama"). We sanitize here to avoid repeated
		// schema validation errors that can cause infinite loops in telemetry.
		const sanitizedValues = this.sanitizeProviderValues(values)

		try {
			return providerSettingsSchema.parse(sanitizedValues)
		} catch (error) {
			if (error instanceof ZodError) {
				TelemetryService.instance.captureSchemaValidationError({ schemaName: "ProviderSettings", error })
			}

			return PROVIDER_SETTINGS_KEYS.reduce(
				(acc, key) => ({ ...acc, [key]: sanitizedValues[key] }),
				{} as ProviderSettings,
			)
		}
	}

	/**
	 * Sanitizes provider values by resetting invalid/removed apiProvider values.
	 * This prevents schema validation errors for removed providers.
	 */
	private sanitizeProviderValues(values: RooCodeSettings): RooCodeSettings {
		// Remove legacy Claude Code CLI wrapper keys that may still exist in global state.
		// These keys were used by a removed local CLI runner and are no longer part of ProviderSettings.
		const legacyKeys = ["claudeCodePath", "claudeCodeMaxOutputTokens"] as const

		let sanitizedValues = values
		for (const key of legacyKeys) {
			if (key in sanitizedValues) {
				const copy = { ...sanitizedValues } as Record<string, unknown>
				delete copy[key as string]
				sanitizedValues = copy as RooCodeSettings
			}
		}

		if (values.apiProvider !== undefined && !isProviderName(values.apiProvider)) {
			logger.info(`[ContextProxy] Sanitizing invalid provider "${values.apiProvider}" - resetting to undefined`)
			// Return a new values object without the invalid apiProvider
			const { apiProvider, ...restValues } = sanitizedValues
			return restValues as RooCodeSettings
		}
		return sanitizedValues
	}

	// kilocode_change start
	public setRuntimeProviderSettings(name: string, settings: ProviderSettings): void {
		this.runtimeProviderSettings = { name, settings: structuredClone(settings) }
	}

	public clearRuntimeProviderSettings(): void {
		this.runtimeProviderSettings = undefined
	}
	// kilocode_change end

	public async setProviderSettings(values: ProviderSettings) {
		this.runtimeProviderSettings = undefined // kilocode_change: explicit persisted configuration replaces the runtime view.
		// kilocode_change start: Capture old values for change detection
		const oldToken = this.secretCache.kilocodeToken
		const oldOrgId = this.stateCache.kilocodeOrganizationId
		const oldTesterWarnings = this.stateCache.kilocodeTesterWarningsDisabledUntil
		// kilocode_change end

		// Explicitly clear out any old API configuration values before that
		// might not be present in the new configuration.
		// If a value is not present in the new configuration, then it is assumed
		// that the setting's value should be `undefined` and therefore we
		// need to remove it from the state cache if it exists.

		// Ensure openAiHeaders is always an object even when empty
		// This is critical for proper serialization/deserialization through IPC
		if (values.openAiHeaders !== undefined) {
			// Check if it's empty or null
			if (!values.openAiHeaders || Object.keys(values.openAiHeaders).length === 0) {
				values.openAiHeaders = {}
			}
		}

		await this.setValues({
			...PROVIDER_SETTINGS_KEYS.filter((key) => !isSecretStateKey(key))
				.filter((key) => this.stateCache[key] !== undefined) // kilocode_change
				.reduce((acc, key) => ({ ...acc, [key]: undefined }), {} as ProviderSettings),
			...values,
		})

		// kilocode_change start: Emit event if managed indexer config changed
		const newToken = this.secretCache.kilocodeToken
		const newOrgId = this.stateCache.kilocodeOrganizationId
		const newTesterWarnings = this.stateCache.kilocodeTesterWarningsDisabledUntil

		if (oldToken !== newToken || oldOrgId !== newOrgId || oldTesterWarnings !== newTesterWarnings) {
			this.configEmitter.emit("managed-indexer-config-changed", {
				kilocodeToken: newToken ?? null,
				kilocodeOrganizationId: newOrgId ?? null,
				kilocodeTesterWarningsDisabledUntil: newTesterWarnings ?? null,
			} as ManagedIndexerConfig)
		}
		// kilocode_change end
	}

	/**
	 * RooCodeSettings
	 */

	public async setValue<K extends RooCodeSettingsKey>(key: K, value: RooCodeSettings[K]) {
		return isSecretStateKey(key)
			? this.storeSecret(key as SecretStateKey, value as string)
			: this.updateGlobalState(key as GlobalStateKey, value)
	}

	public getValue<K extends RooCodeSettingsKey>(key: K): RooCodeSettings[K] {
		return isSecretStateKey(key)
			? (this.getSecret(key as SecretStateKey) as RooCodeSettings[K])
			: (this.getGlobalState(key as GlobalStateKey) as RooCodeSettings[K])
	}

	public getValues(): RooCodeSettings {
		const globalState = this.getAllGlobalState()
		const secretState = this.getAllSecretState()

		// Simply merge all states - no nested secrets to handle
		return { ...globalState, ...secretState }
	}

	public async setValues(values: RooCodeSettings) {
		const entries = Object.entries(values) as [RooCodeSettingsKey, unknown][]
		await Promise.all(entries.map(([key, value]) => this.setValue(key, value)))
	}

	/**
	 * Import / Export
	 */

	public async export(): Promise<GlobalSettings | undefined> {
		try {
			const globalSettings = globalSettingsExportSchema.parse(this.getValues())

			// Exports should only contain global settings, so this skips project custom modes (those exist in the .roomode folder)
			globalSettings.customModes = globalSettings.customModes?.filter((mode) => mode.source === "global")

			return Object.fromEntries(Object.entries(globalSettings).filter(([_, value]) => value !== undefined))
		} catch (error) {
			if (error instanceof ZodError) {
				TelemetryService.instance.captureSchemaValidationError({ schemaName: "GlobalSettings", error })
			}

			return undefined
		}
	}

	/**
	 * Resets all global state, secrets, and in-memory caches.
	 * This clears all data from both the in-memory caches and the VSCode storage.
	 * @returns A promise that resolves when all reset operations are complete
	 */
	public async resetAllState() {
		// Clear in-memory caches
		this.stateCache = {}
		this.secretCache = {}

		await Promise.all([
			...GLOBAL_STATE_KEYS.map((key) => this.originalContext.globalState.update(key, undefined)),
			...SECRET_STATE_KEYS.map((key) => this.originalContext.secrets.delete(key)),
			...GLOBAL_SECRET_KEYS.map((key) => this.originalContext.secrets.delete(key)),
		])

		await this.initialize()
	}

	// kilocode_change start: Public API for managed indexer configuration changes
	/**
	 * Subscribe to managed indexer configuration changes
	 * @param listener Callback function that receives the new configuration
	 * @returns Disposable to unsubscribe from the event
	 */
	public onManagedIndexerConfigChange(listener: (config: ManagedIndexerConfig) => void): vscode.Disposable {
		this.configEmitter.on("managed-indexer-config-changed", listener)
		return {
			dispose: () => this.configEmitter.off("managed-indexer-config-changed", listener),
		}
	}
	// kilocode_change end

	private static _instance: ContextProxy | null = null

	static get instance() {
		if (!this._instance) {
			throw new Error("ContextProxy not initialized")
		}

		return this._instance
	}

	static async getInstance(context: vscode.ExtensionContext) {
		if (this._instance) {
			return this._instance
		}

		this._instance = new ContextProxy(context)
		await this._instance.initialize()

		return this._instance
	}
}
