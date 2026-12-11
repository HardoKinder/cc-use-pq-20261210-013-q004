import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { archived, issue } from "../src/dispatch.js";
import { issueSchedule } from "../src/programme-archive.js";
import { issueStandbyForTest, partFrame, standbyInputs, writeStandbyManifest } from "./standby-support.js";
import { archivedStandby, standbyIngest, standbyReview } from "../src/standby.js";
import { issueSubstitution, substitutionReview, verifySubstitution } from "../src/substitution.js";
import { answer, available, checksumSource, close, fixture } from "./fixture.js";

async function twoReports() {
  const backupFront = checksumSource.replaceAll("Demo", "Backup");
  const backupTail = (answer + close).replaceAll("Demo", "Backup");
  const w = await fixture(
    checksumSource + backupFront,
    answer + close + backupTail,
    [available, { ...available, id: "Other", session: "Backup" }]);
  await writeFile(w.get("backup-front.txt"), backupFront);
  await writeFile(w.get("backup-back.txt"), backupTail);
  await w.json("backup-sources.json", { sources: [
    { id: "Front", path: "backup-front.txt" }, { id: "Back", path: "backup-back.txt" }] });
  const original = w.get("original.json");
  const backup = w.get("backup.json");
  await issue(w.input, 25, original);
  await issue({ manifest: w.get("backup-sources.json"), directory: w.get("directory.json"),
    observations: w.get("observations.json"), width: 4096 }, 25, backup);
  return { w, original, backup };
}

const part = (over: Record<string, unknown>, id = "Decl") => partFrame(id, {
  received: 26, part: 1, total: 1, originalSession: "Demo", originalClip: "Main",
  backupSession: "Backup", backupClip: "Main", tool: "Graph", note: "分数曲线示例",
  start: 12, end: 18, equipment: "Projector", ...over,
});

test("standby declarations assemble from bytewise chunked parts and match the same demonstrated operation", async t => {
  const { w, original, backup } = await twoReports();
  t.after(w.close);
  await writeFile(w.get("standby.txt"), part({}));
  await writeStandbyManifest(w, ["standby.txt"], "standby-sources.json");
  const inputs = standbyInputs(w, "standby-sources.json");
  const whole = await standbyReview(original, backup, inputs.manifest, 4096, 27);
  for (const width of [1, 7, 13, 4096]) {
    assert.deepEqual(await standbyReview(original, backup, inputs.manifest, width, 27), whole);
  }
  assert.equal(whole.declarations.length, 1);
  assert.deepEqual(whole.declarations[0].status, "ready");
  assert.deepEqual(whole.declarations[0].window, { start: 12, end: 18 });
  assert.equal(whole.declarations[0].parts.received, 1);
  const beforeCutoff = await standbyReview(original, backup, inputs.manifest, 4096, 25);
  assert.deepEqual(beforeCutoff.declarations, []);
});

test("a declaration arriving in several data blocks needs every block before it is ready", async t => {
  const { w, original, backup } = await twoReports();
  t.after(w.close);
  const blocks = [
    part({ part: 1, total: 3, received: 26 }),
    partFrame("Decl", { received: 27, part: 2, total: 3, originalSession: "Demo", originalClip: "Main",
      backupSession: "Backup", backupClip: "Main", tool: "Graph", note: "分数曲线示例",
      start: 12, end: 18, equipment: "Projector" }),
    partFrame("Decl", { received: 28, part: 3, total: 3, originalSession: "Demo", originalClip: "Main",
      backupSession: "Backup", backupClip: "Main", tool: "Graph", note: "分数曲线示例",
      start: 12, end: 18, equipment: "Projector" }),
  ];
  await writeFile(w.get("standby.txt"), blocks[0] + blocks[1]);
  await writeStandbyManifest(w, ["standby.txt"], "standby-sources.json");
  const inputs = standbyInputs(w, "standby-sources.json");
  const partial = await standbyReview(original, backup, inputs.manifest, 4096, 30);
  assert.deepEqual([partial.declarations[0].status, partial.declarations[0].reason], ["pending", "incomplete"]);
  assert.deepEqual(partial.declarations[0].parts, { received: 2, total: 3 });
  await writeFile(w.get("standby.txt"), blocks.join(""));
  const full = await standbyReview(original, backup, inputs.manifest, 1, 30);
  assert.equal(full.declarations[0].status, "ready");
});

test("contradictory wording, playable window or independent observation keeps the claim pending", async t => {
  const { w, original, backup } = await twoReports();
  t.after(w.close);
  const cases: Array<[string, Record<string, unknown>]> = [
    ["operation_mismatch", { note: "另一段操作说明" }],
    ["operation_mismatch", { tool: "OtherTool" }],
    ["window_mismatch", { start: 11 }],
    ["window_mismatch", { end: 19 }],
    ["backup_not_confirmed", { backupClip: "Unlisted" }],
  ];
  for (const [expected, override] of cases) {
    await writeFile(w.get("standby.txt"), part(override));
    await writeStandbyManifest(w, ["standby.txt"], "standby-sources.json");
    const review = await standbyReview(original, backup,
      standbyInputs(w, "standby-sources.json").manifest, 4096, 30);
    assert.equal(review.declarations[0].status, "pending", JSON.stringify(override));
    assert.equal(review.declarations[0].reason, expected);
  }
  const internal = checksumSource.replaceAll("Demo", "Backup").replace('"public"', '"internal"');
  await writeFile(w.get("backup-front.txt"), internal);
  await writeStandbyManifest(w, ["standby.txt"], "standby-sources.json");
  await writeFile(w.get("standby.txt"), part({}));
  const backupInternal = w.get("backup-internal.json");
  await issue({ manifest: w.get("backup-sources.json"), directory: w.get("directory.json"),
    observations: w.get("observations.json"), width: 4096 }, 25, backupInternal);
  const review = await standbyReview(original, backupInternal,
    standbyInputs(w, "standby-sources.json").manifest, 4096, 30);
  assert.equal(review.declarations[0].reason, "backup_not_confirmed");
});

test("identical retransmissions are tolerated but competing parts suspend the declaration", async t => {
  const { w, original, backup } = await twoReports();
  t.after(w.close);
  await writeFile(w.get("standby.txt"), part({}) + part({ received: 29 }));
  await writeStandbyManifest(w, ["standby.txt"], "standby-sources.json");
  const repeated = await standbyReview(original, backup,
    standbyInputs(w, "standby-sources.json").manifest, 4096, 30);
  assert.deepEqual([repeated.declarations[0].status], ["ready"]);
  assert.equal(repeated.declarations[0].parts.received, 1);
  await writeFile(w.get("standby.txt"), part({ part: 1, total: 2 })
    + part({ part: 2, total: 2, end: 19, received: 27 }));
  const split = await standbyReview(original, backup,
    standbyInputs(w, "standby-sources.json").manifest, 4096, 30);
  assert.deepEqual([split.declarations[0].status, split.declarations[0].reason],
    ["pending", "competing_parts"]);
  await writeFile(w.get("standby.txt"), part({ part: 1, total: 2 })
    + part({ part: 1, total: 2, end: 19, received: 27 }));
  const clash = await standbyReview(original, backup,
    standbyInputs(w, "standby-sources.json").manifest, 4096, 30);
  assert.deepEqual([clash.declarations[0].status, clash.declarations[0].reason],
    ["pending", "competing_parts"]);
});

test("the ordinary public flow stays available and standby envelopes can be re-verified", async t => {
  const { w, original, backup } = await twoReports();
  t.after(w.close);
  await writeFile(w.get("standby.txt"), part({}));
  await writeStandbyManifest(w, ["standby.txt"], "standby-sources.json");
  const inputs = standbyInputs(w, "standby-sources.json");
  const issued = await issueStandbyForTest(original, backup, inputs.manifest, 4096, 30, w.get("standby-review.json"));
  const sealed = await archivedStandby(w.get("standby-review.json"));
  assert.equal(sealed.checksum, issued.checksum);
  assert.deepEqual(sealed.standby.declarations.map(d => d.status), ["ready"]);
  assert.ok(issued.standby.issues.length === 0);
});

test("malformed standby frames recover at the next blank record and are listed as issues", async t => {
  const { w, original, backup } = await twoReports();
  t.after(w.close);
  const bad = "event: standby\r\nid: Decl\r\ndata: {\r\n\r\n";
  await writeFile(w.get("standby.txt"), bad + part({}));
  await writeStandbyManifest(w, ["standby.txt"], "standby-sources.json");
  const intake = await standbyIngest(standbyInputs(w, "standby-sources.json").manifest, 1);
  assert.equal(intake.issues.length, 1);
  assert.equal(intake.issues[0].reason, "invalid event JSON");
  assert.equal(intake.parts.length, 1);
  const review = await standbyReview(original, backup,
    standbyInputs(w, "standby-sources.json").manifest, 1, 30);
  assert.equal(review.issues[0].reason, "invalid event JSON");
  assert.equal(review.declarations[0].status, "ready");
});

test("substitution checks equipment, real duration, room window and the activity immediately after", async t => {
  const { w, original, backup } = await twoReports();
  t.after(w.close);
  await writeFile(w.get("standby.txt"), part({}));
  await writeStandbyManifest(w, ["standby.txt"], "standby-sources.json");
  const standbyPath = w.get("standby-review.json");
  await issueStandbyForTest(original, backup,
    standbyInputs(w, "standby-sources.json").manifest, 4096, 30, standbyPath);
  const sealed = await archivedStandby(standbyPath);
  const archive = await archived(original);
  const makePlan = (slots: unknown[], requests: unknown[]) => ({
    schema: "show-programme/1", show: "SchoolShow", report: archive.checksum, edition: "Friday",
    slots, requests,
  });
  const cleanPlan = makePlan(
    [{ id: "Only", room: "Hall", begin: 40, end: 50, capacity: 30 }],
    [{ id: "Lead", session: "Demo", clip: "Main", audience: 6, priority: 5, submitted: 27,
      preference: ["Only"] }]);
  const busyPlan = makePlan(
    [{ id: "First", room: "Hall", begin: 40, end: 50, capacity: 30 },
     { id: "Next", room: "Hall", begin: 50, end: 60, capacity: 30 }],
    [{ id: "Lead", session: "Demo", clip: "Main", audience: 6, priority: 5, submitted: 27,
      preference: ["First"] },
     { id: "Follow", session: "Backup", clip: "Main", audience: 6, priority: 4, submitted: 27,
      preference: ["Next"] }]);
  await w.json("clean-programme.json", cleanPlan);
  await w.json("busy-programme.json", busyPlan);
  const cleanSchedule = w.get("clean-schedule.json");
  const busySchedule = w.get("busy-schedule.json");
  const cleanIssued = await issueSchedule(original, w.get("clean-programme.json"), 30, cleanSchedule);
  const busyIssued = await issueSchedule(original, w.get("busy-programme.json"), 30, busySchedule);
  const swap = (over: Record<string, unknown> = {}) => ({
    id: "Swap", request: "Lead", declaration: "Decl", equipment: "Projector",
    priority: 5, submitted: 31, ...over,
  });
  const document = (programme: string, switches: unknown[], cutoff = 40, standbyChecksum = sealed.checksum) => ({
    schema: "show-substitution/1", programme, standby: standbyChecksum,
    show: "SchoolShow", cutoff,
    rooms: [
      { room: "Hall", equipment: ["Projector", "SpareDeck"] },
      { room: "Closet", equipment: [] },
    ],
    switches,
  });
  await w.json("switch.json", document(cleanIssued.checksum, [swap()]));
  const ok = await substitutionReview(cleanSchedule, standbyPath, w.get("switch.json"));
  assert.deepEqual(ok.trials.map(r => r.status), ["switch_ok"]);
  const out = w.get("substitution.json");
  const envelope = await issueSubstitution(cleanSchedule, standbyPath, w.get("switch.json"), out);
  assert.equal((await verifySubstitution(cleanSchedule, standbyPath, w.get("switch.json"), out)).verified, true);
  assert.equal(envelope.review.trials[0].status, "switch_ok");
  await w.json("switch.json", document(cleanIssued.checksum, [swap({ id: "Gear", equipment: "MissingDeck" })]));
  assert.equal((await substitutionReview(cleanSchedule, standbyPath, w.get("switch.json")))
    .trials[0].status, "equipment_unavailable");
  const longTail = (answer + close)
    .replaceAll('"minute":20,"received":20', '"minute":26,"received":26')
    .replaceAll('"minute":21,"received":24', '"minute":27,"received":28');
  const longClip = checksumSource
    .replace('"start":12,"end":18', '"start":12,"end":24')
    .replace('"start": 12, "end": 18', '"start": 12, "end": 24');
  await writeFile(w.get("long-front.txt"), longClip);
  await writeFile(w.get("long-backup.txt"), longClip.replaceAll("Demo", "Backup"));
  await writeFile(w.get("long-tail.txt"), longTail);
  await writeFile(w.get("long-backup-tail.txt"), longTail.replaceAll("Demo", "Backup"));
  const longChecks = [
    { ...available, seen: 29, start: 11, end: 25 },
    { ...available, id: "Other", session: "Backup", seen: 29, start: 11, end: 25 },
  ];
  await w.json("long-directory.json", JSON.parse(await readFile(w.get("directory.json"), "utf8")));
  await w.json("long-observations.json", { checks: longChecks });
  await w.json("long-sources.json", { sources: [
    { id: "Front", path: "long-front.txt" }, { id: "Back", path: "long-tail.txt" }] });
  await w.json("long-backup-sources.json", { sources: [
    { id: "Front", path: "long-backup.txt" }, { id: "Back", path: "long-backup-tail.txt" }] });
  const longOriginal = w.get("long-original.json");
  const longBackup = w.get("long-backup.json");
  const longBase = { directory: w.get("long-directory.json"),
    observations: w.get("long-observations.json"), width: 4096 };
  await issue({ ...longBase, manifest: w.get("long-sources.json") }, 30, longOriginal);
  await issue({ ...longBase, manifest: w.get("long-backup-sources.json") }, 30, longBackup);
  await writeFile(w.get("standby-long.txt"), part({ start: 12, end: 24 }, "LongDecl"));
  await w.json("standby-long-sources.json", { sources: [{ id: "Standby0", path: "standby-long.txt" }] });
  const longStandby = w.get("standby-long.json");
  await issueStandbyForTest(longOriginal, longBackup, w.get("standby-long-sources.json"), 4096, 30, longStandby);
  const longSealed = await archivedStandby(longStandby);
  assert.equal(longSealed.standby.declarations[0].status, "ready");
  await w.json("switch-short.json",
    document(cleanIssued.checksum, [swap({ declaration: "LongDecl", equipment: "Projector" })], 40, longSealed.checksum));
  const shortReview = await substitutionReview(cleanSchedule, longStandby, w.get("switch-short.json"));
  assert.equal(shortReview.trials[0].status, "time_too_short");
  await w.json("switch-busy.json", document(busyIssued.checksum, [swap({ id: "Adjacent" })]));
  const adjacent = await substitutionReview(busySchedule, standbyPath, w.get("switch-busy.json"));
  assert.deepEqual(adjacent.trials.map(r => [r.request, r.status, r.conflicts]),
    [["Adjacent", "adjacent_room_conflict", ["Follow"]]]);
  await w.json("switch.json", document(cleanIssued.checksum, [
    swap(),
    swap({ id: "Unknown", request: "Nobody" }),
    swap({ id: "Late", submitted: 99 }),
    swap({ id: "NoClaim", declaration: "Absent" }),
  ]));
  const mixed = await substitutionReview(cleanSchedule, standbyPath, w.get("switch.json"));
  assert.deepEqual(mixed.trials.map(r => [r.request, r.status]), [
    ["NoClaim", "standby_not_ready"], ["Swap", "switch_ok"],
    ["Unknown", "not_booked"], ["Late", "not_received"],
  ]);
  await w.json("switch.json", document(cleanIssued.checksum, [swap()], 28));
  await assert.rejects(substitutionReview(cleanSchedule, standbyPath, w.get("switch.json")), /cutoff/);
});

test("standby reviews from different shows cannot be combined", async t => {
  const { w, original } = await twoReports();
  t.after(w.close);
  const otherRoom = { ...JSON.parse(await import("node:fs/promises").then(fs =>
    fs.readFile(w.get("directory.json"), "utf8"))), show: "OtherShow" };
  await w.json("other-directory.json", otherRoom);
  const other = w.get("other.json");
  await issue({ manifest: w.get("backup-sources.json"), directory: w.get("other-directory.json"),
    observations: w.get("observations.json"), width: 4096 }, 25, other);
  await writeFile(w.get("standby.txt"), part({}));
  await writeStandbyManifest(w, ["standby.txt"], "standby-sources.json");
  await assert.rejects(standbyReview(original, other,
    standbyInputs(w, "standby-sources.json").manifest, 4096, 30), /different shows/);
});
