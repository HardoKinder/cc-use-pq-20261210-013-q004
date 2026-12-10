import { time } from "./activity.js";
import { archived, digest } from "./dispatch.js";
import { compare } from "./observations.js";
import { programme, rank, trySlot, unique,
  type Assigned, type Decision, type Slot, type Trial } from "./programme.js";
import { contingencyFile, evaluateContingency, type ContingentClip } from "./contingency.js";

interface ContingentDecision extends Omit<Decision, "state"> {
  state: "not_received" | "not_publishable" | "contingent_pending" | "no_fit" | "scheduled";
  contingency?: ContingentClip;
  material?: "original" | "backup";
  backup?: string;
}

interface ContingentBooking extends Assigned {
  material: "original" | "backup";
  backup?: string;
}

export async function contingentSchedule(report: string, plan: string, contingencyPath: string, cutoff: number) {
  const [archive, draft, claims] = await Promise.all([
    archived(report), programme(plan), contingencyFile(contingencyPath)]);
  if (archive.checksum !== draft.report || archive.report.show !== draft.show) {
    throw new Error("programme refers to different handoff");
  }
  time(cutoff, "programme cutoff", archive.report.cutoff);
  const review = evaluateContingency(archive, claims, cutoff);
  const claimsByTarget = new Map(review.clips.map(row => [row.target, row]));
  const publicClips = archive.report.clips.filter(row => row.status === "public");
  const clips = unique(publicClips, "approved clip", c => c.session + "/" + c.id);
  const slots = unique(draft.slots, "slot", x => x.id);
  const used = new Set<string>();
  const chosen = new Map<string, Assigned[]>();
  const decisions: ContingentDecision[] = [];
  for (const entry of draft.requests.slice().sort(rank)) {
    const target = entry.session + "/" + entry.clip;
    const claim = claimsByTarget.get(target);
    const useBackup = claim?.verdict === "ready";
    const materialId = useBackup ? claim.backup : target;
    const base = { id: entry.id, clip: target, attempts: [] as Trial[] } as ContingentDecision;
    if (entry.submitted > cutoff) {
      decisions.push({ ...base, state: "not_received", contingency: claim });
      continue;
    }
    const approved = clips.get(target);
    if (!approved) {
      decisions.push({ ...base, state: "not_publishable", contingency: claim });
      continue;
    }
    if (claim && !useBackup) {
      decisions.push({ ...base, state: "contingent_pending", contingency: claim });
      continue;
    }
    const shown = useBackup ? clips.get(claim!.backup)! : approved;
    let picked: Slot | undefined;
    for (const id of entry.preference) {
      const candidate = trySlot(chosen, used, slots, id, entry,
        shown.window.end - shown.window.start, materialId);
      base.attempts.push(candidate.trial);
      if (!candidate.selected) continue;
      picked = candidate.selected;
      const room = chosen.get(picked.room) ?? [];
      room.push({ request: entry.id, clip: materialId, slot: picked });
      chosen.set(picked.room, room);
      used.add(materialId);
      break;
    }
    const material = useBackup ? "backup" as const : "original" as const;
    if (picked) {
      decisions.push({ ...base, state: "scheduled", picked, material,
        backup: useBackup ? claim.backup : undefined, contingency: claim });
    } else {
      decisions.push({ ...base, state: "no_fit", material,
        backup: useBackup ? claim.backup : undefined, contingency: claim });
    }
  }
  const booked: ContingentBooking[] = [...chosen].sort(([a], [b]) => compare(a, b)).flatMap(([, items]) =>
    items.sort((a, b) => a.slot.begin - b.slot.begin || compare(a.request, b.request)))
    .map(row => {
      const decision = decisions.find(item => item.id === row.request)!;
      return { ...row, material: decision.material ?? "original", backup: decision.backup };
    });
  return {
    schema: "show-contingent-schedule/1",
    show: draft.show, report: archive.checksum, edition: draft.edition, cutoff,
    source: digest({ plan: draft, contingency: claims.source }),
    contingency: digest(review), booked, decisions,
  };
}
