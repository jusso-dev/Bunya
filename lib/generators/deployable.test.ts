// Regressions for exports that looked complete but could not be deployed, found
// by running the generated code through the real toolchains (pnpm iac:verify).
import { describe, expect, it } from "vitest";
import { getServiceDefinition } from "@/lib/catalogue/services";
import type { GraphDocument, GraphEdge, GraphNode, ServiceType } from "@/lib/graph/schema";
import { generateArm } from "./arm";
import { generateAzCli } from "./azcli";
import { generateBicep } from "./bicep";
import { generatePowerShell } from "./powershell";
import { generateReadme } from "./readme";
import { generateTerraform } from "./terraform";
import type { GeneratorResult } from "./types";

const at = "2026-12-24T00:00:00.000Z";
const deployments = { generateTerraform, generateBicep, generateArm, generateAzCli, generatePowerShell };

function node(id: string, type: ServiceType, properties: Record<string, unknown> = {}, parentId: string | null = "rg"): GraphNode {
  return { id, type, name: id, resourceName: id, position: { x: 0, y: 0 }, properties: { ...getServiceDefinition(type).defaultProperties, ...properties }, parentId };
}

function graph(nodes: GraphNode[], edges: Omit<GraphEdge, "id">[] = []): GraphDocument {
  return {
    schemaVersion: 1,
    metadata: { name: "t", createdAt: at, updatedAt: at, region: "australiaeast", environment: "dev", resourceGroupName: "rg-t" },
    nodes: [{ ...node("rg-t", "resourceGroup", {}, null), id: "rg" }, ...nodes],
    edges: edges.map((edge, index) => ({ id: `e${index}`, ...edge })),
  };
}

function text(result: GeneratorResult, path: string): string {
  if (!result.ok) throw new Error(result.reason);
  return result.files.find((file) => file.path === path)!.content;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const arm = (document: GraphDocument): Json => JSON.parse(text(generateArm(document), "azuredeploy.json"));
const armOf = (document: GraphDocument, type: string): Json[] => arm(document).resources.filter((resource: Json) => resource.type === type);
const reasonOf = (result: GeneratorResult): string => (result.ok ? "" : result.reason);

describe("Application Gateway", () => {
  const document = graph(
    [node("vnet-t", "virtualNetwork"), node("app-t", "appService"), node("agw-t", "applicationGateway")],
    [{ source: "agw-t", target: "app-t", kind: "network" }],
  );

  it("is a complete gateway in ARM: subnet, public IP, WAF policy, TLS listener, redirect and backend", () => {
    const [gateway] = armOf(document, "Microsoft.Network/applicationGateways");
    const p = gateway.properties;
    expect(p.gatewayIPConfigurations[0].properties.subnet.id).toContain("snet-agw-t");
    expect(p.frontendIPConfigurations[0].properties.publicIPAddress.id).toBe("[resourceId('Microsoft.Network/publicIPAddresses', 'pip-agw-t')]");
    expect(p.frontendPorts.map((port: Json) => port.properties.port)).toEqual([80, 443]);
    expect(p.backendAddressPools[0].properties.backendAddresses).toEqual([{ fqdn: expect.stringContaining("defaultHostName") }]);
    expect(p.firewallPolicy.id).toContain("waf-agw-t");
    const listener = (name: string) => p.httpListeners.find((item: Json) => item.name === name).properties;
    expect(listener("https").sslCertificate.id).toContain("sslCertificates");
    const rules = Object.fromEntries(p.requestRoutingRules.map((rule: Json) => [rule.name, rule.properties]));
    expect(rules.backend.httpListener.id).toContain("'https'");
    expect(rules["http-to-https"].redirectConfiguration.id).toContain("redirectConfigurations");
    expect(gateway.dependsOn).toHaveLength(4);

    expect(armOf(document, "Microsoft.Network/publicIPAddresses")[0]).toMatchObject({ name: "pip-agw-t", sku: { name: "Standard" }, properties: { publicIPAllocationMethod: "Static" } });
    expect(armOf(document, "Microsoft.Network/ApplicationGatewayWebApplicationFirewallPolicies")[0].properties.policySettings).toMatchObject({ state: "Enabled", mode: "Prevention" });
  });

  it("takes its certificate as a secure parameter everywhere and never writes one", () => {
    expect(arm(document).parameters).toMatchObject({ appGatewayCertificate: { type: "securestring" }, appGatewayCertificatePassword: { type: "securestring" } });
    expect(text(generateArm(document), "azuredeploy.parameters.json")).not.toContain("appGateway");
    expect(text(generateBicep(document), "main.bicep")).toMatch(/@secure\(\)\n@description\([^\n]+\)\nparam appGatewayCertificate string/);
    expect(text(generateTerraform(document), "variables.tf")).toMatch(/variable "app_gateway_certificate" \{[^}]*sensitive\s+= true/);
    expect(text(generateAzCli(document), "deploy.sh")).toContain("${APP_GATEWAY_CERTIFICATE:?");
    expect(text(generatePowerShell(document), "Deploy-Infrastructure.ps1")).toContain("[SecureString]$AppGatewayCertificate");
    expect(text(generateReadme(document), "README.md")).toContain("appGatewayCertificate");
  });

  it("listens on plain HTTP with no certificate or WAF policy when the diagram says so", () => {
    const plain = { ...document, nodes: document.nodes.map((n) => (n.id === "agw-t" ? { ...n, properties: { ...n.properties, httpsListener: false, sku: "Standard_v2" } } : n)) };
    const [gateway] = armOf(plain, "Microsoft.Network/applicationGateways");
    expect(gateway.properties.httpListeners).toHaveLength(1);
    expect(gateway.properties).not.toHaveProperty("sslCertificates");
    expect(gateway.properties).not.toHaveProperty("firewallPolicy");
    expect(arm(plain).parameters).not.toHaveProperty("appGatewayCertificate");
    expect(armOf(plain, "Microsoft.Network/ApplicationGatewayWebApplicationFirewallPolicies")).toEqual([]);
    expect(text(generateTerraform(plain), "main.tf")).not.toContain("ssl_certificate");
  });

  it("never shares its implicit subnet with a Private Endpoint", () => {
    const shared = graph(
      [node("vnet-t", "virtualNetwork"), node("snet-agw", "subnet", {}, "vnet-t"), node("agw-t", "applicationGateway"), node("kv-t", "keyVault"), node("pe-t", "privateEndpoint", { groupId: "vault" })],
      [{ source: "agw-t", target: "snet-agw", kind: "network" }, { source: "pe-t", target: "kv-t", kind: "network" }],
    );
    const [endpoint] = armOf(shared, "Microsoft.Network/privateEndpoints");
    expect(endpoint.properties.subnet.id).toContain("snet-pe-t");
  });

  it("is refused when Azure could not run it or Bunya cannot route it", () => {
    const withVmss = graph(
      [node("vnet-t", "virtualNetwork"), node("snet-t", "subnet", {}, "vnet-t"), node("agw-t", "applicationGateway"), node("vmss-t", "virtualMachineScaleSet")],
      [{ source: "agw-t", target: "snet-t", kind: "network" }, { source: "vmss-t", target: "snet-t", kind: "network" }],
    );
    const small = graph(
      [node("vnet-t", "virtualNetwork"), node("snet-t", "subnet", { addressPrefix: "10.0.1.0/29" }, "vnet-t"), node("agw-t", "applicationGateway", { capacity: 4 })],
      [{ source: "agw-t", target: "snet-t", kind: "network" }],
    );
    const twoApps = graph(
      [node("app-a", "appService"), node("app-b", "appService"), node("agw-t", "applicationGateway")],
      [{ source: "agw-t", target: "app-a", kind: "network" }, { source: "agw-t", target: "app-b", kind: "network" }],
    );
    for (const generate of Object.values(deployments)) {
      expect(reasonOf(generate(withVmss))).toContain("needs a subnet of its own");
      expect(reasonOf(generate(small))).toContain("is too small");
      expect(reasonOf(generate(twoApps))).toContain("forwards to 2 apps");
    }
  });
});

describe("settings Azure no longer accepts", () => {
  it("blocks a version left over from another runtime, and says which to use", () => {
    const document = graph([node("app-t", "appService", { runtime: "python", runtimeVersion: "22-lts" })]);
    for (const generate of Object.values(deployments)) expect(reasonOf(generate(document))).toMatch(/not a Python version.*3\.13/);
  });

  it("ignores the runtime version of an app that runs a container", () => {
    expect(generateTerraform(graph([node("app-t", "appService", { runtime: "python", containerImage: "ghcr.io/org/api:1" })])).ok).toBe(true);
  });

  it("blocks Free workspaces and legacy blob accounts", () => {
    expect(reasonOf(generateBicep(graph([node("log-t", "logAnalytics", { sku: "Free" })])))).toContain("Free pricing tier");
    expect(reasonOf(generateBicep(graph([node("stt", "storageAccount", { kind: "BlobStorage" })])))).toContain("use StorageV2");
  });

  it("raises the storage TLS floor to 1.2, the lowest Azure Storage accepts", () => {
    const document = graph([node("stt", "storageAccount", { minTlsVersion: "1.0" })]);
    for (const generate of Object.values(deployments)) {
      const result = generate(document);
      if (!result.ok) throw new Error(result.reason);
      const output = result.files.map((file) => file.content).join("\n");
      expect(output).toContain("TLS1_2");
      expect(output).not.toContain("TLS1_0");
    }
  });

  it("writes registry names Azure accepts and still matches images to them", () => {
    const document = graph(
      [node("acr-my.team", "containerRegistry"), node("app-t", "appService", { containerImage: "acrmyteam.azurecr.io/api:1" })],
      [{ source: "app-t", target: "acr-my.team", kind: "identity" }],
    );
    expect(armOf(document, "Microsoft.ContainerRegistry/registries")[0].name).toBe("acrmyteam");
    expect(armOf(document, "Microsoft.Web/sites")[0].properties.siteConfig.acrUseManagedIdentityCreds).toBe(true);
  });
});

describe("diagnostic settings", () => {
  const document = graph(
    [node("log-t", "logAnalytics"), node("stt", "storageAccount"), node("vnet-t", "virtualNetwork"), node("snet-t", "subnet", {}, "vnet-t"), node("vmss-t", "virtualMachineScaleSet")],
    [
      { source: "stt", target: "log-t", kind: "diagnostic" },
      { source: "vmss-t", target: "log-t", kind: "diagnostic" },
      { source: "vmss-t", target: "snet-t", kind: "network" },
    ],
  );

  // Azure publishes no logs for the storage account itself or for scale sets.
  it("attach storage logs to the blob service and ask scale sets for metrics only", () => {
    const settings = armOf(document, "Microsoft.Insights/diagnosticSettings");
    const storage = settings.find((setting) => setting.scope.includes("Microsoft.Storage"));
    expect(storage.scope).toMatch(/^\[resourceId\('Microsoft\.Storage\/storageAccounts\/blobServices', '[a-z0-9]+', 'default'\)\]$/);
    expect(storage.properties.logs).toEqual([{ categoryGroup: "allLogs", enabled: true }]);
    const vmss = settings.find((setting) => setting.scope.includes("virtualMachineScaleSets"));
    expect(vmss.properties).not.toHaveProperty("logs");
    expect(vmss.properties.metrics).toHaveLength(1);

    const tf = text(generateTerraform(document), "main.tf");
    expect(tf).toContain('target_resource_id         = "${azurerm_storage_account.stt.id}/blobServices/default"');
    expect(tf.match(/enabled_log \{/g)).toHaveLength(1);
    const bicep = text(generateBicep(document), "main.bicep");
    expect(bicep).toMatch(/Microsoft\.Storage\/storageAccounts\/blobServices@[\d-]+' existing/);
    expect(bicep.match(/categoryGroup: 'allLogs'/g)).toHaveLength(1);
  });
});

describe("monitor alerts", () => {
  const document = graph([node("kv-t", "keyVault"), node("alert-t", "monitorAlert")]);

  // Bunya has no metric or threshold to write; a rule without them fails the
  // whole deployment.
  it("are named as not exported instead of written with invented criteria", () => {
    const template = arm(document);
    expect(template.resources.map((resource: Json) => resource.type)).toEqual(["Microsoft.KeyVault/vaults"]);
    expect(template.metadata.notExported).toEqual([expect.stringContaining("alert-t")]);
    for (const [path, result] of [["main.tf", generateTerraform(document)], ["main.bicep", generateBicep(document)], ["deploy.sh", generateAzCli(document)], ["Deploy-Infrastructure.ps1", generatePowerShell(document)]] as const) {
      expect(text(result, path)).toMatch(/Monitor Alert alert-t: not exported/);
      expect(text(result, path)).not.toMatch(/metricAlerts|metric_alert/);
    }
    expect(text(generateReadme(document), "README.md")).toContain("Not in the generated code: Monitor Alert `alert-t`");
  });
});

describe("shell scripts", () => {
  const app = graph(
    [node("app-t", "appService"), node("kv-t", "keyVault"), node("log-t", "logAnalytics")],
    [{ source: "app-t", target: "kv-t", kind: "identity" }, { source: "kv-t", target: "log-t", kind: "diagnostic" }],
  );

  it("grant the roles and send the diagnostics the diagram draws", () => {
    const bash = text(generateAzCli(app), "deploy.sh");
    expect(bash).toMatch(/az role assignment create [^\n]*--role "Key Vault Secrets User"/);
    expect(bash).toMatch(/az monitor diagnostic-settings create [^\n]*allLogs/);
    const powershell = text(generatePowerShell(app), "Deploy-Infrastructure.ps1");
    expect(powershell).toContain("New-AzRoleAssignment -ObjectId $principalId");
    expect(powershell).toContain("New-AzDiagnosticSetting @diagParams");
    expect(powershell).toContain("$app.SiteConfig.LinuxFxVersion = 'NODE|22-lts'");
  });

  it("skip steps that read earlier resources under -WhatIf", () => {
    const lines = text(generatePowerShell(app), "Deploy-Infrastructure.ps1").split("\n");
    const reads = lines.filter((line) => /\bGet-Az(?!Context)|\$app\./.test(line));
    expect(reads.length).toBeGreaterThan(0);
    for (const line of reads) expect(line).toMatch(/^ {4}/);
  });

  it.each([
    ["custom tags", graph([node("kv-t", "keyVault", { tags: { owner: "team" } })])],
    ["blob containers", graph([node("stt", "storageAccount", { containers: ["logs"] })])],
    ["a subnet delegation", graph([node("vnet-t", "virtualNetwork"), node("snet-t", "subnet", { delegations: ["Microsoft.Web/serverFarms"] }, "vnet-t")])],
    ["an attached identity", graph([node("app-t", "appService"), node("id-t", "userAssignedIdentity")], [{ source: "app-t", target: "id-t", kind: "identity" }])],
    ["app telemetry", graph([node("app-t", "appService"), node("appi-t", "applicationInsights")], [{ source: "app-t", target: "appi-t", kind: "diagnostic" }])],
  ])("deploy the ARM template rather than drop %s", (_, document) => {
    expect(text(generateAzCli(document), "deploy.sh")).toContain("az deployment group create");
    expect(text(generatePowerShell(document), "Deploy-Infrastructure.ps1")).toContain("New-AzResourceGroupDeployment");
  });

  it("pass the SSH key as the secure string the template declares", () => {
    const vmss = graph([node("vnet-t", "virtualNetwork"), node("snet-t", "subnet", {}, "vnet-t"), node("vmss-t", "virtualMachineScaleSet")], [{ source: "vmss-t", target: "snet-t", kind: "network" }]);
    expect(arm(vmss).parameters.vmSshPublicKey.type).toBe("securestring");
    expect(text(generatePowerShell(vmss), "Deploy-Infrastructure.ps1")).toContain("[SecureString]$VmSshPublicKey");
  });
});
