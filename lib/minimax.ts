import type { ModelCapability } from "./model-config";

const baseUrl = "https://api.minimaxi.com/v1";

export const MINIMAX_PRESETS: Partial<Record<ModelCapability, { baseUrl: string; model: string; voiceId?: string }>> = {
  image: { baseUrl, model: "image-01" },
  imageEdit: { baseUrl, model: "image-01" },
  multimodal: { baseUrl, model: "MiniMax-M3.1-Flash" },
  voice: { baseUrl, model: "speech-2.8-hd", voiceId: "male-qn-qingse" },
};
