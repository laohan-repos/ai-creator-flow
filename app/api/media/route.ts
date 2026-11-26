import { NextResponse } from "next/server";
import { mediaResponse } from "../../../lib/http-media";
import { readMedia } from "../../../lib/media-storage";

export const runtime = "nodejs";

export function GET(request: Request) {
  try {
    const media = readMedia(new URL(request.url).searchParams.get("key") ?? "");
    if (!media) return NextResponse.json({ error: "本地素材不存在" }, { status: 404 });
    return mediaResponse(request, media.content, media.mimeType);
  } catch {
    return NextResponse.json({ error: "无法读取本地素材" }, { status: 500 });
  }
}
