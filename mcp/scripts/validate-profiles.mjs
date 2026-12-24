#!/usr/bin/env node
// Validation stricte des fiches de figures contre schemas/*.schema.json,
// plus les contrôles de cohérence que check-json.mjs ne fait pas :
//   - l'axisId de chaque entrée existe dans data/axes/
//   - le nombre de poids correspond au nombre de pôles de l'axe
//   - les ids référencés par <ph id='…'>, <mv id='…'>, <c id='…'>, <te id='…'>
//     existent dans le corpus (les autres balises ne sont pas vérifiées)
//
//   node scripts/validate-profiles.mjs                     (toutes les fiches)
//   node scripts/validate-profiles.mjs data/philosophers/x.json

import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ajv2020 } from "ajv/dist/2020.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const repo = join(root, "..");
const dataDir = join(repo, "data");
const schemaDir = join(repo, "schemas");

const KINDS = {
  philosophers: { schema: "philosophers.schema.json", dir: "philosophers" },
  movements: { schema: "movements.schema.json", dir: "movements" },
  characters: { schema: "characters.schema.json", dir: "characters" },
};

const slug = (id) => id.toLowerCase().replace(/_/g, "-");

function loadJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function buildValidator(schemaFile) {
  const schema = loadJson(join(schemaDir, schemaFile));
  const ajv = new Ajv2020({ allErrors: true, strict: false, validateFormats: false, logger: false });
  if (schema.$id) delete schema.$id;
  return ajv.compile(schema);
}

// --- index du corpus, pour résoudre les références -------------------------
const known = new Map(
  ["philosophers", "movements", "characters", "glossary", "thought-experiments", "works", "axes"].map(
    (dir) => [
      dir,
      new Set(
        readdirSync(join(dataDir, dir))
          .filter((f) => f.endsWith(".json"))
          .map((f) => (dir === "axes" ? f.replace(/\.json$/, "").toUpperCase().replace(/-/g, "_") : f.replace(/\.json$/, ""))),
      ),
    ],
  ),
);
const REF_DIR = { ph: "philosophers", mv: "movements", chr: "characters", c: "glossary", te: "thought-experiments", w: "works" };

const REF_RE = /<(ph|mv|chr|c|te|w)\s+id='([^']+)'/g;

function checkRefs(errors, file, strings) {
  for (const { where, text } of strings) {
    for (const [, tag, id] of text.matchAll(REF_RE)) {
      const dir = REF_DIR[tag];
      if (!known.get(dir).has(id)) errors.push(`${file} — ${where}: <${tag} id='${id}'> ne résout pas (absent de data/${dir}/)`);
    }
  }
}

function localizedStrings(value, path = "", out = []) {
  if (value === null || typeof value !== "object") return out;
  if (Array.isArray(value)) {
    value.forEach((item, i) => localizedStrings(item, `${path}[${i}]`, out));
    return out;
  }
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string" && (k === "fr" || k === "en")) out.push({ where: path || k, text: v });
    else localizedStrings(v, path ? `${path}.${k}` : k, out);
  }
  return out;
}

function validateProfile(file, kindKey, validate) {
  const errors = [];
  const doc = loadJson(file);
  const name = file.slice(file.lastIndexOf("/") + 1);

  if (!validate(doc)) {
    for (const err of validate.errors) errors.push(`${name} — schema${err.instancePath || "/"} ${err.message}`);
    return errors; // le reste supposerait une forme valide
  }

  const expectId = name.replace(/\.json$/, "");
  if (doc.id !== expectId) errors.push(`${name} — id "${doc.id}" ≠ nom de fichier`);

  for (const [i, entry] of (doc.entries ?? []).entries()) {
    const axisFile = join(dataDir, "axes", `${slug(entry.axisId)}.json`);
    if (!existsSync(axisFile)) {
      errors.push(`${name} — entries[${i}]: axisId "${entry.axisId}" introuvable (data/axes/${slug(entry.axisId)}.json)`);
      continue;
    }
    const value = entry.declaredValue ?? entry.practicedValue;
    if (value?.kind === "weights") {
      const poles = loadJson(axisFile).poles ?? [];
      if (value.weights.length !== poles.length) {
        errors.push(`${name} — entries[${i}] (${entry.axisId}): ${value.weights.length} poids pour ${poles.length} pôles`);
      }
      const sum = value.weights.reduce((a, b) => a + b, 0);
      if (Math.abs(sum - 1) > 0.005) {
        errors.push(`${name} — entries[${i}] (${entry.axisId}): somme des poids ${sum.toFixed(3)} ≠ 1`);
      }
    }
    if (value?.kind === "scalar") {
      const poles = loadJson(axisFile).poles ?? [];
      if (poles.length !== 2) {
        errors.push(`${name} — entries[${i}] (${entry.axisId}): valeur scalaire sur un axe à ${poles.length} pôles (weights attendu)`);
      }
    }
    if (entry.status === "POSITIONED" && !entry.declaredValue && !entry.practicedValue) {
      errors.push(`${name} — entries[${i}] (${entry.axisId}): POSITIONED sans declaredValue ni practicedValue`);
    }
    if (entry.status !== "POSITIONED" && (entry.declaredValue || entry.practicedValue)) {
      errors.push(`${name} — entries[${i}] (${entry.axisId}): statut ${entry.status} avec une valeur de position`);
    }
    if (entry.status === "POSITIONED" && entry.epistemicStatus === "UNDOCUMENTED") {
      errors.push(`${name} — entries[${i}] (${entry.axisId}): EXPLICIT/INFERABLE/EXTRAPOLATED attendu, pas UNDOCUMENTED`);
    }
  }

  for (const [i, s] of (doc.structuring ?? []).entries()) {
    if (!existsSync(join(dataDir, "axes", `${slug(s.axisId)}.json`))) {
      errors.push(`${name} — structuring[${i}]: axisId "${s.axisId}" introuvable`);
    }
    if (!(doc.entries ?? []).some((e) => e.axisId === s.axisId && e.status === "POSITIONED")) {
      errors.push(`${name} — structuring[${i}]: "${s.axisId}" n'a pas d'entrée POSITIONED correspondante`);
    }
  }

  for (const mv of doc.movements ?? []) {
    if (!known.get("movements").has(mv)) errors.push(`${name} — movements: "${mv}" absent de data/movements/`);
  }

  checkRefs(errors, name, localizedStrings({ summary: doc.summary, entries: doc.entries, structuring: doc.structuring }));
  return errors;
}

// --- exécution ------------------------------------------------------------
const targets = process.argv.slice(2);
const jobs = [];

if (targets.length > 0) {
  for (const path of targets) {
    const abs = existsSync(path) ? path : join(repo, path);
    const dir = abs.slice(0, abs.lastIndexOf("/")).split("/").pop();
    const kindKey = Object.keys(KINDS).find((k) => KINDS[k].dir === dir) ?? "philosophers";
    jobs.push({ file: abs, kindKey });
  }
} else {
  for (const [kindKey, cfg] of Object.entries(KINDS)) {
    for (const f of readdirSync(join(dataDir, cfg.dir)).filter((f) => f.endsWith(".json"))) {
      jobs.push({ file: join(dataDir, cfg.dir, f), kindKey });
    }
  }
}

const validators = {};
const allErrors = [];
for (const { file, kindKey } of jobs) {
  validators[kindKey] ??= buildValidator(KINDS[kindKey].schema);
  try {
    allErrors.push(...validateProfile(file, kindKey, validators[kindKey]));
  } catch (error) {
    allErrors.push(`${file} — illisible: ${error.message}`);
  }
}

if (allErrors.length > 0) {
  console.error(allErrors.join("\n"));
  console.error(`\n${allErrors.length} erreur(s) sur ${jobs.length} fiche(s).`);
  process.exit(1);
}
console.log(`${jobs.length} fiche(s) validée(s) : schéma, axisId, pôles, références. OK`);
