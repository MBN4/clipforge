import fs from "node:fs";
import path from "node:path";
import { nanoid } from "nanoid";
import { exportClip } from "./exportRender";
import { clipsDir } from "./paths";
import { RENDER_WEIGHT, withSlot } from "./scheduler";
import { getJob, updateClip } from "./store";
import { toFileUrl } from "./url";
import type { ExportSpec } from "./types";

// Editor exports run in the background and the page polls for the result: an export may have to wait for
// a transcription (which uses the whole machine) to finish, longer than a browser keeps a request open.

export type ExportStatus =
  | { state: "waiting" }
  | { state: "rendering" }
  | { state: "done"; videoUrl: string; thumbUrl: string }
  | { state: "error"; error: string };

/** Someone is sitting in front of an export, so it goes ahead of queued videos (whose priority is their submit time). */
const EXPORT_PRIORITY = 0;
const KEEP_RESULT_MS = 10 * 60_000;
const DELETED = "This clip was deleted while it was exporting.";

// globalThis so separately bundled route handlers and dev hot-reloads share one copy
const g = globalThis as unknown as { __clipforgeExports?: Map<string, ExportStatus> };
const exportsById = (g.__clipforgeExports ??= new Map());

export function getExport(exportId: string): ExportStatus | undefined {
  return exportsById.get(exportId);
}

/** Queue an already validated edit of a clip. Returns the id to look its status up by. */
export function startExport(jobId: string, clipIndex: number, rawPath: string, spec: ExportSpec): string {
  const exportId = nanoid(10);
  exportsById.set(exportId, { state: "waiting" });
  const clipExists = () => !!getJob(jobId)?.clips.some((c) => c.index === clipIndex);

  withSlot("cpu", RENDER_WEIGHT, EXPORT_PRIORITY, async (): Promise<ExportStatus> => {
    if (!clipExists()) return { state: "error", error: DELETED };
    exportsById.set(exportId, { state: "rendering" });
    const { videoPath, thumbPath } = await exportClip({
      rawPath,
      outDir: clipsDir(jobId),
      baseName: `clip-${clipIndex}-edit-${nanoid(6)}`,
      spec,
    });
    const videoRel = path.relative(process.cwd(), videoPath);
    const thumbRel = path.relative(process.cwd(), thumbPath);
    if (!updateClip(jobId, clipIndex, { videoPath: videoRel, thumbPath: thumbRel })) {
      // deleted while it was rendering: don't leave the new files behind
      for (const f of [videoPath, thumbPath]) fs.rmSync(f, { force: true });
      return { state: "error", error: DELETED };
    }
    return { state: "done", videoUrl: toFileUrl(videoRel), thumbUrl: toFileUrl(thumbRel) };
  })
    .catch((e): ExportStatus => {
      console.error("[export] failed", e);
      return { state: "error", error: clipExists() ? "Export failed. Try simplifying the edit and try again." : DELETED };
    })
    .then((result) => {
      exportsById.set(exportId, result);
      setTimeout(() => exportsById.delete(exportId), KEEP_RESULT_MS).unref();
    });

  return exportId;
}
