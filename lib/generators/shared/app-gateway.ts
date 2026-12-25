// Application Gateway v2 as every deployment exporter writes it: a public
// frontend, one backend app reached over HTTPS, and a WAF policy for WAF_v2.
// Azure rejects a gateway without a subnet, frontend, listener and rule, so a
// diagram's gateway always comes with these companions:
//   - a Standard public IP
//   - a WAF policy in Prevention mode (WAF_v2 only; WAF settings live in a
//     policy, not on the gateway)
//   - with an HTTPS listener, a certificate supplied at deployment time
// Implicit expansion gives a gateway without one a dedicated subnet.
import { gatewayBackends } from "@/lib/graph/topology";
import type { GraphNode } from "@/lib/graph/schema";
import { subnetOf, type GeneratorContext } from "./context";
import { shortHash } from "./naming";
import type { Expr, Props, Value } from "./site-resource";

export const PUBLIC_IP_TYPE = "Microsoft.Network/publicIPAddresses";
export const WAF_POLICY_TYPE = "Microsoft.Network/ApplicationGatewayWebApplicationFirewallPolicies";

// Names of the gateway's own sub-resources, the same in every format.
export const GATEWAY_PARTS = {
  ipConfiguration: "gateway-ip",
  frontend: "public",
  httpPort: "http",
  httpsPort: "https",
  certificate: "listener",
  pool: "backend",
  probe: "backend",
  settings: "backend-https",
  httpListener: "http",
  httpsListener: "https",
  redirect: "http-to-https",
  rule: "backend",
  redirectRule: "http-to-https",
} as const;

export const WAF_RULE_SET = { type: "Microsoft_DefaultRuleSet", version: "2.1" } as const;

export type Gateway = {
  node: GraphNode;
  sku: string;
  capacity: number;
  subnet: GraphNode;
  // Validation allows one app per gateway; none means an empty pool to fill in.
  backend: GraphNode | null;
  https: boolean;
  waf: boolean;
  publicIpName: string;
  wafPolicyName: string;
};

// A name past Azure's 80 characters ends in a hash of the whole one, so two
// long gateway names never share a companion.
function companionName(prefix: string, name: string): string {
  const full = `${prefix}-${name}`;
  if (full.length <= 80) return full;
  // Seven digits hold the whole hash; fewer lose its last bits.
  const hash = shortHash(full, 7);
  return `${full.slice(0, 80 - hash.length - 1)}-${hash}`;
}

export function gatewayOf(ctx: GeneratorContext, node: GraphNode): Gateway {
  const name = ctx.name(node.id);
  return {
    node,
    sku: String(node.properties.sku),
    capacity: Number(node.properties.capacity),
    subnet: subnetOf(ctx, node)!,
    backend: gatewayBackends(ctx.document, node)[0] ?? null,
    https: node.properties.httpsListener !== false,
    waf: node.properties.sku === "WAF_v2",
    publicIpName: companionName("pip", name),
    wafPolicyName: companionName("waf", name),
  };
}

export function gateways(ctx: GeneratorContext): Gateway[] {
  return ctx.document.nodes.filter((node) => node.type === "applicationGateway").map((node) => gatewayOf(ctx, node));
}

export type GatewayRefs = {
  subnetId: Expr;
  publicIpId: Expr;
  wafPolicyId: Expr;
  // Resource ID of one of the gateway's own sub-resources.
  part(collection: string, name: string): Expr;
  backendHostName: Expr | null;
  certificateData: Expr;
  certificatePassword: Expr;
};

export const PUBLIC_IP_BODY = {
  sku: { name: "Standard" },
  properties: { publicIPAllocationMethod: "Static" },
} as const;

export function wafPolicyProperties(): Record<string, Value> {
  return {
    policySettings: { state: "Enabled", mode: "Prevention", requestBodyCheck: true },
    managedRules: { managedRuleSets: [{ ruleSetType: WAF_RULE_SET.type, ruleSetVersion: WAF_RULE_SET.version }] },
  };
}

// `properties` of Microsoft.Network/applicationGateways for ARM and Bicep.
export function gatewayProperties(gateway: Gateway, refs: GatewayRefs): Props {
  const p = GATEWAY_PARTS;
  const id = (collection: string, name: string): Value => ({ id: refs.part(collection, name) });
  const listener = (name: string, port: string, extra: Record<string, Value>): Value => ({
    name,
    properties: {
      frontendIPConfiguration: id("frontendIPConfigurations", p.frontend),
      frontendPort: id("frontendPorts", port),
      ...extra,
    },
  });
  // The app answers only to its own host name, so the gateway sends that name
  // to it and probes with it.
  const hasBackend = refs.backendHostName !== null;
  return {
    sku: { name: gateway.sku, tier: gateway.sku, capacity: gateway.capacity },
    gatewayIPConfigurations: [{ name: p.ipConfiguration, properties: { subnet: { id: refs.subnetId } } }],
    frontendIPConfigurations: [{ name: p.frontend, properties: { publicIPAddress: { id: refs.publicIpId } } }],
    frontendPorts: [
      { name: p.httpPort, properties: { port: 80 } },
      ...(gateway.https ? [{ name: p.httpsPort, properties: { port: 443 } }] : []),
    ],
    sslCertificates: gateway.https
      ? [{ name: p.certificate, properties: { data: refs.certificateData, password: refs.certificatePassword } }]
      : undefined,
    backendAddressPools: [{ name: p.pool, properties: { backendAddresses: refs.backendHostName ? [{ fqdn: refs.backendHostName }] : [] } }],
    probes: hasBackend
      ? [{ name: p.probe, properties: { protocol: "Https", path: "/", interval: 30, timeout: 30, unhealthyThreshold: 3, pickHostNameFromBackendHttpSettings: true } }]
      : undefined,
    backendHttpSettingsCollection: [
      {
        name: p.settings,
        properties: {
          port: 443,
          protocol: "Https",
          cookieBasedAffinity: "Disabled",
          requestTimeout: 30,
          pickHostNameFromBackendAddress: hasBackend,
          probe: hasBackend ? id("probes", p.probe) : undefined,
        },
      },
    ],
    httpListeners: [
      listener(p.httpListener, p.httpPort, { protocol: "Http" }),
      ...(gateway.https ? [listener(p.httpsListener, p.httpsPort, { protocol: "Https", sslCertificate: id("sslCertificates", p.certificate) })] : []),
    ],
    redirectConfigurations: gateway.https
      ? [{ name: p.redirect, properties: { redirectType: "Permanent", targetListener: id("httpListeners", p.httpsListener), includePath: true, includeQueryString: true } }]
      : undefined,
    requestRoutingRules: [
      {
        name: p.rule,
        properties: {
          ruleType: "Basic",
          priority: 100,
          httpListener: id("httpListeners", gateway.https ? p.httpsListener : p.httpListener),
          backendAddressPool: id("backendAddressPools", p.pool),
          backendHttpSettings: id("backendHttpSettingsCollection", p.settings),
        },
      },
      ...(gateway.https
        ? [{ name: p.redirectRule, properties: { ruleType: "Basic", priority: 200, httpListener: id("httpListeners", p.httpListener), redirectConfiguration: id("redirectConfigurations", p.redirect) } }]
        : []),
    ],
    firewallPolicy: gateway.waf ? { id: refs.wafPolicyId } : undefined,
  };
}
