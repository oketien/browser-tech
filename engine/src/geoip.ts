/**
 * The GeoIP database that turns an IP (a proxy's exit) into timezone, locale
 * and position. camoucore keeps it under its cache folder, which the app points
 * into its own data folder (XDG_CACHE_HOME / LOCALAPPDATA) so the launches read
 * the same database these calls manage.
 */
import * as fs from "node:fs";
import * as geo from "camoucore/geolocation.js";
import { publicIP } from "camoucore/ip.js";
import { log, notify, RpcError } from "./rpc.js";

let updating = false;

export function sources() {
  const [repos, defaultName] = geo.loadGeoipRepos();
  return {
    defaultName,
    active: geo.loadGeoipConfig().name,
    sources: repos.map((r) => ({ name: r.name, deprecated: r.deprecated === true, combined: "combined" in r.urls })),
  };
}

function configFor(source: unknown) {
  return typeof source === "string" && source ? geo.getGeoipConfigByName(source) : geo.loadGeoipConfig();
}

async function buildDate(file: string): Promise<string | null> {
  try {
    const reader = await geo.geoipDeps.openDatabase(file);
    const epoch = reader.metadata?.buildEpoch;
    reader.close?.();
    return epoch ? new Date(epoch).toISOString() : null;
  } catch {
    return null;
  }
}

export async function status(params: { source?: unknown } = {}) {
  const config = configFor(params.source);
  const file = geo.getMmdbPath("ipv4", config);
  const exists = fs.existsSync(file);
  const stat = exists ? fs.statSync(file) : null;
  return {
    source: config.name,
    path: file,
    installed: exists,
    size: stat?.size ?? 0,
    checkedAt: stat ? stat.mtime.toISOString() : null,
    buildDate: exists ? await buildDate(file) : null,
    needsUpdate: await geo.needsUpdate(config).catch(() => true),
    updating,
  };
}

export async function update(params: { source?: unknown; force?: unknown; activate?: unknown }) {
  if (updating) throw new RpcError("the GeoIP database is already updating", "busy");
  const config = configFor(params.source);
  if (params.force !== true && !(await geo.needsUpdate(config).catch(() => true))) {
    return { updated: false, status: await status(params) };
  }
  updating = true;
  let last = 0;
  notify({ type: "geoip-job", phase: "download", downloaded: 0, total: 0, source: config.name });
  try {
    await geo.downloadMmdb(
      config.name,
      (downloaded, total) => {
        const now = Date.now();
        if (now - last < 200) return;
        last = now;
        notify({ type: "geoip-job", phase: "download", downloaded, total, source: config.name });
      },
      params.activate !== false,
    );
    const s = await status({ source: config.name });
    notify({ type: "geoip-job", phase: "done", source: config.name, status: s });
    log("info", `GeoIP database ${config.name} updated`);
    return { updated: true, status: s };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    notify({ type: "geoip-job", phase: "error", source: config.name, error: message });
    throw new RpcError(`GeoIP update failed: ${message}`, "network");
  } finally {
    updating = false;
  }
}

/** Make `source` the database launches use. */
export function activate(params: { source: unknown }) {
  const config = configFor(params.source);
  geo.saveGeoipConfig(config, true);
  return sources();
}

/** Where an IP is, as the launches would place it. No IP: this machine's public IP. */
export async function lookup(params: { ip?: unknown; source?: unknown }) {
  const config = configFor(params.source);
  if (!fs.existsSync(geo.getMmdbPath("ipv4", config))) {
    throw new RpcError("the GeoIP database is not downloaded yet", "not_installed");
  }
  const ip = typeof params.ip === "string" && params.ip.trim() ? params.ip.trim() : await publicIP();
  const g = await geo.getGeolocation(ip, config.name);
  return {
    ip,
    locale: g.locale.asString,
    language: g.locale.language,
    region: g.locale.region ?? null,
    timezone: g.timezone,
    latitude: g.latitude,
    longitude: g.longitude,
  };
}
