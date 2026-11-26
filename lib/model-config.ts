import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { MINIMAX_PRESETS } from "./minimax";
import { SEEDANCE_BASE_URL, SEEDANCE_MODEL } from "./seedance";

export const MODEL_CAPABILITIES = ["image", "imageEdit", "multimodal", "video", "voice"] as const;
export type ModelCapability = typeof MODEL_CAPABILITIES[number];
export type ModelProvider = "custom" | "minimax";
export type CapabilityConfig = { provider: ModelProvider; baseUrl: string; model: string; voiceId: string; apiKeyConfigured: boolean };
export type ModelConfig = Record<ModelCapability, CapabilityConfig>;

type StoredCapability = { capability: ModelCapability; provider: string; baseUrl: string; model: string; voiceId: string; api_key: string | null };
const databasePath = path.join(process.cwd(), "data", "creatorflow.db");

const envModel: Record<ModelCapability, string> = {
  image: process.env.AI_IMAGE_MODEL || "",
  imageEdit: process.env.AI_IMAGE_EDIT_MODEL || "",
  multimodal: process.env.AI_TEXT_MODEL || "",
  video: process.env.AI_VIDEO_MODEL || SEEDANCE_MODEL,
  voice: process.env.AI_VOICE_MODEL || "",
};

function environmentKey(capability: ModelCapability) {
  return capability === "video" ? process.env.ARK_API_KEY : process.env.AI_API_KEY;
}

function fallback(capability: ModelCapability): CapabilityConfig {
  return {
    provider: "custom",
    baseUrl: capability === "video" ? SEEDANCE_BASE_URL : process.env.AI_BASE_URL || "",
    model: envModel[capability],
    voiceId: capability === "voice" ? process.env.AI_VOICE_ID || "male-qn-qingse" : "",
    apiKeyConfigured: Boolean(environmentKey(capability)),
  };
}

function database() {
  mkdirSync(path.dirname(databasePath), { recursive: true });
  const db = new DatabaseSync(databasePath);
  db.exec("CREATE TABLE IF NOT EXISTS model_capability_settings (capability TEXT PRIMARY KEY, provider TEXT NOT NULL, base_url TEXT NOT NULL, model TEXT NOT NULL, voice_id TEXT NOT NULL DEFAULT '', api_key TEXT)");
  return db;
}

export async function getModelConfig(): Promise<ModelConfig> {
  const db = database();
  const rows = db.prepare("SELECT capability, provider, base_url AS baseUrl, model, voice_id AS voiceId, api_key FROM model_capability_settings").all() as StoredCapability[];
  db.close();
  const result = {} as ModelConfig;
  for (const capability of MODEL_CAPABILITIES) {
    const row = rows.find(item => item.capability === capability);
    const preset = row?.provider === "minimax" ? MINIMAX_PRESETS[capability] : undefined;
    result[capability] = row ? {
      provider: row.provider === "minimax" ? "minimax" : "custom",
      baseUrl: capability === "video" ? row.baseUrl || SEEDANCE_BASE_URL : row.baseUrl || preset?.baseUrl || "",
      model: capability === "video" ? row.model || envModel.video : row.model || preset?.model || "",
      voiceId: row.voiceId || preset?.voiceId || (capability === "voice" ? "male-qn-qingse" : ""),
      apiKeyConfigured: Boolean(row.api_key || (capability === "video" && environmentKey(capability))),
    } : fallback(capability);
  }
  return result;
}

export async function getCapabilityConfig(capability: ModelCapability) {
  return (await getModelConfig())[capability];
}

export async function getApiKey(capability: ModelCapability) {
  const db = database();
  const row = db.prepare("SELECT api_key FROM model_capability_settings WHERE capability = ?").get(capability) as { api_key?: string } | undefined;
  db.close();
  return row?.api_key || environmentKey(capability);
}

export async function saveCapabilityConfig(capability: ModelCapability, value: Omit<CapabilityConfig, "apiKeyConfigured">, apiKey?: string) {
  const config = {
    provider: value.provider === "minimax" ? "minimax" as const : "custom" as const,
    baseUrl: value.baseUrl.trim().replace(/\/$/, ""),
    model: value.model.trim(),
    voiceId: capability === "voice" ? value.voiceId.trim() : "",
  };
  const db = database();
  db.prepare("INSERT INTO model_capability_settings (capability, provider, base_url, model, voice_id, api_key) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(capability) DO UPDATE SET provider = excluded.provider, base_url = excluded.base_url, model = excluded.model, voice_id = excluded.voice_id, api_key = CASE WHEN excluded.api_key IS NULL OR excluded.api_key = '' THEN model_capability_settings.api_key ELSE excluded.api_key END").run(capability, config.provider, config.baseUrl, config.model, config.voiceId, apiKey?.trim() || null);
  db.close();
  return (await getModelConfig())[capability];
}
