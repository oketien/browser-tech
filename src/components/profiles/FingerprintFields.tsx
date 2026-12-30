/**
 * The fingerprint form beyond OS, screen and CPU: where the identity comes
 * from (fpgen or a real device), what a regenerate keeps, values set by hand,
 * and a consistency check against the IP.
 */
import { AlertTriangle, CheckCircle2, FileUp, Info, ShieldAlert, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Checkbox, Input, Segmented, Select, Switch, Textarea, cx } from "@/components/ui";
import { defaultBuild, useBrowsers } from "@/lib/browsers";
import { type DevicePreset, type EngineId, engineApi } from "@/lib/ipc";
import {
  type CheckReport,
  errorText,
  type FingerprintOptions,
  type Profile,
  type ProfileSettings,
  profilesApi,
} from "@/lib/profiles";
import { useApp } from "@/lib/store";
import { extrasOf, iccBytes, MAX_ICC_BYTES } from "../../../engine/src/extras";

export const KEEP_GROUPS = ["screen", "gpu", "hardware", "fonts", "voices", "audio", "media", "battery"] as const;

type Kind = "uint" | "double" | "str" | "bool" | "array";

/** The overrides offered as fields; any other key goes in the JSON box. */
const FIELDS: { key: string; kind: Kind; group: string; options?: (string | number)[] }[] = [
  { key: "navigator.hardwareConcurrency", kind: "uint", group: "hardware", options: [2, 4, 6, 8, 10, 12, 16, 20, 24, 32] },
  { key: "navigator.deviceMemory", kind: "double", group: "hardware", options: [2, 4, 8, 16, 32] },
  { key: "navigator.maxTouchPoints", kind: "uint", group: "hardware", options: [0, 1, 5, 10] },
  { key: "screen.colorDepth", kind: "uint", group: "screen", options: [24, 30, 32] },
  { key: "webGl:vendor", kind: "str", group: "gpu" },
  { key: "webGl:renderer", kind: "str", group: "gpu" },
  { key: "webGpu:vendor", kind: "str", group: "gpu" },
  { key: "fonts", kind: "array", group: "fonts" },
  { key: "voices", kind: "array", group: "voices" },
  { key: "keyboard.layoutMap", kind: "array", group: "input" },
  { key: "battery:charging", kind: "bool", group: "battery" },
  { key: "battery:level", kind: "double", group: "battery" },
  { key: "connection.rtt", kind: "uint", group: "network", options: [50, 100, 150, 200, 300] },
  { key: "connection.downlink", kind: "double", group: "network", options: [1.5, 5, 10] },
  { key: "userAgentData.platformVersion", kind: "str", group: "hints" },
  { key: "userAgentData.architecture", kind: "str", group: "hints", options: ["x86", "arm"] },
  { key: "userAgentData.bitness", kind: "str", group: "hints", options: ["64", "32"] },
  { key: "userAgentData.model", kind: "str", group: "hints" },
];

function OverrideField({
  field,
  value,
  onChange,
}: {
  field: (typeof FIELDS)[number];
  value: unknown;
  onChange: (v: unknown) => void;
}) {
  const { t } = useTranslation();
  if (field.kind === "bool") {
    return (
      <Select<string>
        value={value === undefined ? "" : String(value)}
        onChange={(v) => onChange(v === "" ? undefined : v === "true")}
        options={[
          { value: "", label: t("profiles.fp.fromFingerprint") },
          { value: "true", label: t("common.yes") },
          { value: "false", label: t("common.no") },
        ]}
      />
    );
  }
  if (field.kind === "array") {
    return (
      <Textarea
        className="h-16 w-full font-mono text-xs"
        placeholder={t("profiles.fp.listPlaceholder")}
        value={Array.isArray(value) ? value.join("\n") : ""}
        onChange={(e) => {
          const list = e.target.value.split("\n").map((x) => x.trim());
          onChange(list.some(Boolean) ? list : undefined);
        }}
        onBlur={() => Array.isArray(value) && onChange(value.filter(Boolean).length ? value.filter(Boolean) : undefined)}
      />
    );
  }
  const numeric = field.kind === "uint" || field.kind === "double";
  return (
    <Input
      className="w-full"
      list={field.options ? `fp-${field.key}` : undefined}
      type={numeric ? "number" : "text"}
      step={field.kind === "double" ? "any" : 1}
      min={numeric ? 0 : undefined}
      placeholder={t("profiles.fp.fromFingerprint")}
      value={value === undefined || value === null ? "" : String(value)}
      onChange={(e) => {
        const raw = e.target.value;
        if (raw === "") return onChange(undefined);
        onChange(numeric ? (field.kind === "uint" ? Math.max(0, Math.round(Number(raw))) : Number(raw)) : raw);
      }}
    />
  );
}

/** The device presets list, loaded once. */
function usePresets(enabled: boolean) {
  const [list, setList] = useState<DevicePreset[] | null>(null);
  useEffect(() => {
    if (!enabled || list) return;
    engineApi
      .presets()
      .then(setList)
      .catch(() => setList([]));
  }, [enabled, list]);
  return list;
}

/** The GPUs recorded for the engine on one OS; null while loading or without one OS. */
function useGpus(engine: EngineId, os: string) {
  const [list, setList] = useState<{ vendor: string; renderer: string }[] | null>(null);
  useEffect(() => {
    setList(null);
    if (os === "auto") return;
    let live = true;
    engineApi
      .gpus(engine, os)
      .then((l) => live && setList(l))
      .catch(() => live && setList([]));
    return () => {
      live = false;
    };
  }, [engine, os]);
  return list;
}

/** Config keys the profile's build reads; empty while unknown (all allowed). */
function useProperties(engine: EngineId, browserVersion: string | null) {
  const installed = useBrowsers((s) => s.installed);
  const settings = useApp((s) => s.settings);
  const build =
    installed.find((b) => b.engine === engine && b.id === browserVersion && b.healthy) ??
    defaultBuild(installed, engine, settings?.defaultBrowserVersions?.[engine]);
  const [props, setProps] = useState<Map<string, string>>(new Map());
  useEffect(() => {
    let live = true;
    engineApi
      .properties(engine, build?.executable)
      .then((list) => live && setProps(new Map(list.map((x) => [x.property, x.type]))))
      .catch(() => live && setProps(new Map()));
    return () => {
      live = false;
    };
  }, [engine, build?.executable]);
  return props;
}

export function FingerprintFields({
  s,
  patch,
  Row,
}: {
  s: ProfileSettings;
  patch: (p: Partial<ProfileSettings>) => void;
  Row: (p: { label: string; hint?: string; children: React.ReactNode }) => React.ReactElement;
}) {
  const { t } = useTranslation();
  const fo = s.fingerprintOptions as FingerprintOptions;
  const set = (p: Partial<FingerprintOptions>) => patch({ fingerprintOptions: { ...fo, ...p } as Record<string, unknown> });
  const isCat = s.engine === "camoucat";
  const source = isCat && fo.source === "preset" ? "preset" : "random";
  const presets = usePresets(source === "preset");
  const gpus = useGpus(s.engine, source === "random" ? s.os : "auto");
  const gpuKey = (g: { vendor: string; renderer: string }) => `${g.vendor}\u0000${g.renderer}`;
  const gpuOptions = useMemo(() => {
    const list = [...(gpus ?? [])];
    // A GPU picked for another OS stays visible, so it can be cleared.
    if (fo.gpu && !list.some((g) => gpuKey(g) === gpuKey(fo.gpu!))) list.unshift(fo.gpu);
    return list.map((g) => ({ value: gpuKey(g), label: `${g.renderer.replace(/, or similar$/, "")} (${g.vendor})` }));
  }, [gpus, fo.gpu]);
  const props = useProperties(s.engine, s.browserVersion);
  // A key set to null is one being removed (see setOverride): not shown.
  const overrides = Object.fromEntries(Object.entries(fo.overrides ?? {}).filter(([, v]) => v !== null && v !== undefined));
  // Saving merges the form into the stored profile, where only null removes
  // a key: a cleared override is sent as null, or it would stay in use.
  const setOverride = (key: string, v: unknown) => {
    set({ overrides: { ...(fo.overrides ?? {}), [key]: v === undefined ? null : v } });
  };
  // Camoucat has its own fonts field above (added to the list, or only these);
  // the override, which replaces the list, shows only on a profile that has one.
  const fieldList = FIELDS.filter(
    (f) => (props.size === 0 || props.has(f.key)) && !(isCat && f.key === "fonts" && overrides.fonts === undefined),
  );
  const known = new Set(FIELDS.map((f) => f.key));
  const extra = Object.fromEntries(Object.entries(overrides).filter(([k]) => !known.has(k)));
  const [rawText, setRawText] = useState(() => (Object.keys(extra).length ? JSON.stringify(extra, null, 2) : ""));
  const [rawError, setRawError] = useState<string | null>(null);

  const presetOptions = useMemo(() => {
    const wanted = s.os === "auto" ? null : s.os;
    return (presets ?? [])
      .filter((p) => !wanted || p.os === wanted)
      .map((p) => ({
        value: `${p.os}:${p.index}`,
        label: `${p.os} · ${p.gpu} · ${p.screen} · ${p.cores ?? "?"} CPU`,
      }));
  }, [presets, s.os]);

  return (
    <>
      {isCat && (
        <Row label={t("profiles.fp.source")} hint={t("profiles.fp.sourceHint")}>
          <Segmented<string>
            value={source}
            onChange={(v) => set({ source: v as "random" | "preset", preset: null })}
            options={[
              { value: "random", label: t("profiles.fp.sourceRandom") },
              { value: "preset", label: t("profiles.fp.sourcePreset") },
            ]}
          />
          {source === "preset" && (
            <div className="mt-2">
              <Select<string>
                value={fo.preset ? `${fo.preset.os}:${fo.preset.index}` : ""}
                onChange={(v) => {
                  if (!v) return set({ preset: null });
                  const [os, index] = v.split(":");
                  set({ preset: { os, index: Number(index) } });
                }}
                options={[{ value: "", label: t("profiles.fp.presetRandom") }, ...presetOptions]}
              />
              <p className="mt-1 text-[11px] text-muted">
                {presets === null ? t("common.loading") : t("profiles.fp.presetCount", { count: presetOptions.length })}
              </p>
            </div>
          )}
        </Row>
      )}
      {!isCat && (
        <Row label={t("profiles.fp.cores")} hint={t("profiles.fp.coresHint")}>
          <Select<string>
            value={fo.cores ? String(fo.cores) : ""}
            onChange={(v) => set({ cores: v ? Number(v) : null })}
            options={[{ value: "", label: t("profiles.form.cpuAny") }, ...[2, 4, 6, 8, 12, 16, 20, 24, 32].map((n) => ({ value: String(n), label: String(n) }))]}
          />
        </Row>
      )}
      {source === "random" && (
        <Row label={t("profiles.fp.gpu")} hint={t("profiles.fp.gpuHint")}>
          {s.os === "auto" ? (
            <p className="pt-1.5 text-xs text-muted">{t("profiles.fp.gpuNeedsOs")}</p>
          ) : (
            <>
              <Select<string>
                value={fo.gpu ? gpuKey(fo.gpu) : ""}
                onChange={(v) => {
                  if (!v) return set({ gpu: null });
                  const [vendor, renderer] = v.split("\u0000");
                  set({ gpu: { vendor, renderer } });
                }}
                options={[{ value: "", label: t("profiles.fp.gpuAny") }, ...gpuOptions]}
              />
              <p className="mt-1 text-[11px] text-muted">
                {gpus === null ? t("common.loading") : t("profiles.fp.gpuCount", { count: gpus.length })}
              </p>
            </>
          )}
        </Row>
      )}
      <Row label={t("profiles.fp.keep")} hint={t("profiles.fp.keepHint")}>
        <div className="grid grid-cols-2 gap-2 pt-1.5">
          {KEEP_GROUPS.map((g) => (
            <Checkbox
              key={g}
              checked={(fo.keep ?? []).includes(g)}
              disabled={source === "preset"}
              onChange={(v) => set({ keep: v ? [...(fo.keep ?? []), g] : (fo.keep ?? []).filter((x) => x !== g) })}
              label={t(`profiles.fp.groups.${g}`)}
            />
          ))}
        </div>
      </Row>
      {isCat && <FontFields fo={fo} set={set} Row={Row} />}
      {isCat && <DisplayProfileField fo={fo} set={set} Row={Row} />}
      <div className="mt-4 mb-1 border-t border-line pt-3">
        <div className="text-sm font-medium">{t("profiles.fp.overrides")}</div>
        <div className="mt-0.5 text-xs text-muted">{t("profiles.fp.overridesHint")}</div>
      </div>
      {fieldList.map((f) => (
        <Row key={f.key} label={t(`profiles.fp.keys.${f.key.replace(/[.:]/g, "_")}`, { defaultValue: f.key })} hint={f.key}>
          <OverrideField field={f} value={overrides[f.key]} onChange={(v) => setOverride(f.key, v)} />
          {f.options && (
            <datalist id={`fp-${f.key}`}>
              {f.options.map((o) => (
                <option key={String(o)} value={String(o)} />
              ))}
            </datalist>
          )}
          {f.group === "gpu" && overrides[f.key] !== undefined && <p className="mt-1 text-[11px] text-warning">{t("profiles.fp.gpuWarning")}</p>}
        </Row>
      ))}
      <Row label={t("profiles.fp.raw")} hint={t("profiles.fp.rawHint")}>
        <Textarea
          className={cx("h-24 w-full font-mono text-xs", rawError && "border-danger")}
          placeholder={'{\n  "AudioContext:sampleRate": 48000\n}'}
          value={rawText}
          onChange={(e) => setRawText(e.target.value)}
          onBlur={() => {
            const text = rawText.trim();
            try {
              const parsed = text ? (JSON.parse(text) as unknown) : {};
              if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(t("profiles.fp.rawObject"));
              const unknownKeys = props.size ? Object.keys(parsed).filter((k) => !props.has(k)) : [];
              if (unknownKeys.length) throw new Error(t("profiles.fp.rawUnknown", { keys: unknownKeys.join(", ") }));
              // Keys taken out of the box are removed (null), the fields' own stay.
              const removed = Object.fromEntries(Object.keys(fo.overrides ?? {}).filter((k) => !known.has(k)).map((k) => [k, null]));
              const kept = Object.fromEntries(Object.entries(fo.overrides ?? {}).filter(([k]) => known.has(k)));
              set({ overrides: { ...removed, ...kept, ...(parsed as Record<string, unknown>) } });
              setRawError(null);
            } catch (e) {
              setRawError(e instanceof Error ? e.message : String(e));
            }
          }}
        />
        {rawError && <p className="mt-1 text-xs text-danger">{rawError}</p>}
      </Row>
    </>
  );
}

type RowComponent = (p: { label: string; hint?: string; children: React.ReactNode }) => React.ReactElement;

/** Camoucat: fonts a page can find, beside the profile's own or instead of them. */
function FontFields({ fo, set, Row }: { fo: FingerprintOptions; set: (p: Partial<FingerprintOptions>) => void; Row: RowComponent }) {
  const { t } = useTranslation();
  const [text, setText] = useState((fo.fonts ?? []).join("\n"));
  const has = (fo.fonts ?? []).length > 0;
  return (
    <>
      <Row label={t("profiles.fp.fonts")} hint={t("profiles.fp.fontsHint")}>
        <Textarea
          aria-label={t("profiles.fp.fonts")}
          className="h-20 w-full font-mono text-xs"
          placeholder={"Bahnschrift\nCambria"}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onBlur={() => {
            const list = [...new Set(text.split("\n").map((x) => x.trim()).filter(Boolean))];
            set(list.length ? { fonts: list } : { fonts: null, customFontsOnly: false });
          }}
        />
        <div className="mt-2">
          <Checkbox
            checked={has && !!fo.customFontsOnly}
            disabled={!has}
            onChange={(v) => set({ customFontsOnly: v })}
            label={t("profiles.fp.fontsOnly")}
          />
        </div>
        {has && fo.customFontsOnly && (
          <p className="mt-1.5 flex items-start gap-1 text-xs text-warning" data-testid="fonts-only-warning">
            <AlertTriangle size={13} className="mt-0.5 shrink-0" /> {t("profiles.fp.fontsOnlyWarning")}
          </p>
        )}
      </Row>
    </>
  );
}

/** Camoucat: the display's ICC colour profile, picked from a file. */
function DisplayProfileField({ fo, set, Row }: { fo: FingerprintOptions; set: (p: Partial<FingerprintOptions>) => void; Row: RowComponent }) {
  const { t } = useTranslation();
  const [error, setError] = useState<string | null>(null);
  const pick = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > MAX_ICC_BYTES) return setError(t("profiles.fp.displayProfileTooBig", { kb: MAX_ICC_BYTES / 1024 }));
    const bytes = iccBytes(new Uint8Array(await file.arrayBuffer()));
    if (!bytes) return setError(t("profiles.fp.displayProfileBad"));
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    setError(null);
    set({ displayProfile: { name: file.name.slice(0, 200), data: btoa(bin) } });
  };
  return (
    <Row label={t("profiles.fp.displayProfile")} hint={t("profiles.fp.displayProfileHint")}>
      <div className="flex flex-wrap items-center gap-2 pt-0.5">
        <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-line bg-panel px-2.5 py-1 text-xs hover:bg-panel-2">
          <FileUp size={13} />
          {t(fo.displayProfile ? "profiles.fp.displayProfileChange" : "profiles.fp.displayProfilePick")}
          <input
            type="file"
            accept=".icc,.icm"
            className="hidden"
            aria-label={t("profiles.fp.displayProfile")}
            onChange={(e) => {
              void pick(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
        </label>
        {fo.displayProfile ? (
          <>
            <span className="text-xs" data-testid="display-profile-name">
              {fo.displayProfile.name} · {Math.ceil((fo.displayProfile.data.length * 3) / 4 / 1024)} KB
            </span>
            <Button size="sm" variant="ghost" onClick={() => set({ displayProfile: null })}>
              <X size={13} /> {t("profiles.fp.displayProfileClear")}
            </Button>
          </>
        ) : (
          <span className="text-xs text-muted">{t("profiles.fp.displayProfileNone")}</span>
        )}
      </div>
      {error && <p className="mt-1 text-xs text-danger">{error}</p>}
    </Row>
  );
}

/** Privacy switches: WebRTC, images, WebGL, canvas noise, the host's own fingerprint. */
export function PrivacyFields({
  s,
  patch,
  Row,
}: {
  s: ProfileSettings;
  patch: (p: Partial<ProfileSettings>) => void;
  Row: (p: { label: string; hint?: string; children: React.ReactNode }) => React.ReactElement;
}) {
  const { t } = useTranslation();
  const fo = s.fingerprintOptions as FingerprintOptions;
  const set = (p: Partial<FingerprintOptions>) => patch({ fingerprintOptions: { ...fo, ...p } as Record<string, unknown> });
  return (
    <>
      <Row label={t("profiles.fp.blockWebrtc")} hint={t("profiles.fp.blockWebrtcHint")}>
        <Switch checked={!!fo.blockWebrtc} onChange={(v) => set({ blockWebrtc: v })} />
      </Row>
      <Row label={t("profiles.fp.blockImages")} hint={t("profiles.fp.blockImagesHint")}>
        <Switch checked={!!fo.blockImages} onChange={(v) => set({ blockImages: v })} />
      </Row>
      <Row label={t("profiles.fp.blockWebgl")} hint={t("profiles.fp.blockWebglHint")}>
        <Switch checked={!!fo.blockWebgl} onChange={(v) => set({ blockWebgl: v })} />
      </Row>
      <Row label={t("profiles.fp.canvasNoise")} hint={t("profiles.fp.canvasNoiseHint")}>
        <Segmented<string>
          value={fo.canvasNoise === true ? "on" : fo.canvasNoise === false ? "off" : "auto"}
          onChange={(v) => set({ canvasNoise: v === "on" ? true : v === "off" ? false : null })}
          options={[
            { value: "auto", label: t("profiles.fp.auto") },
            { value: "on", label: t("profiles.fp.on") },
            { value: "off", label: t("profiles.fp.off") },
          ]}
        />
      </Row>
      <Row label={t("profiles.fp.adblock")} hint={t("profiles.fp.adblockHint")}>
        <Switch checked={fo.adblock !== false} onChange={(v) => set({ adblock: v })} />
      </Row>
      <Row label={t("profiles.fp.doh")} hint={t("profiles.fp.dohHint")}>
        <DohField value={fo.doh ?? ""} onChange={(doh) => set({ doh })} />
      </Row>
      <Row label={t("profiles.fp.humanize")} hint={t("profiles.fp.humanizeHint")}>
        <Switch checked={!!fo.humanize} onChange={(v) => set({ humanize: v })} />
      </Row>
      {s.engine === "camouwolf" && (
        <Row label={t("profiles.fp.remoteDebugging")} hint={t("profiles.fp.remoteDebuggingHint")}>
          <Switch checked={!!fo.remoteDebugging} onChange={(v) => set({ remoteDebugging: v })} />
        </Row>
      )}
      <Row label={t("profiles.fp.askDownload")} hint={t("profiles.fp.askDownloadHint")}>
        <Switch checked={!!fo.askDownload} onChange={(v) => set({ askDownload: v })} />
      </Row>
      <Row label={t("profiles.fp.passthrough")} hint={t("profiles.fp.passthroughHint")}>
        <Switch checked={!!fo.passthrough} onChange={(v) => set({ passthrough: v })} />
        {fo.passthrough && (
          <p className="mt-1.5 flex items-start gap-1 text-xs text-warning">
            <AlertTriangle size={13} className="mt-0.5 shrink-0" /> {t("profiles.fp.passthroughWarning")}
          </p>
        )}
      </Row>
      <Row label={t("profiles.fp.addonTabs")} hint={t("profiles.fp.addonTabsHint")}>
        <Switch checked={fo.addonTabs !== false} onChange={(v) => set({ addonTabs: v })} label={t("profiles.fp.addonTabs")} />
      </Row>
      <Row label={t("profiles.fp.disableCoop")} hint={t("profiles.fp.disableCoopHint")}>
        <Switch checked={!!fo.disableCoop} onChange={(v) => set({ disableCoop: v })} label={t("profiles.fp.disableCoop")} />
      </Row>
      {s.engine === "camouwolf" && (
        <Row label={t("profiles.fp.showCursor")} hint={t("profiles.fp.showCursorHint")}>
          <Switch checked={!!fo.showCursor} onChange={(v) => set({ showCursor: v })} label={t("profiles.fp.showCursor")} />
        </Row>
      )}
      <AdvancedFields fo={fo} engine={s.engine} set={set} Row={Row} />
    </>
  );
}

/** The profile's own browser switches and preferences. */
function AdvancedFields({
  fo,
  engine,
  set,
  Row,
}: {
  fo: FingerprintOptions;
  engine: string;
  set: (p: Partial<FingerprintOptions>) => void;
  Row: (p: { label: string; hint?: string; children: React.ReactNode }) => React.ReactElement;
}) {
  const { t } = useTranslation();
  const [argsText, setArgsText] = useState((fo.extraArgs ?? []).join("\n"));
  const [prefsText, setPrefsText] = useState(fo.extraPrefs && Object.keys(fo.extraPrefs).length ? JSON.stringify(fo.extraPrefs, null, 2) : "");
  const [prefsError, setPrefsError] = useState<string | null>(null);
  const dropped = extrasOf(fo.extraArgs ?? [], fo.extraPrefs ?? {}).dropped;
  const nested = engine === "camoucat" ? Object.entries(fo.extraPrefs ?? {}).filter(([, v]) => v !== null && typeof v === "object").map(([k]) => k) : [];
  const ignored = [...dropped, ...nested];
  return (
    <>
      <div className="mt-4 mb-1 border-t border-line pt-3">
        <div className="text-sm font-medium">{t("profiles.fp.advanced")}</div>
        <div className="mt-0.5 text-xs text-muted">{t("profiles.fp.advancedHint")}</div>
      </div>
      <Row label={t("profiles.fp.extraArgs")} hint={t("profiles.fp.extraArgsHint")}>
        <Textarea
          aria-label={t("profiles.fp.extraArgs")}
          className="h-20 w-full font-mono text-xs"
          placeholder={engine === "camouwolf" ? "--force-dark-mode\n--lang=fr" : "-purgecaches"}
          value={argsText}
          onChange={(e) => setArgsText(e.target.value)}
          onBlur={() => {
            const list = argsText.split("\n").map((x) => x.trim()).filter(Boolean);
            // null, not left out: saving merges, and only null clears.
            set({ extraArgs: list.length ? list : null });
          }}
        />
      </Row>
      <Row label={t("profiles.fp.extraPrefs")} hint={t(engine === "camouwolf" ? "profiles.fp.extraPrefsHintWolf" : "profiles.fp.extraPrefsHintCat")}>
        <Textarea
          aria-label={t("profiles.fp.extraPrefs")}
          className={cx("h-24 w-full font-mono text-xs", prefsError && "border-danger")}
          placeholder={engine === "camouwolf" ? '{\n  "browser.theme.color_scheme2": 2\n}' : '{\n  "ui.systemUsesDarkTheme": 1\n}'}
          value={prefsText}
          onChange={(e) => setPrefsText(e.target.value)}
          onBlur={() => {
            const text = prefsText.trim();
            try {
              const parsed = text ? (JSON.parse(text) as unknown) : {};
              if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(t("profiles.fp.rawObject"));
              set({ extraPrefs: Object.keys(parsed).length ? (parsed as Record<string, unknown>) : null });
              setPrefsError(null);
            } catch (e) {
              setPrefsError(e instanceof Error ? e.message : String(e));
            }
          }}
        />
        {prefsError && <p className="mt-1 text-xs text-danger">{prefsError}</p>}
        {ignored.length > 0 && (
          <p className="mt-1.5 flex items-start gap-1 text-xs text-warning" data-testid="extras-ignored">
            <AlertTriangle size={13} className="mt-0.5 shrink-0" /> {t("profiles.fp.extrasIgnored", { list: ignored.join(", ") })}
          </p>
        )}
      </Row>
    </>
  );
}

const DOH_PRESETS: { id: string; url: string }[] = [
  { id: "cloudflare", url: "https://cloudflare-dns.com/dns-query" },
  { id: "google", url: "https://dns.google/dns-query" },
  { id: "quad9", url: "https://dns.quad9.net/dns-query" },
  { id: "adguard", url: "https://dns.adguard-dns.com/dns-query" },
  { id: "mullvad", url: "https://adblock.dns.mullvad.net/dns-query" },
];

function DohField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const { t } = useTranslation();
  const preset = value === "" ? "" : (DOH_PRESETS.find((p) => p.url === value)?.id ?? "custom");
  const [custom, setCustom] = useState(preset === "custom" ? value : "");
  return (
    <div className="flex flex-col gap-2">
      <Select<string>
        value={preset}
        onChange={(v) => {
          if (v === "") onChange("");
          else if (v === "custom") onChange(custom);
          else onChange(DOH_PRESETS.find((p) => p.id === v)?.url ?? "");
        }}
        options={[
          { value: "", label: t("profiles.fp.dohOff") },
          ...DOH_PRESETS.map((p) => ({ value: p.id, label: t(`profiles.fp.dohPresets.${p.id}`) })),
          { value: "custom", label: t("profiles.fp.dohCustom") },
        ]}
      />
      {preset === "custom" && (
        <Input
          className="w-full font-mono text-xs"
          placeholder="https://example.com/dns-query"
          value={custom}
          onChange={(e) => setCustom(e.target.value)}
          onBlur={() => onChange(custom.trim())}
        />
      )}
    </div>
  );
}

const ICON = {
  error: <ShieldAlert size={14} className="shrink-0 text-danger" />,
  warn: <AlertTriangle size={14} className="shrink-0 text-warning" />,
  info: <Info size={14} className="shrink-0 text-muted" />,
};

/** Check a saved profile's fingerprint against its settings and IP. */
export function FingerprintCheck({ profile }: { profile: Profile }) {
  const { t } = useTranslation();
  const [report, setReport] = useState<CheckReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      setReport(await profilesApi.check(profile.id, true));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mt-3 rounded-lg border border-line p-3">
      <div className="flex items-center gap-2">
        <div className="flex-1 text-sm font-medium">{t("profiles.fp.check")}</div>
        <Button size="sm" onClick={run} disabled={busy}>
          {busy ? t("profiles.fp.checking") : t("profiles.fp.checkRun")}
        </Button>
      </div>
      <p className="mt-1 text-[11px] text-muted">{t("profiles.fp.checkHint")}</p>
      {error && <p className="mt-2 text-xs text-danger">{error}</p>}
      {report && (
        <div className="mt-2 flex flex-col gap-1.5 text-xs">
          {report.ip && (
            <div className="text-muted">
              IP {report.ip.ip}
              {report.ip.timezone ? ` · ${report.ip.timezone}` : ""}
              {report.ip.locale ? ` · ${report.ip.locale}` : ""}
            </div>
          )}
          {report.issues.length === 0 ? (
            <div className="flex items-center gap-1.5 text-success">
              <CheckCircle2 size={14} /> {t("profiles.fp.allGood")}
            </div>
          ) : (
            report.issues.map((i) => (
              <div key={i.code} className="flex items-start gap-1.5">
                {ICON[i.level]}
                <span>{t(`profiles.fp.issues.${i.code}`, { ...(i.params ?? {}), defaultValue: i.code })}</span>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
