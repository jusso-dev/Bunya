// Fails when pnpm-lock.yaml has duplicate mapping keys or merge conflict
// markers. Two pull requests that add the same entry can merge without a Git
// conflict and leave it in twice, and then no install works.
//
// Uses only Node built-ins: it has to run before (and without) pnpm install.
// Run: node scripts/check-lockfile.mjs [path]
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const KEY = /^( *)('(?:[^']|'')*'|"(?:[^"\\]|\\.)*"|[^\s'"#\-][^\s]*?):(?: |$)/;

/** Problems found in the text of a pnpm lockfile, in line order. */
export function lockfileProblems(text) {
  const problems = [];
  // The mappings open at the current line, outermost first.
  const open = [];
  // Indent of the key whose block scalar (`key: |-`) is being read, or -1.
  let scalar = -1;
  text.split(/\r?\n/).forEach((line, index) => {
    const number = index + 1;
    if (/^(<{7}|={7}|>{7})( |$)/.test(line)) {
      problems.push(`line ${number}: unresolved merge conflict marker`);
      return;
    }
    if (scalar >= 0) {
      if (line.trim() === "" || line.search(/\S/) > scalar) return;
      scalar = -1;
    }
    const match = KEY.exec(line);
    if (!match) return;
    const indent = match[1].length;
    if (/^\s*[|>][-+\d]*\s*$/.test(line.slice(match[0].length))) scalar = indent;
    const key = match[2].replace(/^(['"])(.*)\1$/, "$2");
    while (open.length > 0 && open[open.length - 1].indent > indent) open.pop();
    if (open.length === 0 || open[open.length - 1].indent < indent) open.push({ indent, keys: new Map() });
    const { keys } = open[open.length - 1];
    if (keys.has(key)) problems.push(`line ${number}: duplicate key "${key}" (first defined on line ${keys.get(key)})`);
    else keys.set(key, number);
  });
  return problems;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const path = process.argv[2] ?? "pnpm-lock.yaml";
  const problems = lockfileProblems(readFileSync(path, "utf8"));
  if (problems.length > 0) {
    console.error(`${path} is broken:\n${problems.map((problem) => `  ${problem}`).join("\n")}`);
    console.error("Remove the repeated blocks or conflict markers, run pnpm install --lockfile-only, and commit the result.");
    process.exit(1);
  }
  console.log(`${path}: no duplicate keys or conflict markers.`);
}
