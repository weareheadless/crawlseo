const LOCAL_POSTGRES_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function validDisposablePostgresUrl(value: string | undefined): boolean {
  if (!value || value.includes("?") || value.includes("#")) return false;
  try {
    const url = new URL(value);
    return (
      (url.protocol === "postgres:" || url.protocol === "postgresql:") &&
      LOCAL_POSTGRES_HOSTS.has(url.hostname.toLowerCase()) &&
      url.port.length > 0 &&
      Number(url.port) >= 1 &&
      Number(url.port) <= 65_535 &&
      url.username === "postgres" &&
      url.pathname === "/mi_cycle" &&
      url.search.length === 0 &&
      url.hash.length === 0
    );
  } catch {
    return false;
  }
}

/** Return false when opt-in is absent; reject unsafe URLs before integration tests connect. */
export function disposablePostgresTestsEnabled(
  flagValue: string | undefined,
  databaseUrl: string | undefined,
  flagName: string,
): boolean {
  if (flagValue !== "1") return false;
  if (!validDisposablePostgresUrl(databaseUrl)) {
    throw new Error(
      `${flagName}=1 requires DATABASE_URL for local PostgreSQL user postgres, database mi_cycle, an explicit port, and no query or fragment`,
    );
  }
  return true;
}

export function postgresIntegrationOptedIn(flagName: string): boolean {
  return disposablePostgresTestsEnabled(
    process.env[flagName],
    process.env.DATABASE_URL,
    flagName,
  );
}
