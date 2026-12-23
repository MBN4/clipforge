import type { ExportStatus } from "./exportJobs";

const POLL_MS = 700;
/** Failed status checks in a row (about 20s) before giving up: a brief hiccup shouldn't lose a long export. */
const MAX_MISSES = 30;

/**
 * Export a clip and resolve with the finished video. `onState` reports whether it is still waiting for a
 * free slot or already rendering. Throws with a readable message if it fails.
 */
export async function runExport(
  jobId: string,
  clipIndex: number,
  spec: unknown,
  onState?: (state: "waiting" | "rendering") => void
): Promise<{ videoUrl: string; thumbUrl: string }> {
  const url = `/api/jobs/${jobId}/clips/${clipIndex}/export`;
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(spec) });
  const started = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(started.error || "Export failed");

  for (let misses = 0; misses < MAX_MISSES; ) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    let status: ExportStatus;
    try {
      const check = await fetch(`${url}?exportId=${started.exportId}`, { cache: "no-store" });
      if (check.status === 404) throw new Error("GONE");
      if (!check.ok) throw new Error("unreachable");
      status = await check.json();
    } catch (e) {
      if (e instanceof Error && e.message === "GONE") throw new Error("The server restarted during this export. Export it again.");
      misses++;
      continue;
    }
    misses = 0;
    if (status.state === "done") return status;
    if (status.state === "error") throw new Error(status.error);
    onState?.(status.state);
  }
  throw new Error("Lost contact with the server. The export may still finish, so check your Library.");
}
