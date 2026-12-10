import assert from "node:assert/strict";
import { test } from "node:test";
import { archived, issue } from "../src/dispatch.js";
import { contingencyFile, evaluateContingency } from "../src/contingency.js";
import { contingentSchedule } from "../src/contingent-schedule.js";
import { compareContingentSchedules, issueContingency,
  issueContingentSchedule, verifyContingency, verifyContingentSchedule } from "../src/contingency-archive.js";
import { fixture, frame } from "./fixture.js";

function sessionFrames(id: string, clipName: string, start: number, end: number) {
  const open = frame("open", 1, { seat: "Host", room: "Stage", team: "Math", minute: 1, received: 1 }, id);
  const step = frame("step", 2, { seat: "Presenter", tool: "Graph", result: "done",
    note: "演示操作" + id, minute: start + 1, received: start + 1 }, id);
  const clip = frame("clip", 3, { seat: "Presenter", clip: clipName, start, end,
    access: "public", minute: end + 1, received: end + 1 }, id);
  const answer = frame("answer", 4, { seat: "Host", topic: "Limits", text: "答辩",
    minute: end + 2, received: end + 2 }, id);
  const close = frame("close", 5, { seat: "Host", outcome: "complete",
    minute: end + 3, received: end + 3 }, id);
  return { open, step, clip, answer, close, whole: open + step + clip + answer + close };
}

const primary = sessionFrames("Demo", "Main", 10, 20);
const spare = sessionFrames("Other", "Reserve", 8, 22);

const fullBlocks = [
  { sequence: 1, received: 31, note: "字幕备份第一块" },
  { sequence: 2, received: 32, note: "字幕备份第二块" },
  { sequence: 3, received: 33, note: "字幕备份第三块" },
];
const validClaim = {
  id: "Swap", session: "Demo", clip: "Main", backupSession: "Other", backupClip: "Reserve",
  chunks: fullBlocks,
};

async function ready(claims: unknown[] = [validClaim]) {
  const w = await fixture(primary.open + primary.step + primary.clip + spare.open + spare.step + spare.clip,
    primary.answer + primary.close + spare.answer + spare.close,
    [
      { id: "SeeMain", clip: "Main", session: "Demo", seat: "Guest", seen: 24, start: 9, end: 21, verdict: "confirmed" },
      { id: "SeeReserve", clip: "Reserve", session: "Other", seat: "Guest", seen: 26, start: 7, end: 23, verdict: "confirmed" },
    ]);
  const archive = w.get("ready.json");
  const { checksum } = await issue(w.input, 30, archive);
  const plan = {
    schema: "show-programme/1", show: "SchoolShow", report: checksum, edition: "Friday",
    slots: [
      { id: "HallA", room: "Room", begin: 40, end: 60, capacity: 12 },
      { id: "HallB", room: "Room", begin: 60, end: 80, capacity: 12 },
      { id: "Tight", room: "Annex", begin: 40, end: 50, capacity: 12 },
    ],
    requests: [
      { id: "Lead", session: "Demo", clip: "Main", audience: 6, priority: 5, submitted: 31, preference: ["HallA"] },
    ],
  };
  await w.json("programme.json", plan);
  await w.json("contingency.json",
    { schema: "show-contingency/1", show: "SchoolShow", report: checksum, claims });
  const claimsPath = w.get("contingency.json");
  const writeClaims = (rows: unknown[]) =>
    w.json("contingency.json", { schema: "show-contingency/1", show: "SchoolShow", report: checksum, claims: rows });
  const assess = async (rows: unknown[], at = 35) => {
    await writeClaims(rows);
    return (await evaluateContingency(await archived(archive), await contingencyFile(claimsPath), at)).clips[0].verdict;
  };
  return { ...w, archive, checksum, plan, planPath: w.get("programme.json"), claimsPath, writeClaims, assess };
}

test("backup declaration stays pending until every contiguous block has arrived", async t => {
  const w = await ready();
  t.after(w.close);
  const lateBlock = { ...validClaim, chunks: [
    ...fullBlocks.slice(0, 2), { ...fullBlocks[2], received: 40 }] };
  assert.equal(await w.assess([lateBlock]), "incomplete_blocks");
  const gap = { ...validClaim, chunks: [
    fullBlocks[0], fullBlocks[1], { ...fullBlocks[2], sequence: 4 }] };
  assert.equal(await w.assess([gap]), "incomplete_blocks");
  assert.equal(await w.assess([validClaim]), "ready");
});

test("claim wording, playable window and independent observation each gate the backup", async t => {
  const w = await ready();
  t.after(w.close);
  assert.equal(await w.assess([{ ...validClaim, clip: "Ghost" }]), "claim_mismatch");
  assert.equal(await w.assess([{ ...validClaim, backupClip: "Ghost" }]), "claim_mismatch");
  await w.writeClaims([validClaim]);
  const review = await evaluateContingency(await archived(w.archive),
    await contingencyFile(w.claimsPath), 35);
  assert.equal(review.clips[0].verdict, "ready");
  assert.equal(review.clips[0].blocks, 3);
  assert.equal(review.clips[0].lastReceived, 33);
});

test("a backup whose playable window cannot cover the original stays pending", async t => {
  const narrow = sessionFrames("Narrow", "Short", 12, 16);
  const w = await fixture(
    primary.open + primary.step + primary.clip + spare.open + spare.step + spare.clip
      + narrow.open + narrow.step + narrow.clip,
    primary.answer + primary.close + spare.answer + spare.close + narrow.answer + narrow.close,
    [
      { id: "SeeMain", clip: "Main", session: "Demo", seat: "Guest", seen: 24, start: 9, end: 21, verdict: "confirmed" },
      { id: "SeeReserve", clip: "Reserve", session: "Other", seat: "Guest", seen: 26, start: 7, end: 23, verdict: "confirmed" },
      { id: "SeeShort", clip: "Short", session: "Narrow", seat: "Guest", seen: 27, start: 11, end: 17, verdict: "confirmed" },
    ]);
  t.after(w.close);
  const archive = w.get("narrow.json");
  const { checksum } = await issue(w.input, 30, archive);
  await w.json("claims.json", { schema: "show-contingency/1", show: "SchoolShow", report: checksum,
    claims: [{ ...validClaim, backupSession: "Narrow", backupClip: "Short" }] });
  const review = await evaluateContingency(await archived(archive),
    await contingencyFile(w.get("claims.json")), 35);
  assert.equal(review.clips[0].verdict, "window_mismatch");
});

test("obscured or narrow independent observation keeps the backup unverified", async t => {
  const w = await fixture(primary.open + primary.step + primary.clip + spare.open + spare.step + spare.clip,
    primary.answer + primary.close + spare.answer + spare.close,
    [
      { id: "SeeMain", clip: "Main", session: "Demo", seat: "Guest", seen: 24, start: 9, end: 21, verdict: "confirmed" },
      { id: "SeeReserve", clip: "Reserve", session: "Other", seat: "Guest", seen: 26, start: 15, end: 18, verdict: "obscured" },
    ]);
  t.after(w.close);
  const archive = w.get("obscured.json");
  const { checksum } = await issue(w.input, 30, archive);
  await w.json("claims.json", { schema: "show-contingency/1", show: "SchoolShow", report: checksum,
    claims: [validClaim] });
  const review = await evaluateContingency(await archived(archive),
    await contingencyFile(w.get("claims.json")), 35);
  assert.equal(review.clips[0].verdict, "evidence_mismatch");
});

test("ready backup books with its own duration, equipment window and room contention rules", async t => {
  const w = await ready();
  t.after(w.close);
  const result = await contingentSchedule(w.archive, w.planPath, w.claimsPath, 35);
  assert.equal(result.schema, "show-contingent-schedule/1");
  assert.equal(result.decisions[0].state, "scheduled");
  assert.equal(result.decisions[0].material, "backup");
  assert.equal(result.booked[0].clip, "Other/Reserve");
  assert.equal(result.booked[0].material, "backup");
  const tightPlan = { ...w.plan, slots: [
    { id: "HallA", room: "Room", begin: 40, end: 52, capacity: 12 },
    { id: "HallB", room: "Room", begin: 60, end: 80, capacity: 12 },
  ], requests: [{ ...w.plan.requests[0], preference: ["HallA", "HallB"] }] };
  await w.json("tight.json", tightPlan);
  const moved = await contingentSchedule(w.archive, w.get("tight.json"), w.claimsPath, 35);
  assert.equal(moved.decisions[0].picked?.id, "HallB");
  assert.deepEqual(moved.decisions[0].attempts.map(row => row.situation), ["time_too_short", "slot_ok"]);
});

test("back-to-back events in the same room cannot both take the window", async t => {
  const w = await ready([]);
  t.after(w.close);
  const clashing = {
    ...w.plan,
    slots: [{ id: "HallA", room: "Room", begin: 40, end: 60, capacity: 12 }],
    requests: [
      w.plan.requests[0],
      { id: "Follow", session: "Other", clip: "Reserve", audience: 4, priority: 4, submitted: 32,
        preference: ["HallA"] },
    ],
  };
  await w.json("clash.json", clashing);
  const result = await contingentSchedule(w.archive, w.get("clash.json"), w.claimsPath, 35);
  assert.deepEqual(result.decisions.map(row => [row.state, row.material]), [
    ["scheduled", "original"], ["no_fit", "original"],
  ]);
  assert.equal(result.decisions[1].attempts[0].situation, "room_booked");
  assert.deepEqual(result.decisions[1].attempts[0].conflicts, ["Lead"]);
});

test("ordinary public scheduling still works when no usable backup declaration exists", async t => {
  const w = await ready();
  t.after(w.close);
  await w.writeClaims([{ ...validClaim, chunks: [
    ...fullBlocks.slice(0, 2), { ...fullBlocks[2], received: 40 }] }]);
  const pending = await contingentSchedule(w.archive, w.planPath, w.claimsPath, 35);
  assert.equal(pending.decisions[0].state, "contingent_pending");
  assert.equal(pending.decisions[0].contingency?.verdict, "incomplete_blocks");
  await w.writeClaims([]);
  const ordinary = await contingentSchedule(w.archive, w.planPath, w.claimsPath, 35);
  assert.equal(ordinary.decisions[0].state, "scheduled");
  assert.equal(ordinary.decisions[0].material, "original");
  assert.equal(ordinary.booked[0].clip, "Demo/Main");
});

test("contingency reviews and contingent schedules are sealed and reproducible", async t => {
  const w = await ready();
  t.after(w.close);
  const reviewPath = w.get("review.json");
  const issued = await issueContingency(w.archive, w.claimsPath, 35, reviewPath);
  assert.equal((await verifyContingency(w.archive, w.claimsPath, reviewPath)).verified, true);
  const schedulePath = w.get("schedule.json");
  await issueContingentSchedule(w.archive, w.planPath, w.claimsPath, 35, schedulePath);
  assert.equal((await verifyContingentSchedule(w.archive, w.planPath,
    w.claimsPath, schedulePath)).verified, true);
  await assert.rejects(issueContingentSchedule(w.archive, w.planPath,
    w.claimsPath, 35, schedulePath), /EEXIST/);
  await w.writeClaims([{ ...validClaim, chunks: fullBlocks.slice(0, 2) }]);
  await assert.rejects(verifyContingentSchedule(w.archive, w.planPath,
    w.claimsPath, schedulePath), /changed/);
  await w.writeClaims([validClaim]);
  const sameEdition = w.get("same-edition.json");
  await issueContingentSchedule(w.archive, w.planPath, w.claimsPath, 35, sameEdition);
  const diff = await compareContingentSchedules(schedulePath, sameEdition);
  assert.equal(diff.contingencyChanged, false);
  assert.equal(diff.differences.length, 0);
  assert.ok(/^[a-f0-9]{64}$/.test(issued.checksum));
});
