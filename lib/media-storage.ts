import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

const directory = path.join(process.cwd(), "data", "media");
const prefix = "/api/media?key=";
const mimeTypes = {
  png: "image/png", jpg: "image/jpeg", webp: "image/webp", gif: "image/gif", avif: "image/avif",
  mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", aac: "audio/aac", flac: "audio/flac",
  ogg: "audio/ogg", mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm", bin: "application/octet-stream",
};

export function storeMedia(content: Uint8Array, mimeType: string) {
  if (!content.length) throw new Error("素材内容为空");
  const extension = Object.entries(mimeTypes).find(([, mime]) => mime === mimeType.split(";")[0])?.[0] ?? "bin";
  const key = `${createHash("sha256").update(content).digest("hex")}.${extension}`;
  const target = path.join(directory, key);
  if (!existsSync(target)) {
    mkdirSync(directory, { recursive: true });
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, content, { flush: true });
      renameSync(temporary, target);
    } finally {
      rmSync(temporary, { force: true });
    }
  }
  return key;
}

export function readMedia(key: string) {
  const extension = /^[a-f0-9]{64}\.([a-z0-9]+)$/.exec(key)?.[1];
  if (!extension || !Object.hasOwn(mimeTypes, extension)) return undefined;
  try {
    return { content: readFileSync(path.join(directory, key)), mimeType: mimeTypes[extension as keyof typeof mimeTypes] };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function localMedia(url: string) {
  return url.startsWith(prefix) ? readMedia(url.slice(prefix.length)) : undefined;
}

export function moveEmbeddedMedia(url: string) {
  if (!url.startsWith("data:")) return url;
  const match = /^data:([^;,]+);base64,(.+)$/s.exec(url);
  if (!match) throw new Error("无法读取内嵌素材");
  return prefix + storeMedia(Buffer.from(match[2], "base64"), match[1]);
}

export async function storeGeneratedImage(url: string) {
  if (url.startsWith("data:")) return moveEmbeddedMedia(url);
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  const mimeType = response.headers.get("content-type")?.split(";")[0] ?? "";
  if (!response.ok || !Object.values(mimeTypes).some(mime => mime === mimeType && mime.startsWith("image/"))) {
    throw new Error("无法下载模型生成的图片到本地");
  }
  return prefix + storeMedia(new Uint8Array(await response.arrayBuffer()), mimeType);
}

let sceneMigrationChecked = false;

export function migrateMedia(db: DatabaseSync, includeScenes = false) {
  const tables = (["intro_templates", "project_videos"] as const).filter(table =>
    (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some(column => column.name === "content"),
  );
  const hasEmbedded = () => includeScenes && !sceneMigrationChecked && db.prepare(
    "SELECT 1 FROM project_scenes WHERE image_url LIKE 'data:%' OR audio_url LIKE 'data:%' OR instr(image_versions, 'data:') > 0 LIMIT 1",
  ).get();
  if (!tables.length && !hasEmbedded()) {
    if (includeScenes) sceneMigrationChecked = true;
    return;
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    for (const table of tables) {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
      if (!columns.some(column => column.name === "content")) continue;
      if (!columns.some(column => column.name === "media_key")) db.exec(`ALTER TABLE ${table} ADD COLUMN media_key TEXT`);
      const ids = db.prepare(`SELECT rowid AS rowId FROM ${table} WHERE length(content) > 0`).all() as { rowId: number }[];
      const read = db.prepare(`SELECT content, mime_type FROM ${table} WHERE rowid = ?`);
      const write = db.prepare(`UPDATE ${table} SET media_key = ? WHERE rowid = ?`);
      for (const { rowId } of ids) {
        const item = read.get(Number(rowId)) as { content: Uint8Array; mime_type: string };
        write.run(storeMedia(item.content, item.mime_type), Number(rowId));
      }
      db.exec(`ALTER TABLE ${table} DROP COLUMN content`);
    }
    if (hasEmbedded()) {
      const ids = db.prepare("SELECT id FROM project_scenes WHERE image_url LIKE 'data:%' OR audio_url LIKE 'data:%' OR instr(image_versions, 'data:') > 0").all() as { id: number }[];
      const read = db.prepare("SELECT image_url, image_versions, audio_url FROM project_scenes WHERE id = ?");
      const write = db.prepare("UPDATE project_scenes SET image_url = ?, image_versions = ?, audio_url = ? WHERE id = ?");
      for (const { id } of ids) {
        const item = read.get(Number(id)) as { image_url: string | null; image_versions: string | null; audio_url: string | null };
        const versions = JSON.parse(item.image_versions || "[]") as string[];
        write.run(item.image_url && moveEmbeddedMedia(item.image_url), JSON.stringify(versions.map(moveEmbeddedMedia)), item.audio_url && moveEmbeddedMedia(item.audio_url), Number(id));
      }
    }
    db.exec("COMMIT");
    if (includeScenes) sceneMigrationChecked = true;
  } catch (error) {
    db.exec("ROLLBACK");
    db.close();
    throw error;
  }
}
