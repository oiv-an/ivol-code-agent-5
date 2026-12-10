// kilocode_change - new file
import * as path from "path"
import * as fs from "fs/promises"

import type { QueuedMessage } from "@roo-code/types"

import { safeWriteJson } from "../../utils/safeWriteJson"
import { fileExistsAtPath } from "../../utils/fs"
import { getTaskDirectoryPath } from "../../utils/storage"

/**
 * Messages the user sent while the task was busy. They are kept on disk so that a hung
 * window, Reload Window or a closed panel never loses them; the task delivers them when
 * it is opened again.
 */
export const QUEUED_MESSAGES_FILE = "queued_messages.json"

export async function readQueuedMessages(globalStoragePath: string, taskId: string): Promise<QueuedMessage[]> {
	const taskDir = await getTaskDirectoryPath(globalStoragePath, taskId, false)
	const filePath = path.join(taskDir, QUEUED_MESSAGES_FILE)
	if (!(await fileExistsAtPath(filePath))) return []
	const parsed = JSON.parse(await fs.readFile(filePath, "utf8"))
	if (!Array.isArray(parsed)) throw new Error(`Invalid queued messages: ${filePath}`)
	return parsed.filter(
		(message): message is QueuedMessage =>
			!!message &&
			typeof message.id === "string" &&
			typeof message.text === "string" &&
			(!!message.text || (Array.isArray(message.images) && message.images.length > 0)),
	)
}

export async function saveQueuedMessages(
	globalStoragePath: string,
	taskId: string,
	messages: QueuedMessage[],
): Promise<void> {
	const taskDir = await getTaskDirectoryPath(globalStoragePath, taskId, messages.length > 0)
	const filePath = path.join(taskDir, QUEUED_MESSAGES_FILE)
	if (messages.length === 0) {
		// Nothing pending: remove the file only if it exists, never create a task directory for it.
		if (await fileExistsAtPath(filePath)) await fs.rm(filePath, { force: true })
		return
	}
	await safeWriteJson(filePath, messages)
}
