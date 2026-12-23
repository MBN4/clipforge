import { NextRequest, NextResponse } from "next/server";
import fs from "node:fs";
import path from "node:path";
import { getJob, updateClip } from "@/lib/store";
import { clipsDir, jobDir } from "@/lib/paths";
import { exportClip } from "@/lib/exportRender";
import { toFileUrl } from "@/lib/url";
import { nanoid } from "nanoid";
import type { ExportSpec } from "@/lib/types";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; index: string }> }
) {
  const { id, index } = await params;
  const job = getJob(id);
  if (!job) return NextResponse.json({ error: "Job not found" }, { status: 404 });

  const clipIndex = parseInt(index, 10);
  const clip = job.clips.find((c) => c.index === clipIndex);
  if (!clip) return NextResponse.json({ error: "Clip not found" }, { status: 404 });

  let spec: ExportSpec;
  try {
    spec = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid edit data" }, { status: 400 });
  }

  // the spec ends up inside an ffmpeg filter graph, so check what it relies on
  const t = spec?.trim;
  if (!t || !Number.isFinite(t.start) || !Number.isFinite(t.end) || t.end <= t.start || t.start < 0) {
    return NextResponse.json({ error: "Invalid trim range" }, { status: 400 });
  }
  const hex = (c: unknown, fallback: string) => (typeof c === "string" && /^#[0-9a-fA-F]{6}$/.test(c) ? c : fallback);
  const n = (v: unknown, fallback: number) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
  spec = {
    ...spec,
    // no explicit choice (e.g. bulk captions): use the quality the video was made at
    quality: spec.quality ?? job.request?.quality,
    textOverlays: (spec.textOverlays ?? []).map((o) => ({
      ...o,
      text: String(o.text ?? "").slice(0, 200),
      color: hex(o.color, "#ffffff"),
      x: n(o.x, 0.5),
      y: n(o.y, 0.5),
      fontSize: n(o.fontSize, 64),
      start: n(o.start, 0),
      end: n(o.end, 0),
    })),
    stickers: (spec.stickers ?? []).map((st) => ({
      ...st,
      color: hex(st.color, "#ff4e1f"),
      x: n(st.x, 0.5),
      y: n(st.y, 0.5),
      size: n(st.size, 160),
      start: n(st.start, 0),
      end: n(st.end, 0),
    })),
  };

  // music may only be a track uploaded for this video (see the music route), never another file on the machine
  let music: ExportSpec["music"] = null;
  if (spec.music) {
    const assets = path.join(jobDir(id), "assets") + path.sep;
    const file = typeof spec.music.path === "string" ? path.resolve(process.cwd(), spec.music.path) : "";
    if (!file.startsWith(assets) || !fs.existsSync(file)) {
      return NextResponse.json({ error: "That music track isn't available. Upload it again." }, { status: 400 });
    }
    music = { ...spec.music, path: file };
  }

  const rawPath = path.join(process.cwd(), clip.rawPath);
  const outDir = clipsDir(id);
  const baseName = `clip-${clipIndex}-edit-${nanoid(6)}`;

  try {
    const { videoPath, thumbPath } = await exportClip({
      rawPath,
      outDir,
      baseName,
      spec: { ...spec, music },
    });

    const videoRel = path.relative(process.cwd(), videoPath);
    const thumbRel = path.relative(process.cwd(), thumbPath);

    if (!updateClip(id, clipIndex, { videoPath: videoRel, thumbPath: thumbRel })) {
      // deleted while it was rendering: don't leave the new files behind
      for (const f of [videoPath, thumbPath]) fs.rmSync(f, { force: true });
      return NextResponse.json({ error: "This clip was deleted while it was exporting." }, { status: 404 });
    }

    return NextResponse.json({
      videoUrl: toFileUrl(videoRel),
      thumbUrl: toFileUrl(thumbRel),
    });
  } catch (e: any) {
    console.error("[export] failed", e);
    return NextResponse.json({ error: "Export failed. Try simplifying the edit and try again." }, { status: 500 });
  }
}
