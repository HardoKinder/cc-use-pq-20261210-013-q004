import { key, object, time } from "./activity.js";
import { archived, digest, writeOnce } from "./dispatch.js";
import { readJSON } from "./ingest.js";
import { compare } from "./observations.js";
import { contingencyFile, evaluateContingency } from "./contingency.js";
import { contingentSchedule } from "./contingent-schedule.js";

function hash(raw: unknown, label: string) {
  if (typeof raw !== "string" || !/^[a-f0-9]{64}$/.test(raw)) throw new Error("invalid " + label + " digest");
  return raw;
}

function definedList(raw: unknown, label: string) {
  if (!Array.isArray(raw) || raw.length > 4000) throw new Error("invalid " + label);
  return raw;
}

export async function issueContingency(report: string, contingencyPath: string, cutoff: number, output: string) {
  const archive = await archived(report);
  const file = await contingencyFile(contingencyPath);
  const review = evaluateContingency(archive, file, cutoff);
  const envelope = { checksum: digest(review), review };
  await writeOnce(output, envelope);
  return envelope;
}

export async function verifiedContingency(path: string) {
  const doc = object(await readJSON(path, 16 * 1024 * 1024), ["checksum", "review"], "contingency envelope");
  const checksum = hash(doc.checksum, "contingency review");
  if (checksum !== digest(doc.review)) throw new Error("contingency checksum mismatch");
  const record = object(doc.review, ["schema", "show", "report", "cutoff", "source", "clips"], "contingency review");
  if (record.schema !== "show-contingency-review/1") throw new Error("invalid contingency review version");
  key(record.show, "show");
  hash(record.report, "report");
  time(record.cutoff, "cutoff");
  if (typeof record.source !== "object" || record.source === null) throw new Error("invalid contingency source");
  const ids = definedList(record.clips, "contingency clips").map(row => {
    const item = object(row, ["id", "target", "backup", "verdict", "blocks", "lastReceived"], "contingent clip");
    return key(item.id, "contingency");
  });
  if (new Set(ids).size !== ids.length) throw new Error("duplicate contingency result");
  return { checksum, review: record };
}

export async function verifyContingency(report: string, contingencyPath: string, archive: string) {
  const prior = await verifiedContingency(archive);
  const [sealed, file] = await Promise.all([archived(report), contingencyFile(contingencyPath)]);
  const actual = evaluateContingency(sealed, file, prior.review.cutoff as number);
  if (digest(actual) !== prior.checksum) throw new Error("contingency review has changed");
  return { verified: true, checksum: prior.checksum };
}

export async function issueContingentSchedule(report: string, plan: string, contingencyPath: string,
  cutoff: number, output: string) {
  const programme = await contingentSchedule(report, plan, contingencyPath, cutoff);
  const envelope = { checksum: digest(programme), programme };
  await writeOnce(output, envelope);
  return envelope;
}

export async function contingentScheduled(path: string) {
  const doc = object(await readJSON(path, 16 * 1024 * 1024), ["checksum", "programme"], "schedule envelope");
  const checksum = hash(doc.checksum, "schedule");
  if (checksum !== digest(doc.programme)) throw new Error("schedule checksum mismatch");
  const record = object(doc.programme, ["schema", "show", "report", "edition", "cutoff", "source",
    "contingency", "booked", "decisions"], "contingent schedule");
  if (record.schema !== "show-contingent-schedule/1") throw new Error("invalid schedule version");
  key(record.show, "show");
  key(record.edition, "schedule edition");
  time(record.cutoff, "cutoff");
  hash(record.report, "report");
  hash(record.contingency, "contingency review");
  if (typeof record.source !== "string" || !/^[a-f0-9]{64}$/.test(record.source)) {
    throw new Error("invalid schedule source digest");
  }
  const ids = definedList(record.decisions, "decisions").map(row => {
    const item = object(row, ["id", "clip", "state", "picked", "attempts",
      "material", "backup", "contingency"], "schedule decision");
    return key(item.id, "request");
  });
  if (new Set(ids).size !== ids.length) throw new Error("duplicate scheduled request");
  const requests = new Set(ids);
  for (const item of definedList(record.booked, "booked")) {
    const row = object(item, ["request", "clip", "slot", "material", "backup"], "booking");
    if (!requests.has(key(row.request, "request"))) throw new Error("unknown booked request");
  }
  return { checksum, programme: record };
}

export async function verifyContingentSchedule(report: string, plan: string, contingencyPath: string, archive: string) {
  const old = await contingentScheduled(archive);
  const actual = await contingentSchedule(report, plan, contingencyPath, old.programme.cutoff as number);
  if (digest(actual) !== old.checksum) throw new Error("contingent programme has changed");
  return { checksum: old.checksum, verified: true, edition: old.programme.edition };
}

export async function compareContingentSchedules(before: string, after: string) {
  const [a, b] = await Promise.all([contingentScheduled(before), contingentScheduled(after)]);
  const first = a.programme as Record<string, unknown>;
  const last = b.programme as Record<string, unknown>;
  if (first.show !== last.show || first.edition !== last.edition
      || time(first.cutoff, "earlier cutoff") > time(last.cutoff, "later cutoff")) {
    throw new Error("schedules differ by programme or receipt order");
  }
  const rows = (value: unknown) => (value as unknown[]).map(row => {
    const item = row as { id: string };
    return [item.id, row] as const;
  });
  const old = new Map(rows(first.decisions));
  const next = new Map(rows(last.decisions));
  const differences = [...new Set([...old.keys(), ...next.keys()])].sort(compare).flatMap(id => {
    const beforeRow = old.get(id) ?? null;
    const afterRow = next.get(id) ?? null;
    return digest(beforeRow) === digest(afterRow) ? [] : [{ id, before: beforeRow, after: afterRow }];
  });
  return { show: first.show, edition: first.edition, before: a.checksum, after: b.checksum,
    reportsChanged: first.report !== last.report,
    contingencyChanged: first.contingency !== last.contingency, differences };
}
