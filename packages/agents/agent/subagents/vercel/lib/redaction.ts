/** Keep only known metadata at every depth, including each entry in a batch response. */
export function serializeEnvMetadata(result: unknown): string {
  return (
    JSON.stringify(result, [
      "envs",
      "created",
      "failed",
      "error",
      "code",
      "action",
      "envVarId",
      "envVarKey",
      "id",
      "key",
      "type",
      "target",
      "visibility",
      "gitBranch",
      "customEnvironmentIds",
      "createdAt",
      "updatedAt",
      "pagination",
      "count",
      "next",
      "prev",
      "hiddenProductionEnvCount",
    ]) ?? "null"
  );
}

/** Global Config can return a plaintext token alongside its public id. */
export function serializeTokenMetadata(result: unknown): string {
  return JSON.stringify(result, ["id", "label", "createdAt", "edgeConfigId"]) ?? "null";
}

/** Project search can embed environment variables alongside ordinary project settings. */
export function serializeProjects(result: unknown): string {
  return (
    JSON.stringify(result, (key: string, value: unknown) =>
      key === "env" || key === "passwordProtection" ? "[REDACTED]" : value,
    ) ?? "null"
  );
}
