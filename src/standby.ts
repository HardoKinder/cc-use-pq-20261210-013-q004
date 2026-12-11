import { createHash } from "node:crypto";
import { key, object, time } from "./activity.js";
import { archived, digest } from "./dispatch.js";
import { EventStream, type Frame } from "./event-stream.js";
import { bounded, inventory, readJSON, type Issue } from "./ingest.js";
import { compare } from "./observations.js";

const bound = 12 * 1024 * 1024;
const fields = ["received", "part", "total", "originalSession", "originalClip",
  "backupSession", "backupClip", "tool", "note", "start", "end", "equipment"];

export interface StandbyPart {
  source: string;
  span: { begin: number; end: number };
  declaration: string;
  received: number;
  part: number;
  total: number;
  originalSession: string;
  originalClip: string;
  backupSession: string;
  backupClip: string;
  tool: string;
  note: string;
  start: number;
  end: number;
  equipment: string;
}

function description(value: unknown, label: string) {
  if (typeof value !== "string" || !value.trim() || value.includes("\0") || Buffer.byteLength(value) > 2048) {
    throw new Error("invalid " + label);
  }
  return value.normalize("NFC");
}

function part(frame: Extract<Frame, { ok: true }>): StandbyPart {
  if (frame.type !== "standby") throw new Error("unexpected event type");
  const row = object(frame.data, fields, "standby part");
  const start = time(row.start, "standby start");
  const part = time(row.part, "standby part", 1);
  const total = time(row.total, "standby total", 1);
  if (part > total || total > 64) throw new Error("invalid standby part numbering");
  return {
    source: frame.source, span: { begin: frame.begin, end: frame.end },
    declaration: frame.id, received: time(row.received, "standby receipt"),
    part, total,
    originalSession: key(row.originalSession, "original session"),
    originalClip: key(row.originalClip, "original clip"),
    backupSession: key(row.backupSession, "backup session"),
    backupClip: key(row.backupClip, "backup clip"),
    tool: key(row.tool, "tool"), note: description(row.note, "operation note"),
    start, end: time(row.end, "standby end", start + 1),
    equipment: key(row.equipment, "equipment"),
  };
}

export async function standbyIngest(manifest: string, width: number) {
  if (!Number.isSafeInteger(width) || width < 1 || width > 1024 * 1024) throw new Error("invalid read width");
  const parts: StandbyPart[] = [];
  const issues: Issue[] = [];
  const sources = [];
  let totalBytes = 0;
  for (const [id, path] of await inventory(manifest)) {
    const input = await bounded(path, bound, async (file, size) => {
      totalBytes += size;
      if (totalBytes > 48 * 1024 * 1024) throw new Error("aggregate source limit exceeded");
      const decoder = new EventStream(id, frame => {
        if (parts.length + issues.length >= 100_000) throw new Error("standby event count exceeds limit");
        const { source, begin, end } = frame;
        if (!frame.ok) {
          issues.push({ source, begin, end, reason: frame.reason });
          return;
        }
        try {
          parts.push(part(frame));
        } catch (e) {
          if (!(e instanceof Error)) throw e;
          issues.push({ source, begin, end, reason: e.message });
        }
      });
      const hash = createHash("sha256");
      let length = 0;
      for await (const bytes of file.createReadStream({ autoClose: false, highWaterMark: width })) {
        const chunk = bytes as Buffer;
        length += chunk.length;
        hash.update(chunk);
        decoder.push(chunk);
      }
      if (length !== size) throw new Error("input size changed");
      decoder.finish();
      return { id, length, hash: hash.digest("hex") };
    });
    sources.push(input);
  }
  return { parts, issues, sources };
}

type Report = Awaited<ReturnType<typeof archived>>["report"];
type PendingReason = "competing_parts" | "incomplete" | "original_not_publishable" |
  "operation_mismatch" | "window_mismatch" | "backup_not_confirmed";

export interface StandbyDeclaration {
  id: string;
  status: "ready" | "pending";
  reason?: PendingReason;
  original: { session: string; clip: string };
  backup: { session: string; clip: string };
  operation: { tool: string; note: string };
  window: { start: number; end: number };
  equipment: string;
  parts: { received: number; total: number };
  sources: string[];
}

const binding = ["originalSession", "originalClip", "backupSession", "backupClip",
  "tool", "note", "start", "end", "equipment", "total"] as const;

function demonstrated(report: Report, sessionId: string, window: { start: number; end: number },
  tool: string, note: string) {
  const session = report.sessions.find(row => row.id === sessionId);
  if (!session) return false;
  return session.events.some(row => row.type === "step" && row.result === "done"
    && row.tool === tool && row.note === note
    && window.start <= row.minute && row.minute < window.end);
}

export async function standbyReview(originalPath: string, backupPath: string,
  manifest: string, width: number, cutoff: number) {
  time(cutoff, "standby cutoff");
  const [original, backup, intake] = await Promise.all([
    archived(originalPath), archived(backupPath), standbyIngest(manifest, width)]);
  if (original.report.show !== backup.report.show) throw new Error("standby reports belong to different shows");
  const findClip = (doc: Report, sessionId: string, clipId: string) =>
    doc.clips.find(row => row.session === sessionId && row.id === clipId);
  const findSession = (doc: Report, sessionId: string) =>
    doc.sessions.find(row => row.id === sessionId);
  const grouped = new Map<string, StandbyPart[]>();
  for (const row of intake.parts) {
    if (row.received > cutoff) continue;
    const known = grouped.get(row.declaration) ?? [];
    known.push(row);
    grouped.set(row.declaration, known);
  }
  const declarations: StandbyDeclaration[] = [];
  for (const id of [...grouped.keys()].sort(compare)) {
    const rows = grouped.get(id)!;
    const first = rows[0];
    const identity = (row: StandbyPart) => digest(Object.fromEntries(binding.map(k => [k, row[k]])));
    const byPart = new Map<number, Set<string>>();
    for (const row of rows) {
      const signatures = byPart.get(row.part) ?? new Set<string>();
      signatures.add(identity(row));
      byPart.set(row.part, signatures);
    }
    const competing = [...byPart.values()].some(signatures => signatures.size > 1)
      || new Set(rows.map(identity)).size > 1;
    const partSeen = new Set(rows.map(row => row.part));
    const base = {
      id,
      original: { session: first.originalSession, clip: first.originalClip },
      backup: { session: first.backupSession, clip: first.backupClip },
      operation: { tool: first.tool, note: first.note },
      window: { start: first.start, end: first.end },
      equipment: first.equipment,
      parts: { received: partSeen.size, total: first.total },
      sources: [...new Set(rows.map(row => row.source))].sort(compare),
    };
    let reason: PendingReason | undefined;
    if (competing) reason = "competing_parts";
    else if (partSeen.size !== first.total || [...partSeen].some(n => n < 1 || n > first.total)) {
      reason = "incomplete";
    } else {
      const originalClip = findClip(original.report, first.originalSession, first.originalClip);
      const backupClip = findClip(backup.report, first.backupSession, first.backupClip);
      const backupSession = findSession(backup.report, first.backupSession);
      const originalSession = findSession(original.report, first.originalSession);
      const window = base.window;
      if (!originalClip || originalClip.status !== "public" || !originalSession) {
        reason = "original_not_publishable";
      } else if (originalClip.window.start !== window.start || originalClip.window.end !== window.end) {
        reason = "window_mismatch";
      } else if (!demonstrated(original.report, first.originalSession, window, first.tool, first.note)
          || !demonstrated(backup.report, first.backupSession, window, first.tool, first.note)) {
        reason = "operation_mismatch";
      } else if (!backupSession || !backupClip || backupClip.status !== "public"
          || backupClip.window.start !== window.start || backupClip.window.end !== window.end) {
        reason = "backup_not_confirmed";
      }
    }
    declarations.push(reason ? { ...base, status: "pending", reason } : { ...base, status: "ready" });
  }
  return {
    schema: "show-standby/1",
    show: original.report.show,
    cutoff,
    reports: { original: original.checksum, backup: backup.checksum },
    inputs: { sources: intake.sources },
    issues: intake.issues,
    declarations,
  };
}

export type StandbyReview = Awaited<ReturnType<typeof standbyReview>>;

export async function archivedStandby(path: string) {
  const envelope = object(await readJSON(path, 32 * 1024 * 1024), ["checksum", "standby"], "standby envelope");
  if (typeof envelope.checksum !== "string" || !/^[a-f0-9]{64}$/.test(envelope.checksum)) {
    throw new Error("invalid standby digest");
  }
  const doc = object(envelope.standby, ["schema", "show", "cutoff", "reports", "inputs", "issues", "declarations"],
    "standby review");
  if (doc.schema !== "show-standby/1" || envelope.checksum !== digest(doc)) throw new Error("invalid standby review");
  key(doc.show, "show");
  time(doc.cutoff, "cutoff");
  if (!Array.isArray(doc.declarations)) throw new Error("invalid standby declarations");
  return { checksum: envelope.checksum, standby: doc as unknown as StandbyReview };
}
