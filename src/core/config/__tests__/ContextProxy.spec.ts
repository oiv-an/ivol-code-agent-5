import { isIntelligentTaskEnabled, historyItemSchema, type ProviderSettings } from "@roo-code/types" // kilocode_change
import {
	pickModelSelection,
	applyModelSelection,
	applyMaxModelPreset,
	applyAgentModelChoice,
} from "../kilocode/taskModelSelection" // kilocode_change
// npx vitest core/config/__tests__/ContextProxy.spec.ts

import * as vscode from "vscode"

import { GLOBAL_STATE_KEYS, SECRET_STATE_KEYS, GLOBAL_SECRET_KEYS } from "@roo-code/types"

import { ContextProxy } from "../ContextProxy"

vi.mock("vscode", () => ({
	workspace: { workspaceFolders: [] }, // kilocode_change: no project-local storage in legacy global-state tests.
	Uri: {
		file: vi.fn((path) => ({ path })),
	},
	ExtensionMode: {
		Development: 1,
		Production: 2,
		Test: 3,
	},
}))

describe("ContextProxy", () => {
	let proxy: ContextProxy
	let mockContext: any
	let mockGlobalState: any
	let mockSecrets: any

	beforeEach(async () => {
		// Reset mocks
		vi.clearAllMocks()

		// Mock globalState
		mockGlobalState = {
			get: vi.fn(),
			update: vi.fn().mockResolvedValue(undefined),
		}

		// Mock secrets
		mockSecrets = {
			get: vi.fn().mockResolvedValue("test-secret"),
			store: vi.fn().mockResolvedValue(undefined),
			delete: vi.fn().mockResolvedValue(undefined),
		}

		// Mock the extension context
		mockContext = {
			globalState: mockGlobalState,
			secrets: mockSecrets,
			extensionUri: { path: "/test/extension" },
			extensionPath: "/test/extension",
			globalStorageUri: { path: "/test/storage" },
			logUri: { path: "/test/logs" },
			extension: { packageJSON: { version: "1.0.0" } },
			extensionMode: vscode.ExtensionMode.Development,
		}

		// Create proxy instance
		proxy = new ContextProxy(mockContext)
		await proxy.initialize()
	})

	// kilocode_change start: conversation selections must never be persisted as shared defaults.
	it("round-trips model snapshots without secrets and preserves unset reasoning", () => {
		const selection = pickModelSelection({ apiProvider: "openai", openAiModelId: "task", openAiApiKey: "secret" })
		const item = historyItemSchema.parse(
			JSON.parse(
				JSON.stringify({
					id: "task",
					number: 1,
					ts: 1,
					task: "task",
					tokensIn: 0,
					tokensOut: 0,
					totalCost: 0,
					modelSelection: { ...selection, openAiApiKey: "injected-secret" },
				}),
			),
		)
		expect(item.modelSelection).not.toHaveProperty("openAiApiKey")
		const restored = applyModelSelection(
			{ apiProvider: "openai", openAiModelId: "default", reasoningEffort: "high", openAiApiKey: "current-key" },
			item.modelSelection,
		)
		expect(restored.openAiModelId).toBe("task")
		expect(restored.reasoningEffort).toBeUndefined()
		expect(restored.openAiApiKey).toBe("current-key")
	})
	it.each(["openai", "openai-responses"] as const)(
		"uses the saved %s context window instead of a stale task snapshot",
		(apiProvider) => {
			const profile: ProviderSettings = {
				apiProvider,
				openAiModelId: "default-model",
				openAiApiKey: "current-key",
				reasoningEffort: "high",
				openAiCustomModelInfo: { contextWindow: 400_000, supportsPromptCache: true },
			}
			const selection = pickModelSelection({
				apiProvider,
				openAiModelId: "task-model",
				reasoningEffort: "low",
				activeModelPreset: "min",
				openAiCustomModelInfo: {
					contextWindow: 256_000,
					maxTokens: 32_000,
					supportsPromptCache: true,
					reasoningEffort: "low",
				},
			})
			const restored = applyModelSelection(profile, selection)
			expect(restored).toMatchObject({
				openAiModelId: "task-model",
				openAiApiKey: "current-key",
				reasoningEffort: "low",
				activeModelPreset: "min",
				openAiCustomModelInfo: {
					contextWindow: 400_000,
					reasoningEffort: "low",
				},
			})
			// kilocode_change: the profile has no saved output limit, so the stale 32K is dropped
			expect(restored.openAiCustomModelInfo?.maxTokens).toBeUndefined()
			expect(selection.openAiCustomModelInfo?.contextWindow).toBe(256_000)
			expect(profile.openAiModelId).toBe("default-model")
			expect(profile.reasoningEffort).toBe("high")
			expect(
				applyModelSelection(profile, pickModelSelection({ apiProvider })).openAiCustomModelInfo?.contextWindow,
			).toBe(400_000)
			const profileWithoutInfo: ProviderSettings = { ...profile, openAiCustomModelInfo: undefined }
			expect(applyModelSelection(profileWithoutInfo, selection).openAiCustomModelInfo?.contextWindow).toBe(
				256_000,
			)
		},
	)
	// kilocode_change start
	it.each(["openai", "openai-responses"] as const)(
		"uses the saved %s max output tokens instead of a stale task snapshot",
		(apiProvider) => {
			const profile: ProviderSettings = {
				apiProvider,
				openAiModelId: "default-model",
				modelMaxTokens: 64_000,
				includeMaxTokens: true,
				openAiCustomModelInfo: { contextWindow: 400_000, maxTokens: 64_000, supportsPromptCache: true },
			}
			const selection = pickModelSelection({
				apiProvider,
				openAiModelId: "task-model",
				modelMaxTokens: 128_000,
				includeMaxTokens: false,
				openAiCustomModelInfo: { contextWindow: 256_000, maxTokens: 128_000, supportsPromptCache: true },
			})
			const restored = applyModelSelection(profile, selection)
			expect(restored).toMatchObject({
				openAiModelId: "task-model",
				modelMaxTokens: 64_000,
				includeMaxTokens: true,
				openAiCustomModelInfo: { contextWindow: 400_000, maxTokens: 64_000 },
			})
			const unset = applyModelSelection({ ...profile, modelMaxTokens: undefined }, selection)
			expect(unset.modelMaxTokens).toBeUndefined()
		},
	)
	// kilocode_change end
	it("applies the Agent Manager model and reasoning choice to a copy of the profile", () => {
		const profile: ProviderSettings = {
			apiProvider: "openai",
			openAiModelId: "default-model",
			openAiApiKey: "key",
			reasoningEffort: "medium",
		}
		const result = applyAgentModelChoice(profile, "picked-model", "high")
		expect(result).toMatchObject({
			openAiModelId: "picked-model",
			reasoningEffort: "high",
			enableReasoningEffort: true,
			openAiApiKey: "key",
		})
		expect(result.kilocodeModel).toBeUndefined()
		expect(result.openAiCustomModelInfo?.reasoningEffort).toBe("high")
		expect(profile.openAiModelId).toBe("default-model")
		const off = applyAgentModelChoice(profile, undefined, "disable")
		expect(off).toMatchObject({ openAiModelId: "default-model", enableReasoningEffort: false })
		expect(off.openAiCustomModelInfo?.reasoningEffort).toBeUndefined()
	})
	it("starts new conversations on the configured MAX preset without touching credentials", () => {
		const profile: ProviderSettings = {
			apiProvider: "openai",
			openAiModelId: "medium-model",
			openAiApiKey: "key",
			reasoningEffort: "medium",
			activeModelPreset: "med",
			modelPresets: {
				max: { modelId: "big-model", reasoningEffort: "xhigh", enableReasoningEffort: true },
				med: { modelId: "medium-model", reasoningEffort: "medium", enableReasoningEffort: true },
			},
		}
		const result = applyMaxModelPreset(profile)
		expect(result).toMatchObject({
			openAiModelId: "big-model",
			reasoningEffort: "xhigh",
			enableReasoningEffort: true,
			activeModelPreset: "max",
			openAiApiKey: "key",
		})
		expect(result.openAiCustomModelInfo?.reasoningEffort).toBe("xhigh")
		expect(profile.openAiModelId).toBe("medium-model")
		const noMax: ProviderSettings = {
			apiProvider: "openai",
			openAiModelId: "m",
			modelPresets: { med: { modelId: "m" } },
		}
		expect(applyMaxModelPreset(noMax)).toBe(noMax)
		const codexProfile: ProviderSettings = {
			apiProvider: "openai-codex",
			modelPresets: { max: { modelId: "gpt" } },
		}
		const codex = applyMaxModelPreset(codexProfile)
		expect(codex.apiModelId).toBe("gpt")
	})
	it("isolates runtime model and credentials between windows without shared writes", async () => {
		await proxy.setProviderSettings({
			apiProvider: "openai",
			openAiModelId: "default",
			openAiApiKey: "default-key",
		})
		const other = new ContextProxy(mockContext)
		await other.initialize()
		await other.setProviderSettings({ apiProvider: "openai", openAiModelId: "other", openAiApiKey: "other-key" })
		mockGlobalState.update.mockClear()
		mockSecrets.store.mockClear()
		mockSecrets.delete.mockClear()
		proxy.setRuntimeProviderSettings("task-profile", {
			apiProvider: "openai",
			openAiModelId: "task-model",
			openAiApiKey: "task-key",
			modelTemperature: null,
		})
		expect(proxy.getProviderSettings()).toMatchObject({
			openAiModelId: "task-model",
			openAiApiKey: "task-key",
			modelTemperature: null,
		})
		expect(proxy.getValue("currentApiConfigName")).toBe("task-profile")
		expect(other.getProviderSettings()).toMatchObject({ openAiModelId: "other", openAiApiKey: "other-key" })
		expect(mockGlobalState.update).not.toHaveBeenCalled()
		expect(mockSecrets.store).not.toHaveBeenCalled()
		expect(mockSecrets.delete).not.toHaveBeenCalled()
		proxy.clearRuntimeProviderSettings()
		expect(proxy.getProviderSettings().openAiModelId).toBe("default")
	})
	// kilocode_change end

	describe("read-only pass-through properties", () => {
		it("should return extension properties from the original context", () => {
			expect(proxy.extensionUri).toBe(mockContext.extensionUri)
			expect(proxy.extensionPath).toBe(mockContext.extensionPath)
			expect(proxy.globalStorageUri).toBe(mockContext.globalStorageUri)
			expect(proxy.logUri).toBe(mockContext.logUri)
			expect(proxy.extension).toBe(mockContext.extension)
			expect(proxy.extensionMode).toBe(mockContext.extensionMode)
		})
	})

	describe("constructor", () => {
		it("should initialize state cache with all global state keys", () => {
			// +1 for the migration check of old nested settings
			expect(mockGlobalState.get).toHaveBeenCalledTimes(GLOBAL_STATE_KEYS.length + 1)
			for (const key of GLOBAL_STATE_KEYS) {
				expect(mockGlobalState.get).toHaveBeenCalledWith(key)
			}
			// Also check for migration call
			expect(mockGlobalState.get).toHaveBeenCalledWith("openRouterImageGenerationSettings")
		})

		it("should initialize secret cache with all secret keys", () => {
			expect(mockSecrets.get).toHaveBeenCalledTimes(SECRET_STATE_KEYS.length + GLOBAL_SECRET_KEYS.length)
			for (const key of SECRET_STATE_KEYS) {
				expect(mockSecrets.get).toHaveBeenCalledWith(key)
			}
			for (const key of GLOBAL_SECRET_KEYS) {
				expect(mockSecrets.get).toHaveBeenCalledWith(key)
			}
		})
	})

	// kilocode_change start: mode and provider profile are remembered per project
	describe("project-scoped selections", () => {
		it("keeps mode and profile in workspace state, independent of other projects", async () => {
			const store = new Map<string, unknown>()
			mockContext.workspaceState = {
				get: vi.fn((key: string) => store.get(key)),
				update: vi.fn(async (key: string, value: unknown) => void store.set(key, value)),
			}
			mockGlobalState.get.mockImplementation((key: string) => (key === "mode" ? "code" : undefined))
			const projectProxy = new ContextProxy(mockContext)
			await projectProxy.initialize()

			expect(projectProxy.getGlobalState("mode")).toBe("code")
			mockGlobalState.update.mockClear()
			await projectProxy.updateGlobalState("mode", "review")
			await projectProxy.setProjectProviderProfileName("PROX_VS")

			expect(projectProxy.getGlobalState("mode")).toBe("review")
			expect(projectProxy.getProjectProviderProfileName()).toBe("PROX_VS")
			expect(mockGlobalState.update).not.toHaveBeenCalledWith("mode", expect.anything())
		})

		const makeProject = async (globalStore: Map<string, unknown>) => {
			const store = new Map<string, unknown>()
			const context = {
				...mockContext,
				globalState: {
					get: vi.fn((key: string) => globalStore.get(key)),
					update: vi.fn(async (key: string, value: unknown) => void globalStore.set(key, value)),
				},
				workspaceState: {
					get: vi.fn((key: string) => store.get(key)),
					update: vi.fn(async (key: string, value: unknown) => void store.set(key, value)),
				},
			}
			const projectProxy = new ContextProxy(context as any)
			await projectProxy.initialize()
			return projectProxy
		}

		it("keeps auto-approve choices per project and shares them only via save for all projects", async () => {
			const globalStore = new Map<string, unknown>([
				["alwaysAllowExecute", true],
				["allowedMaxRequests", 20],
			])
			const a = await makeProject(globalStore)
			const b = await makeProject(globalStore)

			await a.setValue("alwaysAllowExecute", false)
			await a.setValue("blockWriteOutsideWorkspace", true)
			await a.setValue("allowedMaxRequests", undefined)

			expect(a.getValue("alwaysAllowExecute")).toBe(false)
			expect(a.getValue("blockWriteOutsideWorkspace")).toBe(true)
			expect(a.getValue("allowedMaxRequests")).toBeUndefined()
			// Another project still sees the shared defaults.
			expect(b.getValue("alwaysAllowExecute")).toBe(true)
			expect(b.getValue("blockWriteOutsideWorkspace")).toBeUndefined()
			expect(b.getValue("allowedMaxRequests")).toBe(20)
			expect(globalStore.get("alwaysAllowExecute")).toBe(true)

			// b has its own change before the save; the save must replace it.
			await b.setValue("alwaysAllowMcp", true)
			await new Promise((resolve) => setTimeout(resolve, 2))
			await a.saveAutoApproveForAllProjects()

			expect(b.getValue("alwaysAllowExecute")).toBe(false)
			expect(b.getValue("blockWriteOutsideWorkspace")).toBe(true)
			expect(b.getValue("allowedMaxRequests")).toBeUndefined()
			expect(b.getValue("alwaysAllowMcp")).toBeUndefined()

			// A later own change in b stays local and keeps the other new defaults.
			await new Promise((resolve) => setTimeout(resolve, 2))
			await b.setValue("blockReadOutsideWorkspace", true)
			expect(b.getValue("blockReadOutsideWorkspace")).toBe(true)
			expect(b.getValue("blockWriteOutsideWorkspace")).toBe(true)
			expect(a.getValue("blockReadOutsideWorkspace")).toBeUndefined()
		})
	})
	// kilocode_change end

	describe("getGlobalState", () => {
		it("should return value from cache when it exists", async () => {
			// Manually set a value in the cache
			await proxy.updateGlobalState("apiProvider", "deepseek")

			// Should return the cached value
			const result = proxy.getGlobalState("apiProvider")
			expect(result).toBe("deepseek")

			// Original context should be called once during updateGlobalState (+1 for migration check)
			expect(mockGlobalState.get).toHaveBeenCalledTimes(GLOBAL_STATE_KEYS.length + 1) // From initialization + migration check
		})

		it("should handle default values correctly", async () => {
			// No value in cache
			const result = proxy.getGlobalState("apiProvider", "deepseek")
			expect(result).toBe("deepseek")
		})

		it("should bypass cache for pass-through state keys", async () => {
			// Setup mock return value
			mockGlobalState.get.mockReturnValue("pass-through-value")

			// Use a pass-through key (taskHistory)
			const result = proxy.getGlobalState("taskHistory")

			// Should get value directly from original context
			expect(result).toBe("pass-through-value")
			expect(mockGlobalState.get).toHaveBeenCalledWith("taskHistory")
		})

		it("should respect default values for pass-through state keys", async () => {
			// Setup mock to return undefined
			mockGlobalState.get.mockReturnValue(undefined)

			// Use a pass-through key with default value
			const historyItems = [
				{
					id: "1",
					number: 1,
					ts: 1,
					task: "test",
					tokensIn: 1,
					tokensOut: 1,
					totalCost: 1,
				},
			]

			const result = proxy.getGlobalState("taskHistory", historyItems)

			// Should return default value when original context returns undefined
			expect(result).toBe(historyItems)
		})
	})

	describe("updateGlobalState", () => {
		it("should update state directly in original context", async () => {
			await proxy.updateGlobalState("apiProvider", "deepseek")

			// Should have called original context
			expect(mockGlobalState.update).toHaveBeenCalledWith("apiProvider", "deepseek")

			// Should have stored the value in cache
			const storedValue = await proxy.getGlobalState("apiProvider")
			expect(storedValue).toBe("deepseek")
		})

		it("should bypass cache for pass-through state keys", async () => {
			const historyItems = [
				{
					id: "1",
					number: 1,
					ts: 1,
					task: "test",
					tokensIn: 1,
					tokensOut: 1,
					totalCost: 1,
				},
			]

			await proxy.updateGlobalState("taskHistory", historyItems)

			// Should update original context
			expect(mockGlobalState.update).toHaveBeenCalledWith("taskHistory", historyItems)

			// Setup mock for subsequent get
			mockGlobalState.get.mockReturnValue(historyItems)

			// Should get fresh value from original context
			const storedValue = proxy.getGlobalState("taskHistory")
			expect(storedValue).toBe(historyItems)
			expect(mockGlobalState.get).toHaveBeenCalledWith("taskHistory")
		})
	})

	describe("getSecret", () => {
		it("should return value from cache when it exists", async () => {
			// Manually set a value in the cache
			await proxy.storeSecret("apiKey", "cached-secret")

			// Should return the cached value
			const result = proxy.getSecret("apiKey")
			expect(result).toBe("cached-secret")
		})
	})

	describe("storeSecret", () => {
		it("should store secret directly in original context", async () => {
			await proxy.storeSecret("apiKey", "new-secret")

			// Should have called original context
			expect(mockSecrets.store).toHaveBeenCalledWith("apiKey", "new-secret")

			// Should have stored the value in cache
			const storedValue = await proxy.getSecret("apiKey")
			expect(storedValue).toBe("new-secret")
		})

		it("should handle undefined value for secret deletion", async () => {
			await proxy.storeSecret("apiKey", undefined)

			// Should have called delete on original context
			expect(mockSecrets.delete).toHaveBeenCalledWith("apiKey")

			// Should have stored undefined in cache
			const storedValue = await proxy.getSecret("apiKey")
			expect(storedValue).toBeUndefined()
		})
	})

	describe("setValue", () => {
		it("should route secret keys to storeSecret", async () => {
			// Spy on storeSecret
			const storeSecretSpy = vi.spyOn(proxy, "storeSecret")

			// Test with a known secret key
			await proxy.setValue("openAiApiKey", "test-api-key")

			// Should have called storeSecret
			expect(storeSecretSpy).toHaveBeenCalledWith("openAiApiKey", "test-api-key")

			// Should have stored the value in secret cache
			const storedValue = proxy.getSecret("openAiApiKey")
			expect(storedValue).toBe("test-api-key")
		})

		it("should route global state keys to updateGlobalState", async () => {
			// Spy on updateGlobalState
			const updateGlobalStateSpy = vi.spyOn(proxy, "updateGlobalState")

			// Test with a known global state key
			await proxy.setValue("apiModelId", "gpt-4")

			// Should have called updateGlobalState
			expect(updateGlobalStateSpy).toHaveBeenCalledWith("apiModelId", "gpt-4")

			// Should have stored the value in state cache
			const storedValue = proxy.getGlobalState("apiModelId")
			expect(storedValue).toBe("gpt-4")
		})
	})

	describe("setValues", () => {
		it("should process multiple values correctly", async () => {
			// Spy on setValue
			const setValueSpy = vi.spyOn(proxy, "setValue")

			// Test with multiple values
			await proxy.setValues({
				apiModelId: "gpt-4",
				apiProvider: "openai",
				mode: "test-mode",
			})

			// Should have called setValue for each key
			expect(setValueSpy).toHaveBeenCalledTimes(3)
			expect(setValueSpy).toHaveBeenCalledWith("apiModelId", "gpt-4")
			expect(setValueSpy).toHaveBeenCalledWith("apiProvider", "openai")
			expect(setValueSpy).toHaveBeenCalledWith("mode", "test-mode")

			// Should have stored all values in state cache
			expect(proxy.getGlobalState("apiModelId")).toBe("gpt-4")
			expect(proxy.getGlobalState("apiProvider")).toBe("openai")
			expect(proxy.getGlobalState("mode")).toBe("test-mode")
		})

		it("should handle both secret and global state keys", async () => {
			// Spy on storeSecret and updateGlobalState
			const storeSecretSpy = vi.spyOn(proxy, "storeSecret")
			const updateGlobalStateSpy = vi.spyOn(proxy, "updateGlobalState")

			// Test with mixed keys
			await proxy.setValues({
				apiModelId: "gpt-4", // global state
				openAiApiKey: "test-api-key", // secret
			})

			// Should have called appropriate methods
			expect(storeSecretSpy).toHaveBeenCalledWith("openAiApiKey", "test-api-key")
			expect(updateGlobalStateSpy).toHaveBeenCalledWith("apiModelId", "gpt-4")

			// Should have stored values in appropriate caches
			expect(proxy.getSecret("openAiApiKey")).toBe("test-api-key")
			expect(proxy.getGlobalState("apiModelId")).toBe("gpt-4")
		})
	})

	describe("setProviderSettings", () => {
		// kilocode_change: switching to an unset profile restores the enabled default.
		it("clears another profile's opt-out and inherits the default without persisting it", async () => {
			await proxy.setProviderSettings({ apiProvider: "openai", intelligentTaskEnabled: false })
			expect(proxy.getProviderSettings().intelligentTaskEnabled).toBe(false)
			expect(isIntelligentTaskEnabled(proxy.getProviderSettings().intelligentTaskEnabled)).toBe(false)

			await proxy.setProviderSettings({ apiProvider: "ollama" })
			expect(proxy.getProviderSettings().intelligentTaskEnabled).toBeUndefined()
			expect(isIntelligentTaskEnabled(proxy.getProviderSettings().intelligentTaskEnabled)).toBe(true)
			expect(mockGlobalState.update).toHaveBeenCalledWith("intelligentTaskEnabled", undefined)

			await proxy.setProviderSettings({ apiProvider: "openai", intelligentTaskEnabled: true })
			expect(proxy.getProviderSettings().intelligentTaskEnabled).toBe(true)
		})

		it("should clear old API configuration values and set new ones", async () => {
			// Set up initial API configuration values
			await proxy.updateGlobalState("apiModelId", "old-model")
			await proxy.updateGlobalState("openAiBaseUrl", "https://old-url.com")
			await proxy.updateGlobalState("modelTemperature", 0.7)

			// Spy on setValues
			const setValuesSpy = vi.spyOn(proxy, "setValues")

			// Call setProviderSettings with new configuration
			await proxy.setProviderSettings({
				apiModelId: "new-model",
				apiProvider: "anthropic",
				// Note: openAiBaseUrl is not included in the new config
			})

			// Verify setValues was called with the correct parameters
			// It should include undefined for openAiBaseUrl (to clear it)
			// and the new values for apiModelId and apiProvider
			expect(setValuesSpy).toHaveBeenCalledWith(
				expect.objectContaining({
					apiModelId: "new-model",
					apiProvider: "anthropic",
					openAiBaseUrl: undefined,
					modelTemperature: undefined,
				}),
			)

			// Verify the state cache has been updated correctly
			expect(proxy.getGlobalState("apiModelId")).toBe("new-model")
			expect(proxy.getGlobalState("apiProvider")).toBe("anthropic")
			expect(proxy.getGlobalState("openAiBaseUrl")).toBeUndefined()
			expect(proxy.getGlobalState("modelTemperature")).toBeUndefined()
		})

		// kilocode_change start
		it("should clear falsy provider settings when switching profiles", async () => {
			// Regression: falsy values (0, false, "") must be recognized as "set"
			// and cleared when switching. The old code used !!value (truthy check),
			// which would skip clearing these keys, causing them to leak between profiles.
			await proxy.updateGlobalState("modelTemperature", 0)
			await proxy.updateGlobalState("apiModelId", "")

			const setValuesSpy = vi.spyOn(proxy, "setValues")

			await proxy.setProviderSettings({ apiProvider: "anthropic" })

			// Both falsy values should be cleared (set to undefined) before new values are applied
			expect(setValuesSpy).toHaveBeenCalledWith(
				expect.objectContaining({
					modelTemperature: undefined,
					apiModelId: undefined,
					apiProvider: "anthropic",
				}),
			)
		})
		// kilocode_change end

		it("should handle empty API configuration", async () => {
			// Set up initial API configuration values
			await proxy.updateGlobalState("apiModelId", "old-model")
			await proxy.updateGlobalState("openAiBaseUrl", "https://old-url.com")

			// Spy on setValues
			const setValuesSpy = vi.spyOn(proxy, "setValues")

			// Call setProviderSettings with empty configuration
			await proxy.setProviderSettings({})

			// Verify setValues was called with undefined for all existing API config keys
			expect(setValuesSpy).toHaveBeenCalledWith(
				expect.objectContaining({
					apiModelId: undefined,
					openAiBaseUrl: undefined,
				}),
			)

			// Verify the state cache has been cleared
			expect(proxy.getGlobalState("apiModelId")).toBeUndefined()
			expect(proxy.getGlobalState("openAiBaseUrl")).toBeUndefined()
		})
	})

	describe("resetAllState", () => {
		it("should clear all in-memory caches", async () => {
			// Setup initial state in caches
			await proxy.setValues({
				apiModelId: "gpt-4", // global state
				openAiApiKey: "test-api-key", // secret
			})

			// Verify initial state
			expect(proxy.getGlobalState("apiModelId")).toBe("gpt-4")
			expect(proxy.getSecret("openAiApiKey")).toBe("test-api-key")

			// Reset all state
			await proxy.resetAllState()

			// Caches should be reinitialized with values from the context
			// Since our mock globalState.get returns undefined by default,
			// the cache should now contain undefined values
			expect(proxy.getGlobalState("apiModelId")).toBeUndefined()
		})

		it("should update all global state keys to undefined", async () => {
			// Setup initial state
			await proxy.updateGlobalState("apiModelId", "gpt-4")
			await proxy.updateGlobalState("apiProvider", "openai")

			// Reset all state
			await proxy.resetAllState()

			// Should have called update with undefined for each key
			for (const key of GLOBAL_STATE_KEYS) {
				expect(mockGlobalState.update).toHaveBeenCalledWith(key, undefined)
			}

			// Total calls should include initial setup + reset operations
			const expectedUpdateCalls = 2 + GLOBAL_STATE_KEYS.length
			expect(mockGlobalState.update).toHaveBeenCalledTimes(expectedUpdateCalls)
		})

		it("should delete all secrets", async () => {
			// Setup initial secrets
			await proxy.storeSecret("apiKey", "test-api-key")
			await proxy.storeSecret("openAiApiKey", "test-openai-key")

			// Reset all state
			await proxy.resetAllState()

			// Should have called delete for each key
			for (const key of SECRET_STATE_KEYS) {
				expect(mockSecrets.delete).toHaveBeenCalledWith(key)
			}
			for (const key of GLOBAL_SECRET_KEYS) {
				expect(mockSecrets.delete).toHaveBeenCalledWith(key)
			}

			// Total calls should equal the number of secret keys
			expect(mockSecrets.delete).toHaveBeenCalledTimes(SECRET_STATE_KEYS.length + GLOBAL_SECRET_KEYS.length)
		})

		it("should reinitialize caches after reset", async () => {
			// Spy on initialization methods
			const initializeSpy = vi.spyOn(proxy as any, "initialize")

			// Reset all state
			await proxy.resetAllState()

			// Should reinitialize caches
			expect(initializeSpy).toHaveBeenCalledTimes(1)
		})
	})

	describe("invalid apiProvider migration", () => {
		it("should clear invalid apiProvider from storage during initialization", async () => {
			// Reset and create a new proxy with invalid provider in state
			vi.clearAllMocks()
			mockGlobalState.get.mockImplementation((key: string) => {
				if (key === "apiProvider") {
					return "invalid-removed-provider" // Invalid/removed provider
				}
				return undefined
			})

			const proxyWithInvalidProvider = new ContextProxy(mockContext)
			await proxyWithInvalidProvider.initialize()

			// Should have cleared the invalid apiProvider
			expect(mockGlobalState.update).toHaveBeenCalledWith("apiProvider", undefined)
		})

		it("should not modify valid apiProvider during initialization", async () => {
			// Reset and create a new proxy with valid provider in state
			vi.clearAllMocks()
			mockGlobalState.get.mockImplementation((key: string) => {
				if (key === "apiProvider") {
					return "anthropic" // Valid provider
				}
				return undefined
			})

			const proxyWithValidProvider = new ContextProxy(mockContext)
			await proxyWithValidProvider.initialize()

			// Should NOT have called update for apiProvider (it's valid)
			const updateCalls = mockGlobalState.update.mock.calls
			const apiProviderUpdateCalls = updateCalls.filter((call: any[]) => call[0] === "apiProvider")
			expect(apiProviderUpdateCalls.length).toBe(0)
		})
	})

	describe("getProviderSettings", () => {
		it("should sanitize invalid apiProvider before parsing", async () => {
			// Set an invalid provider in state
			await proxy.updateGlobalState("apiProvider", "invalid-removed-provider" as any)
			await proxy.updateGlobalState("apiModelId", "some-model")

			const settings = proxy.getProviderSettings()

			// The invalid apiProvider should be sanitized (removed)
			expect(settings.apiProvider).toBeUndefined()
			// Other settings should still be present
			expect(settings.apiModelId).toBe("some-model")
		})

		it("should pass through valid apiProvider", async () => {
			// Set a valid provider in state
			await proxy.updateGlobalState("apiProvider", "anthropic")
			await proxy.updateGlobalState("apiModelId", "claude-3-opus-20240229")

			const settings = proxy.getProviderSettings()

			// Valid provider should be returned
			expect(settings.apiProvider).toBe("anthropic")
			expect(settings.apiModelId).toBe("claude-3-opus-20240229")
		})

		it("should handle undefined apiProvider gracefully", async () => {
			// Ensure no provider is set
			await proxy.updateGlobalState("apiProvider", undefined)

			const settings = proxy.getProviderSettings()

			// Should not throw and should return undefined
			expect(settings.apiProvider).toBeUndefined()
		})
	})
})
