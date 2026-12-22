#!/usr/bin/env node
import { build } from "esbuild";
import { readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const srcDir = join(root, "extension/src");

function findTsFiles(dir) {
  const results = [];
  try {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        results.push(...findTsFiles(full));
      } else if (full.endsWith(".ts") && !full.endsWith("agent-rules.ts") && !full.endsWith("server-entry.ts")) {
        results.push(full);
      }
    }
  } catch {
    return [];
  }
  return results;
}

const args = process.argv.slice(2);
const jsonMode = args.includes("--json");
const outDir = args.find((a) => !a.startsWith("--")) || join(root, "dist/extension/src");
const inPlace = resolve(outDir) === resolve(srcDir);
const langgraphEntry = join(srcDir, "agent-based/langgraph.ts");
const tsFiles = findTsFiles(srcDir).filter((file) => inPlace || file !== langgraphEntry);

if (tsFiles.length === 0) {
  if (jsonMode) process.stdout.write("{}");
  process.exit(0);
}

const result = await build({
  entryPoints: tsFiles,
  write: !jsonMode,
  outdir: outDir,
  outbase: srcDir,
  format: "esm",
  target: "es2022",
  logLevel: "error",
});

// Chrome cannot resolve bare npm specifiers like "@langchain/langgraph/web", so any non-in-place
// build must emit the bundled LangGraph module rather than the unbundled shim.
if (!jsonMode && !inPlace) {
  await build({
    entryPoints: [langgraphEntry],
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "chrome120",
    minify: true,
    legalComments: "none",
    outfile: join(outDir, "agent-based/langgraph.js"),
    logLevel: "error",
  });
}

if (jsonMode) {
  const map = {};
  for (const file of result.outputFiles) {
    const rel = join("src", relative(outDir, file.path)).replace(/\\/g, "/");
    map[rel] = Buffer.from(file.contents).toString("base64");
  }
  process.stdout.write(JSON.stringify(map));
}
