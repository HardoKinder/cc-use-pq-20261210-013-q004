import { key, object, time } from "./activity.js";
import { digest, writeOnce } from "./dispatch.js";
import { readJSON } from "./ingest.js";
import { compare } from "./observations.js";
import { scheduled } from "./programme-archive.js";
import { archivedStandby, type StandbyReview } from "./standby.js";

type SwitchReason = "not_received" | "not_booked" | "standby_not_ready" | "equipment_unavailable" |
  "time_too_short" | "adjacent_room_conflict" | "switch_ok";

interface SwitchRequest {
  id: string;
  request: string;
  declaration: string;
  equipment: string;
  priority: number;
  submitted: number;
}

interface SwitchInput {
  schema: string;
  programme: string;
  standby: string;
  show: string;
  cutoff: number;
  rooms: { room: string; equipment: string[] }[];
  switches: SwitchRequest[];
}

interface SwitchTrial {
  request: string;
  declaration: string;
  status: SwitchReason;
  conflicts: string[];
}

function list<T>(raw: unknown, maximum: number, read: (x: unknown) => T) {
  if (!Array.isArray(raw) || raw.length > maximum) throw new Error("invalid collection");
  return raw.map(read);
}

async function input(path: string): Promise<SwitchInput> {
  const row = object(await readJSON(path),
    ["schema", "programme", "standby", "show", "cutoff", "rooms", "switches"], "substitution file");
  if (row.schema !== "show-substitution/1" || typeof row.programme !== "string"
      || !/^[a-f0-9]{64}$/.test(row.programme)
      || typeof row.standby !== "string" || !/^[a-f0-9]{64}$/.test(row.standby)) {
    throw new Error("invalid substitution document");
  }
  const rooms = list(row.rooms, 600, (item: unknown): { room: string; equipment: string[] } => {
    const room = object(item, ["room", "equipment"], "substitution room");
    return { room: key(room.room, "room"),
      equipment: list<string>(room.equipment, 64, (x: unknown) => key(x, "equipment")).sort(compare) };
  }).sort((a, b) => compare(a.room, b.room));
  if (new Set(rooms.map(r => r.room)).size !== rooms.length) throw new Error("duplicate substitution room");
  const switches = list<SwitchRequest>(row.switches, 4000, (item: unknown): SwitchRequest => {
    const req = object(item, ["id", "request", "declaration", "equipment", "priority", "submitted"], "switch request");
    return { id: key(req.id, "switch request"), request: key(req.request, "scheduled request"),
      declaration: key(req.declaration, "standby declaration"),
      equipment: key(req.equipment, "equipment"), priority: time(req.priority, "priority", 1),
      submitted: time(req.submitted, "switch receipt") };
  }).sort((a, b) => compare(a.id, b.id));
  if (new Set(switches.map(r => r.id)).size !== switches.length) throw new Error("duplicate switch request");
  return { schema: row.schema as string, programme: row.programme, standby: row.standby,
    show: key(row.show, "show"), cutoff: time(row.cutoff, "substitution cutoff"), rooms, switches };
}

type Booking = Awaited<ReturnType<typeof scheduled>>["programme"]["booked"][number];

export async function substitutionReview(schedulePath: string, standbyPath: string, planPath: string) {
  const [issued, sealed, paper] = await Promise.all([
    scheduled(schedulePath), archivedStandby(standbyPath), input(planPath)]);
  if (issued.checksum !== paper.programme || sealed.checksum !== paper.standby) {
    throw new Error("substitution document refers to another issued record");
  }
  if (issued.programme.show !== paper.show || sealed.standby.show !== paper.show) {
    throw new Error("substitution document belongs to another show");
  }
  time(paper.cutoff, "substitution cutoff", Math.max(issued.programme.cutoff, sealed.standby.cutoff));
  const bookings = new Map<string, Booking>(issued.programme.booked.map(row => [row.request, row]));
  const declarations = new Map<string, StandbyReview["declarations"][number]>(
    sealed.standby.declarations.map(row => [row.id, row]));
  const equipmentByRoom = new Map(paper.rooms.map(row => [row.room, new Set(row.equipment)]));
  const rank = (a: SwitchRequest, b: SwitchRequest) =>
    b.priority - a.priority || a.submitted - b.submitted || compare(a.id, b.id);
  const trials: SwitchTrial[] = [];
  for (const entry of paper.switches.slice().sort(rank)) {
    if (entry.submitted > paper.cutoff) {
      trials.push({ request: entry.id, declaration: entry.declaration, status: "not_received", conflicts: [] });
      continue;
    }
    const booking = bookings.get(entry.request);
    if (!booking) {
      trials.push({ request: entry.id, declaration: entry.declaration, status: "not_booked", conflicts: [] });
      continue;
    }
    const declaration = declarations.get(entry.declaration);
    if (!declaration || declaration.status !== "ready") {
      trials.push({ request: entry.id, declaration: entry.declaration, status: "standby_not_ready", conflicts: [] });
      continue;
    }
    const slot = booking.slot;
    const duration = declaration.window.end - declaration.window.start;
    const roomGear = equipmentByRoom.get(slot.room);
    const following = issued.programme.booked
      .filter(row => row.request !== booking.request && row.slot.room === slot.room && row.slot.begin === slot.end)
      .map(row => row.request).sort(compare);
    let status: Exclude<SwitchReason, "not_received">;
    if (!roomGear || !roomGear.has(entry.equipment)) status = "equipment_unavailable";
    else if (slot.end - slot.begin < duration) status = "time_too_short";
    else if (following.length) status = "adjacent_room_conflict";
    else status = "switch_ok";
    trials.push({ request: entry.id, declaration: entry.declaration, status, conflicts: following });
  }
  const result = {
    schema: "show-substitution-review/1",
    show: paper.show,
    programme: issued.checksum,
    standby: sealed.checksum,
    cutoff: paper.cutoff,
    source: digest(paper),
    trials,
  };
  return result;
}

export async function issueSubstitution(schedulePath: string, standbyPath: string, planPath: string, output: string) {
  const review = await substitutionReview(schedulePath, standbyPath, planPath);
  const envelope = { checksum: digest(review), review };
  await writeOnce(output, envelope);
  return envelope;
}

export async function verifySubstitution(schedulePath: string, standbyPath: string, planPath: string, output: string) {
  const envelope = object(await readJSON(output), ["checksum", "review"], "substitution envelope");
  const review = object(envelope.review,
    ["schema", "show", "programme", "standby", "cutoff", "source", "trials"], "substitution review");
  if (review.schema !== "show-substitution-review/1" || envelope.checksum !== digest(review)) {
    throw new Error("invalid substitution review");
  }
  if (digest(await substitutionReview(schedulePath, standbyPath, planPath)) !== envelope.checksum) {
    throw new Error("substitution review has changed");
  }
  return { verified: true, checksum: envelope.checksum };
}
