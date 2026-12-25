/**
 * Entry point for `pnpm iac:verify` (run in CI): exports representative
 * diagrams and checks the generated code with the real toolchains, so an
 * attribute a provider renamed or a cmdlet that was removed fails here instead
 * of in someone's deployment.
 *
 *   terraform validate    against the AzureRM version the export pins
 *   bicep build           Bicep, and ARM templates decompiled to Bicep
 *   bash -n               az CLI scripts
 *   check-cmdlets.ps1     PowerShell scripts against the Az modules
 *
 * Nothing contacts Azure and no credentials are used. A missing tool skips its
 * check with a warning, or fails when CI is set.
 *
 *   --out <dir>    keep the generated files here
 *   --only <text>  run only the cases whose name contains this text
 */
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { STARTER_TEMPLATES } from "@/lib/catalogue/templates";
import { isServerlessPlan } from "@/lib/catalogue/app-service-plans";
import { suggestedRuntimeVersion, type SiteType } from "@/lib/catalogue/runtimes";
import { getServiceDefinition } from "@/lib/catalogue/services";
import { OUTPUTS, type OutputId } from "@/lib/generators/registry";
import type { GeneratedFile } from "@/lib/generators/types";
import { firstCutGraph } from "@/lib/graph/__fixtures__/firstCut";
import { fullStackGraph } from "@/lib/graph/__fixtures__/fullStack";
import { hostingGraph } from "@/lib/graph/__fixtures__/hosting";
import { noSqlGraph } from "@/lib/graph/__fixtures__/noSql";
import { parseArmTemplate } from "@/lib/graph/arm-import";
import { SERVICE_TYPES, type GraphDocument, type GraphNode, type ServiceType } from "@/lib/graph/schema";
import { PROJECT_ROOT, arg, run } from "./lib";

type Case = { name: string; document: GraphDocument };

const withoutNsg = (document: GraphDocument): GraphDocument => ({
  ...document,
  nodes: document.nodes.filter((node) => node.type !== "networkSecurityGroup"),
  edges: document.edges.filter((edge) => {
    const nsg = new Set(document.nodes.filter((node) => node.type === "networkSecurityGroup").map((node) => node.id));
    return !nsg.has(edge.source) && !nsg.has(edge.target);
  }),
});

type Introspect = { def: { type: string; innerType?: Introspect; entries?: Record<string, string> }; shape?: Record<string, Introspect> };

function options(schema: Introspect | undefined): unknown[] {
  let current = schema;
  while (current?.def.innerType) current = current.def.innerType;
  if (current?.def.type === "boolean") return [true, false];
  if (current?.def.type === "enum") return Object.values(current.def.entries ?? {});
  return [];
}

// Every enum and boolean setting of every service, changed one at a time.
function variants(base: Case, only?: string): Case[] {
  const cases: Case[] = [];
  for (const node of base.document.nodes) {
    if (only && node.id !== only) continue;
    const shape = (getServiceDefinition(node.type).propertiesSchema as unknown as Introspect).shape ?? {};
    for (const [key, schema] of Object.entries(shape)) {
      for (const value of options(schema)) {
        if (node.properties[key] === value) continue;
        const properties: Record<string, unknown> = { ...node.properties, [key]: value };
        // Settings that only make sense together change together, as they do in the editor.
        if (key === "runtime") properties.runtimeVersion = suggestedRuntimeVersion(node.type as SiteType, String(value));
        if (key === "sku" && node.type === "appServicePlan") properties.capacity = isServerlessPlan(value) ? 0 : 1;
        cases.push({
          name: `${base.name}--${node.id}-${key}-${String(value)}`.replace(/[^A-Za-z0-9_.-]+/g, "_"),
          document: { ...base.document, nodes: base.document.nodes.map((n) => (n.id === node.id ? { ...n, properties } : n)) },
        });
      }
    }
  }
  return cases;
}

const node = (id: string, of: ServiceType, resourceName: string, parentId?: string, properties: Record<string, unknown> = {}): GraphNode => ({
  id,
  type: of,
  name: id,
  resourceName,
  parentId,
  position: { x: 0, y: 0 },
  properties: { ...getServiceDefinition(of).defaultProperties, ...properties },
});

// Resources that compete for one name or address range: two gateways with
// long, nearly equal names, an endpoint in the same small VNet, and one
// account logging to two workspaces.
function crowded(): Case {
  const long = "agw-".padEnd(79, "x");
  return {
    name: "crowded",
    document: {
      schemaVersion: 1,
      metadata: { ...firstCutGraph.metadata, name: "crowded", resourceGroupName: "rg-crowded" },
      nodes: [
        node("rg", "resourceGroup", "rg-crowded"),
        node("vnet", "virtualNetwork", "vnet-main", "rg", { addressSpace: "10.1.0.0/24" }),
        node("agw-a", "applicationGateway", `${long}a`, "rg"),
        node("agw-b", "applicationGateway", `${long}b`, "rg"),
        node("pe", "privateEndpoint", "pe-main", "rg"),
        node("st", "storageAccount", "stmain", "rg"),
        node("log-a", "logAnalytics", "log-a", "rg"),
        node("log-b", "logAnalytics", "log-b", "rg"),
      ],
      edges: [
        { id: "e-pe", source: "pe", target: "st", kind: "network" },
        { id: "e-log-a", source: "st", target: "log-a", kind: "diagnostic" },
        { id: "e-log-b", source: "st", target: "log-b", kind: "diagnostic" },
      ],
    },
  };
}

// One small diagram per service, so the scripts that otherwise hand over to the
// ARM template also emit that service's own create commands.
function singles(): Case[] {
  // Role assignments are comments without a principal, and a resource group is in every case.
  return SERVICE_TYPES.filter((type) => type !== "roleAssignment" && type !== "resourceGroup").map((type) => {
    const network = [node("vnet", "virtualNetwork", "vnet-main", "rg"), node("snet", "subnet", "snet-main", "vnet")];
    const nodes = [node("rg", "resourceGroup", "rg-single"), ...network.filter((item) => item.type !== type), node("it", type, `it-${type.toLowerCase()}`, type === "subnet" ? "vnet" : "rg", type === "networkSecurityGroup" ? { defaultDeny: false } : {})];
    const edges: GraphDocument["edges"] = [];
    if (type === "virtualNetwork") nodes.find((item) => item.id === "snet")!.parentId = "it";
    if (["virtualMachineScaleSet", "aksCluster", "privateEndpoint", "applicationGateway"].includes(type)) edges.push({ id: "e-net", source: "it", target: "snet", kind: "network" });
    if (type === "privateEndpoint") {
      nodes.push(node("target", "storageAccount", "target", "rg"));
      edges.push({ id: "e-target", source: "it", target: "target", kind: "network" });
    }
    return {
      name: `single-${type}`,
      document: { schemaVersion: 1, metadata: { ...firstCutGraph.metadata, name: `single-${type.toLowerCase()}`, resourceGroupName: "rg-single" }, nodes, edges },
    };
  });
}

// Published Azure quickstarts, imported the way the editor does. Those with NSG
// rules are refused for now.
async function imports(): Promise<Case[]> {
  const dir = path.join(PROJECT_ROOT, "e2e", "fixtures", "arm");
  const names = (await fs.readdir(dir)).filter((name) => name.endsWith(".json"));
  return Promise.all(names.map(async (name) => {
    const result = parseArmTemplate(await fs.readFile(path.join(dir, name), "utf8"));
    if (!result.ok) throw new Error(`${name}: ${result.reason}`);
    return { name: `import--${path.basename(name, ".json")}`, document: result.document };
  }));
}

async function allCases(): Promise<Case[]> {
  const base: Case[] = [
    { name: "first-cut", document: firstCutGraph },
    { name: "full-stack", document: withoutNsg(fullStackGraph) },
    { name: "hosting", document: hostingGraph },
    { name: "no-sql", document: noSqlGraph },
    crowded(),
    ...STARTER_TEMPLATES.map((template) => ({ name: `template-${template.id}`, document: withoutNsg(template.document) })),
  ];
  const single = singles();
  return [...base, ...(await imports()), ...single, ...single.flatMap((item) => variants(item, "it")), ...variants(base[1]), ...variants(base[2])];
}

type Outcome = { code: number | null; output: string };

function sh(command: string, args: string[], cwd: string): Promise<Outcome> {
  return new Promise((resolve) => {
    execFile(command, args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      // A numeric code is the tool's own exit code; anything else means it did not run.
      const code = error ? (typeof error.code === "number" ? error.code : null) : 0;
      resolve({ code, output: `${stdout}${stderr}`.trim() || (error?.message ?? "") });
    });
  });
}

async function write(dir: string, files: GeneratedFile[]): Promise<void> {
  for (const file of files) {
    const target = path.join(dir, file.path);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, file.content);
  }
}

// Runs `task` over `items` on several workers, each told its own number.
async function pool<T>(items: T[], task: (item: T, worker: number) => Promise<void>): Promise<void> {
  const queue = [...items];
  const workers = Math.max(1, Math.min(8, os.availableParallelism()));
  await Promise.all(Array.from({ length: workers }, async (_, worker) => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await task(item, worker);
  }));
}

const FORMATS = ["terraform", "bicep", "arm", "azcli", "powershell"] as const satisfies readonly OutputId[];

run("iac", async () => {
  const only = arg("only");
  const kept = arg("out");
  const work = await fs.mkdtemp(path.join(os.tmpdir(), "bunya-iac-"));
  const out = kept ? path.resolve(kept) : path.join(work, "out");
  const problems: string[] = [];
  const missing: string[] = [];
  const report = (check: string, name: string, output: string) => problems.push(`${check} ${name}\n${output.replace(/^/gm, "    ")}`);

  // Cases that generate the same code are checked once.
  const generated: Record<(typeof FORMATS)[number], string[]> = { terraform: [], bicep: [], arm: [], azcli: [], powershell: [] };
  const seen = new Set<string>();
  let blocked = 0;
  const cases = (await allCases()).filter((candidate) => !only || candidate.name.includes(only));
  if (cases.length === 0) throw new Error(`No case has "${only}" in its name.`);
  for (const item of cases) {
    for (const id of FORMATS) {
      const result = OUTPUTS.find((output) => output.id === id)!.generate(item.document, {});
      if (!result.ok) {
        // Variants may be designs Bunya refuses to export; the originals never are.
        blocked++;
        if (!item.name.includes("--")) report("generate", `${id}/${item.name}`, result.reason);
        continue;
      }
      const digest = JSON.stringify([id, result.files.map((file) => file.content)]);
      if (seen.has(digest)) continue;
      seen.add(digest);
      await write(path.join(out, id, item.name), result.files);
      generated[id].push(item.name);
    }
  }

  if ((await sh("terraform", ["version"], work)).code === null) missing.push("terraform");
  else if (generated.terraform.length > 0) {
    // One initialised directory per worker; the generated files are swapped in.
    const dirs = new Map<number, string>();
    const clear = async (dir: string) => {
      for (const file of await fs.readdir(dir)) if (file.endsWith(".tf")) await fs.rm(path.join(dir, file));
    };
    const first = path.join(work, "terraform-0");
    await fs.cp(path.join(out, "terraform", generated.terraform[0]), first, { recursive: true });
    const init = await sh("terraform", ["init", "-backend=false", "-input=false", "-no-color"], first);
    if (init.code !== 0) report("terraform init", generated.terraform[0], init.output);
    else {
      dirs.set(0, first);
      await pool(generated.terraform, async (name, worker) => {
        let dir = dirs.get(worker);
        if (!dir) {
          dir = path.join(work, `terraform-${worker}`);
          await fs.mkdir(dir);
          await fs.symlink(path.join(first, ".terraform"), path.join(dir, ".terraform"));
          await fs.copyFile(path.join(first, ".terraform.lock.hcl"), path.join(dir, ".terraform.lock.hcl"));
          dirs.set(worker, dir);
        }
        await clear(dir);
        await fs.cp(path.join(out, "terraform", name), dir, { recursive: true });
        const result = await sh("terraform", ["validate", "-no-color"], dir);
        // Warnings are deprecations: the next provider major turns them into errors.
        if (result.code !== 0 || /^Warning:/m.test(result.output)) report("terraform validate", name, result.output);
      });
    }
  }

  const installed = path.join(os.homedir(), ".azure", "bin", "bicep");
  const bicep = (await sh("bicep", ["--version"], work)).code !== null ? "bicep" : (await sh(installed, ["--version"], work)).code !== null ? installed : null;
  if (!bicep) missing.push("bicep");
  else {
    // Compiler diagnostics (BCP…) and errors; linter style advice is not a defect.
    const diagnostics = (output: string, ignore?: RegExp) =>
      output.split("\n").filter((line) => /: Error |Warning BCP/.test(line) && !ignore?.test(line)).join("\n");
    await pool(generated.bicep, async (name) => {
      const file = path.join(out, "bicep", name, "main.bicep");
      const result = await sh(bicep, ["build", file, "--stdout"], work);
      const found = diagnostics(result.output);
      if (result.code !== 0 || found) report("bicep build", name, found || result.output);
    });
    // Decompiling type-checks the ARM template. Variants share its code paths
    // with the Bicep above, so only the originals go through this slower route.
    await pool(generated.arm.filter((name) => !name.includes("--")), async (name) => {
      const file = path.join(work, "arm", name, "main.bicep");
      await fs.mkdir(path.dirname(file), { recursive: true });
      const decompiled = await sh(bicep, ["decompile", path.join(out, "arm", name, "azuredeploy.json"), "--outfile", file, "--force"], work);
      if (!(await fs.stat(file).catch(() => null))) {
        report("bicep decompile", name, decompiled.output);
        return;
      }
      const result = await sh(bicep, ["build", file, "--stdout"], work);
      // Not defects in the template: the decompiler leaves IDs it cannot match
      // to a declared resource as strings, in dependsOn (BCP034) and as the
      // scope of a storage service's diagnostics (BCP036), and identities
      // declare an empty properties object (BCP073).
      const found = diagnostics(result.output, /BCP034|BCP036: The property "scope"|BCP073/);
      // A failure must come with a diagnostic, even an ignored one, to be explained.
      const unexplained = result.code !== 0 && !diagnostics(result.output);
      if (found || unexplained) report("arm", name, found || result.output);
    });
  }

  await pool(generated.azcli, async (name) => {
    const result = await sh("bash", ["-n", path.join(out, "azcli", name, "deploy.sh")], work);
    if (result.code !== 0) report("bash -n", name, result.output);
  });

  if (generated.powershell.length > 0) {
    const result = await sh("pwsh", ["-NoProfile", "-NonInteractive", "-File", path.join(PROJECT_ROOT, "scripts", "check-cmdlets.ps1"), path.join(out, "powershell")], work);
    if (result.code === null) missing.push("pwsh");
    else if (result.code === 3) missing.push("Az PowerShell modules");
    else if (result.code !== 0) report("powershell", "all scripts", result.output);
  }

  await fs.rm(work, { recursive: true, force: true });
  for (const problem of problems) console.error(`[iac] ${problem}\n`);
  for (const tool of missing) console.warn(`[iac] ${process.env.CI ? "MISSING" : "skipped"}: ${tool} is not installed`);
  const counts = FORMATS.map((id) => `${id} ${generated[id].length}`).join(", ");
  if (problems.length > 0 || (missing.length > 0 && process.env.CI)) {
    console.error(`[iac] FAILED with ${problems.length} problem(s) (${counts})`);
    process.exit(1);
  }
  console.log(`[iac] OK (${counts}; ${blocked} exports refused by design)`);
});
