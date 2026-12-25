// Regressions for exports that looked complete but could not be deployed, found
// by running the generated code through the real toolchains (pnpm iac:verify).
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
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

  // Publishing an app takes a network edge; a dependency only orders the deployment.
  it("does not route traffic to an app it only depends on", () => {
    const [gateway] = armOf({ ...document, edges: document.edges.map((edge) => ({ ...edge, kind: "depends_on" as const })) }, "Microsoft.Network/applicationGateways");
    expect(gateway.properties.backendAddressPools[0].properties.backendAddresses).toEqual([]);
    expect(gateway.dependsOn).toContainEqual(expect.stringContaining("Microsoft.Web/sites"));
  });

  it("gives gateways with long names companions of their own", () => {
    const long = "agw-".padEnd(79, "x");
    const template = arm(graph([node("vnet-t", "virtualNetwork"), node(`${long}a`, "applicationGateway"), node(`${long}b`, "applicationGateway")]));
    for (const type of ["publicIPAddresses", "ApplicationGatewayWebApplicationFirewallPolicies"]) {
      const names: string[] = template.resources.filter((resource: Json) => resource.type === `Microsoft.Network/${type}`).map((resource: Json) => resource.name);
      expect(new Set(names).size).toBe(2);
      for (const name of names) expect(name).toMatch(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,78}[A-Za-z0-9_]$/);
    }
  });

  describe("implicit subnets", () => {
    const subnetsOf = (document: GraphDocument) =>
      Object.fromEntries(armOf(document, "Microsoft.Network/virtualNetworks/subnets").map((subnet) => [subnet.name, subnet.properties.addressPrefix]));
    const crowd = (vnet: Record<string, unknown>, extra: GraphNode[] = []) =>
      graph([node("vnet-t", "virtualNetwork", vnet), ...extra, node("agw-t", "applicationGateway"), node("kv-t", "keyVault"), node("pe-t", "privateEndpoint", { groupId: "vault" })], [{ source: "pe-t", target: "kv-t", kind: "network" }]);

    it("split a VNet that only just holds an endpoint and a gateway", () => {
      expect(subnetsOf(crowd({ addressSpace: "10.1.0.0/24" }))).toEqual({ "vnet-t/snet-pe-t": "10.1.0.0/25", "vnet-t/snet-agw-t": "10.1.0.128/25" });
    });

    it("use a VNet's further address ranges once the first is full", () => {
      const full = node("snet-full", "subnet", { addressPrefix: "10.1.0.0/24", delegations: ["Microsoft.Web/serverFarms"] }, "vnet-t");
      expect(subnetsOf(crowd({ addressSpace: "10.1.0.0/24", additionalAddressSpaces: ["10.2.0.0/23"] }, [full]))).toMatchObject({ "vnet-t/snet-pe-t": "10.2.0.0/24", "vnet-t/snet-agw-t": "10.2.1.0/24" });
    });

    it("take a name no other subnet has", () => {
      const names = armOf(crowd({}, [node("snet-agw-t", "subnet", {}, "vnet-t")]), "Microsoft.Network/virtualNetworks/subnets").map((subnet) => subnet.name);
      expect(names.sort()).toEqual(["vnet-t/snet-agw-t", "vnet-t/snet-agw-t-2"]);
    });
  });

  it("is refused when Azure could not run it or Bunya cannot route it", () => {
    const sharing = graph(
      [node("vnet-t", "virtualNetwork", { addressSpace: "10.1.0.0/27" }), node("agw-a", "applicationGateway", { capacity: 20 }), node("agw-b", "applicationGateway", { capacity: 20 })],
    );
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
      expect(reasonOf(generate(sharing))).toContain("is too small for the 40 instances");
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

describe("resource names", () => {
  it("stay distinct for long storage names that differ only at the end", () => {
    const names = armOf(graph([node("stproductionlogsarchivea", "storageAccount"), node("stproductionlogsarchiveb", "storageAccount")]), "Microsoft.Storage/storageAccounts").map((account) => account.name);
    expect(new Set(names).size).toBe(2);
    for (const name of names) expect(name).toMatch(/^[a-z0-9]{3,24}$/);
  });

  const twin = (type: ServiceType, resourceName: string, parentId = "rg") => ({ ...node(`${type}-${resourceName}-${parentId}`, type, {}, parentId), resourceName });

  it.each([
    ["two vaults", [twin("keyVault", "kv-t"), { ...twin("keyVault", "kv-t"), id: "other" }]],
    ["a web app and a function app", [twin("appService", "app-t"), twin("functionApp", "APP-t")]],
    ["two registries once their hyphens go", [twin("containerRegistry", "acr-t"), twin("containerRegistry", "acrt")]],
    ["two subnets of one network", [node("vnet-t", "virtualNetwork"), node("snet-t", "subnet", {}, "vnet-t"), { ...node("snet-t", "subnet", { addressPrefix: "10.0.2.0/24" }, "vnet-t"), id: "other" }]],
  ])("are refused when Azure would see %s as one resource", (_, nodes) => {
    for (const generate of Object.values(deployments)) expect(reasonOf(generate(graph(nodes)))).toContain("would be the same resource in Azure");
  });

  it("may repeat in separate networks and resource groups", () => {
    const document = graph([
      { ...node("rg-b", "resourceGroup", {}, null) },
      node("vnet-a", "virtualNetwork"), node("vnet-b", "virtualNetwork", { addressSpace: "10.1.0.0/16" }),
      twin("subnet", "snet-t", "vnet-a"), { ...twin("subnet", "snet-t", "vnet-b"), properties: { ...getServiceDefinition("subnet").defaultProperties, addressPrefix: "10.1.1.0/24" } },
      twin("logAnalytics", "log-t"), twin("logAnalytics", "log-t", "rg-b"),
    ]);
    expect(reasonOf(generateTerraform(document))).toBe("");
  });
});

describe("storage diagnostics sent to two workspaces", () => {
  const document = graph(
    [node("log-a", "logAnalytics"), node("log-b", "logAnalytics"), node("stt", "storageAccount")],
    [{ source: "stt", target: "log-a", kind: "diagnostic" }, { source: "stt", target: "log-b", kind: "diagnostic" }],
  );

  it("declare the blob service once in Bicep and keep both settings", () => {
    const bicep = text(generateBicep(document), "main.bicep");
    expect(bicep.match(/' existing = \{/g)).toHaveLength(1);
    expect(bicep.match(/scope: \w+_blobServices$/gm)).toHaveLength(2);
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

  // Runs the script with a stand-in for az that records its arguments and stdin.
  function runBash(document: GraphDocument, env: Record<string, string>): { args: string; stdin: string } {
    const dir = mkdtempSync(path.join(tmpdir(), "bunya-sh-"));
    try {
      for (const file of ["args", "stdin"]) writeFileSync(path.join(dir, file), "");
      writeFileSync(path.join(dir, "deploy.sh"), text(generateAzCli(document), "deploy.sh"));
      writeFileSync(path.join(dir, "az"), `#!/usr/bin/env bash\nprintf '%s\\n' "$@" >>"${dir}/args"\nfor arg in "$@"; do if [ "$arg" = "@-" ]; then cat >>"${dir}/stdin"; fi; done\n`, { mode: 0o755 });
      execFileSync("bash", [path.join(dir, "deploy.sh")], { env: { ...process.env, ...env, PATH: `${dir}${path.delimiter}${process.env.PATH}` }, stdio: "pipe" });
      return { args: readFileSync(path.join(dir, "args"), "utf8"), stdin: readFileSync(path.join(dir, "stdin"), "utf8") };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const secret = `p"a\\s's // /* x */ $HOME \`id\` & é % @=`;

  it("hand the template its secrets on stdin, never as arguments", () => {
    const document = graph([node("agw-t", "applicationGateway"), node("vnet-t", "virtualNetwork"), node("db-t", "sqlDatabase")]);
    const { args, stdin } = runBash(document, { SQL_ADMIN_PASSWORD: secret, APP_GATEWAY_CERTIFICATE: "MIIK//+a\r\nb==\n", APP_GATEWAY_CERTIFICATE_PASSWORD: "tab\there" });
    expect(JSON.parse(stdin)).toEqual({ sqlAdminPassword: { value: secret }, appGatewayCertificate: { value: "MIIK//+a\r\nb==\n" }, appGatewayCertificatePassword: { value: "tab\there" } });
    expect(args).toContain("@-");
    for (const value of ["p\"a", "MIIK", "there"]) expect(args).not.toContain(value);
  });

  it("hand SQL its password on stdin, never as an argument", () => {
    const { args, stdin } = runBash(graph([node("db-t", "sqlDatabase")]), { SQL_ADMIN_PASSWORD: secret });
    expect(stdin).toBe(secret);
    expect(args).toMatch(/--admin-password\n@-\n/);
    expect(args).not.toContain("p\"a");
  });

  it("pass the SSH key as the secure string the template declares", () => {
    const vmss = graph([node("vnet-t", "virtualNetwork"), node("snet-t", "subnet", {}, "vnet-t"), node("vmss-t", "virtualMachineScaleSet")], [{ source: "vmss-t", target: "snet-t", kind: "network" }]);
    expect(arm(vmss).parameters.vmSshPublicKey.type).toBe("securestring");
    expect(text(generatePowerShell(vmss), "Deploy-Infrastructure.ps1")).toContain("[SecureString]$VmSshPublicKey");
  });
});
