#!/usr/bin/env node
// Checks every translation in src/locales against en.json, the reference:
// the same keys (plural forms follow each language's own rules), the same
// {{placeholders}} and <tags>, nothing empty, nothing left untranslated by
// accident. Usage: node scripts/check-locales.mjs [lang ...]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "locales");
const PLURAL = /_(zero|one|two|few|many|other)$/;

function flat(obj, prefix = "", out = new Map()) {
  for (const [k, v] of Object.entries(obj)) {
    if (v && typeof v === "object") flat(v, `${prefix}${k}.`, out);
    else out.set(`${prefix}${k}`, v);
  }
  return out;
}
const load = (lang) => flat(JSON.parse(fs.readFileSync(path.join(dir, `${lang}.json`), "utf8")));
const tokens = (s) => [...String(s).matchAll(/\{\{\s*[\w.]+\s*\}\}|<\/?\d+>|<\/?(?:b|i|em|strong|code|kbd|br|p|ul|li|a)\s*\/?>|\$t\([^)]*\)/g)].map((m) => m[0].replace(/\s+/g, "")).sort();
/** The plural categories a language uses (Intl, as i18next does). */
const categories = (lang) => new Intl.PluralRules(lang).resolvedOptions().pluralCategories;

const en = load("en");
const langs = process.argv.slice(2).length
  ? process.argv.slice(2)
  : fs.readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).filter((l) => l !== "en");

let failed = false;
for (const lang of langs) {
  const tr = load(lang);
  const problems = [];
  const cats = categories(lang);
  // Group en's keys by their base (plural forms together).
  const bases = new Map();
  for (const k of en.keys()) {
    const base = k.replace(PLURAL, "");
    if (!bases.has(base)) bases.set(base, []);
    bases.get(base).push(k);
  }
  const expected = new Set();
  for (const [base, keys] of bases) {
    const plural = keys.some((k) => PLURAL.test(k));
    if (!plural) expected.add(base);
    else for (const c of cats) expected.add(`${base}_${c}`);
  }
  for (const k of expected) {
    // i18next falls back from key_other to the bare key: languages with one
    // form may keep the bare key.
    if (!tr.has(k) && PLURAL.test(k) && tr.has(k.replace(PLURAL, ""))) continue;
    if (!tr.has(k)) {
      problems.push(`missing: ${k}`);
      continue;
    }
    const v = tr.get(k);
    if (typeof v !== "string" || (!v.trim() && String(en.get(k) ?? "x").trim())) problems.push(`empty: ${k}`);
    const ref = en.get(k) ?? en.get(`${k.replace(PLURAL, "")}_other`) ?? en.get(k.replace(PLURAL, ""));
    if (ref !== undefined) {
      const a = tokens(ref).filter((t) => t !== "{{count}}");
      const b = tokens(v).filter((t) => t !== "{{count}}");
      if (JSON.stringify(a) !== JSON.stringify(b)) problems.push(`placeholders differ: ${k}: en ${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
    }
  }
  // Plural forms this language never uses, and bare keys standing in for them, are harmless.
  for (const k of tr.keys()) {
    if (expected.has(k) || (PLURAL.test(k) && bases.has(k.replace(PLURAL, ""))) || bases.get(k)?.some((x) => PLURAL.test(x))) continue;
    problems.push(`extra: ${k}`);
  }
  // Left in English by mistake: long sentences identical to en (names, codes and short labels may match).
  const same = [...expected].filter((k) => tr.get(k) === en.get(k) && /\s\w+\s\w+\s\w+/.test(String(en.get(k) ?? "")));
  if (same.length > 15) problems.push(`${same.length} sentences identical to English, e.g. ${same.slice(0, 5).join(", ")}`);
  console.log(`${lang}: ${expected.size} keys, ${problems.length ? `${problems.length} problem(s)` : "ok"}`);
  for (const p of problems.slice(0, 60)) console.log(`  ${p}`);
  if (problems.length) failed = true;
}
process.exit(failed ? 1 : 0);
