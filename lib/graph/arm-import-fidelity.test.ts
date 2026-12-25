import { describe, expect, it } from "vitest";
import { runRules } from "@/lib/rules/runtime";
import { generateArm } from "@/lib/generators/arm";
import { parseArmTemplate } from "./arm-import";
import type { GraphDocument } from "./schema";

const nsg = (rules: unknown, extra: unknown[] = []) =>
  JSON.stringify({
    $schema: "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#",
    contentVersion: "1.0.0.0",
    resources: [
      { type: "Microsoft.Network/networkSecurityGroups", apiVersion: "2023-11-01", name: "nsg-app", location: "australiaeast", properties: { securityRules: rules } },
      ...extra,
    ],
  });

const rule = (name: string, properties: Record<string, unknown>) => ({
  name,
  properties: { priority: 200, direction: "Inbound", access: "Allow", protocol: "Tcp", sourceAddressPrefix: "*", sourcePortRange: "*", destinationAddressPrefix: "*", destinationPortRange: "443", ...properties },
});

function imported(template: string) {
  const result = parseArmTemplate(template);
  if (!result.ok) throw new Error(result.reason);
  const node = result.document.nodes.find((candidate) => candidate.type === "networkSecurityGroup")!;
  return { document: result.document, warning: result.warning ?? "", inbound: node.properties.inboundRules as Record<string, unknown>[] };
}

function exportReason(document: GraphDocument): string {
  const generated = generateArm(document);
  return generated.ok ? "" : generated.reason;
}

describe("importing NSG rules", () => {
  it("keeps every prefix and port in a list, so an open one is still reported", () => {
    const { document, inbound } = imported(
      nsg([rule("ssh", { sourceAddressPrefix: undefined, sourceAddressPrefixes: ["10.0.0.0/8", "0.0.0.0/0"], destinationPortRange: undefined, destinationPortRanges: ["443", "20-25"] })]),
    );
    expect(inbound[0]).toMatchObject({ sourceAddressPrefix: "10.0.0.0/8,0.0.0.0/0", destinationPortRange: "443,20-25" });
    expect(runRules(document).some((finding) => finding.ruleId === "PSRULE.NSG.NO-INTERNET-SSH")).toBe(true);
  });

  it("reads protocol, direction and access in any case", () => {
    const { inbound } = imported(nsg([rule("web", { protocol: "TCP", direction: "inbound", access: "ALLOW" })]));
    expect(inbound[0]).toMatchObject({ protocol: "Tcp", direction: "Inbound", access: "Allow" });
  });

  it("reads rules declared as child resources", () => {
    const { inbound } = imported(
      nsg([], [{ type: "Microsoft.Network/networkSecurityGroups/securityRules", apiVersion: "2023-11-01", name: "nsg-app/rdp", properties: rule("rdp", { destinationPortRange: "3389" }).properties }]),
    );
    expect(inbound).toEqual([expect.objectContaining({ name: "rdp", destinationPortRange: "3389" })]);
  });

  it.each([
    ["a protocol it does not model", { protocol: "Esp" }, /"odd" was left out because protocol "Esp"/],
    ["application security groups", { sourceAddressPrefix: undefined, sourceApplicationSecurityGroups: [{ id: "x" }] }, /application security groups/],
    ["a value only known at deployment", { destinationPortRange: "[reference('x').port]" }, /only known at deployment/],
  ])("leaves out a rule with %s and says so, never widening it", (_, properties, message) => {
    const { document, inbound, warning } = imported(nsg([rule("odd", properties)]));
    expect(inbound).toEqual([]);
    expect(warning).toMatch(message);
    expect(exportReason(document)).toContain("imported without some of its rules, which Bunya could not read (odd)");
  });

  const child = (name: string, extra: Record<string, unknown>) => ({ type: "Microsoft.Network/networkSecurityGroups/securityRules", apiVersion: "2023-11-01", name, properties: rule("x", {}).properties, ...extra });

  // An NSG missing its rules must not be exported as one that has none.
  it.each([
    ["a list from a parameter", nsg("[parameters('rules')]")],
    ["a child rule in a copy loop", nsg([], [child("[concat('nsg-app/', copyIndex())]", { copy: { name: "loop", count: 3 } })])],
    ["a child rule with an unknown condition", nsg([], [child("nsg-app/rdp", { condition: "[parameters('open')]" })])],
  ])("blocks export after leaving out %s", (_, template) => {
    const { document, inbound, warning } = imported(template);
    expect(inbound).toEqual([]);
    expect(warning).toContain("left out");
    expect(exportReason(document)).toContain("imported without some of its rules");
  });

  it("still exports an NSG that has no rules, or only one the template turns off", () => {
    expect(exportReason(imported(nsg([])).document)).toBe("");
    expect(exportReason(imported(nsg([], [child("nsg-app/rdp", { condition: false })])).document)).toBe("");
  });

  it("keeps a rule whose name is only known at deployment", () => {
    expect(imported(nsg([rule("[parameters('name')]", {})])).inbound).toEqual([expect.objectContaining({ name: "rule-200" })]);
  });

  it("reports an outbound list that includes the internet", () => {
    const { document } = imported(nsg([rule("out", { direction: "Outbound", destinationAddressPrefix: undefined, destinationAddressPrefixes: ["10.0.0.0/8", "0.0.0.0/0"] })]));
    expect(runRules(document).some((finding) => finding.ruleId === "BUNYA.NET.NSG-OUTBOUND-INTERNET-WIDE-OPEN")).toBe(true);
  });
});

describe("importing a Private Endpoint to Azure SQL", () => {
  const template = (resources: unknown[], parameters = {}) => JSON.stringify({ $schema: "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#", contentVersion: "1.0.0.0", parameters, resources });
  const endpoint = {
    type: "Microsoft.Network/privateEndpoints",
    apiVersion: "2023-11-01",
    name: "pe-sql",
    properties: { privateLinkServiceConnections: [{ name: "sql", properties: { privateLinkServiceId: "[resourceId('Microsoft.Sql/servers', 'srv-app')]", groupIds: ["sqlServer"] } }] },
  };
  const server = { type: "Microsoft.Sql/servers", apiVersion: "2023-08-01-preview", name: "srv-app", properties: {} };
  const database = { type: "Microsoft.Sql/servers/databases", apiVersion: "2023-08-01-preview", name: "srv-app/orders", properties: {} };

  // The endpoint names the logical server, which Bunya draws with its database.
  it("connects it to the server's database", () => {
    const result = parseArmTemplate(template([server, database, endpoint]));
    if (!result.ok) throw new Error(result.reason);
    const id = (type: string) => result.document.nodes.find((node) => node.type === type)!.id;
    expect(result.document.edges).toContainEqual(expect.objectContaining({ source: id("privateEndpoint"), target: id("sqlDatabase"), kind: "network" }));
    expect(generateArm(result.document).ok).toBe(true);
  });

  it("does not guess between servers when only the deployment decides", () => {
    const other = [{ ...server, name: "srv-b" }, { ...database, name: "srv-b/orders" }];
    const conditional = structuredClone(endpoint);
    conditional.properties.privateLinkServiceConnections[0].properties.privateLinkServiceId = "[if(parameters('useB'), resourceId('Microsoft.Sql/servers', 'srv-b'), resourceId('Microsoft.Sql/servers', 'srv-app'))]";
    const targetWith = (parameter: Record<string, unknown>) => {
      const result = parseArmTemplate(template([server, database, ...other, conditional], { useB: { type: "bool", ...parameter } }));
      if (!result.ok) throw new Error(result.reason);
      return { warning: result.warning, targets: result.document.edges.filter((edge) => edge.kind === "network").length };
    };
    expect(targetWith({})).toEqual({ targets: 0, warning: expect.stringContaining("pe-sql: the service it connects to depends on values only known at deployment") });
    expect(targetWith({ defaultValue: true }).targets).toBe(1);
  });

  it("refuses to export an endpoint whose service is not in the diagram", () => {
    const result = parseArmTemplate(template([server, endpoint]));
    if (!result.ok) throw new Error(result.reason);
    const generated = generateArm(result.document);
    expect(generated.ok ? "" : generated.reason).toContain("is not connected to a service");
  });
});

describe("imported names", () => {
  it.each([["a-b", true], ["abc", true], ["a--b", false], ["ab", false], ["kv-".padEnd(25, "x"), false]])("of a Key Vault count hyphens: %s", (name, exact) => {
    const result = parseArmTemplate(JSON.stringify({
      $schema: "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#",
      contentVersion: "1.0.0.0",
      resources: [{ type: "Microsoft.KeyVault/vaults", apiVersion: "2023-07-01", name, properties: {} }],
    }));
    if (!result.ok) throw new Error(result.reason);
    expect(result.document.nodes.find((node) => node.type === "keyVault")?.exactName ?? false).toBe(exact);
  });

  it("are kept exactly only when Azure would accept them", () => {
    const result = parseArmTemplate(JSON.stringify({
      $schema: "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#",
      contentVersion: "1.0.0.0",
      parameters: { stackName: { type: "string" } },
      resources: [
        { type: "Microsoft.Storage/storageAccounts", apiVersion: "2023-05-01", name: "[parameters('stackName')]", kind: "StorageV2", sku: { name: "Standard_LRS" }, properties: {} },
        { type: "Microsoft.Storage/storageAccounts", apiVersion: "2023-05-01", name: "streal", kind: "StorageV2", sku: { name: "Standard_LRS" }, properties: {} },
      ],
    }));
    if (!result.ok) throw new Error(result.reason);
    const generated = generateArm(result.document);
    if (!generated.ok) throw new Error(generated.reason);
    const names = (JSON.parse(generated.files[0].content).resources as { type: string; name: string }[]).filter((r) => r.type.endsWith("storageAccounts")).map((r) => r.name);
    expect(names).toContain("streal");
    for (const name of names) expect(name).toMatch(/^[a-z0-9]{3,24}$/);
  });
});
