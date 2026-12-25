import type { GraphDocument, GraphNode, ServiceType } from "./schema";
import { isServerlessPlan, parseContainerImage, planFamily } from "@/lib/catalogue/app-service-plans";
import { canonicalRuntimeVersion, runtimeLabel, suggestedRuntimeVersion, type SiteType } from "@/lib/catalogue/runtimes";
import { getServiceDefinition, storagePublicNetwork } from "@/lib/catalogue/services";
import { ARM_TYPES, PRIVATE_LINK_TARGETS, privateDnsZoneFor, registryName } from "@/lib/catalogue/azure";

// Azure placement rules Bunya can draw. A Virtual Network holds only subnets
// (VNet-injected services join a subnet through a network edge), an App
// Service Plan hosts only sites, and Resource Groups never nest.
export function acceptsChild(parentType: ServiceType, childType: ServiceType): boolean {
  if (parentType === "virtualNetwork") return childType === "subnet";
  if (parentType === "appServicePlan") return isSiteType(childType);
  if (parentType === "resourceGroup") return childType !== "resourceGroup";
  return false;
}

// Services Azure deploys into a subnet. Exporters reference a subnet that
// does not exist when the edge is missing, so generation is blocked.
const REQUIRES_SUBNET: ReadonlySet<ServiceType> = new Set(["virtualMachineScaleSet"]);

// "azure": Azure itself rejects or cannot run this design.
// "bunya": the design may run in Azure, but Bunya cannot export it faithfully.
export type TopologyProblem = { nodeIds: string[]; message: string; kind: "azure" | "bunya" };

type Cidr = { start: number; end: number };

export function parseCidr(value: unknown): Cidr | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(value.trim());
  if (!match) return null;
  const octets = match.slice(1, 5).map(Number);
  const bits = Number(match[5]);
  if (octets.some((octet) => octet > 255) || bits > 32) return null;
  const address = octets.reduce((acc, octet) => acc * 256 + octet, 0);
  const size = 2 ** (32 - bits);
  const start = Math.floor(address / size) * size;
  return { start, end: start + size - 1 };
}

function label(node: GraphNode): string {
  return `${node.name} "${node.resourceName}"`;
}

export function subnetVirtualNetwork(document: GraphDocument, subnet: GraphNode): GraphNode | undefined {
  const byId = new Map(document.nodes.map((node) => [node.id, node]));
  const parent = subnet.parentId ? byId.get(subnet.parentId) : undefined;
  if (parent?.type === "virtualNetwork") return parent;
  return document.edges
    .filter((edge) => edge.source === subnet.id && edge.kind === "depends_on")
    .map((edge) => byId.get(edge.target))
    .find((target) => target?.type === "virtualNetwork");
}

// The service a Private Endpoint connects to, whatever order its edges were drawn in.
export function privateEndpointTarget(document: GraphDocument, pe: GraphNode): GraphNode | undefined {
  const byId = new Map(document.nodes.map((node) => [node.id, node]));
  return document.edges
    .filter((edge) => edge.source === pe.id && edge.kind === "network")
    .map((edge) => byId.get(edge.target))
    .find((target): target is GraphNode => !!target && PRIVATE_LINK_TARGETS.has(target.type));
}

export function isSiteType(type: ServiceType): boolean {
  return type === "appService" || type === "functionApp";
}

export function isSite(node: GraphNode | undefined): boolean {
  return !!node && isSiteType(node.type);
}

export function sitePlan(document: GraphDocument, site: GraphNode): GraphNode | undefined {
  const byId = new Map(document.nodes.map((node) => [node.id, node]));
  const parent = site.parentId ? byId.get(site.parentId) : undefined;
  if (parent?.type === "appServicePlan") return parent;
  return document.edges
    .filter((edge) => edge.source === site.id && edge.kind === "depends_on")
    .map((edge) => byId.get(edge.target))
    .find((target) => target?.type === "appServicePlan");
}

export function siteIntegrationSubnet(document: GraphDocument, site: GraphNode): GraphNode | undefined {
  const byId = new Map(document.nodes.map((node) => [node.id, node]));
  return document.edges
    .filter((edge) => edge.source === site.id && edge.kind === "network")
    .map((edge) => byId.get(edge.target))
    .find((target) => target?.type === "subnet");
}

// Flex Consumption integrates through Container Apps environments; every
// other plan through App Service plans.
export function integrationDelegation(document: GraphDocument, site: GraphNode): string {
  const plan = sitePlan(document, site);
  return planFamily(plan?.properties.sku) === "flex" ? "Microsoft.App/environments" : "Microsoft.Web/serverFarms";
}

export function subnetDelegations(document: GraphDocument, subnet: GraphNode): string[] {
  const byId = new Map(document.nodes.map((node) => [node.id, node]));
  const declared = Array.isArray(subnet.properties.delegations)
    ? subnet.properties.delegations.filter((value): value is string => typeof value === "string")
    : [];
  const derived = document.edges
    .filter((edge) => edge.target === subnet.id && edge.kind === "network")
    .map((edge) => byId.get(edge.source))
    .filter((source): source is GraphNode => isSite(source))
    .map((site) => integrationDelegation(document, site));
  return [...new Set([...declared, ...derived])];
}

// Flex Consumption language versions (Microsoft Learn, "Supported language
// stack versions", Flex Consumption plan, November 2026).
const FLEX_RUNTIME_VERSIONS: Record<string, readonly string[]> = {
  dotnet: ["8.0", "9.0", "10.0"],
  java: ["8", "11", "17", "21", "25"],
  node: ["22", "24"],
  powershell: ["7.4", "7.6"],
  python: ["3.10", "3.11", "3.12", "3.13", "3.14"],
};

// The app's runtime version as Azure writes it, or null when it is not a
// version of the app's runtime. Exporters emit this same value.
export function siteRuntimeVersion(site: GraphNode): string | null {
  return canonicalRuntimeVersion(site.type as SiteType, String(site.properties.runtime ?? "node"), String(site.properties.runtimeVersion ?? ""));
}

// Storage sub-resources a Function App needs over Private Endpoints when its
// storage account has no public endpoint (Microsoft Learn, "Restrict your
// storage account to a virtual network"). Elastic Premium keeps its content
// share in Azure Files; every plan's host uses blob and table storage.
// Durable Functions also need queue, which Bunya cannot see, so it is not required.
export function requiredStorageEndpoints(sku: unknown): string[] {
  const family = planFamily(sku);
  if (family === "flex") return ["blob"];
  if (family === "elastic") return ["blob", "file", "table"];
  return ["blob", "table"];
}

// A Private Endpoint only works when the app resolves the storage hostname to
// it: its privatelink zone must be attached to the endpoint and linked to the
// app's VNet. A VNet with custom DNS servers resolves names itself.
function resolvesPrivately(document: GraphDocument, pe: GraphNode, groupId: string, appVnet: GraphNode): boolean {
  const servers = appVnet.properties.dnsServers;
  if (Array.isArray(servers) && servers.length > 0) return true;
  const zoneName = privateDnsZoneFor(groupId);
  if (!zoneName) return false;
  const linked = (a: string, b: string) =>
    document.edges.some((edge) => edge.kind === "network" && ((edge.source === a && edge.target === b) || (edge.source === b && edge.target === a)));
  return document.nodes.some(
    (zone) =>
      zone.type === "privateDnsZone" &&
      String(zone.properties.zoneName ?? zone.resourceName).toLowerCase() === zoneName.toLowerCase() &&
      linked(pe.id, zone.id) &&
      document.edges.some((edge) => edge.kind === "network" && edge.source === zone.id && edge.target === appVnet.id),
  );
}

// `unresolved` collects endpoints in the app's VNet whose DNS does not resolve.
function privateStorageEndpoints(document: GraphDocument, site: GraphNode, storage: GraphNode, unresolved: Set<string> = new Set()): Set<string> {
  const subnet = siteIntegrationSubnet(document, site);
  const appVnet = subnet ? subnetVirtualNetwork(document, subnet) : undefined;
  const found = new Set<string>();
  if (!appVnet) return found;
  const byId = new Map(document.nodes.map((node) => [node.id, node]));
  for (const pe of document.nodes.filter((node) => node.type === "privateEndpoint")) {
    const targets = document.edges.filter((edge) => edge.source === pe.id && edge.kind === "network").map((edge) => byId.get(edge.target));
    if (!targets.some((target) => target?.id === storage.id)) continue;
    const peSubnet = targets.find((target) => target?.type === "subnet");
    if (!peSubnet || subnetVirtualNetwork(document, peSubnet)?.id !== appVnet.id) continue;
    const groupId = String(pe.properties.groupId ?? "blob");
    if (resolvesPrivately(document, pe, groupId, appVnet)) found.add(groupId);
    else unresolved.add(groupId);
  }
  for (const groupId of found) unresolved.delete(groupId);
  return found;
}

export function siteRegistry(document: GraphDocument, site: GraphNode): GraphNode | undefined {
  const image = parseContainerImage(String(site.properties.containerImage ?? ""));
  if (!image) return undefined;
  const host = image.registryHost.toLowerCase();
  return document.nodes.find((node) => node.type === "containerRegistry" && `${registryName(node.resourceName).toLowerCase()}.azurecr.io` === host);
}

// True when the site, or a user-assigned identity it carries, has an identity
// edge to the registry, so exports can turn on managed-identity pulls.
export function hasRegistryPullIdentity(document: GraphDocument, site: GraphNode, registry: GraphNode): boolean {
  const identityTargets = (id: string) =>
    document.edges.filter((edge) => edge.source === id && edge.kind === "identity").map((edge) => edge.target);
  const direct = identityTargets(site.id);
  if (direct.includes(registry.id)) return true;
  return direct.some((id) => document.nodes.find((node) => node.id === id)?.type === "userAssignedIdentity" && identityTargets(id).includes(registry.id));
}

function hostingProblems(document: GraphDocument): TopologyProblem[] {
  const problems: TopologyProblem[] = [];
  const byId = new Map(document.nodes.map((node) => [node.id, node]));
  const sitesByPlan = new Map<string, GraphNode[]>();

  for (const site of document.nodes.filter(isSite)) {
    const plan = sitePlan(document, site);
    const registry = siteRegistry(document, site);
    if (registry && !hasRegistryPullIdentity(document, site, registry)) {
      problems.push({ nodeIds: [site.id, registry.id], message: `${label(site)} pulls its image from ${label(registry)} with registry credentials, which Bunya does not export. Draw an identity edge from the app (or a user-assigned identity it uses) to the registry so the exported code pulls with managed identity and grants AcrPull.`, kind: "bunya" });
    }
    const sku = plan ? String(plan.properties.sku) : "B1";
    const runtime = String(site.properties.runtime ?? "node");
    const version = siteRuntimeVersion(site);
    if (!site.properties.containerImage && version === null) {
      problems.push({ nodeIds: [site.id], message: `${label(site)} runs ${runtimeLabel(runtime)}, but its version "${String(site.properties.runtimeVersion ?? "")}" is not a ${runtimeLabel(runtime)} version; set the runtime version, for example ${suggestedRuntimeVersion(site.type as SiteType, runtime) ?? "a supported release"}.`, kind: "azure" });
    }
    const backingStorage = site.type === "functionApp"
      ? document.edges.filter((edge) => edge.source === site.id && edge.kind === "data").map((edge) => byId.get(edge.target)).find((target) => target?.type === "storageAccount")
      : undefined;
    if (backingStorage && !storagePublicNetwork(backingStorage.properties)) {
      const needed = requiredStorageEndpoints(sku);
      const unresolved = new Set<string>();
      const present = privateStorageEndpoints(document, site, backingStorage, unresolved);
      const missing = needed.filter((groupId) => !present.has(groupId) && !unresolved.has(groupId));
      const noDns = needed.filter((groupId) => unresolved.has(groupId));
      if (noDns.length > 0) {
        problems.push({ nodeIds: [site.id, backingStorage.id], message: `Bunya cannot see how ${label(site)} resolves ${label(backingStorage)} privately (for example DNS zones in another subscription or a hub VNet): link ${noDns.map((groupId) => privateDnsZoneFor(groupId)).join(", ")} to its ${noDns.join(", ")} Private Endpoint${noDns.length > 1 ? "s" : ""} and to the app's VNet, or set custom DNS servers on the VNet.`, kind: "bunya" });
      }
      if (missing.length > 0) {
        const how = siteIntegrationSubnet(document, site)
          ? `add ${missing.join(", ")} Private Endpoints to it in the app's VNet`
          : `integrate the app with a VNet that has ${needed.join(", ")} Private Endpoints to it`;
        problems.push({ nodeIds: [site.id, backingStorage.id], message: `Bunya cannot see how ${label(site)} reaches ${label(backingStorage)}: its public network access is off and the diagram has no private path (peered hub networks are not modelled), so ${how}, or turn public network access on.${needed.includes("table") ? " Durable Functions also need a queue Private Endpoint." : ""}`, kind: "bunya" });
      }
    }
    if (!plan) continue;
    sitesByPlan.set(plan.id, [...(sitesByPlan.get(plan.id) ?? []), site]);
    const family = planFamily(sku);
    const pair = [site.id, plan.id];
    if (plan.properties.os === "Windows") {
      problems.push({ nodeIds: pair, message: `${label(site)} runs on the Windows plan ${label(plan)}. Bunya exports Linux apps only, so it cannot generate code for this app; exclude it, or switch it to Linux if the app supports that.`, kind: "bunya" });
    }
    if (site.type === "appService" && family !== "dedicated") {
      problems.push({ nodeIds: pair, message: `${label(site)} is a web app, but ${label(plan)} (${sku}) only hosts Function Apps; use a Basic, Standard or Premium plan.`, kind: "azure" });
    }
    if (site.properties.containerImage && isServerlessPlan(sku)) {
      problems.push({ nodeIds: pair, message: `${label(site)} runs a container image, which ${label(plan)} (${sku}) does not support; use an Elastic Premium or dedicated plan, or clear the image.`, kind: "azure" });
    }
    if (family === "flex" && site.type === "functionApp" && version !== null) {
      const allowed = FLEX_RUNTIME_VERSIONS[runtime] ?? [];
      if (!allowed.includes(version)) {
        problems.push({ nodeIds: pair, message: `${label(site)} uses ${runtime} ${String(site.properties.runtimeVersion)}, which Flex Consumption no longer accepts for new deployments (a running app keeps working); use ${runtime} ${allowed.join(", ")} to export it.`, kind: "bunya" });
      }
    }
    if (family === "flex" && site.type === "functionApp" && !document.edges.some((edge) => edge.source === site.id && edge.kind === "data" && byId.get(edge.target)?.type === "storageAccount")) {
      problems.push({ nodeIds: pair, message: `${label(site)} runs on Flex Consumption, which deploys packages from a storage account that is not in this diagram; draw a data edge from the app to the Storage Account it uses.`, kind: "bunya" });
    }
    if (family === "consumption" && siteIntegrationSubnet(document, site)) {
      problems.push({ nodeIds: pair, message: `${label(site)} has VNet integration, which the Consumption plan ${label(plan)} (Y1) does not support; use Flex Consumption, Elastic Premium or a dedicated plan.`, kind: "azure" });
    }
  }

  for (const plan of document.nodes.filter((node) => node.type === "appServicePlan")) {
    const sku = String(plan.properties.sku);
    const family = planFamily(sku);
    const sites = sitesByPlan.get(plan.id) ?? [];
    if (family === "flex" && sites.length > 1) {
      problems.push({ nodeIds: [plan.id, ...sites.map((site) => site.id)], message: `${label(plan)} is a Flex Consumption plan, which hosts one Function App; give each app its own FC1 plan.`, kind: "azure" });
    }
    const capacity = Number(plan.properties.capacity);
    if ((family === "dedicated" || family === "elastic") && capacity < 1) {
      problems.push({ nodeIds: [plan.id], message: `${label(plan)} (${sku}) needs at least 1 instance; only Consumption and Flex Consumption plans run with 0.`, kind: "azure" });
    }
  }

  for (const subnet of document.nodes.filter((node) => node.type === "subnet")) {
    const delegations = subnetDelegations(document, subnet);
    if (delegations.length > 1) {
      problems.push({ nodeIds: [subnet.id], message: `${label(subnet)} would need several delegations (${delegations.join(", ")}); a subnet can be delegated to one service, so give each plan type its own subnet.`, kind: "azure" });
    }
    if (delegations.length === 0) continue;
    const others = document.edges
      .filter((edge) => edge.target === subnet.id && edge.kind === "network")
      .map((edge) => byId.get(edge.source))
      .filter((source): source is GraphNode => !!source && !isSite(source) && source.type !== "networkSecurityGroup");
    for (const other of others) {
      problems.push({ nodeIds: [other.id, subnet.id], message: `${label(other)} cannot join ${label(subnet)} because the subnet is delegated to ${delegations.join(", ")} for VNet integration; use a separate subnet.`, kind: "azure" });
    }
  }

  return problems;
}

// The apps an Application Gateway forwards to: those joined by a network edge.
// A dependency only orders the deployment; it must never publish an app.
export function gatewayBackends(document: GraphDocument, gateway: GraphNode): GraphNode[] {
  const byId = new Map(document.nodes.map((node) => [node.id, node]));
  const targets = document.edges.filter((edge) => edge.source === gateway.id && edge.kind === "network").map((edge) => byId.get(edge.target));
  return [...new Set(targets)].filter((target): target is GraphNode => isSite(target));
}

function gatewayProblems(document: GraphDocument): TopologyProblem[] {
  const problems: TopologyProblem[] = [];
  const byId = new Map(document.nodes.map((node) => [node.id, node]));
  const members = (subnetId: string) =>
    document.edges
      .filter((edge) => edge.target === subnetId && edge.kind === "network")
      .map((edge) => byId.get(edge.source))
      .filter((source): source is GraphNode => !!source && source.type !== "networkSecurityGroup");
  for (const gateway of document.nodes.filter((node) => node.type === "applicationGateway")) {
    const backends = gatewayBackends(document, gateway);
    if (backends.length > 1) {
      problems.push({ nodeIds: [gateway.id, ...backends.map((site) => site.id)], message: `${label(gateway)} forwards to ${backends.length} apps (${backends.map(label).join(", ")}), and Bunya does not model the host or path rules that choose between them; connect one app per gateway to export it, then add the other rules.`, kind: "bunya" });
    }
    const subnets = document.edges
      .filter((edge) => edge.source === gateway.id && edge.kind === "network")
      .map((edge) => byId.get(edge.target))
      .filter((target): target is GraphNode => target?.type === "subnet");
    for (const subnet of subnets) {
      // Delegated subnets are reported with the app that needs the delegation.
      const others = members(subnet.id).filter((node) => node.type !== "applicationGateway" && !isSite(node));
      if (others.length > 0) {
        problems.push({ nodeIds: [gateway.id, subnet.id, ...others.map((node) => node.id)], message: `${label(gateway)} needs a subnet of its own, but ${label(subnet)} also holds ${others.map(label).join(", ")}; Azure allows only Application Gateways in that subnet.`, kind: "azure" });
      }
    }
  }
  for (const subnet of document.nodes.filter((node) => node.type === "subnet")) {
    const sharing = [...new Set(members(subnet.id))].filter((node) => node.type === "applicationGateway");
    if (sharing.length === 0) continue;
    // Azure reserves five addresses, and each instance of every gateway in the subnet takes one.
    const range = parseCidr(subnet.properties.addressPrefix);
    const capacity = sharing.reduce((sum, gateway) => sum + Number(gateway.properties.capacity), 0);
    if (range && range.end - range.start + 1 - 5 < capacity) {
      problems.push({ nodeIds: [...sharing.map((gateway) => gateway.id), subnet.id], message: `${label(subnet)} (${String(subnet.properties.addressPrefix)}) is too small for the ${capacity} instance${capacity === 1 ? "" : "s"} of ${sharing.map(label).join(", ")}; Microsoft recommends a /24.`, kind: "azure" });
    }
  }
  return problems;
}

// Settings the catalogue still loads, so older diagrams and imports open, but
// that Azure no longer lets anyone create.
function retiredProblems(document: GraphDocument): TopologyProblem[] {
  return document.nodes.flatMap((node): TopologyProblem[] => {
    if (node.type === "logAnalytics" && node.properties.sku === "Free") {
      return [{ nodeIds: [node.id], message: `${label(node)} uses the Free pricing tier, which Azure closed to new workspaces on 1 July 2022; use PerGB2018.`, kind: "azure" }];
    }
    if (node.type === "storageAccount" && node.properties.kind === "BlobStorage") {
      return [{ nodeIds: [node.id], message: `${label(node)} is a legacy BlobStorage account, a kind Azure retired on 13 October 2026 and no longer creates; use StorageV2.`, kind: "azure" }];
    }
    return [];
  });
}

// Azure allows one resource of a type per name: within its Virtual Network for
// a subnet, everywhere for a name that is part of a public address, otherwise
// within its Resource Group.
function nameProblems(document: GraphDocument): TopologyProblem[] {
  const byId = new Map(document.nodes.map((node) => [node.id, node]));
  const fallback = document.nodes.find((node) => node.type === "resourceGroup")?.id ?? "";
  const scopeOf = (node: GraphNode): string => {
    if (node.type === "subnet") return subnetVirtualNetwork(document, node)?.id ?? "";
    // Bunya names a database's server after the database.
    if (node.type === "resourceGroup" || node.type === "sqlDatabase" || getServiceDefinition(node.type).azureNamePattern.endsWith("global")) return "";
    let parent = node.parentId ? byId.get(node.parentId) : undefined;
    while (parent && parent.type !== "resourceGroup") parent = parent.parentId ? byId.get(parent.parentId) : undefined;
    return parent?.id ?? fallback;
  };
  const byName = new Map<string, GraphNode[]>();
  for (const node of document.nodes) {
    // Exports name role assignments themselves and leave alerts out.
    if (node.type === "roleAssignment" || node.type === "monitorAlert") continue;
    const name = node.type === "privateDnsZone" ? String(node.properties.zoneName) : node.type === "containerRegistry" ? registryName(node.resourceName) : node.resourceName;
    const key = `${ARM_TYPES[node.type]}|${scopeOf(node)}|${name}`.toLowerCase();
    byName.set(key, [...(byName.get(key) ?? []), node]);
  }
  return [...byName.values()].filter((nodes) => nodes.length > 1).map((nodes) => ({
    nodeIds: nodes.map((node) => node.id),
    message: nodes[0].type === "sqlDatabase"
      ? `${nodes.map(label).join(" and ")} have the same name, and Bunya names each database's server after it; rename one in the inspector.`
      : `${nodes.map(label).join(" and ")} would be the same resource in Azure; ${nodes[0].type === "privateDnsZone" ? "keep one zone and connect it to both" : "rename one in the inspector"}.`,
    kind: nodes[0].type === "sqlDatabase" ? "bunya" : "azure",
  }));
}

// Every address range of a VNet; a subnet may sit in any of them.
export function addressSpaces(vnet: GraphNode): unknown[] {
  const { addressSpace, additionalAddressSpaces } = vnet.properties;
  return [addressSpace, ...(Array.isArray(additionalAddressSpaces) ? additionalAddressSpaces : [])];
}

export function topologyProblems(document: GraphDocument): TopologyProblem[] {
  const problems: TopologyProblem[] = [];
  const byId = new Map(document.nodes.map((node) => [node.id, node]));

  for (const node of document.nodes) {
    const parent = node.parentId ? byId.get(node.parentId) : undefined;
    if (node.type === "resourceGroup" && node.parentId) {
      problems.push({ nodeIds: [node.id], message: `${label(node)}: a Resource Group cannot sit inside another container.`, kind: "azure" });
    } else if (parent && !acceptsChild(parent.type, node.type)) {
      problems.push({
        nodeIds: [node.id, parent.id],
        message: `${label(node)} cannot be placed inside ${label(parent)}; move it to the Resource Group${node.type === "subnet" ? " or a Virtual Network" : ""}.`,
        kind: "azure",
      });
    }
  }

  const subnetsByVnet = new Map<string, GraphNode[]>();
  for (const subnet of document.nodes.filter((node) => node.type === "subnet")) {
    const vnet = subnetVirtualNetwork(document, subnet);
    if (!vnet) {
      problems.push({ nodeIds: [subnet.id], message: `${label(subnet)} must belong to a Virtual Network; place it inside one.`, kind: "azure" });
      continue;
    }
    const list = subnetsByVnet.get(vnet.id) ?? [];
    list.push(subnet);
    subnetsByVnet.set(vnet.id, list);
  }

  for (const [vnetId, subnets] of subnetsByVnet) {
    const vnet = byId.get(vnetId)!;
    const spaces = addressSpaces(vnet)
      .map(parseCidr)
      .filter((space): space is Cidr => space !== null);
    const ranges = subnets.map((subnet) => ({ subnet, range: parseCidr(subnet.properties.addressPrefix) }));
    for (const { subnet, range } of ranges) {
      if (spaces.length > 0 && range && !spaces.some((space) => range.start >= space.start && range.end <= space.end)) {
        problems.push({
          nodeIds: [subnet.id, vnet.id],
          message: `${label(subnet)} prefix ${String(subnet.properties.addressPrefix)} is outside ${label(vnet)} address space ${String(vnet.properties.addressSpace)}.`,
          kind: "azure",
        });
      }
    }
    for (let i = 0; i < ranges.length; i++) {
      for (let j = i + 1; j < ranges.length; j++) {
        const a = ranges[i];
        const b = ranges[j];
        if (a.range && b.range && a.range.start <= b.range.end && b.range.start <= a.range.end) {
          problems.push({
            nodeIds: [a.subnet.id, b.subnet.id],
            message: `${label(a.subnet)} and ${label(b.subnet)} have overlapping prefixes in ${label(vnet)}.`,
            kind: "azure",
          });
        }
      }
    }
  }

  for (const node of document.nodes.filter((candidate) => REQUIRES_SUBNET.has(candidate.type))) {
    const joined = document.edges.some(
      (edge) => edge.source === node.id && edge.kind === "network" && byId.get(edge.target)?.type === "subnet",
    );
    if (!joined) {
      problems.push({ nodeIds: [node.id], message: `${label(node)} must be connected to a subnet with a network edge.`, kind: "azure" });
    }
  }

  for (const endpoint of document.nodes.filter((node) => node.type === "privateEndpoint")) {
    if (!privateEndpointTarget(document, endpoint)) {
      problems.push({ nodeIds: [endpoint.id], message: `${label(endpoint)} is not connected to a service; draw a network edge from it to the service it makes private.`, kind: "azure" });
    }
  }

  problems.push(...nameProblems(document), ...hostingProblems(document), ...gatewayProblems(document), ...retiredProblems(document));
  return problems;
}

export function freeSubnetPrefix(addressSpace: unknown, used: unknown[], bits = 24): string | null {
  const space = parseCidr(addressSpace);
  if (!space) return null;
  const spaceBits = 32 - Math.log2(space.end - space.start + 1);
  const length = Math.max(bits, spaceBits);
  const size = 2 ** (32 - length);
  const taken = used.map(parseCidr).filter((range): range is Cidr => range !== null);
  for (let start = space.start; start + size - 1 <= space.end; ) {
    const end = start + size - 1;
    const blocking = taken.find((range) => range.start <= end && start <= range.end);
    if (blocking) {
      // Jump straight past the overlapping CIDR block instead of stepping one /24 at a time.
      const next = Math.ceil((blocking.end + 1) / size) * size;
      start = Math.max(start + size, next);
      continue;
    }
    const octets = [24, 16, 8, 0].map((shift) => Math.floor(start / 2 ** shift) % 256);
    return `${octets.join(".")}/${length}`;
  }
  return null;
}
