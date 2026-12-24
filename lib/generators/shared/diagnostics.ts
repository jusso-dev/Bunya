// Diagnostic settings drawn as `diagnostic` edges to a workspace, shared by
// every exporter so they send the same data.
import { DIAGNOSTIC_SOURCES } from "@/lib/catalogue/azure";
import type { GraphNode, ServiceType } from "@/lib/graph/schema";
import type { GeneratorContext } from "./context";

// Azure publishes no resource logs for these, only metrics, and rejects a
// setting that asks for logs (Azure Monitor, "Supported resource log categories").
const METRICS_ONLY: ReadonlySet<ServiceType> = new Set(["virtualMachineScaleSet"]);

export type DiagnosticSetting = {
  source: GraphNode;
  workspace: GraphNode;
  logs: boolean;
  // Storage writes its logs per service, not on the account: the sub-resource
  // `<account>/<storageService>/default` the setting is attached to.
  storageService: "blobServices" | "fileServices" | null;
};

// One per source and workspace, however many edges join them.
export function diagnosticSettings(ctx: GeneratorContext): DiagnosticSetting[] {
  const settings: DiagnosticSetting[] = [];
  for (const edge of ctx.edges) {
    const source = ctx.nodesById.get(edge.source)!;
    const workspace = ctx.nodesById.get(edge.target)!;
    if (edge.kind !== "diagnostic" || workspace.type !== "logAnalytics" || !DIAGNOSTIC_SOURCES.has(source.type)) continue;
    if (settings.some((setting) => setting.source.id === source.id && setting.workspace.id === workspace.id)) continue;
    settings.push({
      source,
      workspace,
      logs: !METRICS_ONLY.has(source.type),
      storageService: source.type !== "storageAccount" ? null : source.properties.kind === "FileStorage" ? "fileServices" : "blobServices",
    });
  }
  return settings;
}
