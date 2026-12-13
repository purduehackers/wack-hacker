/** Build only the hosted rehearsal. Keep the normal Eve build and bot image untouched. */
import { join } from "node:path";

const root = process.argv[2];
if (!root || !(await Bun.file(join(root, ".vercel/project.json")).exists()))
  throw new Error("Supply an empty directory linked to the Wack Hacker Vercel project");
const output = join(root, ".vercel/output");
if (await Bun.file(join(output, "config.json")).exists())
  throw new Error("Use a fresh output directory");
const result = await Bun.build({
  entrypoints: [join(import.meta.dir, "preview-commit-overflow.ts")],
  target: "node",
  format: "cjs",
});
const bundle = result.outputs[0];
if (!result.success || !bundle || result.outputs.length !== 1)
  throw new Error("Preview bundle failed");
const trigger = {
  type: "queue/v2beta",
  topic: "commit-overflow-2026-preview",
  consumer: "commit-overflow-preview",
};
for (const route of ["control", "preview"]) {
  const folder = join(output, "functions/api", route + ".func");
  const config = {
    runtime: "nodejs24.x",
    handler: "index.cjs",
    launcherType: "Nodejs",
    maxDuration: 60,
    ...(route === "preview" ? { experimentalTriggers: [trigger] } : {}),
  };
  await Bun.write(join(folder, ".vc-config.json"), JSON.stringify(config));
  await Bun.write(join(folder, "index.cjs"), 'module.exports = require("./worker.cjs").default;');
  await Bun.write(join(folder, "worker.cjs"), bundle);
}
await Bun.write(join(output, "config.json"), JSON.stringify({ version: 3 }));
