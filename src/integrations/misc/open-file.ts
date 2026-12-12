import * as path from "path"
import * as os from "os"
import * as vscode from "vscode"
import { arePathsEqual, getWorkspacePath } from "../../utils/path"
import { t } from "../../i18n"

interface OpenFileOptions {
	create?: boolean
	content?: string
	line?: number
}

// kilocode_change start
// Media, office documents, archives and other binary formats cannot be shown as text documents.
// They are handed to the operating system's default application instead.
const SYSTEM_APP_EXTENSIONS = new Set([
	// images (svg stays in the editor: it is text/source)
	"png",
	"jpg",
	"jpeg",
	"gif",
	"bmp",
	"webp",
	"tif",
	"tiff",
	"ico",
	"icns",
	"heic",
	"heif",
	"avif",
	"psd",
	"raw",
	"cr2",
	"nef",
	"dng",
	// video
	"mp4",
	"m4v",
	"mov",
	"avi",
	"mkv",
	"webm",
	"wmv",
	"flv",
	"mpg",
	"mpeg",
	"3gp",
	// audio
	"mp3",
	"wav",
	"ogg",
	"oga",
	"opus",
	"flac",
	"aac",
	"m4a",
	"wma",
	"aiff",
	"aif",
	"mid",
	"midi",
	// documents
	"pdf",
	"doc",
	"docx",
	"xls",
	"xlsx",
	"ppt",
	"pptx",
	"odt",
	"ods",
	"odp",
	"rtf",
	"pages",
	"numbers",
	"key",
	"epub",
	// archives and disk images
	"zip",
	"rar",
	"7z",
	"tar",
	"gz",
	"tgz",
	"bz2",
	"xz",
	"dmg",
	"iso",
	"pkg",
	// fonts
	"ttf",
	"otf",
	"woff",
	"woff2",
])

// ".ts" (TypeScript vs MPEG transport stream) is deliberately absent: source code wins.
export function shouldOpenWithSystemApp(filePath: string): boolean {
	const ext = path.extname(filePath).slice(1).toLowerCase()
	return ext.length > 0 && SYSTEM_APP_EXTENSIONS.has(ext)
}

function isBinaryOpenError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error)
	return /binary/i.test(message)
}

async function openWithSystemApp(uri: vscode.Uri): Promise<void> {
	const opened = await vscode.env.openExternal(uri)
	if (!opened) {
		throw new Error(`The system could not open ${uri.fsPath}`)
	}
}
// kilocode_change end

export async function openFile(filePath: string, options: OpenFileOptions = {}) {
	try {
		// Store the original path for error messages before any modifications
		const originalFilePathForError = filePath

		// Try to decode the URI component, but if it fails, use the original path
		try {
			filePath = decodeURIComponent(filePath)
		} catch (decodeError) {
			// If decoding fails (e.g., invalid escape sequences), continue with the original path
			console.warn(`Failed to decode file path: ${decodeError}. Using original path.`)
		}

		const workspaceRoot = getWorkspacePath()
		const homeDir = os.homedir()

		const attemptPaths: string[] = []

		if (filePath.startsWith("./")) {
			const relativePart = filePath.slice(2)
			if (workspaceRoot) {
				attemptPaths.push(path.join(workspaceRoot, relativePart))
			}
			if (homeDir) {
				const homePath = path.join(homeDir, relativePart)
				// Add home path if it's different from what might have been added via workspaceRoot
				// (e.g. if workspaceRoot itself is the home directory)
				if (!attemptPaths.includes(homePath)) {
					attemptPaths.push(homePath)
				}
			}
			// If no workspace and no home, or if paths were identical.
			if (attemptPaths.length === 0) {
				attemptPaths.push(filePath) // Try the original relative path as a last resort
			}
		} else {
			attemptPaths.push(filePath) // Assumed absolute or directly resolvable
		}

		let fileStat: vscode.FileStat | undefined
		let successfulUri: vscode.Uri | undefined

		for (const p of attemptPaths) {
			try {
				const tempUri = vscode.Uri.file(p)
				fileStat = await vscode.workspace.fs.stat(tempUri)
				successfulUri = tempUri // Path found
				break // Exit loop once a path is successfully stated
			} catch (e) {
				// Stat failed for this path, continue to the next one
			}
		}

		let uriToProcess: vscode.Uri

		if (fileStat && successfulUri) {
			// Path was found
			if (fileStat.type === vscode.FileType.Directory) {
				await vscode.commands.executeCommand("revealInExplorer", successfulUri)
				// Attempt to expand the revealed directory in the explorer.
				// This requires the explorer to have focus and the item to be selected.
				// A slight delay might sometimes be needed for focus to shift,
				// but often it works immediately after revealInExplorer.
				try {
					await vscode.commands.executeCommand("list.expand")
				} catch (expandError) {
					// Log or handle if expansion specifically fails, though often not critical
					console.warn("Could not expand directory in explorer:", expandError)
				}
				return // Done for directories
			}
			uriToProcess = successfulUri // It's an existing file
			// kilocode_change start
			if (shouldOpenWithSystemApp(uriToProcess.fsPath)) {
				await openWithSystemApp(uriToProcess)
				return
			}
			// kilocode_change end
		} else {
			// Path was not found in any attempted locations. Consider creation.
			if (
				options.create &&
				!(originalFilePathForError.endsWith("/") || originalFilePathForError.endsWith("\\"))
			) {
				let pathToCreateAt: string
				if (originalFilePathForError.startsWith("./")) {
					const relativePart = originalFilePathForError.slice(2)
					if (workspaceRoot) {
						pathToCreateAt = path.join(workspaceRoot, relativePart)
					} else if (homeDir) {
						pathToCreateAt = path.join(homeDir, relativePart)
					} else {
						pathToCreateAt = originalFilePathForError // Fallback: use original relative path
					}
				} else {
					pathToCreateAt = originalFilePathForError // Absolute path
				}

				uriToProcess = vscode.Uri.file(pathToCreateAt)
				const contentToCreate = options.content || ""
				await vscode.workspace.fs.writeFile(uriToProcess, Buffer.from(contentToCreate, "utf8"))
				// File is now created, uriToProcess points to it.
			} else {
				// Not creating, or it's a directory-like path that doesn't exist.
				throw new Error(`Path does not exist: ${originalFilePathForError}`)
			}
		}

		// At this point, uriToProcess points to an existing file or a newly created file.
		// Check if the document is already open in a tab group that's not in the active editor's column
		try {
			for (const group of vscode.window.tabGroups.all) {
				const existingTab = group.tabs.find(
					(tab) =>
						tab.input instanceof vscode.TabInputText &&
						arePathsEqual(tab.input.uri.fsPath, uriToProcess.fsPath),
				)
				if (existingTab) {
					const activeColumn = vscode.window.activeTextEditor?.viewColumn
					const tabColumn = vscode.window.tabGroups.all.find((group) =>
						group.tabs.includes(existingTab),
					)?.viewColumn
					if (activeColumn && activeColumn !== tabColumn && !existingTab.isDirty) {
						await vscode.window.tabGroups.close(existingTab)
					}
					break
				}
			}
		} catch {} // not essential, sometimes tab operations fail

		// kilocode_change start
		let document: vscode.TextDocument
		try {
			document = await vscode.workspace.openTextDocument(uriToProcess)
		} catch (openError) {
			// Unknown binary formats: VS Code refuses them as text, let the OS pick an app.
			if (isBinaryOpenError(openError)) {
				await openWithSystemApp(uriToProcess)
				return
			}
			throw openError
		}
		// kilocode_change end
		const selection =
			options.line !== undefined
				? new vscode.Selection(Math.max(options.line - 1, 0), 0, Math.max(options.line - 1, 0), 0)
				: undefined
		await vscode.window.showTextDocument(document, {
			preview: false,
			selection,
		})
	} catch (error) {
		if (error instanceof Error) {
			vscode.window.showErrorMessage(t("common:errors.could_not_open_file", { errorMessage: error.message }))
		} else {
			vscode.window.showErrorMessage(t("common:errors.could_not_open_file_generic"))
		}
	}
}
