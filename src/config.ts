import path from "node:path";

export interface AppConfig {
  dataDir: string;
  sessionsDir: string;
  dbPath: string;
}

export function resolveConfig(overrides?: Partial<AppConfig>): AppConfig {
  const dataDir = path.resolve(
    overrides?.dataDir ?? process.env.CLIPPER_DATA_DIR ?? path.join(process.cwd(), "data"),
  );
  return {
    dataDir,
    sessionsDir: overrides?.sessionsDir ?? path.join(dataDir, "sessions"),
    dbPath: overrides?.dbPath ?? path.join(dataDir, "clipper.db"),
  };
}

export function sanitizeAccountName(name: string): string {
  const cleaned = name.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || "default";
}

export function getSessionPath(config: AppConfig, accountName: string): string {
  return path.join(config.sessionsDir, `${sanitizeAccountName(accountName)}.json`);
}
