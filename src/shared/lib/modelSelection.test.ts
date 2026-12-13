import { afterEach, expect, it, vi } from "vitest";
import { hasCreativeModels, resolveModel, resolveVisionModel, selectModel } from "./modelSelection";
import { fetchModelCatalog, MODEL_CATALOG_MAX_AGE_MS } from "@/shared/lib/modelCatalog";
import { queryClient } from "@/shared/lib/queryClient";
import type { Model } from "@/shared/types/chat";

const config = vi.hoisted(() => ({
  client: { listModels: vi.fn<() => Promise<Model[]>>() },
  models: [] as Model[],
  renderer: {} as { model?: string },
  tts: {} as { model?: string },
  stt: {} as { model?: string },
  voice: {} as { model?: string },
  vision: {} as { model?: string },
}));
vi.mock("@/shared/config", () => ({ getConfig: () => config }));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  queryClient.clear();
  Object.assign(config, { models: [], renderer: {}, tts: {}, stt: {}, voice: {}, vision: {} });
});

const chat: Model = { id: "chat", name: "Chat", type: "completer" };
const ttsA: Model = { id: "tts-a", name: "A", type: "synthesizer" };
const ttsB: Model = { id: "tts-b", name: "B", type: "synthesizer" };
const song: Model = { id: "lyria-3.5", name: "Lyria", type: "synthesizer", supportedFormats: ["mp3"] };
const video: Model = { id: "veo", name: "Veo", type: "renderer", supportedFormats: ["mp4"] };
const image: Model = { id: "image", name: "Image", type: "renderer" };

it("uses the configured model, else the first model of the role", () => {
  const models = [chat, ttsA, ttsB];
  expect(selectModel(models, "speech", "tts-b")?.id).toBe("tts-b");
  expect(selectModel(models, "speech", undefined)?.id).toBe("tts-a");
  expect(selectModel(models, "transcription", undefined)).toBeUndefined();
});

it("turns a role off when its configured model is missing or of another type", () => {
  expect(selectModel([chat, ttsA], "speech", "retired")).toBeUndefined();
  expect(selectModel([chat, ttsA], "speech", "chat")).toBeUndefined();
});

it("never reads text aloud with a music model or makes chat images with a video model", () => {
  expect(selectModel([song, ttsA], "speech", undefined)?.id).toBe("tts-a");
  expect(selectModel([song], "speech", undefined)).toBeUndefined();
  // Canvas may default to a video model; chat images still find an image model.
  expect(selectModel([video, image], "image", "veo")?.id).toBe("image");
  expect(selectModel([video], "image", undefined)).toBeUndefined();
});

it("never holds a voice conversation with a live transcriber or translator", () => {
  const models: Model[] = [
    { id: "gpt-live-transcribe", name: "Transcribe", type: "realtime" },
    { id: "gemini-3.5-transcribe-live", name: "Gemini Transcribe", type: "realtime" },
    { id: "gpt-realtime-translate", name: "Translate", type: "realtime" },
    { id: "gpt-realtime-2.1", name: "Realtime", type: "realtime" },
  ];
  expect(selectModel(models, "voice", undefined)?.id).toBe("gpt-realtime-2.1");
  expect(selectModel(models.slice(0, 3), "voice", undefined)).toBeUndefined();
});

it("opens Canvas for any image, video or song model", () => {
  expect(hasCreativeModels([chat, ttsA])).toBe(false);
  expect(hasCreativeModels([chat, song])).toBe(true);
  expect(hasCreativeModels([video])).toBe(true);
});

it("shares configured aliases with the UI catalogue and follows catalogue changes", async () => {
  vi.useFakeTimers();
  config.models = [{ id: "alias", name: "Studio", type: "renderer" }];
  config.client.listModels.mockReset().mockResolvedValueOnce([{ id: "alias", name: "Alias", type: "completer" }]);
  await fetchModelCatalog(config);
  expect(await resolveModel("image")).toBe("alias");
  expect(config.client.listModels).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(MODEL_CATALOG_MAX_AGE_MS);
  config.client.listModels.mockResolvedValueOnce([{ id: "new", name: "New", type: "renderer" }]);
  expect(await resolveModel("image")).toBe("new");
  await expect(resolveModel("transcription")).rejects.toThrow("No transcription model is available.");
  config.renderer = { model: "retired" };
  await expect(resolveModel("image")).rejects.toThrow('The configured image model "retired" is not available.');
});

it("tries a configured model as is while the catalogue is unreachable", async () => {
  config.client.listModels.mockReset().mockRejectedValue(new Error("offline"));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  config.voice = { model: "gpt-realtime-2.1" };
  expect(await resolveModel("voice")).toBe("gpt-realtime-2.1");
  await expect(resolveModel("speech")).rejects.toThrow("No speech model is available.");
});

it("gives the vision helper a model that can see images", async () => {
  config.client.listModels
    .mockReset()
    .mockResolvedValue([{ id: "gpt-oss-120b", name: "OSS", type: "completer" }, chat, image]);
  expect(await resolveVisionModel(["chat"])).toBe("chat");
  expect(await resolveVisionModel(["gpt-oss-120b"])).toBe("chat");
  expect(await resolveVisionModel([null, undefined])).toBe("chat");
  config.vision = { model: "eyes" };
  expect(await resolveVisionModel(["gpt-oss-120b"])).toBe("eyes");
});
