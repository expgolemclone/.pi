import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type RequestModel = { id: string; provider: string; api: string };

export function fastModePayload(payload: unknown, model: RequestModel | undefined, thinkingLevel: string) {
  if (
    model?.id !== "gpt-6.1-terra" ||
    thinkingLevel !== "max" ||
    !((model.provider === "openai" && model.api === "openai-responses") ||
      (model.provider === "openai-codex" && model.api === "openai-codex-responses")) ||
    !payload || typeof payload !== "object" || Array.isArray(payload) ||
    !("model" in payload) || payload.model !== model.id
  ) return;
  return { ...payload, service_tier: "priority" };
}

export default function (pi: ExtensionAPI) {
  pi.on("before_provider_request", (event, ctx) =>
    fastModePayload(event.payload, ctx.model, pi.getThinkingLevel()),
  );
}
