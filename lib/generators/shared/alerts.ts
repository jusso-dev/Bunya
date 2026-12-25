// Bunya models who an alert notifies and what it watches, not its metric and
// threshold. A rule with empty or invented criteria is rejected by Azure and
// takes the rest of the deployment with it, so no format writes the resource;
// each says so instead. plans/007-typed-alert-design.md describes alerts that
// could be exported.
import type { GeneratorContext } from "./context";

export const ALERT_NOT_EXPORTED = "not exported, because Bunya does not model its metric and threshold. Create it in Azure Monitor.";

export function alertsNotExported(ctx: GeneratorContext): string[] {
  return ctx.document.nodes.filter((node) => node.type === "monitorAlert").map((node) => ctx.name(node.id));
}
