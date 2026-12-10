// kilocode_change - new file
import * as os from "os"
import * as path from "path"
import * as fs from "fs/promises"

let taskRoot = ""

vi.mock("../../../utils/storage", () => ({
	getTaskDirectoryPath: async (_globalStoragePath: string, taskId: string, create = true) => {
		const dir = path.join(taskRoot, taskId)
		if (create) await fs.mkdir(dir, { recursive: true })
		return dir
	},
}))

import { QUEUED_MESSAGES_FILE, readQueuedMessages, saveQueuedMessages } from "../queuedMessages"

describe("queued messages persistence", () => {
	beforeEach(async () => {
		taskRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ivol-queued-"))
	})

	afterEach(async () => {
		await fs.rm(taskRoot, { recursive: true, force: true })
	})

	it("keeps sent messages on disk so a reloaded window can deliver them", async () => {
		const messages = [
			{ id: "a", timestamp: 1, text: "first", images: ["data:image/png;base64,AA"] },
			{ id: "b", timestamp: 2, text: "second" },
		]
		await saveQueuedMessages("/global", "task-1", messages)
		expect(await readQueuedMessages("/global", "task-1")).toEqual(messages)
	})

	it("removes the file when the queue is empty and never creates a task directory for it", async () => {
		await saveQueuedMessages("/global", "task-1", [{ id: "a", timestamp: 1, text: "first" }])
		await saveQueuedMessages("/global", "task-1", [])
		await expect(fs.access(path.join(taskRoot, "task-1", QUEUED_MESSAGES_FILE))).rejects.toThrow()

		await saveQueuedMessages("/global", "task-2", [])
		await expect(fs.access(path.join(taskRoot, "task-2"))).rejects.toThrow()
	})

	it("returns an empty queue for a task without saved messages and skips malformed entries", async () => {
		expect(await readQueuedMessages("/global", "missing")).toEqual([])

		await fs.mkdir(path.join(taskRoot, "task-3"), { recursive: true })
		await fs.writeFile(
			path.join(taskRoot, "task-3", QUEUED_MESSAGES_FILE),
			JSON.stringify([{ id: "ok", timestamp: 1, text: "keep" }, { text: "no id" }, null]),
		)
		expect(await readQueuedMessages("/global", "task-3")).toEqual([{ id: "ok", timestamp: 1, text: "keep" }])
	})
})
