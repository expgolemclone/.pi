import { findPackageJSON } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { clampThinkingLevel, InMemoryCredentialStore, type Provider } from "@earendil-works/pi-ai";
import { type ExtensionAPI, getPackageDir, ModelRuntime } from "@earendil-works/pi-coding-agent";

const targetModel = "gpt-6.3-astra";
const fastMode = Symbol.for("pi.fast-mode");

export default async function (pi: ExtensionAPI) {
  // Pi aliases the pi-ai root to its extension view, not the API subpaths.
  const manifest = findPackageJSON("@earendil-works/pi-ai", pathToFileURL(join(getPackageDir(), "package.json")));
  const { buildBaseOptions }: typeof import("@earendil-works/pi-ai/api/simple-options") =
    await import(pathToFileURL(join(dirname(manifest!), "dist/api/simple-options.js")).href);

  // Other extensions can retain and later restore our dispatch across /reload.
  // Keep their routing intact, but never leave paid priority active after shutdown.
  const installed = new Map<string, Provider["streamSimple"]>();
  pi.on("session_start", async (_event, { modelRegistry }) => {
    // Start with Pi's refreshable providers, before models.json and virtual routes.
    // The session registry supplies the actual credentials and cached catalogs.
    const builtins = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false,
    });
    for (const id of ["openai", "openai-codex"]) {
      const provider = builtins.getProvider(id)!;
      const api = id === "openai" ? "openai-responses" : "openai-codex-responses";
      if (modelRegistry.find(id, targetModel)?.api !== api) continue;
      const config = modelRegistry.getRegisteredProviderConfig(id);
      const previous = modelRegistry.getRegisteredNativeProvider(id)?.streamSimple ?? config?.streamSimple;
      if ((previous && !(fastMode in previous)) || (config?.api && config.api !== api)) continue;

      // Dispatch after routing, including direct requests such as /tree and compaction.
      const streamSimple: Provider["streamSimple"] = (model, context, options) => {
        // Named registrations also receive stream() calls with API-specific options.
        if (options && ("serviceTier" in options || "reasoningEffort" in options ||
          "reasoningSummary" in options || "textVerbosity" in options)) {
          return provider.stream(model, context, options);
        }
        if (installed.get(id) !== streamSimple || model.provider !== id || model.api !== api || model.id !== targetModel) {
          return provider.streamSimple(model, context, options);
        }
        // streamSimple drops serviceTier. The native stream needs it for pricing too.
        const level = options?.reasoning ? clampThinkingLevel(model, options.reasoning) : "off";
        const reasoningEffort = level !== "off" ? level : id === "openai-codex" && model.reasoning ? "none" : undefined;
        return provider.stream(model, context, {
          ...buildBaseOptions(model, context, options),
          toolChoice: options?.toolChoice,
          reasoningEffort,
          serviceTier: "priority",
        });
      };
      Object.defineProperty(streamSimple, fastMode, { value: true });
      // A named registration merges with existing credentials such as pi-accounts.
      // Otherwise keep native stream() separate from the simple request API.
      if (config) pi.registerProvider(id, { api, streamSimple });
      else pi.registerProvider({ ...provider, streamSimple });
      installed.set(id, streamSimple);
    }
    if (installed.size) await modelRegistry.refresh({ allowNetwork: false, providers: [...installed.keys()] });
  });

  pi.on("session_shutdown", (_event, { modelRegistry }) => {
    for (const [id, stream] of installed) {
      const config = modelRegistry.getRegisteredProviderConfig(id);
      if (modelRegistry.getRegisteredNativeProvider(id)?.streamSimple === stream ||
        (config?.streamSimple === stream && Object.keys(config).every(key => key === "api" || key === "streamSimple"))) {
        pi.unregisterProvider(id);
      }
    }
    installed.clear();
  });
}
