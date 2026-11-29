import { once } from "node:events";
import { createServer } from "node:http";
import { expect, it, vi } from "vitest";
import { completeSimple } from "../src/compat.ts";
import type { Model } from "../src/types.ts";

function model<T extends "openai-completions" | "openai-responses">(api: T, baseUrl: string): Model<T> {
	return {
		id: "offline-model",
		name: "Offline test model",
		api,
		provider: "openai",
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		maxTokens: 100,
	};
}

const context = { messages: [{ role: "user" as const, content: "offline request", timestamp: 1 }] };

it.each(["openai-completions", "openai-responses"] as const)(
	"does not log %s request or stream payloads",
	async (api) => {
		vi.stubEnv("OPENAI_LOG", "debug");
		const debugLog = vi.spyOn(console, "debug").mockImplementation(() => {});
		const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const reply = await completeSimple(model(api, "http://offline.invalid/v1"), context, {
				apiKey: "offline-key",
				fetch: async () =>
					new Response("data: OFFLINE-REDACTION-SENTINEL\n\n", {
						headers: { "content-type": "text/event-stream" },
					}),
			});
			expect(reply.stopReason).toBe("error");
			expect(JSON.stringify([...debugLog.mock.calls, ...errorLog.mock.calls])).not.toContain("offline request");
			expect(JSON.stringify(errorLog.mock.calls)).not.toContain("OFFLINE-REDACTION-SENTINEL");
		} finally {
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
		}
	},
);

it.each(["openai-completions", "openai-responses"] as const)("aborts the %s provider response", async (api) => {
	const controller = new AbortController();
	const { promise: closed, resolve: markClosed } = Promise.withResolvers<void>();
	const server = createServer((_request, response) => {
		response.on("close", markClosed);
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.flushHeaders();
	});
	try {
		server.listen(api === "openai-completions" ? 8914 : 8915, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (typeof address !== "object" || address === null) throw new Error("Expected a TCP listener");
		const reply = await completeSimple(model(api, `http://127.0.0.1:${address.port}/v1`), context, {
			apiKey: "offline-key",
			signal: controller.signal,
			onResponse: () => controller.abort(),
		});
		expect(reply.stopReason).toBe("aborted");
		await closed;
	} finally {
		server.closeAllConnections();
		server.close();
	}
});
