// Deterministic .env loader. No dependency on process.loadEnvFile (whose
// availability/behaviour varies across Node 20.x); a tiny self-contained parser
// instead, so it behaves identically on every Node version. Real environment
// variables always take precedence over .env (standard dotenv semantics).
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

function applyEnvFile(file: string): void {
  const text = readFileSync(file, "utf8");
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (key.length > 0 && process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

try {
  const file = resolve(process.cwd(), ".env");
  if (existsSync(file)) applyEnvFile(file);
} catch {
  /* ignore: fall back to the ambient process.env */
}
