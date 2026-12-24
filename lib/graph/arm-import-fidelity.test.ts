import { describe, expect, it } from "vitest";
import { runRules } from "@/lib/rules/runtime";
import { generateArm } from "@/lib/generators/arm";
import { parseArmTemplate } from "./arm-import";

const nsg = (rules: unknown[], extra: unknown[] = []) =>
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
    const { inbound, warning } = imported(nsg([rule("odd", properties)]));
    expect(inbound).toEqual([]);
    expect(warning).toMatch(message);
  });
});

describe("importing a Private Endpoint to Azure SQL", () => {
  const template = (resources: unknown[]) => JSON.stringify({ $schema: "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#", contentVersion: "1.0.0.0", resources });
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

  it("refuses to export an endpoint whose service is not in the diagram", () => {
    const result = parseArmTemplate(template([server, endpoint]));
    if (!result.ok) throw new Error(result.reason);
    const generated = generateArm(result.document);
    expect(generated.ok ? "" : generated.reason).toContain("is not connected to a service");
  });
});

describe("imported names", () => {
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
