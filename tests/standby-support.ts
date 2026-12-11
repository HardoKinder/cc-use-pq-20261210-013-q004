import { digest, writeOnce } from "../src/dispatch.js";
import { standbyReview } from "../src/standby.js";

type Workspace = {
  get: (name: string) => string;
  json: (name: string, value: unknown) => Promise<void>;
};

export function partFrame(id: string, data: Record<string, unknown>) {
  return "event: standby\r\nid: " + id + "\r\ndata: " + JSON.stringify(data) + "\r\n\r\n";
}

export function standbyInputs(w: Workspace, manifest = "standby-sources.json") {
  return { manifest: w.get(manifest), width: 4096 };
}

export async function writeStandbyManifest(w: Workspace, paths: string[], name = "standby-sources.json") {
  await w.json(name, { sources: paths.map((path, index) => ({ id: "Standby" + index, path })) });
  return w.get(name);
}

export async function issueStandbyForTest(original: string, backup: string, manifest: string,
  width: number, cutoff: number, output: string) {
  const review = await standbyReview(original, backup, manifest, width, cutoff);
  const envelope = { checksum: digest(review), standby: review };
  await writeOnce(output, envelope);
  return envelope;
}
