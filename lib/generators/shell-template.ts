import type { GraphNode, ServiceType } from "@/lib/graph/schema";
import { planFamily } from "@/lib/catalogue/app-service-plans";
import { isSite, siteIntegrationSubnet } from "@/lib/graph/topology";
import { generateArm } from "./arm";
import type { GeneratorContext } from "./shared/context";
import { roleGrants, scriptableGrant } from "./shared/roles";
import type { GeneratorResult } from "./types";

const nonEmpty = (value: unknown): boolean =>
  Array.isArray(value) ? value.length > 0 : typeof value === "object" && value !== null && Object.keys(value).length > 0;

// What a node needs that the scripts' create commands do not carry, or null.
// Dropping it silently would deploy something other than the diagram.
function unscripted(node: GraphNode): string | null {
  const props = node.properties;
  // An RG-scoped template cannot tag its own group either.
  if (node.type !== "resourceGroup" && nonEmpty(props.tags)) return "has custom tags";
  switch (node.type) {
    case "applicationGateway":
      return "needs its public IP, listeners and firewall policy created together";
    case "aksCluster":
    case "virtualMachineScaleSet":
      return "has identity, zone and security settings";
    case "subnet":
      return nonEmpty(props.delegations) || nonEmpty(props.serviceEndpoints) ? "has delegations or service endpoints" : null;
    case "storageAccount":
      return nonEmpty(props.containers) || props.hierarchicalNamespace === true ? "has blob containers or a hierarchical namespace" : null;
    case "cosmosDb":
      return nonEmpty(props.capabilities) || props.multiRegionWrites === true ? "has capabilities or multi-region writes" : null;
    case "sqlDatabase":
      return props.zoneRedundant === true || props.collation !== "SQL_Latin1_General_CP1_CI_AS" ? "has zone redundancy or a custom collation" : null;
    default:
      return null;
  }
}

// Why a shell export should hand the whole diagram to the reviewed ARM
// template instead of running create commands, or null.
// `noPrivateCreate` lists services whose create command in that shell cannot
// turn public network access off: creating them public and restricting them
// in a later, independently fallible step would leave a window open.
// `noCreate` lists services that shell's script has no command for.
function templateReason(ctx: GeneratorContext, noPrivateCreate: ReadonlySet<ServiceType>, noCreate: ReadonlySet<ServiceType>): string | null {
  if (ctx.document.nodes.some((node) => noPrivateCreate.has(node.type) && node.properties.publicNetworkAccess === false)) {
    return "Private networking is configured atomically by the included ARM template.";
  }
  const because = (reason: string) => `${reason}, so this script deploys the included ARM template in one step.`;
  for (const node of ctx.document.nodes) {
    // The CLIs create zones, links, zone groups and DNS servers in separate
    // steps the scripts do not emit; the ARM template wires them together.
    if (node.type === "privateDnsZone" && ctx.edges.some((edge) => edge.kind === "network" && (edge.source === node.id || edge.target === node.id))) {
      return because(`Private DNS Zone "${node.resourceName}" is linked to endpoints or VNets`);
    }
    if (node.type === "virtualNetwork" && (node.properties.dnsServers as string[]).length > 0) {
      return because(`Virtual Network "${node.resourceName}" uses custom DNS servers`);
    }
    // Flex, Elastic Premium and container apps take several separately
    // failing (some preview-only) CLI steps.
    if (node.type === "appServicePlan" && planFamily(node.properties.sku) !== "dedicated") {
      return because(`App Service Plan "${node.resourceName}" uses ${String(node.properties.sku)}`);
    }
    if (isSite(node) && node.properties.containerImage) return because(`"${node.resourceName}" runs a container image`);
    if (isSite(node) && siteIntegrationSubnet(ctx.document, node)) return because(`"${node.resourceName}" uses VNet integration`);
    const setting = unscripted(node);
    if (setting) return because(`"${node.resourceName}" ${setting}`);
    if (noCreate.has(node.type)) return because(`"${node.resourceName}" has no create command in this script`);
  }
  for (const edge of ctx.edges) {
    const source = ctx.nodesById.get(edge.source)!;
    const target = ctx.nodesById.get(edge.target)!;
    if (edge.kind === "identity" && target.type === "userAssignedIdentity") return because(`"${source.resourceName}" uses the identity "${target.resourceName}"`);
    if (isSite(source) && target.type === "applicationInsights") return because(`"${source.resourceName}" sends telemetry to "${target.resourceName}"`);
  }
  const grant = roleGrants(ctx).find((candidate) => !scriptableGrant(candidate));
  if (grant) return because(`"${grant.principal.resourceName}" is granted ${grant.role}`);
  return null;
}

// Prints its argument as a JSON string.
const BASH_JSON_STRING = [
  "json() {",
  "  local s=$1",
  String.raw`  s=${"$"}{s//\\/\\\\}`,
  String.raw`  s=${"$"}{s//\"/\\\"}`,
  String.raw`  s=${"$"}{s//$'\r'/\\r}`,
  String.raw`  s=${"$"}{s//$'\n'/\\n}`,
  String.raw`  s=${"$"}{s//$'\t'/\\t}`,
  `  printf '"%s"' "$s"`,
  "}",
];

export function templateDeployment(
  ctx: GeneratorContext,
  shell: "bash" | "powershell",
  noPrivateCreate: ReadonlySet<ServiceType>,
  noCreate: ReadonlySet<ServiceType> = new Set(),
): GeneratorResult | null {
  const reason = templateReason(ctx, noPrivateCreate, noCreate);
  if (!reason) return null;
  const document = ctx.source;
  if (document.nodes.filter((node) => node.type === "resourceGroup").length > 1) return { ok: false, reason: `${reason} That template targets one resource group; export a separate diagram per group to preserve deployment scope.` };
  const arm = generateArm(document);
  if (!arm.ok) return arm;
  const { hasSql, hasVmss: hasVm, hasGatewayCertificate: hasCert } = ctx;
  const group = document.nodes.find((node) => node.type === "resourceGroup")?.resourceName ?? document.metadata.resourceGroupName;
  // Each secure template parameter and the variable that supplies it.
  const secrets = [
    ...(hasSql ? [["sqlAdminPassword", "SQL_ADMIN_PASSWORD"]] : []),
    ...(hasVm ? [["vmSshPublicKey", "VM_SSH_PUBLIC_KEY"]] : []),
    ...(hasCert ? [["appGatewayCertificate", "APP_GATEWAY_CERTIFICATE"], ["appGatewayCertificatePassword", "APP_GATEWAY_CERTIFICATE_PASSWORD"]] : []),
  ];
  const deploy = `az deployment group create --resource-group '${group}' --template-file "$SCRIPT_DIR/azuredeploy.json" --parameters "@$SCRIPT_DIR/azuredeploy.parameters.json"`;
  const bash = [
    "#!/usr/bin/env bash", "set -euo pipefail",
    `# ${reason}`,
    'SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"',
    `az group create --name '${group}' --location '${document.metadata.region}' --only-show-errors >/dev/null`,
    ...(hasSql ? [': "${SQL_ADMIN_PASSWORD:?Set SQL_ADMIN_PASSWORD to a unique password}"'] : []),
    ...(hasVm ? [': "${VM_SSH_PUBLIC_KEY:?Set VM_SSH_PUBLIC_KEY to your public key}"'] : []),
    ...(hasCert
      ? [
          ': "${APP_GATEWAY_CERTIFICATE:?Set APP_GATEWAY_CERTIFICATE to the base64-encoded PFX for the Application Gateway}"',
          ': "${APP_GATEWAY_CERTIFICATE_PASSWORD:?Set APP_GATEWAY_CERTIFICATE_PASSWORD to the PFX password}"',
        ]
      : []),
    ...(secrets.length > 0
      ? [
          "# The secrets go to az as JSON on stdin, so they never show in the process list.",
          ...BASH_JSON_STRING,
          `printf '{${secrets.map(([name]) => `"${name}":{"value":%s}`).join(",")}}' ${secrets.map(([, variable]) => `"$(json "$${variable}")"`).join(" ")} |`,
          `  ${deploy} --parameters @-`,
        ]
      : [deploy]),
    "",
  ].join("\n");
  const parameters = [
    `[string]$ResourceGroupName = '${group}'`,
    ...(hasSql ? ["[Parameter(Mandatory)] [SecureString]$SqlAdminPassword"] : []),
    ...(hasVm ? ["[Parameter(Mandatory)] [SecureString]$VmSshPublicKey"] : []),
    ...(hasCert ? ["[Parameter(Mandatory)] [SecureString]$AppGatewayCertificate", "[Parameter(Mandatory)] [SecureString]$AppGatewayCertificatePassword"] : []),
  ];
  const powershell = [
    `# ${reason}`,
    "[CmdletBinding(SupportsShouldProcess)]", `param(${parameters.join(",\n    ")})`,
    "$ErrorActionPreference = 'Stop'",
    `New-AzResourceGroup -Name $ResourceGroupName -Location '${document.metadata.region}' -Force | Out-Null`,
    "New-AzResourceGroupDeployment -ResourceGroupName $ResourceGroupName -TemplateFile (Join-Path $PSScriptRoot 'azuredeploy.json') -TemplateParameterFile (Join-Path $PSScriptRoot 'azuredeploy.parameters.json')" + (hasSql ? " -sqlAdminPassword $SqlAdminPassword" : "") + (hasVm ? " -vmSshPublicKey $VmSshPublicKey" : "") + (hasCert ? " -appGatewayCertificate $AppGatewayCertificate -appGatewayCertificatePassword $AppGatewayCertificatePassword" : ""),
    "",
  ].join("\n");
  return { ok: true, files: [
    { path: shell === "bash" ? "deploy.sh" : "Deploy-Infrastructure.ps1", language: shell, content: shell === "bash" ? bash : powershell },
    ...arm.files,
  ] };
}
