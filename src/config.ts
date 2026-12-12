import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { log } from "./util.js";

const pkg = JSON.parse(
  readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"),
) as { version: string };

export const VERSION = pkg.version;

/** ESI behaviour this server was written against. Bump after reviewing /meta/changelog. */
export const COMPATIBILITY_DATE = "2026-08-18";

export const ESI_BASE = "https://esi.evetech.net";
export const SSO_METADATA_URL = "https://login.eveonline.com/.well-known/oauth-authorization-server";
export const SDE_LATEST_URL = "https://developers.eveonline.com/static-data/tranquility/latest.jsonl";
export const SDE_ZIP_URL = (build: number) =>
  `https://developers.eveonline.com/static-data/tranquility/eve-online-static-data-${build}-jsonl.zip`;

export interface Config {
  home: string;
  clientId?: string;
  clientSecret?: string;
  callbackUrl: string;
  userAgent: string;
  defaultScopes?: string[];
  openBrowser: boolean;
}

function env(name: string): string | undefined {
  const v = process.env[name];
  return v && v.trim() ? v.trim() : undefined;
}

export const DEFAULT_CALLBACK_URL = "http://localhost:8642/callback";
const SSO_FILE_KEYS = { clientId: "EVE_CLIENT_ID", clientSecret: "EVE_CLIENT_SECRET", callbackUrl: "EVE_CALLBACK_URL" } as const;
type SsoKey = keyof typeof SSO_FILE_KEYS;
/** Per config: the sso.json text last applied, and which values came from it. */
const ssoFileState = new WeakMap<Config, { text?: string; applied: Set<SsoKey> }>();

/**
 * Applies `<home>/sso.json` ({clientId, clientSecret, callbackUrl}) for any value its EVE_* variable doesn't set.
 * Called on each login check, so the file can be added, edited or deleted without restarting: it is re-applied when
 * its text changes, and a value that came from the file goes back to its environment/default value once the file
 * no longer has it. A file that isn't a JSON object of strings is ignored as a whole (and logged), never half-applied.
 */
export function reloadSsoConfig(cfg: Config): void {
  const ssoPath = join(cfg.home, "sso.json");
  const state = ssoFileState.get(cfg) ?? { applied: new Set<SsoKey>() };
  ssoFileState.set(cfg, state);
  let text: string | undefined;
  if (existsSync(ssoPath)) {
    try {
      text = readFileSync(ssoPath, "utf8").replace(/^\uFEFF/, "");
    } catch (err) {
      log(`Can't read ${ssoPath}: ${(err as Error).message}`);
      return;
    }
  }
  if (state.text === text) return;
  state.text = text;
  let values: Record<string, unknown> = {};
  if (text !== undefined) {
    let file: unknown;
    try {
      file = JSON.parse(text);
    } catch {
      log(`Ignoring ${ssoPath}: not valid JSON`);
      return;
    }
    if (!file || typeof file !== "object" || Array.isArray(file)) {
      log(`Ignoring ${ssoPath}: expected a JSON object`);
      return;
    }
    values = file as Record<string, unknown>;
    const bad = Object.keys(SSO_FILE_KEYS).filter((k) => values[k] !== undefined && typeof values[k] !== "string");
    if (bad.length) {
      log(`Ignoring ${ssoPath}: ${bad.join(", ")} must be text`);
      return;
    }
  }
  for (const [key, envName] of Object.entries(SSO_FILE_KEYS) as [SsoKey, string][]) {
    if (env(envName)) continue;
    const v = (values[key] as string | undefined)?.trim();
    if (v) {
      cfg[key] = v;
      state.applied.add(key);
    } else if (state.applied.delete(key)) {
      if (key === "callbackUrl") cfg.callbackUrl = DEFAULT_CALLBACK_URL;
      else cfg[key] = undefined;
    }
  }
}

export function loadConfig(): Config {
  const home = env("EVE_ESI_MCP_HOME") ?? join(homedir(), ".eve-esi-mcp");
  mkdirSync(home, { recursive: true });
  const contact = env("EVE_CONTACT");
  const cfg: Config = {
    home,
    clientId: env("EVE_CLIENT_ID"),
    clientSecret: env("EVE_CLIENT_SECRET"),
    callbackUrl: env("EVE_CALLBACK_URL") ?? DEFAULT_CALLBACK_URL,
    userAgent:
      `eve-esi-mcp/${VERSION} (${contact ? contact + "; " : ""}+https://github.com/apettey/eve-esi-mcp)`,
    defaultScopes: env("EVE_SCOPES")?.split(/[\s,]+/).filter(Boolean),
    openBrowser: env("EVE_OPEN_BROWSER") !== "false",
  };
  reloadSsoConfig(cfg);
  return cfg;
}

/** Major trade hubs, used as defaults for market tools. */
export const TRADE_HUBS: Record<string, { stationId: number; systemId: number; regionId: number; name: string }> = {
  jita: { stationId: 60003760, systemId: 30000142, regionId: 10000002, name: "Jita IV - Moon 4 - Caldari Navy Assembly Plant" },
  amarr: { stationId: 60008494, systemId: 30002187, regionId: 10000043, name: "Amarr VIII (Oris) - Emperor Family Academy" },
  dodixie: { stationId: 60011866, systemId: 30002659, regionId: 10000032, name: "Dodixie IX - Moon 20 - Federation Navy Assembly Plant" },
  rens: { stationId: 60004588, systemId: 30002510, regionId: 10000030, name: "Rens VI - Moon 8 - Brutor Tribe Treasury" },
  hek: { stationId: 60005686, systemId: 30002053, regionId: 10000042, name: "Hek VIII - Moon 12 - Boundless Creation Factory" },
};
