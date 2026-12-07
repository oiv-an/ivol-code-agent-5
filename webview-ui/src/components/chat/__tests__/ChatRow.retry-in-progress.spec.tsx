// kilocode_change - new file
import React from "react"

import { render, screen } from "@/utils/test-utils"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { ExtensionStateContextProvider } from "@src/context/ExtensionStateContext"
import { ChatRowContent } from "../ChatRow"

vi.mock("react-i18next", () => ({
	useTranslation: () => ({
		t: (key: string) => {
			const map: Record<string, string> = {
				"chat:apiRequest.retrying": "Retrying the request…",
			}
			return map[key] ?? key
		},
		i18n: { exists: () => true },
	}),
	Trans: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
	initReactI18next: { type: "3rdParty", init: () => {} },
}))

const queryClient = new QueryClient()

function renderRetryRow(message: any, isLast: boolean) {
	return render(
		<ExtensionStateContextProvider>
			<QueryClientProvider client={queryClient}>
				<ChatRowContent
					message={message}
					isExpanded={false}
					isLast={isLast}
					isStreaming={false}
					onToggleExpand={() => {}}
					onSuggestionClick={() => {}}
					onBatchFileResponse={() => {}}
					onFollowUpUnmount={() => {}}
					isFollowUpAnswered={false}
				/>
			</QueryClientProvider>
		</ExtensionStateContextProvider>,
	)
}

const retryRow = (text: string, partial: boolean) => ({
	type: "say",
	say: "api_req_retry_delayed",
	ts: Date.now(),
	partial,
	text,
})

describe("ChatRow - automatic retry after a provider error", () => {
	it("shows the countdown while waiting before the next attempt", () => {
		renderRetryRow(retryRow("400\nInvalid request\n<retry_timer>7</retry_timer>", true), true)

		expect(screen.getByText("7s")).toBeInTheDocument()
		expect(screen.queryByTestId("api-retry-in-progress")).toBeNull()
	})

	it("shows that the retry request is running once the countdown on the newest row ends", () => {
		renderRetryRow(retryRow("400\nInvalid request\n", false), true)

		expect(screen.getByTestId("api-retry-in-progress")).toBeInTheDocument()
		expect(screen.getByText("Retrying the request…")).toBeInTheDocument()
	})

	it("keeps older error rows static after the task moved on", () => {
		renderRetryRow(retryRow("400\nInvalid request\n", false), false)

		expect(screen.queryByTestId("api-retry-in-progress")).toBeNull()
		expect(screen.queryByText("Retrying the request…")).toBeNull()
	})
})
