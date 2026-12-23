import path from "node:path";
import fs from "node:fs";
import { nanoid } from "nanoid";
import { updateJob, getJob } from "./store";
import { runInContext, withSlot, throwIfCancelled, isCancelled, cancelRequested, blockedMs, RENDER_WEIGHT, TRANSCRIBE_WEIGHT } from "./scheduler";
import { ensureDir, jobDir, clipsDir } from "./paths";
import { AUTO_WINDOW, MAX_WHOLE_DOWNLOAD, bestWindow, downloadFromUrl, explainDownloadError, fetchHeatmap, formatLength, type TimeRange } from "./download";
import { probe, trimSource, extractThumb } from "./ffmpeg";
import { toFileUrl } from "./url";
import { transcribe } from "./transcribe";
import { selectHighlights, type SelectedClip } from "./highlights";
import { audioEnergyCurve, heatmapToCurve, peaksToClips, pickPeaks, sentenceBoundaries, type PeakSource } from "./peaks";
import { aiRankHighlights } from "./ai";
import { renderClip } from "./render";
import { normalizeQuality } from "./quality";
import { clampClipCount } from "./clipCount";
import { afterPartDone, onPartFailed } from "./series";
import type { ClipMode, ClipResult, JobStage, Transcript } from "./types";

const WAIT_LABEL = { download: "a download slot", cpu: "free CPU" } as const;

export function runPipeline(
  jobId: string,
  sourceUrl: string | null,
  uploadedPath: string | null,
  requestedClipCount?: number,
  range?: TimeRange,
  mode: ClipMode = "auto"
) {
  const priority = getJob(jobId)?.createdAt ?? Date.now();
  return runInContext(
    jobId,
    // shown on the dashboard while the job is queued behind others
    (ctx, waiting, ahead, pool) => {
      // a clip waiting for a slot while others render isn't "in line" — only flag a job with nothing running
      if (ctx.holding > 0) return;
      updateJob(jobId, {
        waitedMs: blockedMs(ctx),
        waiting: waiting > 0,
        message: `Waiting for ${WAIT_LABEL[pool]}${ahead > 0 ? ` — ${ahead} ahead` : ""}…`,
      });
    },
    (ctx) => pipelineBody(ctx.jobId, priority, sourceUrl, uploadedPath, requestedClipCount, range, mode, () => blockedMs(ctx))
  );
}

async function pipelineBody(
  jobId: string,
  priority: number,
  sourceUrl: string | null,
  uploadedPath: string | null,
  requestedClipCount: number | undefined,
  requestedRange: TimeRange | undefined,
  mode: ClipMode,
  waitedMs: () => number
) {
  let range = requestedRange;
  const dir = jobDir(jobId);
  const clipsOut = clipsDir(jobId);
  ensureDir(dir);
  ensureDir(clipsOut);

  // per-stage wall-clock timings, for the dashboard's speed breakdown
  const timings: Partial<Record<JobStage, number>> = {};
  let stage: JobStage = "queued";
  let stageAt = Date.now();
  function enter(next: JobStage, patch: Parameters<typeof updateJob>[1] = {}) {
    const now = Date.now();
    timings[stage] = (timings[stage] ?? 0) + (now - stageAt);
    stage = next;
    stageAt = now;
    updateJob(jobId, { stage: next, waiting: false, timings: { ...timings }, waitedMs: waitedMs(), ...patch });
  }
  updateJob(jobId, { startedAt: Date.now() });

  try {
    let sourcePath: string;

    enter("downloading", { progress: 8, message: sourceUrl ? "Fetching video…" : "Preparing video…" });
    if (sourceUrl) {
      // A finished live stream can be 10+ hours: downloading it whole never finishes. Slice it instead —
      // the user's range if they chose one, otherwise the most-watched stretch.
      // (sourceDuration can't be used here: on a retry it may already be the downloaded section's length.
      // The fallbacks cover jobs saved before fullDuration existed.)
      const job = getJob(jobId);
      const fullLength = job?.fullDuration ?? job?.series?.videoEnd ?? job?.sourceDuration;
      let fetchNote = "Fetching video…";
      if (fullLength && fullLength > MAX_WHOLE_DOWNLOAD) {
        if (!range) {
          updateJob(jobId, { message: "Long video — finding its most-watched stretch…" });
          const heat = await fetchHeatmap(sourceUrl).catch(() => []);
          // no "most replayed" graph (common for stream recordings): start from the beginning instead of failing
          const auto = bestWindow(heat, fullLength, AUTO_WINDOW) ?? { start: 0, end: AUTO_WINDOW };
          range = auto;
          fetchNote = heat.length
            ? `Long video (${formatLength(fullLength)}) — fetching its most-watched ${formatLength(AUTO_WINDOW)}…`
            : `Long video (${formatLength(fullLength)}) — fetching the first ${formatLength(AUTO_WINDOW)} (choose a range for another part)…`;
          updateJob(jobId, { message: fetchNote });
          const req = getJob(jobId)?.request;
          updateJob(jobId, { request: { ...req, range: auto } });
        } else if (range.end - range.start > MAX_WHOLE_DOWNLOAD) {
          throw new Error(`The chosen range is longer than ${formatLength(MAX_WHOLE_DOWNLOAD)}. Pick a shorter stretch of this ${formatLength(fullLength)} video and try again.`);
        }
      }
      try {
        sourcePath = await withSlot("download", 1, priority, () => {
          updateJob(jobId, { waiting: false, waitedMs: waitedMs(), message: fetchNote });
          // slicing with --download-sections only pays off for a small piece of a very long video
          const total = fullLength;
          const useSections = !!range && !!total && total >= 1200 && (range.end - range.start <= total * 0.3 || total > MAX_WHOLE_DOWNLOAD);
          let shown = 8;
          return downloadFromUrl(sourceUrl, dir, {
            range,
            useSections,
            maxHeight: normalizeQuality(getJob(jobId)?.request?.quality),
            noFullFallback: !!total && total > MAX_WHOLE_DOWNLOAD,
            onProgress: (pct, speed) => {
              shown = Math.max(shown, 8 + Math.round(pct * 0.16)); // download fills the 8–24% band
              updateJob(jobId, { progress: shown, message: `Downloading ${Math.round(pct)}%${speed ? ` · ${speed}` : ""}` });
            },
          });
        });
      } catch (e: any) {
        if (isCancelled(e) || cancelRequested()) throw e;
        console.error("[pipeline] download failed", e);
        // a missing yt-dlp deserves its own message; otherwise say what yt-dlp actually complained about
        if (e?.code === "ENOENT") throw e;
        throw new Error(explainDownloadError(e?.message ?? ""));
      }
    } else if (uploadedPath) {
      sourcePath = uploadedPath;
      if (range) {
        updateJob(jobId, { message: "Trimming to the selected range…" });
        const trimmedPath = path.join(dir, `trimmed${path.extname(uploadedPath) || ".mp4"}`);
        await trimSource(uploadedPath, range.start, range.end, trimmedPath);
        sourcePath = trimmedPath;
      }
    } else {
      throw new Error("No source provided");
    }
    throwIfCancelled();

    const info = await probe(sourcePath);
    // a local frame for the dashboard (uploads have no remote thumbnail; links' ones can be blocked)
    try {
      const thumbPath = path.join(dir, "thumb.jpg");
      await extractThumb(sourcePath, thumbPath, Math.min(2, info.duration / 3));
      updateJob(jobId, { thumbnail: toFileUrl(thumbPath) });
    } catch {
      // purely cosmetic — the placeholder icon is fine
    }
    enter("transcribing", { sourceDuration: info.duration, progress: 25, message: "Transcribing speech…" });

    // whisper uses every core, so it takes the whole compute pool: it never
    // overlaps another job's transcription or renders, which is what keeps
    // each video's speed the same no matter how many are queued.
    const transcript = await withSlot("cpu", TRANSCRIBE_WEIGHT, priority, () => {
      updateJob(jobId, { waiting: false, waitedMs: waitedMs(), message: "Transcribing speech…" });
      return transcribe(sourcePath, dir, info.duration);
    });
    throwIfCancelled();
    fs.writeFileSync(path.join(dir, "transcript.json"), JSON.stringify(transcript, null, 2));

    enter("analyzing", { transcriptMethod: transcript.method, progress: 50, message: "Finding the best moments…" });

    const clipCount = clampClipCount(requestedClipCount ?? 4, info.duration);
    const heuristic = selectHighlights(transcript, clipCount);
    let peakClips: SelectedClip[] | null = null;
    if (mode === "peaks") {
      updateJob(jobId, { message: "Finding the most-watched moments…" });
      const found = await pickByPeaks(sourceUrl, range, transcript, dir, info.duration, clipCount, heuristic);
      if (found) {
        peakClips = found.clips;
        updateJob(jobId, { pickMethod: found.method });
      }
    }
    if (!peakClips) updateJob(jobId, { pickMethod: "transcript" });
    const ranked: SelectedClip[] = peakClips ?? (await aiRankHighlights(transcript, heuristic, clipCount));

    throwIfCancelled();
    enter("rendering", { progress: 60, message: "Cutting vertical clips…" });

    // Render a few clips concurrently instead of strictly one-at-a-time —
    // a single ffmpeg encode at these settings doesn't saturate a modern
    // multi-core box, so this cuts real wall-clock time on the slowest
    // stage of the pipeline. Each encode borrows a render slot from the
    // shared pool, so clips from several jobs interleave (earliest job
    // first) without ever oversubscribing the machine.
    const RENDER_CONCURRENCY = 3;
    const clipsByIndex: ClipResult[] = new Array(ranked.length);
    let completed = 0;

    async function renderOne(i: number) {
      const c = ranked[i];
      const baseName = `clip-${i}`;
      const rawPath = path.join(clipsOut, `raw-${i}.mp4`);

      const [{ videoPath, thumbPath }] = await withSlot("cpu", RENDER_WEIGHT, priority, () => {
        updateJob(jobId, { waiting: false, waitedMs: waitedMs(), message: `Rendering clip ${completed + 1} of ${ranked.length}…` });
        return Promise.all([
          renderClip({
            sourcePath,
            start: c.start,
            end: c.end,
            words: c.words,
            outDir: clipsOut,
            baseName,
            quality: normalizeQuality(getJob(jobId)?.request?.quality),
          }),
          // Also keep an uncropped, unedited copy of just this window — the
          // editor works from this rather than the polished render, since the
          // polished one already has crop/captions baked in permanently.
          trimSource(sourcePath, c.start, c.end, rawPath),
        ]);
      });

      const relativeWords = c.words.map((w) => ({
        word: w.word,
        start: Math.max(0, w.start - c.start),
        end: Math.max(0, w.end - c.start),
      }));

      clipsByIndex[i] = {
        id: nanoid(8),
        index: i,
        start: c.start,
        end: c.end,
        duration: c.end - c.start,
        title: c.title,
        hook: c.hook,
        score: c.score,
        reason: c.reason,
        videoPath: path.relative(process.cwd(), videoPath),
        thumbPath: path.relative(process.cwd(), thumbPath),
        rawPath: path.relative(process.cwd(), rawPath),
        words: relativeWords,
      };

      completed += 1;
      updateJob(jobId, {
        waiting: false,
        progress: 60 + Math.round((completed / ranked.length) * 38),
        message: `Rendering clip ${completed} of ${ranked.length}…`,
      });
    }

    let next = 0;
    async function worker() {
      while (next < ranked.length) {
        const i = next++;
        await renderOne(i);
      }
    }
    await Promise.all(Array.from({ length: Math.min(RENDER_CONCURRENCY, ranked.length) }, worker));

    throwIfCancelled();
    const clips = clipsByIndex;
    enter("done", { progress: 100, message: "Done", clips, finishedAt: Date.now() });
    // a part of a long video: carry on with the next one (or pause for the user after 2h of footage)
    afterPartDone(jobId, startSeriesPart);
  } catch (err: any) {
    if (isCancelled(err) || cancelRequested()) {
      enter("cancelled", { message: "Cancelled", finishedAt: Date.now() });
      onPartFailed(jobId, true);
      return;
    }
    console.error("[pipeline] failed", err);
    enter("error", { message: "Something went wrong", error: err?.message ?? String(err), finishedAt: Date.now() });
    onPartFailed(jobId, false);
  }
}

/** Starts a series part's pipeline (passed to lib/series.ts, which can't import this file). */
export function startSeriesPart(jobId: string, url: string, clipCount: number | undefined, range: TimeRange, mode: ClipMode) {
  runPipeline(jobId, url, null, clipCount, range, mode).catch((e) => console.error("pipeline crash", e));
}

/**
 * Pick clips around the video's most-watched spikes: YouTube's "most replayed" graph when the
 * link has one, otherwise the loudest stretches of the audio. Returns null when neither shows a
 * real spike, so the caller falls back to transcript scoring. Short of `count` spikes, the rest
 * is filled from the transcript-based picks that don't overlap.
 */
async function pickByPeaks(
  sourceUrl: string | null,
  range: TimeRange | undefined,
  transcript: Transcript,
  dir: string,
  duration: number,
  count: number,
  fallback: SelectedClip[]
): Promise<{ clips: SelectedClip[]; method: PeakSource } | null> {
  let curve: number[] | null = null;
  let method: PeakSource = "audio";

  if (sourceUrl) {
    try {
      const heat = await fetchHeatmap(sourceUrl);
      // the downloaded file starts at the chosen range's start, the graph is in original time
      if (heat.length) {
        curve = heatmapToCurve(heat, duration, range?.start ?? 0);
        method = "heatmap";
      }
    } catch (e) {
      if (isCancelled(e) || cancelRequested()) throw e;
      console.warn("[peaks] couldn't read the most-replayed graph, using audio energy:", e instanceof Error ? e.message : e);
    }
  }
  if (!curve) curve = audioEnergyCurve(path.join(dir, "audio.wav"), duration);

  let picks = curve ? pickPeaks(curve, count, sentenceBoundaries(transcript)) : [];
  // a graph that exists but is flat (new video, few views) says nothing — try the audio instead
  if (!picks.length && method === "heatmap") {
    method = "audio";
    const audio = audioEnergyCurve(path.join(dir, "audio.wav"), duration);
    picks = audio ? pickPeaks(audio, count, sentenceBoundaries(transcript)) : [];
  }
  if (!picks.length) return null;

  const clips = peaksToClips(picks, transcript, method);
  for (const h of fallback) {
    if (clips.length >= count) break;
    if (!clips.some((c) => h.start < c.end && h.end > c.start)) clips.push(h);
  }
  return { clips: clips.sort((a, b) => a.start - b.start), method };
}
