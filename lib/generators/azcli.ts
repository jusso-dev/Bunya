import { GraphDocument, GraphNode, ServiceType } from "@/lib/graph/schema";
import { GeneratorContext, dnsZoneName, prepareGeneration, resourceGroupOf, sqlServerName, subnetOf, subnetVnet, targetOfType } from "./shared/context";
import { GeneratorResult } from "./types";
import { templateDeployment } from "./shell-template";
import { quote } from "./shared/quote";
import { ALERT_NOT_EXPORTED } from "./shared/alerts";
import { diagnosticSettings } from "./shared/diagnostics";
import { roleGrants } from "./shared/roles";
import { ARM_TYPES, STORAGE_MIN_TLS_ARM } from "@/lib/catalogue/azure";
import { linuxFxStack } from "@/lib/catalogue/runtimes";
import { privateEndpointTarget, sitePlan, siteRuntimeVersion } from "@/lib/graph/topology";
import { storagePublicNetwork } from "@/lib/catalogue/services";

// `az functionapp create` cannot turn public network access off.
const NO_PRIVATE_CREATE: ReadonlySet<ServiceType> = new Set(["functionApp"]);

function emit(node: GraphNode, ctx: GeneratorContext): string[] {
  const rg = ctx.name(resourceGroupOf(ctx, node).id);
  const region = ctx.document.metadata.region;
  const name = ctx.name(node.id);
  const COMMON = `--only-show-errors --resource-group "${rg}"`;

  switch (node.type) {
    case "resourceGroup":
      return [
        `# Resource group ${name}`,
        `az group create --name "${name}" --location "${region}" --only-show-errors >/dev/null`,
      ];
    case "virtualNetwork":
      return [
        `# Virtual Network ${name}`,
        `az network vnet create ${COMMON} --name "${name}" --address-prefixes ${[String(node.properties.addressSpace), ...((node.properties.additionalAddressSpaces as string[]))].map((space) => `"${space}"`).join(" ")} --location "${region}" >/dev/null`,
      ];
    case "subnet": {
      const vnetName = ctx.name(subnetVnet(ctx, node).id);
      return [
        `# Subnet ${name}`,
        `az network vnet subnet create ${COMMON} --vnet-name "${vnetName}" --name "${name}" --address-prefixes "${String(node.properties.addressPrefix)}" --private-endpoint-network-policies ${String(node.properties.privateEndpointNetworkPolicies)} >/dev/null`,
      ];
    }
    case "networkSecurityGroup":
      return [
        `# Network Security Group ${name}`,
        `az network nsg create ${COMMON} --name "${name}" --location "${region}" >/dev/null`,
      ];
    case "privateEndpoint": {
      const subnet = subnetOf(ctx, node)!;
      const subnetName = ctx.name(subnet.id);
      const vnetName = ctx.name(subnetVnet(ctx, subnet).id);
      // A SQL endpoint connects to the logical server, not the database.
      const target = privateEndpointTarget(ctx.document, node);
      const targetName = !target ? "target" : target.type === "sqlDatabase" ? sqlServerName(ctx, target) : ctx.name(target.id);
      const providerType = !target ? ARM_TYPES.storageAccount : target.type === "sqlDatabase" ? "Microsoft.Sql/servers" : ARM_TYPES[target.type];
      return [
        `# Private Endpoint ${name}`,
        `target_id=$(az resource show ${COMMON} --name "${targetName}" --resource-type "${providerType}" --query id -o tsv)`,
        `az network private-endpoint create ${COMMON} --name "${name}" --vnet-name "${vnetName}" --subnet "${subnetName}" --private-connection-resource-id "$target_id" --group-id "${String(node.properties.groupId)}" --connection-name "${name}-psc" --location "${region}" >/dev/null`,
      ];
    }
    case "privateDnsZone":
      return [
        `# Private DNS Zone ${name}`,
        `az network private-dns zone create ${COMMON} --name "${dnsZoneName(node)}" >/dev/null`,
      ];
    case "appServicePlan":
      return [
        `# App Service Plan ${name}`,
        `az appservice plan create ${COMMON} --name "${name}" --location "${region}" --sku "${String(node.properties.sku)}" --number-of-workers ${Number(node.properties.capacity)}${(node.properties.os as string) === "Linux" ? " --is-linux" : ""} >/dev/null`,
      ];
    case "appService": {
      const planName = ctx.name(sitePlan(ctx.document, node)!.id);
      const { stack, version } = linuxFxStack("appService", String(node.properties.runtime), siteRuntimeVersion(node)!);
      return [
        `# App Service ${name}`,
        `az webapp create ${COMMON} --name "${name}" --plan "${planName}" --runtime "${stack}:${version}" --https-only ${(node.properties.httpsOnly !== false).toString()} --public-network-access ${node.properties.publicNetworkAccess === false ? "Disabled" : "Enabled"} --assign-identity '[system]' >/dev/null`,
        `az webapp config set ${COMMON} --name "${name}" --always-on ${(node.properties.alwaysOn !== false).toString()} --min-tls-version 1.2 >/dev/null`,
      ];
    }
    case "functionApp": {
      const planName = ctx.name(sitePlan(ctx.document, node)!.id);
      const stName = ctx.name(targetOfType(ctx, node.id, "data", "storageAccount")!.id);
      const runtime = String(node.properties.runtime);
      const worker = runtime === "dotnet" ? "dotnet-isolated" : runtime;
      const version = siteRuntimeVersion(node)!;
      return [
        `# Function App ${name}`,
        `az functionapp create ${COMMON} --name "${name}" --plan "${planName}" --storage-account "${stName}" --os-type Linux --runtime "${worker}" --runtime-version "${version}" --functions-version 4 --https-only ${(node.properties.httpsOnly !== false).toString()} --assign-identity '[system]' >/dev/null`,
      ];
    }
    case "staticWebApp":
      return [
        `# Static Web App ${name}`,
        `az staticwebapp create ${COMMON} --name "${name}" --location "${region}" --sku "${String(node.properties.sku)}" >/dev/null`,
      ];
    case "storageAccount":
      return [
        `# Storage Account ${name}`,
        `az storage account create ${COMMON} --name "${name}" --location "${region}" --sku "${String(node.properties.sku)}" --kind "${String(node.properties.kind)}" --min-tls-version ${STORAGE_MIN_TLS_ARM} --allow-blob-public-access ${(node.properties.allowPublicAccess === true).toString()} --public-network-access ${storagePublicNetwork(node.properties) ? "Enabled" : "Disabled"} >/dev/null`,
      ];
    case "sqlDatabase":
      return [
        `# SQL Database ${name}`,
        // Through stdin, so the password never shows in the process list.
        `printf '%s' "$SQL_ADMIN_PASSWORD" | az sql server create ${COMMON} --name "${sqlServerName(ctx, node)}" --location "${region}" --admin-user "${String(node.properties.adminLogin)}" --admin-password @- --minimal-tls-version 1.2 --enable-public-network false >/dev/null`,
        `az sql db create ${COMMON} --server "${sqlServerName(ctx, node)}" --name "${name}" --service-objective "${String(node.properties.sku)}" >/dev/null`,
      ];
    case "cosmosDb":
      return [
        `# Cosmos DB ${name}`,
        `az cosmosdb create ${COMMON} --name "${name}" --locations regionName="${region}" failoverPriority=0 isZoneRedundant=false --default-consistency-level "${String(node.properties.consistency)}" --enable-free-tier ${(node.properties.freeTier === true).toString()} >/dev/null`,
      ];
    case "keyVault": {
      const purgeArg = node.properties.purgeProtection !== false ? " --enable-purge-protection true" : "";
      return [
        `# Key Vault ${name}`,
        `az keyvault create ${COMMON} --name "${name}" --location "${region}" --sku "${String(node.properties.sku)}" --enable-rbac-authorization ${(node.properties.rbacAuthorization !== false).toString()}${purgeArg} --retention-days ${Number(node.properties.softDeleteRetentionDays)} --public-network-access ${node.properties.publicNetworkAccess === true ? "Enabled" : "Disabled"} >/dev/null`,
      ];
    }
    case "applicationInsights": {
      const wsName = ctx.name(targetOfType(ctx, node.id, "depends_on", "logAnalytics")!.id);
      return [
        `# Application Insights ${name}`,
        `az extension add --only-show-errors --name application-insights --upgrade --yes`,
        `az monitor app-insights component create ${COMMON} --app "${name}" --location "${region}" --kind web --workspace "${wsName}" >/dev/null`,
      ];
    }
    case "logAnalytics":
      return [
        `# Log Analytics Workspace ${name}`,
        `az monitor log-analytics workspace create ${COMMON} --workspace-name "${name}" --location "${region}" --sku "${String(node.properties.sku)}" --retention-time ${Number(node.properties.retentionDays)} >/dev/null`,
      ];
    case "actionGroup":
      return [
        `# Action Group ${name}`,
        `az monitor action-group create ${COMMON} --name "${name}" --short-name "${String(node.properties.shortName)}" --action email ops ${quote.bash(String(node.properties.email))} >/dev/null`,
      ];
    case "frontDoor":
      return [
        `# Front Door (Standard) ${name}`,
        `az afd profile create ${COMMON} --profile-name "${name}" --sku "${String(node.properties.sku)}" >/dev/null`,
      ];
    case "apiManagement":
      return [
        `# API Management ${name}`,
        `az apim create ${COMMON} --name "${name}" --location "${region}" --publisher-name "${String(node.properties.publisherName)}" --publisher-email ${quote.bash(String(node.properties.publisherEmail))} --sku-name "${String(node.properties.sku)}" >/dev/null`,
      ];
    case "containerRegistry":
      return [
        `# Container Registry ${name}`,
        `az acr create ${COMMON} --name "${name}" --location "${region}" --sku "${String(node.properties.sku)}" --admin-enabled ${(node.properties.adminUserEnabled === true).toString()} --public-network-enabled ${node.properties.publicNetworkAccess !== false} >/dev/null`,
      ];
    case "userAssignedIdentity":
      return [
        `# User-assigned Managed Identity ${name}`,
        `az identity create ${COMMON} --name "${name}" --location "${region}" >/dev/null`,
      ];
    case "monitorAlert":
      return [`# Monitor Alert ${name}: ${ALERT_NOT_EXPORTED}`, `echo "Skipping alert ${name}: ${ALERT_NOT_EXPORTED}" >&2`];
    // Written after every resource, by grantCommands.
    case "roleAssignment":
    // Always deployed through the ARM template (shell-template.ts).
    case "aksCluster":
    case "virtualMachineScaleSet":
    case "applicationGateway":
      return [];
  }
}

// Command that prints the resource ID of a deployed node.
function idCommand(ctx: GeneratorContext, node: GraphNode): string {
  const common = `--only-show-errors --resource-group "${ctx.name(resourceGroupOf(ctx, node).id)}"`;
  if (node.type === "sqlDatabase") return `az sql db show ${common} --server "${sqlServerName(ctx, node)}" --name "${ctx.name(node.id)}" --query id -o tsv`;
  return `az resource show ${common} --resource-type "${ARM_TYPES[node.type]}" --name "${ctx.name(node.id)}" --query id -o tsv`;
}

// Roles that identity edges grant to an app's own identity. The other grants
// go through the ARM template (scriptableGrant).
function grantCommands(ctx: GeneratorContext): string[] {
  return roleGrants(ctx).flatMap(({ principal, scope, role }) => {
    const group = principal.type === "functionApp" ? "functionapp" : "webapp";
    return [
      `# ${ctx.name(principal.id)}: ${role} on ${ctx.name(scope.id)}`,
      `principal_id=$(az ${group} identity show --only-show-errors --resource-group "${ctx.name(resourceGroupOf(ctx, principal).id)}" --name "${ctx.name(principal.id)}" --query principalId -o tsv)`,
      `scope_id=$(${idCommand(ctx, scope)})`,
      `az role assignment create --only-show-errors --assignee-object-id "$principal_id" --assignee-principal-type ServicePrincipal --role "${role}" --scope "$scope_id" >/dev/null`,
      ``,
    ];
  });
}

function diagnosticCommands(ctx: GeneratorContext): string[] {
  return diagnosticSettings(ctx).flatMap(({ source, workspace, logs, storageService }) => [
    `# Diagnostics from ${ctx.name(source.id)} to ${ctx.name(workspace.id)}`,
    `source_id=$(${idCommand(ctx, source)})`,
    `workspace_id=$(${idCommand(ctx, workspace)})`,
    `az monitor diagnostic-settings create --only-show-errors --name "${source.resourceName}-to-${workspace.resourceName}" --resource "$source_id${storageService ? `/${storageService}/default` : ""}" --workspace "$workspace_id"${logs ? ` --logs '[{"categoryGroup":"allLogs","enabled":true}]'` : ""} --metrics '[{"category":"AllMetrics","enabled":true}]' >/dev/null`,
    ``,
  ]);
}

export function generateAzCli(document: GraphDocument): GeneratorResult {
  const prepared = prepareGeneration(document);
  if (!prepared.ok) return prepared;
  const { ctx } = prepared;
  document = ctx.source;
  const template = templateDeployment(ctx, "bash", NO_PRIVATE_CREATE);
  if (template) return template;
  const lines: string[] = [
    `#!/usr/bin/env bash`,
    `# Generated by Bunya. Do not edit by hand.`,
    `# Document: ${document.metadata.name} (${document.metadata.environment})`,
    `set -euo pipefail`,
    ``,
  ];
  if (ctx.hasSql) {
    lines.push(
      `: "\${SQL_ADMIN_PASSWORD:?Set SQL_ADMIN_PASSWORD before running this script}"`,
      ``,
    );
  }
  lines.push(
    `echo "Checking Azure CLI login..."`,
    `az account show --only-show-errors >/dev/null || {`,
    `  echo "Run 'az login' first." >&2`,
    `  exit 1`,
    `}`,
    ``,
  );
  for (const node of ctx.order) {
    const commands = emit(node, ctx);
    if (commands.length > 0) lines.push(...commands, "");
  }
  lines.push(...grantCommands(ctx), ...diagnosticCommands(ctx));
  return {
    ok: true,
    files: [{ path: "deploy.sh", language: "bash", content: lines.join("\n") }],
  };
}
