import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { type Context, retryAssistantCall, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { convertToLlm, type ExtensionAPI, serializeConversation, SettingsManager } from "@earendil-works/pi-coding-agent";

type OutputItem = { content?: { type: string }[] };

// Responses adapters can flatten refusal blocks and incomplete replies to a normal stop.
function summaryFailure(data: unknown): string | undefined {
  const event = data as {
    type?: string;
    part?: { type: string };
    item?: OutputItem;
    response?: { status?: string; output?: OutputItem[] };
  };
  if (typeof event?.type !== "string" || !event.type.startsWith("response.")) return;
  const refused = (item?: OutputItem) =>
    Array.isArray(item?.content) && item.content.some(part => part.type === "refusal");
  if (event.type.startsWith("response.refusal.") || event.part?.type === "refusal" ||
    refused(event.item) || event.response?.output?.some(refused)) {
    return "Model refused to summarize.";
  }
  const status = event.response?.status;
  if (event.type === "response.incomplete" ||
    ((event.type === "response.completed" || event.type === "response.done") && status && status !== "completed")) {
    return `Summary did not complete (${status ?? event.type}).`;
  }
  return undefined;
}

export default function (pi: ExtensionAPI) {
  pi.on("session_before_compact", async (event, ctx) => {
    try {
      event.signal.throwIfAborted();
      const model = ctx.model;
      if (!model) throw new Error("No model selected for compaction.");
      const systemPrompt = readFileSync(new URL("./COMPACTION.md", import.meta.url), "utf8").trim();
      if (!systemPrompt) throw new Error("COMPACTION.md must not be empty.");

      const { preparation, customInstructions, signal } = event;
      const { messagesToSummarize, turnPrefixMessages, previousSummary } = preparation;

      const settings = SettingsManager.inMemory(pi.getSettings());
      const context: Context = {
        systemPrompt,
        messages: [{
          role: "user",
          content: [{
            type: "text",
            text: JSON.stringify({
              previousSummary: previousSummary ?? null,
              conversation: serializeConversation(convertToLlm([...messagesToSummarize, ...turnPrefixMessages])),
              customInstructions: customInstructions ?? null,
            }),
          }],
          timestamp: Date.now(),
        }],
      };
      const provider = settings.getProviderRetrySettings();
      const idleTimeout = settings.getHttpIdleTimeoutMs();
      const options: SimpleStreamOptions = {
        ...provider,
        transport: settings.getTransport(),
        timeoutMs: provider.timeoutMs ?? (idleTimeout === 0 ? 2147483647 : idleTimeout),
        websocketConnectTimeoutMs: settings.getWebSocketConnectTimeoutMs(),
        signal,
        cacheRetention: "none",
        sessionId: randomUUID(),
      };
      const response = await retryAssistantCall(async () => {
        let failure: string | undefined;
        const result = await ctx.modelRegistry.streamSimple(model, context, {
          ...options,
          onProviderStreamEvent(data) {
            failure ??= summaryFailure(data);
          },
        }).result();
        if (failure && result.stopReason === "stop") throw new Error(failure);
        return result;
      }, settings.getRetrySettings(), signal);

      signal.throwIfAborted();
      if (response.stopReason !== "stop") {
        throw new Error(`Summary did not complete (${response.stopReason}): ${response.errorMessage ?? ""}`);
      }
      if (response.content.some((block) => block.type === "toolCall")) {
        throw new Error("Compaction must not call tools.");
      }
      const summary = response.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n").trim();
      if (!summary) throw new Error("Compaction summary was empty.");

      return {
        compaction: {
          summary,
          firstKeptEntryId: preparation.firstKeptEntryId,
          tokensBefore: preparation.tokensBefore,
          usage: response.usage,
        },
      };
    } catch (error) {
      try {
        if (!event.signal.aborted) {
          const message = `Custom compaction cancelled: ${String(error)}`;
          if (ctx.hasUI) ctx.ui.notify(message, "error");
          else console.error(message);
        }
      } finally {
        // Throwing here lets Pi continue with the native prompt. Always cancel.
        return { cancel: true };
      }
    }
  });
}
