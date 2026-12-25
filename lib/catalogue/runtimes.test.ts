import { describe, expect, it } from "vitest";
import { canonicalRuntimeVersion, linuxFxStack, suggestedRuntimeVersion } from "./runtimes";

describe("runtime versions", () => {
  it.each([
    ["appService", "node", "22", "22-lts"],
    ["appService", "node", "22-lts", "22-lts"],
    ["functionApp", "node", "22-lts", "22"],
    ["functionApp", "node", "~20", "20"],
    ["appService", "python", "3.13", "3.13"],
    ["functionApp", "python", "3.11.4", "3.11"],
    ["appService", "dotnet", "8", "8.0"],
    ["functionApp", "dotnet", "v10.0", "10.0"],
    ["appService", "java", "17-java17", "17"],
    ["appService", "java", "8-jre8", "8"],
    ["functionApp", "powershell", "7.4", "7.4"],
  ] as const)("writes %s %s %s as %s", (site, runtime, version, expected) => {
    expect(canonicalRuntimeVersion(site, runtime, version)).toBe(expected);
  });

  // Left behind when an app's runtime is switched.
  it.each([
    ["python", "22-lts"],
    ["dotnet", "22"],
    ["java", "22"],
    ["powershell", "22"],
    ["node", "3.13"],
    ["java", "nonsense"],
    ["node", ""],
  ])("rejects %s %s", (runtime, version) => {
    expect(canonicalRuntimeVersion("functionApp", runtime, version)).toBeNull();
  });

  it("suggests a version that belongs to every runtime", () => {
    for (const runtime of ["node", "python", "dotnet", "java", "powershell"]) {
      for (const site of ["appService", "functionApp"] as const) {
        const version = suggestedRuntimeVersion(site, runtime)!;
        expect(canonicalRuntimeVersion(site, runtime, version)).toBe(version);
      }
    }
  });

  it("names Linux stacks the way App Service lists them", () => {
    expect(linuxFxStack("appService", "java", "17")).toEqual({ stack: "JAVA", version: "17-java17" });
    expect(linuxFxStack("appService", "java", "8")).toEqual({ stack: "JAVA", version: "8-jre8" });
    expect(linuxFxStack("functionApp", "java", "17")).toEqual({ stack: "JAVA", version: "17" });
    expect(linuxFxStack("appService", "dotnet", "8.0")).toEqual({ stack: "DOTNETCORE", version: "8.0" });
    expect(linuxFxStack("functionApp", "dotnet", "8.0")).toEqual({ stack: "DOTNET-ISOLATED", version: "8.0" });
  });
});
