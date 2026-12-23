import type { Transcript } from "./types";
import type { SelectedClip } from "./highlights";
import { currentContext } from "./scheduler";

const MODEL = "claude-sonnet-5";
/** Room for the model's thinking as well as its answer: both count towards max_tokens. */
const MAX_TOKENS = 16_000;
/** Reading a two-hour transcript and thinking it over can take a few minutes. */
const TIMEOUT_MS = 4 * 60_000;
const MIN_PICK = 8;
const MAX_PICK = 75;

interface Pick {
  start: number;
  end: number;
  title: string;
  hook: string;
  reason: string;
}

function buildTranscriptPrompt(transcript: Transcript): string {
  return transcript.segments
    .filter((s) => s.text)
    .map((s) => `[${s.start.toFixed(1)}-${s.end.toFixed(1)}] ${s.text}`)
    .join("\n");
}

/** Turn the model's picks into clips, dropping any that are malformed, out of range or overlap a better one. */
function toClips(picks: Pick[], transcript: Transcript, count: number): SelectedClip[] {
  const words = transcript.segments.flatMap((s) => s.words || []);
  const clips: SelectedClip[] = [];
  for (const p of picks) {
    if (clips.length >= count) break;
    if (!p || !Number.isFinite(p.start) || !Number.isFinite(p.end) || typeof p.title !== "string") continue;
    // the prompt rounds times to 0.1s, so allow for that rather than cutting off the first or last word
    const inside = words.filter((w) => w.start >= p.start - 0.1 && w.end <= p.end + 0.1);
    const start = Math.max(0, Math.min(p.start, inside[0]?.start ?? p.start));
    const end = Math.min(transcript.duration, Math.max(p.end, inside.at(-1)?.end ?? p.end));
    if (end - start < MIN_PICK || end - start > MAX_PICK) continue;
    if (clips.some((c) => start < c.end && end > c.start)) continue;
    const hook = typeof p.hook === "string" ? p.hook : "";
    const reason = typeof p.reason === "string" ? p.reason : "";
    clips.push({ start, end, text: hook, words: inside, score: 10, reason, title: p.title, hook });
  }
  return clips;
}

export async function aiRankHighlights(
  transcript: Transcript,
  fallback: SelectedClip[],
  targetCount: number
): Promise<SelectedClip[]> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey || transcript.method !== "whisper") return fallback;

  const body = buildTranscriptPrompt(transcript);
  if (!body.trim()) return fallback;

  const prompt = `You are an expert short-form video editor who finds the most shareable moments in a transcript for YouTube Shorts / Reels / TikTok.

Transcript (timestamps in seconds):
${body}

Pick exactly ${targetCount} non-overlapping clip${targetCount === 1 ? "" : "s"} between 15 and 55 seconds each that would perform best as standalone vertical short videos. Each clip should start and end on natural sentence boundaries. Consider the whole transcript, from beginning to end, and list the best clip first.

Respond with ONLY a JSON array, no prose, like:
[{"start": 12.4, "end": 38.1, "title": "short punchy title", "hook": "one sentence describing the hook", "reason": "why this works as a short"}]`;

  // the wait can be long, so let the user cancel the job during it
  const controller = new AbortController();
  const abort = () => controller.abort();
  const run = currentContext();
  run?.aborters.add(abort);
  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: MAX_TOKENS,
        messages: [{ role: "user", content: prompt }],
      }),
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(TIMEOUT_MS)]),
    });
    if (!res.ok) throw new Error(`Anthropic API ${res.status}`);
    const data = await res.json();
    if (data.stop_reason !== "end_turn") throw new Error(`AI response stopped early: ${data.stop_reason}`);
    // the model thinks first, so the answer isn't necessarily the first block
    const text = ((data.content ?? []) as Array<{ type: string; text?: string }>)
      .map((b) => (b.type === "text" ? b.text ?? "" : ""))
      .join("");
    const match = text.match(/\[[\s\S]*\]/);
    if (!match) throw new Error("No JSON in AI response");

    const clips = toClips(JSON.parse(match[0]) as Pick[], transcript, targetCount);
    if (!clips.length) throw new Error("No usable clips in AI response");
    // fewer than asked for: fill up with the built-in picks
    for (const h of fallback) {
      if (clips.length >= targetCount) break;
      if (!clips.some((c) => h.start < c.end && h.end > c.start)) clips.push(h);
    }
    return clips.sort((a, b) => a.start - b.start);
  } catch (e) {
    console.warn("[ai] falling back to heuristic highlights:", e);
    return fallback;
  } finally {
    run?.aborters.delete(abort);
  }
}
