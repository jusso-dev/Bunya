// Language runtime versions in the form each Azure host expects. Diagrams hold
// what the user typed or imported ("22", "22-lts", "17-java17"); exporters write
// the canonical version, so validation and output always agree.
import type { ServiceType } from "@/lib/graph/schema";
import type { RuntimeName } from "./azure";

export type SiteType = Extract<ServiceType, "appService" | "functionApp">;

// Offered when the runtime of an app changes, and suggested when its version
// does not belong to the runtime. Keep on versions Azure still supports
// (RUNTIME_END_OF_SUPPORT in lib/rules/graph-rules/compute.ts).
const SUGGESTED_VERSION: Record<RuntimeName, string> = {
  node: "24",
  python: "3.13",
  dotnet: "10.0",
  java: "21",
  powershell: "7.6",
};

const RUNTIME_LABEL: Record<RuntimeName, string> = { node: "Node.js", python: "Python", dotnet: ".NET", java: "Java", powershell: "PowerShell" };

export function runtimeLabel(runtime: string): string {
  return RUNTIME_LABEL[runtime as RuntimeName] ?? runtime;
}

export function suggestedRuntimeVersion(site: SiteType, runtime: string): string | undefined {
  const version = SUGGESTED_VERSION[runtime as RuntimeName];
  return version && canonicalRuntimeVersion(site, runtime, version)!;
}

// The version as Azure writes it, or null when `version` is not a version of
// `runtime` (for example Python "22-lts", left over from switching off Node).
// Web apps name Node releases "22-lts"; Function Apps use the bare major.
export function canonicalRuntimeVersion(site: SiteType, runtime: string, version: string): string | null {
  const text = version.trim().toLowerCase();
  switch (runtime) {
    case "node": {
      const major = /^~?(\d{2})(?:\.[\dx]+)*(?:-lts)?$/.exec(text)?.[1];
      if (!major) return null;
      return site === "appService" ? `${major}-lts` : major;
    }
    case "python":
      return /^(3\.\d{1,2})(?:\.\d+)?$/.exec(text)?.[1] ?? null;
    case "dotnet": {
      const match = /^v?(\d{1,2})(?:\.(\d))?(?:\.\d+)?$/.exec(text);
      if (!match) return null;
      if (match[1] === "3") return match[2] === "1" ? "3.1" : null;
      // .NET ships yearly (10 in 2025), so 18 and up is a Node version.
      const major = Number(match[1]);
      return major >= 5 && major < 18 ? `${major}.0` : null;
    }
    case "java": {
      // "17", "17.0.2", "17-java17" and "8-jre8" all name a major version.
      const major = Number(/^(?:1\.)?(\d{1,2})(?:[.u-].*)?$/.exec(text)?.[1]);
      // LTS releases: 8, 11, 17, then one every four majors.
      return major === 8 || major === 11 || (major >= 17 && (major - 17) % 4 === 0) ? String(major) : null;
    }
    case "powershell":
      return /^~?(7\.\d)(?:\.\d+)?$/.exec(text)?.[1] ?? null;
    default:
      return null;
  }
}

// `siteConfig.linuxFxVersion` for a code deployment, e.g. "NODE|22-lts".
// Java SE web apps repeat the Java version: "JAVA|17-java17", "JAVA|8-jre8".
export function linuxFxStack(site: SiteType, runtime: string, version: string): { stack: string; version: string } {
  if (runtime === "dotnet") return { stack: site === "functionApp" ? "DOTNET-ISOLATED" : "DOTNETCORE", version };
  if (runtime === "java" && site === "appService") return { stack: "JAVA", version: version === "8" ? "8-jre8" : `${version}-java${version}` };
  return { stack: runtime.toUpperCase(), version };
}
