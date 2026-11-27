import { openAsBlob } from "node:fs";
import { basename } from "node:path";
import { createInterface } from "node:readline";
import { DEFAULT_SCRIPT_PROMPT } from "../lib/script-prompt.ts";
import type { ModelCapability, ModelConfig } from "../lib/model-config.ts";
import type { Project } from "../lib/types.ts";

const base = new URL(process.env.CREATORFLOW_URL || "http://127.0.0.1:3000");
if (!["http:", "https:"].includes(base.protocol) || !["127.0.0.1", "localhost", "[::1]"].includes(base.hostname)) {
  throw new Error("CREATORFLOW_URL 必须指向本机 ai-creator-flow 服务");
}

async function request(path: string, method = "GET", body?: object) {
  let response: Response;
  try {
    response = await fetch(new URL(path, base), {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(300_000),
      ...(body instanceof FormData
        ? { body }
        : body && { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }),
    });
  } catch {
    throw new Error("ai-creator-flow 请求失败或超时，请确认本地服务正在运行并检查项目状态");
  }
  return response;
}

async function api<T>(path: string, method?: string, body?: object): Promise<T> {
  const response = await request(path, method, body);
  const data = await response.json().catch(() => undefined);
  if (!response.ok || data === undefined) {
    throw new Error(data?.error || `ai-creator-flow 返回异常响应（HTTP ${response.status}）`);
  }
  return data as T;
}

type Args = Record<string, string | number | boolean>;
type Field = { type: "string" | "integer" | "number" | "boolean"; enum?: readonly string[]; minimum?: number; maximum?: number };
const id = { type: "integer", minimum: 1 } as const;
const string = { type: "string" } as const;
const confirm = { type: "boolean" } as const;
const scene = { type: "integer", minimum: 0, maximum: 6 } as const;
const kind = { type: "string", enum: ["intro", "outro", "bgm"] } as const;
const capability = { type: "string", enum: ["multimodal", "image", "imageEdit", "video", "voice"] } as const;
type InputSchema = { type: "object"; properties: Record<string, Field>; required: string[]; additionalProperties: false };
const tools = new Map<string, {
  description: string;
  inputSchema: InputSchema;
  run: (args: Args) => unknown;
}>();

function tool(name: string, description: string, properties: Record<string, Field>, required: string[], run: (args: Args) => unknown) {
  tools.set(name, { description, inputSchema: { type: "object", properties, required, additionalProperties: false }, run });
}

const projectPath = (id: Args[string]) => `/api/projects?id=${id}`;
const load = (id: Args[string]) => api<{ project: Project }>(projectPath(id)).then(result => result.project);
const save = (project: Project) => api("/api/projects", "PATCH", { project });
const mediaPath = (projectId: Args[string], scene: Args[string], kind: "image" | "audio") =>
  `/api/projects/assets?projectId=${projectId}&scene=${scene}&kind=${kind}`;

function summarize(project: Project) {
  return {
    ...project,
    url: new URL(`/create?project=${project.id}`, base).href,
    scenes: project.scenes.map(({ imageUrl, imageVersions, audioUrl, ...scene }, index) => ({
      ...scene,
      index,
      image: imageUrl ? new URL(mediaPath(project.id!, index, "image"), base).href : undefined,
      imageVersionCount: imageVersions?.length ?? Number(Boolean(imageUrl)),
      audio: audioUrl ? new URL(mediaPath(project.id!, index, "audio"), base).href : undefined,
    })),
  };
}

function requireConfirmation(args: Args) {
  if (args.confirm !== true) throw new Error("请在获得用户明确确认后传入 confirm=true");
}

tool("list_projects", "列出最近的书籍解说项目。", {}, [], () => api("/api/projects"));
tool("get_project", "读取项目、分镜、媒体预览地址和草稿版本。", { projectId: id }, ["projectId"], async a => summarize(await load(a.projectId)));
tool("update_project", "修改项目书名、作者、情绪或背景音乐 ID；背景音乐 ID 为 0 时移除。", {
  projectId: id, bookTitle: string, author: string, mood: string, backgroundMusicId: { type: "integer", minimum: 0 },
}, ["projectId"], async a => {
  const project = await load(a.projectId);
  if (a.bookTitle !== undefined && !String(a.bookTitle).trim()) throw new Error("书籍解说名称不能为空");
  if (a.backgroundMusicId !== undefined) {
    if (a.backgroundMusicId !== 0) {
      const { intros } = await api<{ intros: { id: number }[] }>("/api/intros?kind=bgm");
      if (!intros.some(item => item.id === a.backgroundMusicId)) throw new Error("所选背景音乐不存在");
    }
    project.backgroundMusicId = Number(a.backgroundMusicId) || undefined;
    await save(project);
  }
  if (a.bookTitle !== undefined || a.author !== undefined || a.mood !== undefined) {
    await api("/api/projects", "PATCH", { metadata: {
      id: project.id, bookTitle: a.bookTitle ?? project.bookTitle, author: a.author ?? project.author, mood: a.mood ?? project.mood,
    } });
  }
  return summarize(await load(a.projectId));
});
tool("delete_project", "永久删除项目。须由用户明确确认。", { projectId: id, confirm }, ["projectId", "confirm"], a => {
  requireConfirmation(a);
  return api(projectPath(a.projectId), "DELETE");
});

tool("list_assets", "查询片头、片尾或背景音乐，默认片头。", { kind }, [], a => api(`/api/intros?kind=${a.kind ?? "intro"}`));
tool("upload_asset", "将明确指定的本地音视频文件上传到 ai-creator-flow 素材库。", {
  filePath: string, mimeType: string, kind, name: string,
}, ["filePath", "mimeType", "kind"], async a => {
  const filePath = String(a.filePath);
  const file = await openAsBlob(filePath, { type: String(a.mimeType) }).catch(() => { throw new Error("无法读取指定的本地素材文件"); });
  const limit = a.kind === "bgm" ? 30 : 100;
  if (file.size > limit * 1024 * 1024) throw new Error(`素材不能超过 ${limit}MB`);
  const form = new FormData();
  form.append("file", file, basename(filePath));
  form.append("kind", String(a.kind));
  if (a.name) form.append("name", String(a.name));
  return api("/api/intros", "POST", form);
});
tool("generate_video_asset", "提交 Seedance 视频任务。自定义片头需提供 prompt，可指定音频和分辨率。也可用 fruit_tea 预设生成 11 秒横屏有声示例。", {
  kind: { type: "string", enum: ["intro", "outro"] }, name: string, prompt: string, duration: { type: "number", minimum: 1 }, preset: { type: "string", enum: ["fruit_tea"] },
  generateAudio: { type: "boolean" }, resolution: { type: "string", enum: ["480p", "720p"] },
}, ["kind", "name"], a => api("/api/intros", "POST", a));
tool("refresh_video_asset", "查询视频生成任务状态，完成时保存视频素材。", { id }, ["id"], a => api("/api/intros", "PATCH", { ...a, action: "refresh" }));
tool("set_default_intro", "设置默认片头。", { id }, ["id"], a => api("/api/intros", "PATCH", a));
tool("delete_asset", "删除素材库条目。须由用户明确确认。", { id, confirm }, ["id", "confirm"], a => {
  requireConfirmation(a);
  return api(`/api/intros?id=${a.id}`, "DELETE");
});
tool("get_model_config", "读取模型配置和 API Key 配置状态。", {}, [], () => api("/api/config"));
tool("test_model", "测试已保存的模型连接。", { capability }, ["capability"], async a => {
  const config = await api<ModelConfig>("/api/config");
  const { baseUrl, model, voiceId } = config[a.capability as ModelCapability];
  return api("/api/config/test", "POST", { capability: a.capability, baseUrl, model, voiceId });
});

tool("generate_script", "生成并保存一本书的七段解说脚本。书名留空时自动选书。", {
  bookTitle: string, introTemplateId: id, backgroundMusicId: id, promptTemplate: string,
}, ["introTemplateId"], async a => {
  const { intros } = await api<{ intros: { id: number; status?: string }[] }>("/api/intros?kind=intro");
  if (!intros.some(item => item.id === a.introTemplateId && (!item.status || item.status === "ready"))) {
    throw new Error("请选择素材库中已就绪的片头");
  }
  let promptTemplate = String(a.promptTemplate || DEFAULT_SCRIPT_PROMPT);
  if (!String(a.bookTitle ?? "").trim()) {
    const { projects } = await api<{ projects: { bookTitle: string }[] }>("/api/projects");
    promptTemplate += `\n自动选书时排除以下已有书目及其别名：${JSON.stringify(projects.map(item => item.bookTitle))}`;
  }
  const { project } = await api<{ project: Project }>("/api/generate", "POST", { ...a, promptTemplate });
  return summarize(project);
});

const sceneFields = { projectId: id, scene };
const sceneRequired = ["projectId", "scene"];

async function generateImage(a: Args, edit: boolean) {
  const index = Number(a.scene);
  const existing = (await load(a.projectId)).scenes[index];
  if (index < 2 || !existing) throw new Error("仅 s2–s6 支持独立配图");
  const prompt = String(a.prompt ?? existing.imagePrompt);
  let result: { imageUrl: string; safetyAdjusted?: boolean };
  if (edit) {
    const response = await request(mediaPath(a.projectId, index, "image"));
    if (!response.ok) throw new Error("无法读取当前配图，请先生成图片");
    const form = new FormData();
    form.append("image", await response.blob(), "scene-image.png");
    form.append("prompt", prompt);
    result = await api("/api/image/edit", "POST", form);
  } else {
    result = await api("/api/image", "POST", { prompt });
  }
  const project = await load(a.projectId);
  const target = project.scenes[index];
  target.imageVersions = [...new Set([...(target.imageVersions ?? []), ...(target.imageUrl ? [target.imageUrl] : []), result.imageUrl])];
  target.imageUrl = result.imageUrl;
  if (!edit) target.imagePrompt = prompt;
  await save(project);
  return { ...summarize(project).scenes[index], safetyAdjusted: result.safetyAdjusted };
}

tool("generate_image", "生成并保存 s2–s6 配图，可覆盖生成提示词。", { ...sceneFields, prompt: string }, sceneRequired, a => generateImage(a, false));
tool("edit_image", "使用当前配图和指定提示词进行图生图编辑，保存为新版本。", { ...sceneFields, prompt: string }, [...sceneRequired, "prompt"], a => generateImage(a, true));
tool("select_image_version", "按从 1 开始的版本序号切换当前配图。", { ...sceneFields, version: id }, [...sceneRequired, "version"], async a => {
  const project = await load(a.projectId);
  const index = Number(a.scene);
  const target = project.scenes[index];
  const version = target?.imageVersions?.[Number(a.version) - 1] ?? (a.version === 1 && !target?.imageVersions?.length ? target?.imageUrl : undefined);
  if (!version) throw new Error("未找到该图片版本");
  target.imageUrl = version;
  await save(project);
  return summarize(project).scenes[index];
});
tool("generate_voice", "生成并保存指定分镜的配音，可调整口播和语速。", {
  ...sceneFields, narration: string, speed: { type: "number", minimum: 0.5, maximum: 2 },
}, sceneRequired, async a => {
  const index = Number(a.scene);
  const existing = (await load(a.projectId)).scenes[index];
  if (!existing) throw new Error("未找到该分镜");
  const text = String(a.narration ?? existing.narration);
  const voice = await api<{ audioUrl: string; speed?: number; duration: number }>("/api/voice", "POST", {
    text, speed: a.speed ?? existing.speed, ...(index < 2 && { targetDuration: existing.duration }),
  });
  const project = await load(a.projectId);
  Object.assign(project.scenes[index], { narration: text, audioUrl: voice.audioUrl, speed: voice.speed ?? a.speed ?? existing.speed });
  await save(project);
  return { ...summarize(project).scenes[index], audioDuration: voice.duration };
});

tool("generate_draft", "使用已保存的分镜、旁白和素材生成剪映草稿。", { projectId: id, draftPrompt: string }, ["projectId"], a => api("/api/projects/draft", "POST", a));
tool("select_draft_version", "设置当前剪映草稿版本。", { projectId: id, versionId: id }, ["projectId", "versionId"], a => api("/api/projects/draft", "PATCH", a));
tool("delete_draft_version", "移除本地草稿版本记录。须由用户明确确认。", {
  projectId: id, versionId: id, confirm,
}, ["projectId", "versionId", "confirm"], a => {
  requireConfirmation(a);
  return api(`/api/projects/draft?projectId=${a.projectId}&versionId=${a.versionId}`, "DELETE");
});

function validate(argumentsValue: unknown, schema: InputSchema): Args {
  if (!argumentsValue || typeof argumentsValue !== "object" || Array.isArray(argumentsValue)) throw new Error("工具参数必须是对象");
  const args = argumentsValue as Record<string, unknown>;
  for (const key of schema.required) {
    if (!Object.hasOwn(args, key)) throw new Error(`缺少参数 ${key}`);
  }
  for (const [key, value] of Object.entries(args)) {
    const field = Object.hasOwn(schema.properties, key) ? schema.properties[key] : undefined;
    if (!field) throw new Error(`未知参数 ${key}`);
    const validType = field.type === "integer"
      ? typeof value === "number" && Number.isSafeInteger(value)
      : typeof value === field.type;
    if (!validType || (field.enum && !field.enum.includes(String(value))) ||
      (typeof value === "number" && (!Number.isFinite(value) || value < (field.minimum ?? -Infinity) || value > (field.maximum ?? Infinity)))) {
      throw new Error(`参数 ${key} 的类型或取值不正确`);
    }
  }
  return args as Args;
}

type RpcRequest = { jsonrpc?: string; id?: string | number | null; method?: string; params?: { protocolVersion?: string; name?: string; arguments?: unknown } };
type RpcResult = { result: unknown } | { error: { code: number; message: string } };

async function dispatch(message: RpcRequest): Promise<RpcResult> {
  switch (message.method) {
    case "initialize":
      return { result: {
        protocolVersion: ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"].includes(message.params?.protocolVersion ?? "")
          ? message.params?.protocolVersion : "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "ai-creator-flow", version: "0.1.0" },
        instructions: "先查询模型和素材。制作一本书时先生成脚本，再依次保存 s2–s6 的配图、s0–s6 的配音，最后生成草稿。批量制作时逐本执行，失败时报告项目 ID 和失败步骤。",
      } };
    case "ping":
      return { result: {} };
    case "tools/list":
      return { result: { tools: Array.from(tools, ([name, { description, inputSchema }]) => ({ name, description, inputSchema })) } };
    case "tools/call": {
      const selected = tools.get(message.params?.name ?? "");
      if (!selected) return { error: { code: -32602, message: "未知工具" } };
      try {
        const data: unknown = await selected.run(validate(message.params?.arguments ?? {}, selected.inputSchema));
        return { result: { content: [{ type: "text", text: JSON.stringify(data) }] } };
      } catch (error) {
        return { result: { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "操作失败" }] } };
      }
    }
    default:
      return { error: { code: -32601, message: "未知方法" } };
  }
}

function send(id: RpcRequest["id"], payload: RpcResult) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...payload }) + "\n");
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  let message: RpcRequest;
  try {
    message = JSON.parse(line) as RpcRequest;
  } catch {
    send(null, { error: { code: -32700, message: "JSON 解析失败" } });
    continue;
  }
  if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    send(message?.id ?? null, { error: { code: -32600, message: "无效的 JSON-RPC 请求" } });
    continue;
  }
  if (message.id !== undefined) send(message.id, await dispatch(message));
}
