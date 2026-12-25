import { parseJsonInput, stripJsonComments } from "./limits";
import { toExportLiterals } from "./literal";
import { createEvaluator, isExpression, UNRESOLVED, type Evaluator } from "./arm-expressions";
import { getServiceDefinition } from "@/lib/catalogue/services";
import type {
  EdgeKind,
  GraphDocument,
  GraphEdge,
  GraphNode,
  ServiceType,
} from "@/lib/graph/schema";
import { ARM_NODE_ID_PREFIX, AZURE_REGIONS, DEFAULT_CONTAINER_SIZE, MAX_EDGES, MAX_NODES, nodeSize } from "@/lib/graph/schema";
import {
  GRANT_PRINCIPALS,
  GRANT_SCOPES,
  SQL_STANDARD_DTUS,
  edgeRoleFor,
  roleNameForId,
  runtimeOfLinuxFx,
  runtimeOfWorker,
  serviceTypeOfArm,
  tlsVersionFromArm,
} from "@/lib/catalogue/azure";
import { APP_SERVICE_PLAN_SKUS, CONTAINER_IMAGE_PATTERN, isServerlessPlan, parseContainerImage } from "@/lib/catalogue/app-service-plans";
import { freeSubnetPrefix, isSite, sitePlan, subnetVirtualNetwork } from "@/lib/graph/topology";

type ArmResource = {
  type?: unknown;
  apiVersion?: unknown;
  name?: unknown;
  location?: unknown;
  kind?: unknown;
  sku?: unknown;
  identity?: unknown;
  properties?: unknown;
  dependsOn?: unknown;
  resources?: unknown;
  tags?: unknown;
  existing?: unknown;
  condition?: unknown;
  copy?: unknown;
};

type FlatArmResource = {
  // Every expression that depends only on the template (parameter defaults,
  // variables, string functions, resourceId) evaluated; the rest kept as written.
  raw: ArmResource;
  // Evaluated the way names are (unknown parts dropped), so references in it
  // match resource names; edge inference reads this.
  expanded: ArmResource;
  type: string;
  name: string;
  fullName: string;
  parentType?: string;
  parentName?: string;
  // Declared inside its parent's properties (a VNet's subnets array).
  inline?: boolean;
};

type ImportedResource = { flat: FlatArmResource; node: GraphNode };

export type ArmImportResult =
  | { ok: true; document: GraphDocument; warning?: string }
  | { ok: false; reason: string };

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

// Settings that still hold an expression depend on the deployment (for
// example reference() or resourceGroup()). Drop them so the catalogue default
// applies, and return their paths.
function withoutDeploymentExpressions(value: unknown, path: string, dropped: string[]): unknown {
  if (Array.isArray(value)) {
    return value.filter((item) => {
      if (!isExpression(item)) return true;
      dropped.push(path);
      return false;
    }).map((item, index) => withoutDeploymentExpressions(item, `${path}[${index}]`, dropped));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => {
      if (isExpression(item)) {
        dropped.push(`${path}.${key}`);
        return [];
      }
      return [[key, withoutDeploymentExpressions(item, `${path}.${key}`, dropped)]];
    }));
  }
  return value;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

// The last segment of a resolved name ("vnet/subnet" -> "subnet"). An
// expression that cannot be evaluated falls back to the parameter or variable
// it reads, else to `fallback`.
function cleanName(raw: string, fallback: string): string {
  const trimmed = raw.trim();
  if (isExpression(trimmed)) {
    const reference = /\b(?:parameters|variables)\('([^']+)'\)/i.exec(trimmed)?.[1];
    return reference ? reference.replace(/[^A-Za-z0-9-]/g, "-") : fallback;
  }
  return trimmed.split("/").filter(Boolean).at(-1) ?? fallback;
}

// A resolved string, or undefined when the value is not a string or cannot be evaluated.
function resolvedString(value: unknown): string | undefined {
  return typeof value === "string" && !isExpression(value) ? value : undefined;
}

function safeResourceName(name: string, fallback: string): string {
  const safe = name.replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "");
  return safe || fallback;
}

// Template resources are an array, or (languageVersion 2.0) an object keyed
// by symbolic name.
function resourceList(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  return Object.values(asRecord(value));
}

// How many resources sit below `resources`, counting an inline-subnet array.
function nestedCount(written: ArmResource): number {
  const own = resourceList(written.resources);
  const inline = typeof written.type === "string" && written.type.toLowerCase() === "microsoft.network/virtualnetworks"
    ? asArray(asRecord(written.properties).subnets).length
    : 0;
  return own.reduce<number>((total, child) => total + 1 + nestedCount(asRecord(child) as ArmResource), inline);
}

function describeArmResource(written: ArmResource, index: number): string {
  const type = typeof written.type === "string" ? written.type : "resource";
  const name = typeof written.name === "string" && written.name.trim() ? ` "${written.name}"` : ` #${index + 1}`;
  return `${type}${name}`;
}

// Resource-level `condition` and `copy`. Returns the reason to leave the
// resource (and everything nested in it) out of the diagram, or null to keep it.
// A condition is kept only when it evaluates to exactly true; Bunya never
// guesses, so unresolved or nonboolean results are left out and reported.
// `absent` means the template itself says it is not deployed.
function controlFlowSkip(written: ArmResource, evaluator: Evaluator): { reason: string; absent: boolean } | null {
  if (written.condition !== undefined) {
    const condition = evaluator.evaluate(written.condition);
    if (condition === UNRESOLVED) {
      return { reason: "its condition depends on values only known at deployment, which Bunya cannot evaluate", absent: false };
    }
    if (typeof condition !== "boolean") return { reason: "its condition is not true or false", absent: false };
    if (!condition) return { reason: "its condition evaluates to false", absent: true };
  }
  if (written.copy !== undefined) {
    const count = evaluator.evaluate(asRecord(written.copy).count);
    if (count === 0) return { reason: "its copy count is 0, so nothing is deployed", absent: true };
    return { reason: "it is a copy loop and Bunya does not expand loops, so draw one resource for each instance yourself", absent: false };
  }
  return null;
}

function flattenResources(
  resources: unknown[],
  evaluator: Evaluator,
  warnings: string[],
  parent?: FlatArmResource,
): FlatArmResource[] {
  const out: FlatArmResource[] = [];
  resources.forEach((value, index) => {
    const written = asRecord(value) as ArmResource;
    if (written.existing === true) return;
    const skip = controlFlowSkip(written, evaluator);
    if (skip) {
      const nested = nestedCount(written);
      warnings.push(`${describeArmResource(written, index)} was left out: ${skip.reason}.${nested > 0 ? ` Its ${nested} nested resource${nested === 1 ? "" : "s"} were left out too.` : ""}`);
      const child = String(written.type).toLowerCase();
      if (!skip.absent && (parent ? `${parent.type}/${child}`.toLowerCase() : child) === NSG_RULE_TYPE) {
        // Keep an empty entry, so its NSG still knows a rule is missing.
        const writtenName = String(written.name);
        const named = evaluator.evaluateLenient(written.name);
        const nsgName = parent?.fullName ?? ((typeof named === "string" && !isExpression(named) && named.split("/")[0]) || cleanName(writtenName, ""));
        const name = cleanName(writtenName, `rule-${index + 1}`);
        out.push({ raw: { type: NSG_RULE_TYPE, name }, expanded: {}, type: NSG_RULE_TYPE, name, fullName: `${nsgName}/${name}`, parentName: nsgName });
      }
      return;
    }
    const rawType = resolvedString(evaluator.evaluate(written.type));
    const evaluatedName = evaluator.evaluateLenient(written.name);
    // Portal exports default unset name parameters to "": keep the resource
    // under the parameter's name rather than dropping it.
    const rawName = typeof evaluatedName === "string" && evaluatedName.trim() && !isExpression(evaluatedName)
      ? evaluatedName
      : typeof written.name === "string" && written.name.trim()
        ? cleanName(written.name, `resource-${index + 1}`)
        : undefined;
    if (!rawType || !rawName) {
      warnings.push("An ARM resource with a missing type or name and its nested resources were skipped.");
      return;
    }
    const type = parent && !rawType.includes(".") ? `${parent.type}/${rawType}` : rawType;
    const fullName = parent && !rawName.includes("/") ? `${parent.fullName}/${rawName}` : rawName;
    const flat: FlatArmResource = {
      raw: evaluator.resolveAll(written) as ArmResource,
      expanded: evaluator.resolveAllLenient(written) as ArmResource,
      type,
      name: cleanName(rawName, `resource-${index + 1}`),
      fullName,
      parentType: parent?.type,
      parentName: parent?.fullName,
    };
    out.push(flat);
    out.push(...flattenResources(resourceList(written.resources), evaluator, warnings, flat));
    // Subnets declared inline on a virtual network are resources of their own.
    if (type.toLowerCase() === "microsoft.network/virtualnetworks") {
      const subnetLoops = asArray(asRecord(written.properties).copy).filter((loop) => asRecord(loop).name === "subnets");
      if (subnetLoops.length > 0) {
        warnings.push(`${describeArmResource(written, index)}: its subnets are declared in a copy loop and Bunya does not expand loops, so they were left out; add the subnets yourself.`);
      }
      asArray(asRecord(written.properties).subnets).forEach((subnet) => {
        const entry = asRecord(subnet);
        if (entry.copy !== undefined) {
          warnings.push(`${describeArmResource(written, index)}: subnet "${typeof entry.name === "string" ? entry.name : "(unnamed)"}" is a copy loop and Bunya does not expand loops, so it was left out; add the subnets yourself.`);
          return;
        }
        if (typeof entry.name !== "string") return;
        out.push(...flattenResources([{ ...entry, type: "subnets" }], evaluator, warnings, flat).map((child) => ({ ...child, inline: true })));
      });
    }
  });
  return out;
}

function serviceTypeFor(resource: FlatArmResource): ServiceType | null {
  return serviceTypeOfArm(resource.type, asString(resource.raw.kind));
}

// `siteConfig.linuxFxVersion` is "<RUNTIME>|<VERSION>", e.g. "NODE|18-lts".
function linuxRuntime(
  siteConfig: Record<string, unknown>,
  resourceKind: "app" | "functionapp",
  resourceName: string,
  warnings: string[],
): Record<string, string> {
  const fx = resolvedString(siteConfig.linuxFxVersion);
  if (!fx) return {};
  const match = /^([A-Za-z-]+)\|(.+)$/.exec(fx.trim());
  const runtime = match ? runtimeOfLinuxFx(match[1]) : undefined;
  if (match?.[1].toUpperCase() === "DOCKER") {
    const image = match[2].trim();
    if (CONTAINER_IMAGE_PATTERN.test(image) && image.length <= 512) return { containerImage: image };
    warnings.push(`${resourceName}: container image "${image}" could not be read (digests and expressions are not modelled); set the image in the inspector.`);
    return {};
  }
  if (!match || !runtime) {
    warnings.push(`${resourceName}: runtime "${fx}" is not modelled; Bunya defaults were used.`);
    return {};
  }
  if (match[1].toUpperCase().startsWith("DOTNET") && match[1].toUpperCase() !== "DOTNET-ISOLATED" && resourceKind === "functionapp") {
    warnings.push(`${resourceName}: .NET Function Apps are exported on the isolated worker model; the in-process model ends support on 10 November 2026, so migrate the code before deploying.`);
  }
  return { runtime, runtimeVersion: match[2].trim() };
}

// Flex Consumption apps carry their stack in functionAppConfig, not siteConfig.
function flexSettings(props: Record<string, unknown>, resourceName: string, warnings: string[]): Record<string, unknown> {
  const config = asRecord(props.functionAppConfig);
  if (Object.keys(config).length === 0) return {};
  const runtime = asRecord(config.runtime);
  const scale = asRecord(config.scaleAndConcurrency);
  const name = asString(runtime.name)?.toLowerCase();
  const out: Record<string, unknown> = {};
  const modelled = name ? runtimeOfWorker(name) : undefined;
  if (modelled) {
    out.runtime = modelled;
    const version = asString(runtime.version);
    if (version) out.runtimeVersion = version;
  } else if (name) {
    warnings.push(`${resourceName}: runtime "${name}" is not modelled; Bunya defaults were used.`);
  }
  const memory = asNumber(scale.instanceMemoryMB);
  if (memory !== undefined) out.instanceMemoryMB = memory;
  const maximum = asNumber(scale.maximumInstanceCount);
  if (maximum !== undefined) out.maximumInstanceCount = maximum;
  return out;
}

// Plans are Linux when `reserved` is true or the kind says so. Portal
// exports of Windows plans set reserved to false.
function planOs(resource: FlatArmResource): "Linux" | "Windows" | undefined {
  const props = asRecord(resource.raw.properties);
  const kind = asString(resource.raw.kind)?.toLowerCase() ?? "";
  if (props.reserved === true || kind.includes("linux")) return "Linux";
  if (props.reserved === false) return "Windows";
  return undefined;
}

// ARM accepts SKU names in any case ("p1v3", "P1V3"); match the catalogue spelling.
function planSku(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const compact = name.replace(/\s+/g, "");
  return APP_SERVICE_PLAN_SKUS.find((sku) => sku.toLowerCase() === compact.toLowerCase()) ?? name;
}

function sqlDatabaseSku(sku: Record<string, unknown>): string | undefined {
  const name = asString(sku.name);
  const capacity = asNumber(sku.capacity);
  if (!name) return undefined;
  // Exports split vCore SKUs into name + capacity, e.g. GP_S_Gen5 + 2.
  if (/_Gen\d+$/i.test(name) && capacity !== undefined) return `${name}_${capacity}`;
  // DTU Standard tiers are exported as name "Standard" + DTU capacity.
  if (name === "Standard" && capacity !== undefined) {
    return Object.entries(SQL_STANDARD_DTUS).find(([, dtus]) => dtus === capacity)?.[0] ?? name;
  }
  return name;
}

// Settings read from the ARM resource. Anything left undefined takes the
// catalogue default when the properties schema parses the result.
function armProperties(type: ServiceType, resource: FlatArmResource, allResources: FlatArmResource[], warnings: string[]): Record<string, unknown> {
  const props = asRecord(resource.raw.properties);
  const sku = asRecord(resource.raw.sku);
  const identity = asRecord(resource.raw.identity);
  switch (type) {
    case "resourceGroup":
      return { tags: asRecord(resource.raw.tags) };
    case "virtualNetwork": {
      const addressSpace = asRecord(props.addressSpace);
      const prefixes = asArray(addressSpace.addressPrefixes).filter((v): v is string => typeof v === "string");
      const dnsServers = asArray(asRecord(props.dhcpOptions).dnsServers)
        .map(resolvedString)
        .filter((server): server is string => !!server && /^\d+\.\d+\.\d+\.\d+$/.test(server));
      return {
        addressSpace: prefixes[0],
        // Further ranges are kept so subnets in them still validate.
        ...(prefixes.length > 1 ? { additionalAddressSpaces: prefixes.slice(1) } : {}),
        dnsServers,
      };
    }
    case "subnet":
      return {
        addressPrefix: asString(props.addressPrefix) ?? asString(asArray(props.addressPrefixes)[0]),
        privateEndpointNetworkPolicies: asString(props.privateEndpointNetworkPolicies),
      };
    case "appServicePlan": {
      const skuName = planSku(asString(sku.name));
      const capacity = asNumber(sku.capacity);
      return {
        sku: skuName,
        os: planOs(resource),
        // Consumption and Flex plans have no fixed workers. A dedicated or
        // Elastic Premium plan reports 0 while stopped; it deploys with 1.
        capacity: isServerlessPlan(skuName) ? capacity ?? 0 : Math.max(1, capacity ?? 1),
      };
    }
    case "appService":
      return {
        ...linuxRuntime(asRecord(props.siteConfig), "app", resource.name, warnings),
        httpsOnly: props.httpsOnly !== false,
        alwaysOn: asRecord(props.siteConfig).alwaysOn !== false,
        publicNetworkAccess: asString(props.publicNetworkAccess) !== "Disabled",
        vnetIntegration: !!asString(props.virtualNetworkSubnetId),
      };
    case "functionApp":
      return {
        ...linuxRuntime(asRecord(props.siteConfig), "functionapp", resource.name, warnings),
        ...flexSettings(props, resource.name, warnings),
        httpsOnly: props.httpsOnly !== false,
        publicNetworkAccess: asString(props.publicNetworkAccess) !== "Disabled",
        vnetIntegration: !!asString(props.virtualNetworkSubnetId),
      };
    case "staticWebApp":
      return { sku: asString(sku.name) };
    case "aksCluster": {
      const pool = asRecord(asArray(props.agentPoolProfiles)[0]);
      const network = asRecord(props.networkProfile);
      const api = asRecord(props.apiServerAccessProfile);
      return {
        kubernetesVersion: asString(props.kubernetesVersion) ?? "",
        dnsPrefix: asString(props.dnsPrefix),
        nodeVmSize: asString(pool.vmSize),
        nodeCount: asNumber(pool.count),
        networkPlugin: asString(network.networkPlugin),
        networkPolicy: asString(network.networkPolicy),
        privateCluster: api.enablePrivateCluster === true,
        authorizedIpRanges: asArray(api.authorizedIPRanges).filter((v): v is string => typeof v === "string"),
        managedIdentity: asString(identity.type) !== "None",
        availabilityZones: asArray(pool.availabilityZones ?? pool.zones).filter((v): v is string => typeof v === "string"),
        azureRbac: props.enableRBAC !== false,
        oidcIssuer: asRecord(props.oidcIssuerProfile).enabled === true,
      };
    }
    case "virtualMachineScaleSet": {
      const profile = asRecord(props.virtualMachineProfile);
      const storage = asRecord(profile.storageProfile);
      const image = asRecord(storage.imageReference);
      const os = asRecord(profile.osProfile);
      return {
        sku: asString(sku.name),
        capacity: asNumber(sku.capacity),
        orchestrationMode: asString(props.orchestrationMode),
        upgradeMode: asString(asRecord(props.upgradePolicy).mode),
        adminUsername: asString(os.adminUsername),
        imagePublisher: asString(image.publisher),
        imageOffer: asString(image.offer),
        imageSku: asString(image.sku),
        automaticRepairs: asRecord(props.automaticRepairsPolicy).enabled !== false,
        availabilityZones: asArray((resource.raw as { zones?: unknown }).zones).filter((v): v is string => typeof v === "string"),
        managedIdentity: Boolean(asString(identity.type) && asString(identity.type) !== "None"),
        azureMonitorAgent: hasMonitorAgent(resource, allResources),
        trustedLaunch:
          asString(asRecord(profile.securityProfile).securityType) === "TrustedLaunch",
      };
    }
    case "storageAccount":
      return {
        sku: asString(sku.name),
        kind: asString(resource.raw.kind),
        allowPublicAccess: props.allowBlobPublicAccess === true,
        // Azure leaves the public endpoint open unless it is disabled.
        publicNetworkAccess: asString(props.publicNetworkAccess) !== "Disabled",
        minTlsVersion: ((value) => value && tlsVersionFromArm(value))(asString(props.minimumTlsVersion)),
        hierarchicalNamespace: props.isHnsEnabled === true,
      };
    case "keyVault": {
      const rawSku = asRecord(props.sku).name;
      const skuName = resolvedString(rawSku)?.trim().toLowerCase();
      if (rawSku !== undefined && skuName !== "standard" && skuName !== "premium") {
        warnings.push(`Key Vault ${resource.name} has an unrecognized or unresolved SKU; defaulted to standard.`);
      }
      return {
        sku: skuName === "standard" || skuName === "premium" ? skuName : undefined,
        purgeProtection: props.enablePurgeProtection === true,
        softDeleteRetentionDays: asNumber(props.softDeleteRetentionInDays),
        rbacAuthorization: props.enableRbacAuthorization === true,
        publicNetworkAccess: asString(props.publicNetworkAccess) !== "Disabled",
      };
    }
    case "applicationInsights":
      return { type: asString(props.Application_Type) };
    case "logAnalytics":
      return {
        sku: asString(asRecord(props.sku).name),
        retentionDays: asNumber(props.retentionInDays),
      };
    case "privateDnsZone":
      return { zoneName: resource.name };
    case "monitorAlert": {
      const firstCriterion = asArray(asRecord(props.criteria).allOf)[0];
      const criterionRecord = asRecord(firstCriterion);
      const metricName = asString(criterionRecord.metricName);
      const operator = asString(criterionRecord.operator);
      const threshold = asNumber(criterionRecord.threshold);
      const formatted = metricName
        ? [metricName, operator, threshold !== undefined ? String(threshold) : undefined].filter(Boolean).join(" ")
        : asString(firstCriterion);
      return {
        enabled: props.enabled !== false,
        condition: formatted,
      };
    }
    case "actionGroup":
      return {
        shortName: asString(props.groupShortName),
        email: asString(asRecord(asArray(props.emailReceivers)[0]).emailAddress),
      };
    case "roleAssignment":
      return {
        roleDefinitionName: roleNameForId(asString(props.roleDefinitionId) ?? ""),
        principalType: asString(props.principalType),
        // The scope is drawn as an identity edge; keep only a literal label
        // here, never a template expression such as [resourceId(...)].
        scope: ((value) => (value && !value.trim().startsWith("[") ? value : undefined))(asString((resource.raw as { scope?: unknown }).scope)),
      };
    case "containerRegistry":
      return {
        sku: asString(sku.name),
        adminUserEnabled: props.adminUserEnabled === true,
        publicNetworkAccess: asString(props.publicNetworkAccess) !== "Disabled",
      };
    case "sqlDatabase": {
      const serverName = resource.parentName ?? resource.fullName.split("/").slice(0, -1).join("/");
      const server = allResources.find(
        (candidate) => candidate.type.toLowerCase() === "microsoft.sql/servers" && candidate.fullName.toLowerCase() === serverName.toLowerCase(),
      );
      return {
        sku: sqlDatabaseSku(sku),
        collation: asString(props.collation),
        zoneRedundant: props.zoneRedundant === true,
        adminLogin: asString(asRecord(server?.raw.properties).administratorLogin),
      };
    }
    case "cosmosDb":
      return {
        consistency: asString(asRecord(props.consistencyPolicy).defaultConsistencyLevel),
        freeTier: props.enableFreeTier === true,
        multiRegionWrites: props.enableMultipleWriteLocations === true,
        capabilities: asArray(props.capabilities)
          .map((capability) => asString(asRecord(capability).name))
          .filter((name): name is string => !!name),
      };
    case "privateEndpoint": {
      const connection = asRecord(
        asArray(props.privateLinkServiceConnections)[0] ??
          asArray(props.manualPrivateLinkServiceConnections)[0],
      );
      const groupId = asString(asArray(asRecord(connection.properties).groupIds)[0]);
      return {
        ...(groupId ? { groupId } : {}),
        manualApproval: asArray(props.manualPrivateLinkServiceConnections).length > 0,
      };
    }
    case "networkSecurityGroup": {
      const { rules, omitted } = nsgRules(resource, allResources, warnings);
      if (rules.length > 0) {
        warnings.push(`Network Security Group ${resource.name}: its ${rules.length} rule${rules.length === 1 ? " is" : "s are"} shown in the inspector, but deployment exports do not emit NSG rules yet, so they stay blocked while the NSG has rules or subnets.`);
      }
      return {
        // Azure's built-in default rules always apply; Bunya's "defaultDeny"
        // means extra deny-all rules, which a portal export does not contain.
        defaultDeny: false,
        inboundRules: rules.filter((rule) => rule.direction === "Inbound"),
        outboundRules: rules.filter((rule) => rule.direction === "Outbound"),
        omittedRules: omitted,
      };
    }
    case "frontDoor":
    case "applicationGateway":
    case "apiManagement":
    case "userAssignedIdentity":
    default:
      warnings.push(`${getServiceDefinition(type).label} ${resource.name}: ARM configuration is not mapped; Bunya defaults were used.`);
      return {};
  }
}

// Names Azure accepts for the globally unique types exports otherwise suffix. A
// name that does not match is not the real one (a parameter without a default
// stands for itself), so it is not kept as if it were.
const EXACT_NAMES: Partial<Record<ServiceType, RegExp>> = {
  storageAccount: /^[a-z0-9]{3,24}$/,
  keyVault: /^(?=.{3,24}$)[A-Za-z](?:-?[A-Za-z0-9])+$/,
};

const NSG_PROTOCOLS: Record<string, string> = { tcp: "Tcp", udp: "Udp", icmp: "Icmp", "*": "*" };
const NSG_RULE_TYPE = "microsoft.network/networksecuritygroups/securityrules";

// Rules declared inside the NSG and as child resources. ARM writes a prefix or
// port as one value or a list; Bunya keeps lists comma-separated. A rule Bunya
// cannot represent is left out and listed in `omitted`, never widened to "any".
function nsgRules(nsg: FlatArmResource, allResources: FlatArmResource[], warnings: string[]) {
  const children = allResources.filter(
    (candidate) => candidate.type.toLowerCase() === NSG_RULE_TYPE && (candidate.parentName ?? candidate.fullName.split("/")[0]).toLowerCase() === nsg.fullName.toLowerCase(),
  );
  const written = asRecord(nsg.raw.properties);
  const declared = [
    ...asArray(written.securityRules).map((value) => ({ name: asString(asRecord(value).name), properties: asRecord(asRecord(value).properties) })),
    ...children.map((child) => ({ name: child.name.split("/").at(-1), properties: asRecord(child.raw.properties) })),
  ];
  const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): T | undefined =>
    allowed.find((candidate) => candidate.toLowerCase() === asString(value)?.toLowerCase());

  const omitted: string[] = [];
  // The whole list can come from a parameter or a copy loop.
  if (isExpression(nsg.raw.properties) || (written.securityRules && !Array.isArray(written.securityRules)) || asArray(written.copy).some((loop) => asRecord(loop).name === "securityRules")) {
    warnings.push(`Network Security Group ${nsg.name}: its rules are a copy loop or only known at deployment, so they were left out; checks on this NSG do not cover them.`);
    omitted.push("securityRules");
  }
  const rules = declared.flatMap(({ name, properties: p }) => {
    // The single value and the list are alternatives; undefined when neither is readable.
    const listed = (single: unknown, many: unknown): string | undefined => {
      const values = [...asArray(many), ...(single === undefined || single === "" ? [] : [single])];
      const texts = values.map((value) => asString(value)?.trim());
      return texts.length > 0 && texts.every((text): text is string => !!text && !isExpression(text)) ? texts.join(",") : undefined;
    };
    const direction = oneOf(p.direction, ["Inbound", "Outbound"] as const);
    const access = oneOf(p.access, ["Allow", "Deny"] as const);
    const priority = asNumber(p.priority);
    const protocol = NSG_PROTOCOLS[(asString(p.protocol) ?? "").toLowerCase()];
    const source = listed(p.sourceAddressPrefix, p.sourceAddressPrefixes);
    const destination = listed(p.destinationAddressPrefix, p.destinationAddressPrefixes);
    const ports = listed(p.destinationPortRange, p.destinationPortRanges);
    const sourcePorts = listed(p.sourcePortRange, p.sourcePortRanges) ?? "*";
    const label = name && !isExpression(name) ? name : (priority === undefined ? "unnamed" : `rule-${priority}`);
    if (!direction || !access || priority === undefined || !protocol || !source || !destination || !ports) {
      const usesGroups = asArray(p.sourceApplicationSecurityGroups).length + asArray(p.destinationApplicationSecurityGroups).length > 0;
      const reason = usesGroups ? "application security groups are not modelled" : !protocol && resolvedString(p.protocol) ? `protocol "${resolvedString(p.protocol)}" is not modelled` : "a setting is missing or only known at deployment";
      warnings.push(`Network Security Group ${nsg.name}: rule "${label}" was left out because ${reason}; checks on this NSG do not cover it.`);
      omitted.push(label);
      return [];
    }
    if (sourcePorts !== "*") {
      warnings.push(`Network Security Group ${nsg.name}: rule "${label}" is limited to source ports ${sourcePorts}, which Bunya does not model; it is shown for every source port.`);
    }
    return [{
      name: label,
      priority: Math.min(4096, Math.max(100, Math.round(priority))),
      direction,
      access,
      protocol,
      sourceAddressPrefix: source,
      destinationAddressPrefix: destination,
      destinationPortRange: ports,
    }];
  });
  return { rules, omitted };
}

// The agent is installed as an extension, inline in the scale set's
// extensionProfile or as a child extensions resource.
function hasMonitorAgent(resource: FlatArmResource, allResources: FlatArmResource[]): boolean {
  const text = `${JSON.stringify(resource.expanded.properties ?? {})} ${childResourceText(resource, allResources)}`;
  return text.toLowerCase().includes("azuremonitorlinuxagent");
}

// Exporters only emit plain literal strings, so replace other characters at
// import and say so, instead of letting every export fail later.
function validatedProperties(type: ServiceType, resource: FlatArmResource, properties: Record<string, unknown>, warnings: string[]): Record<string, unknown> {
  const dropped: string[] = [];
  const literal = withoutDeploymentExpressions(properties, "setting", dropped) as Record<string, unknown>;
  const emailKeys =
    type === "actionGroup"
      ? new Set(["email"])
      : type === "apiManagement"
        ? new Set(["publisherEmail"])
        : undefined;
  const { value: safe, changes: changed } = toExportLiterals(literal, "setting", emailKeys);
  const changes = changed.map((change) => `${change.path} "${change.from.slice(0, 60)}" became "${change.to.slice(0, 60)}"`);
  const definition = getServiceDefinition(type);
  if (dropped.length > 0) {
    warnings.push(`${definition.label} ${resource.name}: ${dropped.slice(0, 5).map((path) => path.replace(/^setting\./, "")).join(", ")}${dropped.length > 5 ? ` and ${dropped.length - 5} more` : ""} ${dropped.length === 1 ? "is" : "are"} only known at deployment; used Bunya defaults.`);
  }
  if (changes.length > 0) {
    warnings.push(`${definition.label} ${resource.name}: replaced characters exports cannot write (such as & ' ! #) with "-": ${changes.slice(0, 5).join("; ")}${changes.length > 5 ? `; and ${changes.length - 5} more` : ""}.`);
  }
  const result = definition.propertiesSchema.safeParse(safe);
  if (result.success) return result.data as Record<string, unknown>;

  // Every key armProperties returns is a schema key with a default, so
  // resetting the rejected ones always yields valid properties.
  const invalidKeys = new Set(result.error.issues.map((issue) => String(issue.path[0])));
  const adjusted = { ...safe };
  for (const key of invalidKeys) adjusted[key] = definition.defaultProperties[key];
  const validated = definition.propertiesSchema.parse(adjusted) as Record<string, unknown>;
  const details = [...invalidKeys].map((key) => `${key} ${JSON.stringify(safe[key])}`).join(", ");
  warnings.push(`${definition.label} ${resource.name}: unsupported ${details}; used Bunya defaults for these properties.`);
  return validated;
}

// Azure SQL endpoints connect to the logical server, which Bunya draws as part
// of its database.
function databaseOfServer(ref: unknown, resources: ImportedResource[]): GraphNode | undefined {
  if (typeof ref !== "string" || !/microsoft\.sql\/servers/i.test(ref)) return undefined;
  const lower = ref.toLowerCase();
  return resources.find(({ node, flat }) => {
    if (node.type !== "sqlDatabase") return false;
    const server = flat.fullName.split("/")[0].toLowerCase();
    return lower.includes(`'${server}'`) || new RegExp(`/servers/${server.replace(/[^a-z0-9-]/g, "\\$&")}(?![a-z0-9-])`).test(lower);
  })?.node;
}

function findReferencedNode(
  ref: unknown,
  resources: ImportedResource[],
  allowed?: ServiceType[],
  // Require the reference to name the resource. Without this, a reference to
  // a resource outside the template can match the only candidate of its type.
  exact = false,
): GraphNode | undefined {
  if (typeof ref !== "string") return undefined;
  const lower = ref.toLowerCase();
  const quotedTokens = [...lower.matchAll(/'([^']+)'/g)].map((match) => match[1]);
  const candidates = allowed
    ? resources.filter((r) => allowed.includes(r.node.type))
    : resources;

  const hasQuotedSequence = (parts: string[]) => {
    let cursor = 0;
    for (const part of parts) {
      const next = quotedTokens.findIndex((token, index) => index >= cursor && token === part);
      if (next === -1) return false;
      cursor = next + 1;
    }
    return true;
  };

  const hasPathSequence = (parts: string[]) => {
    let cursor = 0;
    for (const part of parts) {
      const next = lower.indexOf(`/${part}`, cursor);
      if (next === -1) return false;
      cursor = next + part.length + 1;
    }
    return true;
  };

  const scored = candidates
    .map(({ flat, node }) => {
      const full = flat.fullName.toLowerCase();
      const parts = full.split("/").filter(Boolean);
      const name = flat.name.toLowerCase();
      const type = flat.type.toLowerCase();
      let score = 0;
      if (lower.includes(full)) score = Math.max(score, 120 + parts.length);
      if (parts.length > 1 && hasQuotedSequence(parts)) score = Math.max(score, 110 + parts.length);
      if (parts.length > 1 && hasPathSequence(parts)) score = Math.max(score, 100 + parts.length);
      if (lower.includes(`'${name}'`) && lower.includes(type)) score = Math.max(score, 80);
      if (lower.includes(`/${name}`) && lower.includes(type.split("/")[0])) score = Math.max(score, 75);
      if (lower.includes(`accountname=${name}`)) score = Math.max(score, 70);
      if (lower.includes(`'${name}'`) || lower.includes(`/${name}`)) score = Math.max(score, 60);
      if (!exact && candidates.length === 1 && lower.includes(type)) score = Math.max(score, 10);
      return { node, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score);

  if (scored.length === 0) return undefined;
  if (scored.length > 1 && scored[0].score === scored[1].score) return undefined;
  if (exact) {
    // The name must be a whole token: quoted ('id-pull') or a complete path
    // segment (/id-pull, then end, quote or slash), never a prefix of id-pull-external.
    const winner = candidates.find((candidate) => candidate.node === scored[0].node);
    const name = winner?.flat.name.toLowerCase() ?? "";
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (!new RegExp(`(^|[/'])${escaped}($|['/,)\\]])`).test(lower)) return undefined;
  }
  return scored[0].node;
}

function addEdge(
  edges: GraphEdge[],
  source: GraphNode,
  target: GraphNode | undefined,
  kind: EdgeKind,
): void {
  if (!target || source.id === target.id) return;
  if (edges.some((e) => e.source === source.id && e.target === target.id && e.kind === kind)) return;
  edges.push({
    id: `arm-edge-${edges.length + 1}`,
    source: source.id,
    target: target.id,
    kind,
  });
}

function childResourceText(parent: FlatArmResource, allResources: FlatArmResource[]): string {
  const prefix = `${parent.fullName}/`.toLowerCase();
  return allResources
    .filter((resource) => {
      const fullName = resource.fullName.toLowerCase();
      return (
        resource.parentName === parent.fullName ||
        fullName.startsWith(prefix) ||
        fullName.includes(`/${parent.fullName.toLowerCase()}/`)
      );
    })
    .map((resource) => JSON.stringify(resource.expanded))
    .join(" ");
}

function inferFunctionStorageEdge(
  edges: GraphEdge[],
  item: ImportedResource,
  resources: ImportedResource[],
  allResources: FlatArmResource[],
): void {
  const text = `${JSON.stringify(item.flat.expanded)} ${childResourceText(item.flat, allResources)}`;
  const storageFromSettings = findReferencedNode(text, resources, ["storageAccount"]);
  addEdge(edges, item.node, storageFromSettings, "data");

  for (const dep of asArray(item.flat.expanded.dependsOn)) {
    addEdge(edges, item.node, findReferencedNode(dep, resources, ["storageAccount"]), "data");
  }
}

function inferPrivateDnsEdges(
  edges: GraphEdge[],
  item: ImportedResource,
  resources: ImportedResource[],
  allResources: FlatArmResource[],
): void {
  if (item.node.type === "privateEndpoint") {
    const text = childResourceText(item.flat, allResources);
    addEdge(edges, item.node, findReferencedNode(text, resources, ["privateDnsZone"]), "network");
  }
  if (item.node.type === "privateDnsZone") {
    const text = childResourceText(item.flat, allResources);
    addEdge(edges, item.node, findReferencedNode(text, resources, ["virtualNetwork"]), "network");
  }
}

function inferRoleAssignmentEdges(
  edges: GraphEdge[],
  item: ImportedResource,
  resources: ImportedResource[],
): void {
  if (item.node.type !== "roleAssignment") return;
  const props = asRecord(item.flat.expanded.properties);
  const scope = (item.flat.expanded as { scope?: unknown }).scope ?? props.scope;
  const scopeNode = findReferencedNode(scope, resources);
  addEdge(edges, item.node, scopeNode, "identity");
  for (const dep of asArray(item.flat.expanded.dependsOn)) {
    // dependsOn also lists the scope; that resource is the target, not the
    // principal (treating it as both would form a cycle).
    const principal = findReferencedNode(dep, resources, [
      "appService",
      "functionApp",
      "aksCluster",
      "virtualMachineScaleSet",
      "userAssignedIdentity",
    ]);
    if (principal && principal !== scopeNode) addEdge(edges, principal, item.node, "identity");
  }
}

function inferAlertEdges(
  edges: GraphEdge[],
  item: ImportedResource,
  resources: ImportedResource[],
): void {
  if (item.node.type !== "monitorAlert") return;
  const props = asRecord(item.flat.expanded.properties);
  for (const scope of asArray(props.scopes)) {
    addEdge(edges, item.node, findReferencedNode(scope, resources), "diagnostic");
  }
  for (const action of asArray(asRecord(props.actions).actionGroups)) {
    addEdge(edges, item.node, findReferencedNode(asRecord(action).actionGroupId, resources, ["actionGroup"]), "depends_on");
  }
}

function childResources(parent: FlatArmResource, allResources: FlatArmResource[], typeSuffix: string): FlatArmResource[] {
  const type = `${parent.type}/${typeSuffix}`.toLowerCase();
  const prefix = `${parent.fullName}/`.toLowerCase();
  return allResources.filter(
    (resource) => resource.type.toLowerCase() === type && resource.fullName.toLowerCase().startsWith(prefix),
  );
}

// Regional VNet integration: `virtualNetworkSubnetId` on the site, or the
// older `sites/virtualNetworkConnections` child.
function inferSiteSubnetEdge(
  edges: GraphEdge[],
  item: ImportedResource,
  resources: ImportedResource[],
  allResources: FlatArmResource[],
): void {
  const props = asRecord(item.flat.expanded.properties);
  const refs = [
    props.virtualNetworkSubnetId,
    ...childResources(item.flat, allResources, "virtualNetworkConnections").map(
      (child) => asRecord(child.expanded.properties).vnetResourceId,
    ),
  ];
  for (const ref of refs) {
    const subnet = findReferencedNode(ref, resources, ["subnet"]);
    if (!subnet) continue;
    addEdge(edges, item.node, subnet, "network");
    item.node.properties = { ...item.node.properties, vnetIntegration: true };
  }
}

// True when `from` reaches `to` along edges that order deployment.
function reaches(edges: GraphEdge[], from: string, to: string): boolean {
  const seen = new Set<string>([from]);
  const queue = [from];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current === to) return true;
    for (const edge of edges) {
      if (edge.source !== current || edge.kind === "diagnostic" || seen.has(edge.target)) continue;
      seen.add(edge.target);
      queue.push(edge.target);
    }
  }
  return false;
}

// A template's dependsOn can close a loop with the identity edges Bunya draws
// for a grant (a vault waiting for the identity it grants a role to). Drop the
// dependsOn edge that closes it; exporters order resources from the rest.
function withoutOrderingCycles(edges: GraphEdge[], warnings: string[]): GraphEdge[] {
  let kept = edges;
  for (const edge of edges) {
    if (edge.kind !== "depends_on") continue;
    const others = kept.filter((other) => other !== edge);
    if (!reaches(others, edge.target, edge.source)) continue;
    kept = others;
    warnings.push("A dependsOn that would form a loop with a role assignment was left out of the diagram; exports still order those resources.");
  }
  return kept;
}

// Replaces principal -> Role Assignment -> scope with principal -> scope when
// the role is exactly the one exporters grant for that edge, so re-importing
// an export does not grant the role twice.
function collapseEdgeGrantedRoles(
  resources: ImportedResource[],
  edges: GraphEdge[],
): { resources: ImportedResource[]; edges: GraphEdge[] } {
  const byId = new Map(resources.map((item) => [item.node.id, item.node]));
  const removed = new Set<string>();
  const extra: GraphEdge[] = [];
  for (const { node } of resources) {
    if (node.type !== "roleAssignment") continue;
    const principals = edges.filter((edge) => edge.target === node.id && edge.kind === "identity").map((edge) => byId.get(edge.source));
    const scopes = edges.filter((edge) => edge.source === node.id && edge.kind === "identity").map((edge) => byId.get(edge.target));
    if (principals.length !== 1 || scopes.length !== 1 || !principals[0] || !scopes[0]) continue;
    // Only grants exporters write from a principal -> scope identity edge; AKS
    // and VMSS principals keep the explicit node.
    if (!GRANT_PRINCIPALS.has(principals[0].type) || !GRANT_SCOPES.has(scopes[0].type)) continue;
    if (node.properties.roleDefinitionName !== edgeRoleFor(scopes[0].type)) continue;
    // A scope that already depends on its principal (a vault reading the
    // identity's tenant) would form a cycle with the direct grant edge.
    if (reaches(edges, scopes[0].id, principals[0].id)) continue;
    removed.add(node.id);
    extra.push({ id: `${node.id}-grant`, source: principals[0].id, target: scopes[0].id, kind: "identity" });
  }
  if (removed.size === 0) return { resources, edges };
  const kept = edges.filter((edge) => !removed.has(edge.source) && !removed.has(edge.target));
  for (const edge of extra) {
    if (!kept.some((e) => e.source === edge.source && e.target === edge.target && e.kind === "identity")) kept.push(edge);
  }
  return { resources: resources.filter((item) => !removed.has(item.node.id)), edges: kept };
}

// A site pulling from a registry with managed identity needs AcrPull, which
// exporters generate from an identity edge.
function inferRegistryEdge(
  edges: GraphEdge[],
  item: ImportedResource,
  resources: ImportedResource[],
  warnings: string[],
): void {
  const image = parseContainerImage(String(item.node.properties.containerImage ?? ""));
  if (!image) return;
  const host = image.registryHost.toLowerCase();
  const registry = resources.find(
    (candidate) =>
      candidate.node.type === "containerRegistry" &&
      host === `${candidate.flat.name.toLowerCase()}.azurecr.io`,
  )?.node;
  if (!registry) return;
  const siteConfig = asRecord(asRecord(item.flat.expanded.properties).siteConfig);
  if (siteConfig.acrUseManagedIdentityCreds !== true) {
    addEdge(edges, item.node, registry, "depends_on");
    warnings.push(`${item.flat.name}: pulls ${image.reference} with registry credentials; turn on managed identity pulls and draw an identity edge to ${registry.resourceName} so exports grant AcrPull.`);
    return;
  }
  const clientId = asString(siteConfig.acrUserManagedIdentityID);
  if (!clientId) {
    addEdge(edges, item.node, registry, "identity");
    return;
  }
  // acrUserManagedIdentityID is the identity's client ID (a GUID, or an
  // expression reading clientId). Match it to an identity attached to the site.
  const attached = Object.keys(asRecord(asRecord(item.flat.expanded.identity).userAssignedIdentities))
    .map((ref) => findReferencedNode(ref, resources, ["userAssignedIdentity"], true))
    .filter((node): node is GraphNode => !!node);
  const referenced = findReferencedNode(clientId, resources, ["userAssignedIdentity"], true);
  // Identities attached to the app but defined outside this template.
  const external = Object.keys(asRecord(asRecord(item.flat.expanded.identity).userAssignedIdentities)).length - attached.length;
  // A bare client ID can only be pinned to an identity when it is the only
  // one on the app; with external identities it may be any of them.
  const userIdentity = referenced ?? (attached.length === 1 && external === 0 ? attached[0] : undefined);
  if (userIdentity && !referenced) {
    warnings.push(`${item.flat.name}: pulls with user-assigned identity client ID ${clientId}; assumed it is ${userIdentity.resourceName}, the only user-assigned identity on the app.`);
  }
  if (userIdentity) {
    addEdge(edges, item.node, userIdentity, "identity");
    addEdge(edges, userIdentity, registry, "identity");
    return;
  }
  // Never fall back to the system identity: that would grant AcrPull to a
  // different principal than the one Azure uses to pull.
  addEdge(edges, item.node, registry, "depends_on");
  warnings.push(`${item.flat.name}: pulls ${image.reference} with user-assigned identity ${clientId}, which is not in this template; add the identity and draw identity edges app to identity to ${registry.resourceName} so exports grant AcrPull to it.`);
}

const APP_INSIGHTS_SETTINGS = new Set(["applicationinsights_connection_string", "appinsights_instrumentationkey"]);

// Values of the App Insights settings, from siteConfig.appSettings (name/value
// pairs) or a sites/config "appsettings" child (a key/value map).
function appInsightsSettingValues(site: FlatArmResource, allResources: FlatArmResource[]): unknown[] {
  const values: unknown[] = [];
  for (const entry of asArray(asRecord(asRecord(site.expanded.properties).siteConfig).appSettings)) {
    const pair = asRecord(entry);
    if (APP_INSIGHTS_SETTINGS.has(String(pair.name ?? "").toLowerCase())) values.push(pair.value);
  }
  for (const child of childResources(site, allResources, "config")) {
    for (const [key, value] of Object.entries(asRecord(child.expanded.properties))) {
      if (APP_INSIGHTS_SETTINGS.has(key.toLowerCase())) values.push(value);
    }
  }
  return values;
}

// Portal exports tag App Insights components with a hidden-link to their app;
// app settings may also reference the component directly.
function inferAppInsightsEdges(
  edges: GraphEdge[],
  item: ImportedResource,
  resources: ImportedResource[],
  allResources: FlatArmResource[],
): void {
  if (item.node.type !== "applicationInsights") return;
  const props = asRecord(item.flat.expanded.properties);
  addEdge(edges, item.node, findReferencedNode(props.WorkspaceResourceId, resources, ["logAnalytics"]), "depends_on");
  const sites = resources.filter((candidate) => isSite(candidate.node));
  for (const tag of Object.keys(asRecord(item.flat.expanded.tags))) {
    if (!/^hidden-link:/i.test(tag) || !/\/providers\/microsoft\.web\/sites\//i.test(tag)) continue;
    const name = tag.split("/").filter(Boolean).at(-1)?.toLowerCase();
    const site = sites.find((candidate) => candidate.flat.name.toLowerCase() === name)?.node;
    if (site) addEdge(edges, site, item.node, "diagnostic");
  }
  const components = resources.filter((candidate) => candidate.node.type === "applicationInsights");
  for (const site of sites) {
    for (const value of appInsightsSettingValues(site.flat, allResources)) {
      const target = findReferencedNode(value, components, ["applicationInsights"]);
      if (target === item.node) addEdge(edges, site.node, item.node, "diagnostic");
    }
  }
}

function inferEdges(resources: ImportedResource[], allResources: FlatArmResource[], warnings: string[]): GraphEdge[] {
  const edges: GraphEdge[] = [];
  for (const item of resources) {
    const { flat, node } = item;
    inferPrivateDnsEdges(edges, item, resources, allResources);
    inferRoleAssignmentEdges(edges, item, resources);
    inferAlertEdges(edges, item, resources);
    inferAppInsightsEdges(edges, item, resources, allResources);
    // A role assignment's dependsOn is deployment ordering for the principal
    // and scope, already drawn as identity edges; a depends_on edge back to
    // the principal would form a cycle.
    if (node.type !== "roleAssignment") {
      for (const dep of asArray(flat.expanded.dependsOn)) {
        addEdge(edges, node, findReferencedNode(dep, resources), "depends_on");
      }
    }
    if (node.type === "subnet" && (flat.fullName.includes("/") || flat.parentName)) {
      const vnet = findVirtualNetworkParent(resources, item);
      addEdge(edges, node, vnet, "depends_on");
      const nsgId = asRecord(asRecord(flat.expanded.properties).networkSecurityGroup).id;
      addEdge(edges, node, findReferencedNode(nsgId, resources, ["networkSecurityGroup"]), "network");
    }
    if (isSite(node)) {
      const props = asRecord(flat.expanded.properties);
      addEdge(edges, node, findReferencedNode(props.serverFarmId, resources, ["appServicePlan"]), "depends_on");
      if (node.type === "functionApp") {
        inferFunctionStorageEdge(edges, item, resources, allResources);
      }
      inferSiteSubnetEdge(edges, item, resources, allResources);
      inferRegistryEdge(edges, item, resources, warnings);
    }
    if (node.type === "aksCluster") {
      const props = asRecord(flat.expanded.properties);
      const pool = asRecord(asArray(props.agentPoolProfiles)[0]);
      addEdge(edges, node, findReferencedNode(pool.vnetSubnetID, resources, ["subnet"]), "network");
      const oms = asRecord(asRecord(asRecord(props.addonProfiles).omsagent).config);
      addEdge(
        edges,
        node,
        findReferencedNode(oms.logAnalyticsWorkspaceResourceID, resources, ["logAnalytics"]),
        "diagnostic",
      );
    }
    if (node.type === "virtualMachineScaleSet") {
      const profile = asRecord(asRecord(flat.expanded.properties).virtualMachineProfile);
      const network = asRecord(profile.networkProfile);
      const nic = asRecord(asArray(network.networkInterfaceConfigurations)[0]);
      const ip = asRecord(asArray(asRecord(nic.properties).ipConfigurations)[0]);
      const subnetId = asRecord(asRecord(ip.properties).subnet).id;
      addEdge(edges, node, findReferencedNode(subnetId, resources, ["subnet"]), "network");
    }
    if (node.type === "privateEndpoint") {
      const props = asRecord(flat.expanded.properties);
      addEdge(edges, node, findReferencedNode(asRecord(props.subnet).id, resources, ["subnet"]), "network");
      const connection = asRecord(
        asArray(props.privateLinkServiceConnections)[0] ??
          asArray(props.manualPrivateLinkServiceConnections)[0],
      );
      const connectionProps = asRecord(connection.properties);
      const target = connectionProps.privateLinkServiceId;
      if (isExpression(target) && /\bif\s*\(/i.test(String(target))) {
        // Either branch may be deployed; drawing one would be a guess.
        warnings.push(`Private Endpoint ${flat.name}: the service it connects to depends on values only known at deployment, so it is not connected; draw a network edge to the right one.`);
      } else {
        addEdge(edges, node, findReferencedNode(target, resources) ?? databaseOfServer(target, resources), "network");
      }
    }
  }
  return edges;
}

function findVirtualNetworkParent(resources: ImportedResource[], item: ImportedResource): GraphNode | undefined {
  const parentName = item.flat.parentName ?? item.flat.fullName.split("/").slice(0, -1).join("/");
  if (!parentName) return undefined;
  return resources.find(
    ({ flat, node }) =>
      node.type === "virtualNetwork" &&
      (flat.fullName.toLowerCase() === parentName.toLowerCase() ||
        flat.name.toLowerCase() === cleanName(parentName, parentName).toLowerCase()),
  )?.node;
}

function layoutChildren(
  children: GraphNode[],
  options: { x: number; y: number; gapX: number; columns: number; rowHeight: number },
): number {
  let maxBottom = options.y;
  children.forEach((child, index) => {
    const column = index % options.columns;
    const row = Math.floor(index / options.columns);
    child.position = {
      x: options.x + column * options.gapX,
      y: options.y + row * options.rowHeight,
    };
    maxBottom = Math.max(maxBottom, child.position.y + nodeSize(child).height);
  });
  return maxBottom;
}

function packRows(
  nodes: GraphNode[],
  startY: number,
  options: { x: number; maxWidth: number; gapX: number; gapY: number },
): number {
  let x = options.x;
  let y = startY;
  let rowHeight = 0;
  let bottom = startY;
  nodes.forEach((node) => {
    const size = nodeSize(node);
    if (x > options.x && x + size.width > options.x + options.maxWidth) {
      x = options.x;
      y += rowHeight + options.gapY;
      rowHeight = 0;
    }
    node.position = { x, y };
    x += size.width + options.gapX;
    rowHeight = Math.max(rowHeight, size.height);
    bottom = Math.max(bottom, y + size.height);
  });
  return nodes.length > 0 ? bottom + options.gapY : startY;
}

function layoutImportedNodes(
  resources: ImportedResource[],
  edges: GraphEdge[],
  resourceGroup: GraphNode,
): GraphNode[] {
  const nodeById = new Map(resources.map(({ node }) => [node.id, node]));
  const parentById = new Map<string, string>();

  for (const item of resources) {
    if (item.node.type === "resourceGroup") continue;
    if (item.node.type === "subnet") {
      const parent = findVirtualNetworkParent(resources, item);
      if (parent) {
        parentById.set(item.node.id, parent.id);
        continue;
      }
    }
    if (isSite(item.node)) {
      const plan = edges
        .filter((edge) => edge.source === item.node.id && edge.kind === "depends_on")
        .map((edge) => nodeById.get(edge.target))
        .find((target) => target?.type === "appServicePlan");
      if (plan) {
        parentById.set(item.node.id, plan.id);
        continue;
      }
    }
    parentById.set(item.node.id, resourceGroup.id);
  }

  const childrenByParent = new Map<string, GraphNode[]>();
  for (const item of resources) {
    const parentId = parentById.get(item.node.id);
    if (!parentId) continue;
    const children = childrenByParent.get(parentId) ?? [];
    children.push(item.node);
    childrenByParent.set(parentId, children);
  }

  for (const item of resources) {
    if (item.node.type !== "virtualNetwork") continue;
    const children = childrenByParent.get(item.node.id) ?? [];
    if (children.length === 0) {
      item.node.size = DEFAULT_CONTAINER_SIZE.virtualNetwork;
      continue;
    }
    const columns = Math.min(3, Math.max(1, children.length));
    const bottom = layoutChildren(children, {
      x: 36,
      y: 58,
      gapX: 250,
      columns,
      rowHeight: 86,
    });
    item.node.size = {
      width: Math.max(DEFAULT_CONTAINER_SIZE.virtualNetwork.width, 72 + columns * 250 - 30),
      height: Math.max(DEFAULT_CONTAINER_SIZE.virtualNetwork.height, bottom + 48),
    };
  }

  for (const item of resources) {
    if (item.node.type !== "appServicePlan") continue;
    const children = childrenByParent.get(item.node.id) ?? [];
    if (children.length === 0) {
      item.node.size = DEFAULT_CONTAINER_SIZE.appServicePlan;
      continue;
    }
    const columns = Math.min(2, Math.max(1, children.length));
    const bottom = layoutChildren(children, {
      x: 36,
      y: 62,
      gapX: 240,
      columns,
      rowHeight: 88,
    });
    item.node.size = {
      width: Math.max(DEFAULT_CONTAINER_SIZE.appServicePlan.width, 72 + columns * 240 - 20),
      height: Math.max(DEFAULT_CONTAINER_SIZE.appServicePlan.height, bottom + 48),
    };
  }

  resourceGroup.position = { x: -40, y: -40 };
  resourceGroup.size = DEFAULT_CONTAINER_SIZE.resourceGroup;

  const topLevel = (childrenByParent.get(resourceGroup.id) ?? []).filter((node) => node.id !== resourceGroup.id);
  const virtualNetworks = topLevel.filter((node) => node.type === "virtualNetwork");
  const plans = topLevel.filter((node) => node.type === "appServicePlan");
  const services = topLevel.filter((node) => node.type !== "virtualNetwork" && node.type !== "appServicePlan");

  let y = 56;
  y = packRows(virtualNetworks, y, { x: 40, maxWidth: 1260, gapX: 36, gapY: 36 });
  y = packRows(plans, y, { x: 40, maxWidth: 1260, gapX: 36, gapY: 36 });
  if (services.length > 0) {
    y = layoutChildren(services, {
      x: 40,
      y,
      gapX: 260,
      columns: 4,
      rowHeight: 96,
    }) + 56;
  }

  let maxRight = DEFAULT_CONTAINER_SIZE.resourceGroup.width;
  let maxBottom = DEFAULT_CONTAINER_SIZE.resourceGroup.height;
  for (const node of topLevel) {
    const size = nodeSize(node);
    maxRight = Math.max(maxRight, node.position.x + size.width + 56);
    maxBottom = Math.max(maxBottom, node.position.y + size.height + 56);
  }
  resourceGroup.size = { width: maxRight, height: Math.max(maxBottom, y) };

  const nodes = resources.map(({ node }) =>
    node.type === "resourceGroup"
      ? node
      : { ...node, parentId: parentById.get(node.id) ?? resourceGroup.id },
  );
  if (!nodes.some((node) => node.id === resourceGroup.id)) nodes.unshift(resourceGroup);
  return nodes;
}

// Subnets whose prefix is only known at deployment get a free range in their
// VNet, so the diagram does not show overlapping subnets that Azure would not deploy.
function assignUnknownSubnetPrefixes(document: GraphDocument, subnetIds: Set<string>, warnings: string[]): void {
  const assigned = new Set<string>();
  for (const subnet of document.nodes) {
    if (!subnetIds.has(subnet.id)) continue;
    const vnet = subnetVirtualNetwork(document, subnet);
    if (!vnet) continue;
    const used = document.nodes
      .filter((other) => other.type === "subnet" && other.id !== subnet.id && subnetVirtualNetwork(document, other)?.id === vnet.id)
      .filter((other) => !subnetIds.has(other.id) || assigned.has(other.id))
      .map((other) => other.properties.addressPrefix);
    const prefix = freeSubnetPrefix(vnet.properties.addressSpace, used);
    if (!prefix) continue;
    subnet.properties = { ...subnet.properties, addressPrefix: prefix };
    assigned.add(subnet.id);
    warnings.push(`Subnet ${subnet.resourceName}: its address prefix is only known at deployment; drew it as ${prefix}.`);
  }
}

export function parseArmTemplate(text: string): ArmImportResult {
  let parsed: unknown;
  try {
    // Logic Apps workflow definitions nest deeper than diagrams ever do.
    parsed = parseJsonInput(stripJsonComments(text), 64);
  } catch (err) {
    return {
      ok: false,
      reason: `ARM template is not valid JSON: ${err instanceof Error ? err.message : String(err)}.`,
    };
  }
  const root = asRecord(parsed);
  const resourcesRaw = resourceList(root.resources);
  if (resourcesRaw.length === 0) {
    return { ok: false, reason: "ARM template has no resources." };
  }
  const evaluator = createEvaluator({ parameters: asRecord(root.parameters), variables: asRecord(root.variables) });
  const warnings: string[] = [];
  // Portal exports list each subnet inline on its VNet and again as a child resource.
  const flattened = flattenResources(resourcesRaw, evaluator, warnings);
  const declared = new Set(flattened.filter((resource) => !resource.inline).map((resource) => `${resource.type}|${resource.fullName}`.toLowerCase()));
  const flat = flattened.filter((resource) => !resource.inline || !declared.has(`${resource.type}|${resource.fullName}`.toLowerCase()));
  const unknownPrefixes = new Set<string>();
  const known = flat
    .map((resource, index) => {
      const type = serviceTypeFor(resource);
      if (!type) return null;
      const def = getServiceDefinition(type);
      const armName = cleanName(resource.name, `${type}-${index + 1}`);
      const resourceName = safeResourceName(armName, `${type}-${index + 1}`);
      if (resourceName !== armName) {
        warnings.push(`${def.label}: renamed "${armName}" to "${resourceName}" because exports allow only letters, numbers, dots, underscores and hyphens; check the name before deploying.`);
      }
      const read = armProperties(type, resource, flat, warnings);
      if (type === "subnet" && !(typeof read.addressPrefix === "string" && !isExpression(read.addressPrefix))) {
        unknownPrefixes.add(`${ARM_NODE_ID_PREFIX}${index + 1}`);
      }
      const node: GraphNode = {
        id: `${ARM_NODE_ID_PREFIX}${index + 1}`,
        type,
        name: def.label,
        resourceName,
        ...(resourceName === armName && EXACT_NAMES[type]?.test(resourceName) ? { exactName: true } : {}),
        position: { x: 0, y: 0 },
        properties: validatedProperties(type, resource, read, warnings),
      };
      return { flat: resource, node };
    })
    .filter((v): v is ImportedResource => v !== null);

  if (known.length === 0) {
    return { ok: false, reason: "ARM template did not contain any Bunya-supported Azure resource types." };
  }

  let resourceGroup = known.find((r) => r.node.type === "resourceGroup")?.node;
  if (!resourceGroup) {
    resourceGroup = {
      id: `${ARM_NODE_ID_PREFIX}rg`,
      type: "resourceGroup",
      name: "Resource Group",
      resourceName: "rg-imported-template",
      position: { x: -40, y: -40 },
      size: { width: 980, height: 620 },
      properties: { ...getServiceDefinition("resourceGroup").defaultProperties },
    };
  }

  const inferred = inferEdges(known, flat, warnings);
  const collapsed = collapseEdgeGrantedRoles(known, inferred);
  const kept = collapsed.resources;
  const edges = withoutOrderingCycles(collapsed.edges, warnings);
  const nodes = layoutImportedNodes(kept, edges, resourceGroup);
  if (nodes.length > MAX_NODES || edges.length > MAX_EDGES) {
    return { ok: false, reason: `ARM template produces ${nodes.length} nodes and ${edges.length} edges; Bunya supports up to ${MAX_NODES} nodes and ${MAX_EDGES.toLocaleString("en-AU")} edges.` };
  }

  // Portal exports write regions as display names, e.g. "Australia East".
  // Locations that depend on the deployment, such as resourceGroup().location, are not known here.
  const locations = known
    .map((r) => resolvedString(r.flat.raw.location)?.toLowerCase().replace(/\s+/g, ""))
    .filter((value): value is string => !!value && value !== "global");
  const location = locations.find((value) => AZURE_REGIONS.includes(value as never));
  const otherLocations = [...new Set(locations.filter((value) => value !== location))];
  if (otherLocations.length > 0) {
    warnings.push(`Resources in ${otherLocations.join(", ")} are drawn in the diagram region ${location ?? "australiaeast"}.`);
  }
  const draft = { nodes, edges } as unknown as GraphDocument;
  assignUnknownSubnetPrefixes(draft, unknownPrefixes, warnings);
  const now = new Date().toISOString();
  for (const node of nodes) {
    if (node.type !== "functionApp") continue;
    node.properties = { ...node.properties, consumptionPlan: isServerlessPlan(sitePlan(draft, node)?.properties.sku) };
  }
  const document: GraphDocument = {
    schemaVersion: 1,
    metadata: {
      name: "imported-arm-template",
      description: "Imported from Azure Export Template ARM JSON.",
      createdAt: now,
      updatedAt: now,
      region: (location as GraphDocument["metadata"]["region"]) ?? "australiaeast",
      environment: "dev",
      resourceGroupName: resourceGroup.resourceName,
    },
    nodes,
    edges,
  };
  if (known.some((r) => r.node.exactName)) {
    warnings.push("Storage Account and Key Vault names are kept exactly, so exports update the same resources; rename them in the inspector to deploy a separate copy.");
  }
  const importedTypes = new Set(known.map((r) => r.flat.type.toLowerCase()));
  const skippedCounts = new Map<string, number>();
  for (const resource of flat) {
    if (known.some((r) => r.flat === resource)) continue;
    skippedCounts.set(resource.type, (skippedCounts.get(resource.type) ?? 0) + 1);
  }
  const skipped = [...skippedCounts.values()].reduce((sum, count) => sum + count, 0);
  const isChildSetting = (type: string) =>
    [...importedTypes].some((parent) => type.toLowerCase().startsWith(`${parent}/`));
  const describe = (entries: [string, number][]) =>
    entries.sort((a, b) => b[1] - a[1]).map(([type, count]) => `${type} x${count}`).join(", ");
  const childEntries = [...skippedCounts].filter(([type]) => isChildSetting(type));
  const otherEntries = [...skippedCounts].filter(([type]) => !isChildSetting(type));
  const skippedNotes = [
    childEntries.length > 0 ? `Skipped child settings of imported resources: ${describe(childEntries)}.` : "",
    otherEntries.length > 0 ? `Skipped resource types Bunya does not model: ${describe(otherEntries)}.` : "",
  ];
  return {
    ok: true,
    document,
    warning: [skipped > 0 ? `${skipped} unsupported ARM resources were skipped.` : "", ...skippedNotes, ...warnings].filter(Boolean).join("\n") || undefined,
  };
}
