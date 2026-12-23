import type * as HostSdk from "@microsoft/copilot-sdk/extension";

type RequiredSdk = Pick<typeof HostSdk, "createCanvas" | "defineWorkflow" | "joinSession">;
const namespaces = ["@github/copilot-sdk/extension", "@microsoft/copilot-sdk/extension"] as const;

export function requireHostSdk(value: unknown): RequiredSdk {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) {
    throw new Error("Unsupported Copilot host: extension SDK is unavailable.");
  }
  for (const name of ["createCanvas", "defineWorkflow", "joinSession"] as const) {
    if (!(name in value) || typeof Reflect.get(value, name) !== "function") {
      throw new Error(`Unsupported Copilot host: extension SDK must export ${name}. Canvas Extensions and experimental Dynamic Workflows are required.`);
    }
  }
  // The host owns the SDK ABI. Runtime checks establish exports; installed SDK declarations type their signatures.
  return value as RequiredSdk;
}

export async function loadHostSdk(
  importer: (specifier: string) => Promise<unknown> = (specifier) => import(specifier),
): Promise<RequiredSdk> {
  for (const specifier of namespaces) {
    try {
      return requireHostSdk(await importer(specifier));
    } catch (error) {
      const packageName = specifier.slice(0, specifier.lastIndexOf("/"));
      const missingPackage = error instanceof Error &&
        "code" in error && error.code === "ERR_MODULE_NOT_FOUND" &&
        error.message.startsWith(`Cannot find package '${packageName}'`);
      if (!missingPackage) throw error;
    }
  }
  throw new Error("Unsupported Copilot host: no host-provided @github/copilot-sdk/extension or @microsoft/copilot-sdk/extension. Enable Canvas Extensions and use a host supporting experimental Dynamic Workflows.");
}
