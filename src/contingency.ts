import { key, object, time } from "./activity.js";
import type { archived } from "./dispatch.js";
import { readJSON } from "./ingest.js";
import { compare } from "./observations.js";

type Archive = Awaited<ReturnType<typeof archived>>;
type ReportClip = Archive["report"]["clips"][number];
type Observation = Archive["report"]["clips"][number]["evidence"][number];

interface Chunk {
  sequence: number;
  received: number;
  note: string;
}

interface ClaimInput {
  id: string;
  session: string;
  clip: string;
  backupSession: string;
  backupClip: string;
  chunks: Chunk[];
}

function list<T>(raw: unknown, label: string, limit: number, read: (value: unknown) => T) {
  if (!Array.isArray(raw) || raw.length > limit) throw new Error("invalid " + label);
  return raw.map(read);
}

const maxNoteBytes = 2048;

function block(raw: unknown): Chunk {
  const row = object(raw, ["sequence", "received", "note"], "contingency block");
  if (typeof row.note !== "string" || row.note.includes("\0") || Buffer.byteLength(row.note) > maxNoteBytes) {
    throw new Error("invalid block note");
  }
  return { sequence: time(row.sequence, "block sequence", 1),
    received: time(row.received, "block receipt"), note: row.note.normalize("NFC") };
}

function claim(raw: unknown): ClaimInput {
  const row = object(raw, ["id", "session", "clip", "backupSession", "backupClip", "chunks"], "contingency claim");
  const chunks = list(row.chunks, "contingency blocks", 2000, block);
  const seen = new Set<number>();
  for (const item of chunks) {
    if (seen.has(item.sequence)) throw new Error("duplicate contingency block");
    seen.add(item.sequence);
  }
  return {
    id: key(row.id, "contingency"),
    session: key(row.session, "session"), clip: key(row.clip, "clip"),
    backupSession: key(row.backupSession, "backup session"),
    backupClip: key(row.backupClip, "backup clip"),
    chunks: chunks.slice().sort((a, b) => a.sequence - b.sequence),
  };
}

export interface ContingencyFile {
  show: string;
  report: string;
  claims: ClaimInput[];
  source: unknown;
}

export async function contingencyFile(path: string): Promise<ContingencyFile> {
  const row = object(await readJSON(path), ["schema", "show", "report", "claims"], "contingency document");
  if (row.schema !== "show-contingency/1" || typeof row.report !== "string" || !/^[a-f0-9]{64}$/.test(row.report)) {
    throw new Error("unsupported contingency document");
  }
  const claims = list(row.claims, "claims", 4000, claim);
  const ids = new Set<string>();
  for (const item of claims) {
    if (ids.has(item.id)) throw new Error("duplicate contingency claim");
    ids.add(item.id);
  }
  return { show: key(row.show, "show"), report: row.report,
    claims: claims.sort((a, b) => compare(a.id, b.id)), source: row };
}

export type ContingentVerdict = "ready" | "incomplete_blocks" | "claim_mismatch" |
  "window_mismatch" | "evidence_mismatch" | "backup_unverified";

export interface ContingentClip {
  id: string;
  target: string;
  backup: string;
  verdict: ContingentVerdict;
  blocks: number;
  lastReceived: number | null;
}

function clipIndex(report: Archive["report"]) {
  const index = new Map<string, ReportClip>();
  for (const row of report.clips) index.set(row.session + "/" + row.id, row);
  return index;
}

function independentEvidence(clip: ReportClip, target: ReportClip): Observation[] {
  return clip.evidence.filter(row => row.verdict === "confirmed"
    && row.start <= target.window.start && row.end >= target.window.end);
}

export function evaluateContingency(archive: Archive, file: ContingencyFile, cutoff: number) {
  if (archive.checksum !== file.report || archive.report.show !== file.show) {
    throw new Error("contingency document refers to another handoff");
  }
  time(cutoff, "contingency cutoff", archive.report.cutoff);
  const clips = clipIndex(archive.report);
  const results: ContingentClip[] = [];
  for (const claim of file.claims) {
    const targetId = claim.session + "/" + claim.clip;
    const backupId = claim.backupSession + "/" + claim.backupClip;
    const base = { id: claim.id, target: targetId, backup: backupId,
      blocks: claim.chunks.length, lastReceived: claim.chunks.at(-1)?.received ?? null };
    const arrived = claim.chunks.filter(row => row.received <= cutoff);
    const contiguous = arrived.length === claim.chunks.length && arrived.length > 0
      && claim.chunks.every((row, index) => row.sequence === index + 1);
    const target = clips.get(targetId);
    const backup = clips.get(backupId);
    let verdict: ContingentVerdict;
    if (!contiguous) verdict = "incomplete_blocks";
    else if (!target || !backup) verdict = "claim_mismatch";
    else if (backup.window.start > target.window.start || backup.window.end < target.window.end) {
      verdict = "window_mismatch";
    } else if (!independentEvidence(backup, target).length) verdict = "evidence_mismatch";
    else if (backup.status !== "public") verdict = "backup_unverified";
    else verdict = "ready";
    results.push({ ...base, verdict });
  }
  return { schema: "show-contingency-review/1", show: file.show, report: archive.checksum, cutoff,
    source: file.source, clips: results };
}
