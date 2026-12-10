import { createModel, extendAdapter } from "@tanstack/ai";
import {
  type OpenAIChatModel,
  createOpenaiEmbedding,
  createOpenaiSpeech,
  createOpenaiTranscription,
} from "@tanstack/ai-openai";

import type { AgentContext } from "../types/telemetry";
import { telemetryHeaders } from "./otel";

import { GatewayTextAdapter } from "./gatewayText";

function createGatewayChat<TModel extends OpenAIChatModel>(
  model: TModel,
  apiKey: string,
  config?: Omit<ConstructorParameters<typeof GatewayTextAdapter<TModel>>[0], "apiKey">,
) {
  // The gateway deliberately preserves tool schemas with strict: false across
  // providers, so OpenAI's strict-mode fallback diagnostic is expected here.
  // The SDK timeout ends at response headers; streaming has no time limit.
  // Headers arrive with the first output. Allow slow reasoning and gateway
  // router failover, which defaults to two minutes per provider attempt.
  return new GatewayTextAdapter({ apiKey, timeout: 5 * 60_000, strictFallbackWarning: false, ...config }, model);
}

// Model ids are discovered from the Wingman gateway, including deployment aliases.
const gatewayModels = [createModel("" as string, ["text", "image", "audio", "document"])];
export const gatewayText = extendAdapter(createGatewayChat, gatewayModels);
export const gatewayEmbedding = extendAdapter(createOpenaiEmbedding, gatewayModels);
export const gatewaySpeech = extendAdapter(createOpenaiSpeech, gatewayModels);
export const gatewayTranscription = extendAdapter(createOpenaiTranscription, gatewayModels);

/** The Go proxy supplies deployment credentials. No server key is bundled into the SPA. */
export function browserProviderConfig(signal?: AbortSignal, requestContext?: () => AgentContext) {
  return {
    baseURL: new URL("/api/v1", window.location.origin).href,
    dangerouslyAllowBrowser: true,
    fetch: (input: RequestInfo | URL, init?: RequestInit) => {
      signal?.throwIfAborted();
      // An empty model selects the gateway's default deployment. Multipart
      // requests previously omitted it; the provider SDK always writes it.
      if (init?.body instanceof FormData && init.body.get("model") === "") init.body.delete("model");
      const headers = init?.headers ?? (input instanceof Request ? input.headers : undefined);
      return fetch(input, {
        ...init,
        headers: requestContext ? telemetryHeaders(requestContext(), headers) : headers,
        signal: signal && init?.signal ? AbortSignal.any([signal, init.signal]) : (signal ?? init?.signal),
      });
    },
  };
}
