#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..", "..");
const FEATURES = path.join(ROOT, "features");
const SCHEMA = path.join(__dirname, "feature-list.schema.json");
const SEED = path.join(ROOT, "acceptance", "seed.json");
const TERMS = path.join(__dirname, "terms.json");

const REQUIRED_KINDS = ["happy", "permission", "failure"];

const PRINCIPALS_IN_AS = [
  [/\bworkflow AI step\b/i, "workflow-ai-step"],
  [/^(Account )?workflow\b/i, "workflow"],
  [/\bConnected assistant\b/, "connected-assistant"],
  [/\bin-app assistant\b/i, "in-app-assistant"],
  [/\bLive AI agent\b/, "live-ai-agent"],
  [/\bRoutine\b/, "routine"],
  [/^App\b/, "app"],
  [/^Operator\b/, "operator"],
  [/^Import\b/, "import"],
  [/\bvisitors?\b/i, "visitor"],
  [/(?<!not an? )\bMember\b|\bapp user\b/, "member"],
];

const SURFACES_IN_TEXT = [
  [/\bon the web\b/, "web"],
  [/\bthrough REST\b/, "rest"],
  [/\bthrough the CLI\b/, "cli"],
  [/\bthrough MCP\b/, "mcp"],
  [/\bin the mobile app\b/, "mobile"],
];

const PLACES = ["Contacts", "Company", "Companies", "Opportunity", "Opportunities", "Conversations",
  "Workflows", "Settings", "Approvals"];
const CALENDAR = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday",
  "January", "February", "March", "April", "May", "June", "July", "August", "September",
  "October", "November", "December"];

const DENY = [
  [/go\s*high\s*level|highlevel|leadconnector|\bghl\b/i, "competitor name"],
  [/\bM\d\d-\d{3}\b/, "tracker id"],
  [/\b(decision|adr)s?\s+\d{4}\b|\b00[0-7][0-9]\b/i, "possible decision number"],
  [/\btenants?\b/i, "glossary: say Sub-account"],
  [/\blocations?\b/i, "glossary: say Sub-account"],
  [/\bsub-?accounts?\b/, "glossary: capitalise Sub-account"],
  [/\bagency\b|\bagencies\b/i, "glossary: say Account"],
  [/\baudit (log|trail)\b|\bchange log\b/i, "glossary: say Activity log"],
  [/\bactor\b|\bcaller\b/i, "glossary: say principal"],
  [/\bsmartlist\b/i, "spell smart list"],
  [/\bdrip\b/i, "competitor's term; say batches over time"],
];

let errorCount = 0;
const error = (where, message) => { errorCount++; console.log(`ERROR ${where} ${message}`); };
const fatal = (message) => { console.log(`ERROR env ${message}`); process.exit(3); };
const show = (file) => (file.startsWith(ROOT + path.sep) ? path.relative(ROOT, file) : file);

function readJson(file) {
  try { return { data: JSON.parse(fs.readFileSync(file, "utf8")) }; }
  catch (e) { return { problem: e.code === "ENOENT" ? "does not exist" : `is not valid JSON: ${e.message}` }; }
}

const KEYWORDS = new Set(["$schema", "$defs", "$ref", "type", "const", "enum", "pattern", "minLength",
  "maxLength", "minItems", "uniqueItems", "items", "required", "properties", "additionalProperties", "oneOf"]);

function schemaChecker(root) {
  const resolve = (ref) => {
    if (!ref.startsWith("#/")) throw new Error(`unsupported $ref ${ref}`);
    return ref.slice(2).split("/").reduce((node, key) => node[key], root);
  };
  const typeOf = (v) => (Array.isArray(v) ? "array" : v === null ? "null" : typeof v);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const article = (t) => (/^[aeiou]/.test(t) ? "an" : "a");

  function walk(s, v, at, out) {
    for (const k of Object.keys(s)) if (!KEYWORDS.has(k)) throw new Error(`schema keyword "${k}" is not supported`);
    if (s.$ref) walk(resolve(s.$ref), v, at, out);
    if (s.type && typeOf(v) !== s.type) { out.push([at, `must be ${article(s.type)} ${s.type}`]); return; }
    if ("const" in s && !same(v, s.const)) out.push([at, `must be ${JSON.stringify(s.const)}`]);
    if (s.enum && !s.enum.some((e) => same(e, v))) out.push([at, `is ${JSON.stringify(v)}; allowed: ${s.enum.join(", ")}`]);
    if (typeof v === "string") {
      const length = [...v].length;
      if (s.pattern && !new RegExp(s.pattern, "u").test(v)) out.push([at, `"${v}" does not match ${s.pattern}`]);
      if (s.minLength !== undefined && length < s.minLength) out.push([at, "is empty"]);
      if (s.maxLength !== undefined && length > s.maxLength) out.push([at, `is ${length} characters, over ${s.maxLength}`]);
    }
    if (Array.isArray(v)) {
      if (s.minItems !== undefined && v.length < s.minItems) out.push([at, `needs at least ${s.minItems} item${s.minItems > 1 ? "s" : ""}`]);
      if (s.uniqueItems) {
        const seen = new Set();
        for (const x of v) { const key = JSON.stringify(x); if (seen.has(key)) out.push([at, `lists ${key} twice`]); seen.add(key); }
      }
      if (s.items) v.forEach((x, i) => walk(s.items, x, `${at}/${i}`, out));
    }
    if (typeOf(v) === "object") {
      for (const r of s.required || []) if (!(r in v)) out.push([at, `is missing "${r}"`]);
      for (const [k, x] of Object.entries(v)) {
        if (s.properties && k in s.properties) walk(s.properties[k], x, `${at}/${k}`, out);
        else if (s.additionalProperties === false) out.push([at, `has "${k}", which the schema does not allow`]);
      }
    }
    if (s.oneOf) {
      const forms = s.oneOf.map((sub) => { const o = []; walk(sub, v, at, o); return { sub: sub.$ref ? resolve(sub.$ref) : sub, o }; });
      const passed = forms.filter((f) => f.o.length === 0).length;
      if (passed === 0) {
        const sameType = forms.filter((f) => f.sub.type === typeOf(v));
        if (sameType.length === 1) out.push(...sameType[0].o);
        else out.push([at, `matches none of its forms: ${forms.map((f) => f.o[0][1]).join("; ")}`]);
      } else if (passed > 1) out.push([at, "matches more than one form"]);
    }
  }
  return (value) => { const out = []; walk(root, value, "", out); return out; };
}

function locate(list, pointer) {
  const parts = pointer.split("/").slice(1);
  if (parts[0] !== "features" || parts.length < 2) return parts.length ? parts.join("/") : "list";
  const f = Array.isArray(list.features) ? list.features[+parts[1]] : undefined;
  let name = f && typeof f.id === "string" ? f.id : `feature ${+parts[1] + 1}`;
  let rest = parts.slice(2);
  if (rest[0] === "acceptance" && rest.length >= 2) {
    const s = f && Array.isArray(f.acceptance) ? f.acceptance[+rest[1]] : undefined;
    name += s && typeof s.id === "string" ? `.${s.id}` : ` step ${+rest[1] + 1}`;
    rest = rest.slice(2);
  }
  return rest.length ? `${name} ${rest.join("/")}` : name;
}

const schemaFile = readJson(SCHEMA);
if (schemaFile.problem) fatal(`${show(SCHEMA)} ${schemaFile.problem}`);
const checkSchema = schemaChecker(schemaFile.data);
const seedFile = readJson(SEED);
if (seedFile.problem) fatal(`${show(SEED)} ${seedFile.problem}`);
let terms;
try { terms = JSON.parse(fs.readFileSync(TERMS, "utf8")).terms; } catch { fatal(`${show(TERMS)} cannot be read`); }

const listFiles = fs.existsSync(FEATURES)
  ? fs.readdirSync(FEATURES).filter((f) => f.endsWith(".json")).sort().map((f) => path.join(FEATURES, f))
  : [];
const named = process.argv.slice(2).map((a) => path.resolve(a));
const toCheck = named.length ? named : listFiles;
if (toCheck.length === 0) fatal("no feature lists found");

const checked = [];
for (const file of toCheck) {
  const r = readJson(file);
  if (r.problem) { error(show(file), r.problem); continue; }
  checked.push({ file, where: show(file), list: r.data });
}
const checkedModules = new Set(checked.map((c) => c.list && c.list.module));
const references = [];
for (const file of listFiles) {
  if (toCheck.includes(file)) continue;
  const r = readJson(file);
  if (!r.problem && r.data && !checkedModules.has(r.data.module)) references.push({ file, where: show(file), list: r.data });
}

const featuresOf = (entry) =>
  entry.list && Array.isArray(entry.list.features) ? entry.list.features.filter((f) => f && typeof f === "object") : [];
const stepsOf = (f) => (Array.isArray(f.acceptance) ? f.acceptance.filter((s) => s && typeof s === "object") : []);
const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);

const vocabulary = new Set([...PLACES, ...CALENDAR]);
const addTokens = (text) => {
  for (const token of String(text).split(/\s+/)) {
    const t = token.replace(/[.,;:]+$/, "");
    if (/^[A-Z]/.test(t)) vocabulary.add(t);
  }
};
(function collect(v) {
  if (typeof v === "string") addTokens(v);
  else if (Array.isArray(v)) v.forEach(collect);
  else if (v && typeof v === "object") Object.values(v).forEach(collect);
})([seedFile.data.boot, seedFile.data.cast]);
for (const term of Object.keys(terms)) addTokens(term);
const knownWord = (t) => vocabulary.has(t) || (t.endsWith("s") && vocabulary.has(t.slice(0, -1)));

function unknownNames(text) {
  if (typeof text !== "string") return [];
  const plain = text
    .replace(/\S+@\S+/g, " ")
    .replace(/(^|[\s(])'[^']*'(?![\p{L}\p{N}])/gu, "$1 ");
  const unknown = [];
  for (const [t] of plain.matchAll(/[A-Z][\p{L}\p{N}]*(?:-[\p{L}\p{N}]+)*/gu)) {
    if (knownWord(t) || /^[A-Z][A-Z0-9]+$/.test(t)) continue;
    if (t.includes("-") && knownWord(t.split("-")[0])) continue;
    unknown.push(t);
  }
  return unknown;
}

const defined = new Map();
for (const entry of [...checked, ...references]) {
  for (const f of featuresOf(entry)) {
    if (typeof f.id !== "string") continue;
    if (defined.has(f.id)) {
      if (checked.includes(entry)) error(entry.where, `${f.id} is defined twice (also in ${defined.get(f.id).entry.where})`);
      continue;
    }
    defined.set(f.id, { f, entry });
  }
}
const dependsOnOf = (id) => (defined.has(id) ? strings(defined.get(id).f.dependsOn) : []);
const guaranteedBy = (id) => {
  const seen = new Set();
  const visit = (x) => { for (const d of dependsOnOf(x)) if (!seen.has(d)) { seen.add(d); visit(d); } };
  visit(id);
  return seen;
};

const waiting = new Map();
const noteWaiting = (id, what) => {
  if (defined.has(id)) return;
  const w = waiting.get(id) || { features: 0, steps: 0 };
  w[what]++;
  waiting.set(id, w);
};

for (const entry of checked) {
  const { list, where } = entry;
  for (const [at, message] of checkSchema(list)) error(where, `${locate(list || {}, at)} ${message}`);
  if (!list || typeof list !== "object") continue;
  const module = typeof list.module === "string" ? list.module : "";
  if (module && path.basename(entry.file) !== `${module}.json`) error(where, `module "${module}" does not match the file name`);

  for (const f of featuresOf(entry)) {
    if (typeof f.id !== "string") continue;
    if (module && !f.id.startsWith(module + ".")) error(where, `${f.id} does not start with "${module}."`);
    const steps = stepsOf(f);
    const kinds = new Set(steps.map((s) => s.kind));
    for (const k of REQUIRED_KINDS) if (!kinds.has(k)) error(where, `${f.id} has no ${k} step`);
    const surfaces = strings(f.surfaces);
    for (const d of strings(f.dependsOn)) {
      if (d === f.id) error(where, `${f.id} depends on itself`);
      noteWaiting(d, "features");
    }
    const guaranteed = guaranteedBy(f.id);

    steps.forEach((s, i) => {
      const sid = `${f.id}.${s.id}`;
      if (s.id !== `ac${i + 1}`) error(where, `${f.id} step ${i + 1} is ${s.id}, expected ac${i + 1}`);

      for (const link of typeof s.test === "string" ? [s.test] : strings(s.test)) {
        const [file, fragment] = link.split("#");
        if (fragment !== `${f.id}.${s.id}`) error(where, `${sid} test points at #${fragment}, expected #${f.id}.${s.id}`);
        if (module && !file.startsWith(`acceptance/${module}/`)) error(where, `${sid} test ${file} is outside acceptance/${module}/`);
      }

      if (typeof s.as === "string") {
        const hit = PRINCIPALS_IN_AS.find(([re]) => re.test(s.as));
        const read = hit ? hit[1] : "user";
        if (read !== (s.principal || "user")) {
          error(where, s.principal
            ? `${sid} principal is ${s.principal}, but "as" reads as ${read}`
            : `${sid} "as" reads as ${read}; add "principal": "${read}"`);
        }
      }

      const said = SURFACES_IN_TEXT.filter(([re]) => re.test(`${s.as} ${s.when}`)).map(([, surface]) => surface);
      if (s.via && !surfaces.includes(s.via)) error(where, `${sid} via ${s.via} is not one of the feature's surfaces`);
      if (said.length === 1 && s.via !== said[0]) error(where, `${sid} names the ${said[0]} surface in "as" or "when"; set "via": "${said[0]}"`);
      if (said.length > 1 && s.via) error(where, `${sid} names several surfaces (${said.join(", ")}), so it takes no "via"`);
      if (said.length === 0 && s.via) error(where, `${sid} has "via": "${s.via}", but its "as" and "when" name no surface; say it there too`);

      if (s.approval === true && !/\b(wait|waits|waiting|until|unless)\b/.test(String(s.then))) {
        error(where, `${sid} has "approval": true, but "then" does not end waiting for a person`);
      }

      for (const n of strings(s.needs)) {
        if (n === f.id) error(where, `${sid} needs its own feature`);
        else if (guaranteed.has(n)) error(where, `${sid} needs ${n}, which dependsOn already guarantees; remove it`);
        noteWaiting(n, "steps");
      }

      for (const field of ["as", "given", "when", "then"]) {
        for (const name of new Set(unknownNames(s[field]))) {
          error(where, `${sid} ${field} names "${name}", which is neither a seed name nor a glossary word; use one from acceptance/seed.json or add it there`);
        }
      }
    });
  }

  fs.readFileSync(entry.file, "utf8").split("\n").forEach((line, n) => {
    for (const [re, why] of DENY) if (re.test(line)) error(where, `line ${n + 1} ${why}: ${line.trim().slice(0, 100)}`);
  });
}

const state = new Map();
const reported = new Set();
const visit = (id, trail) => {
  if (state.get(id) === 2 || !defined.has(id)) return;
  if (state.get(id) === 1) {
    const cycle = [...trail.slice(trail.indexOf(id)), id];
    const key = [...new Set(cycle)].sort().join(",");
    const owner = cycle.map((x) => defined.get(x).entry).find((e) => checked.includes(e));
    if (owner && !reported.has(key)) { reported.add(key); error(owner.where, `dependency cycle ${cycle.join(" -> ")}`); }
    return;
  }
  state.set(id, 1);
  for (const d of dependsOnOf(id)) visit(d, [...trail, id]);
  state.set(id, 2);
};
for (const id of defined.keys()) visit(id, []);

const INDEX_JSON = path.join(ROOT, "acceptance", "contracts", "index.json");
const CONTRACTS = path.join(ROOT, "acceptance", "contracts");
const ACCEPTANCE = path.join(ROOT, "acceptance");
const indexFile = readJson(INDEX_JSON);
if (indexFile.problem) fatal(`${show(INDEX_JSON)} ${indexFile.problem}`);
checkToolIndex(indexFile.data);

function editDistance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const kept = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = kept;
    }
  }
  return row[b.length];
}

function checkToolIndex(index) {
  const where = show(INDEX_JSON);
  const tools = index && typeof index.tools === "object" && index.tools ? index.tools : {};
  const inScope = new Set(strings(index && index.lists));
  const renamed = index && typeof index.renamed === "object" && index.renamed ? index.renamed : {};
  const known = (name) => Object.prototype.hasOwnProperty.call(tools, name);
  const hint = (name) => {
    if (Object.prototype.hasOwnProperty.call(renamed, name)) return `; it was renamed to ${renamed[name]}`;
    const close = Object.keys(tools).map((t) => [t, editDistance(name, t)]).filter(([, d]) => d <= 3).sort((a, b) => a[1] - b[1]).slice(0, 2);
    return close.length ? `; did you mean ${close.map(([t]) => t).join(" or ")}?` : "; add it to the index with its owning module, or use an indexed tool";
  };

  const CLASSES = ["read", "reversible", "compensatable", "irreversible"];
  for (const [name, t] of Object.entries(tools)) {
    if (!/^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$/.test(name)) error(where, `tool "${name}" is not a dotted lower-case name`);
    if (!t || typeof t !== "object") { error(where, `${name} is not an object`); continue; }
    if (typeof t.module !== "string" || !/^[a-z][a-z0-9-]*$/.test(t.module)) error(where, `${name} has no owning module`);
    if (!Number.isInteger(t.stage) || t.stage < 2 || t.stage > 8) error(where, `${name} stage must be a whole number from 2 to 8`);
    if (typeof t.purpose !== "string" || t.purpose.length === 0 || t.purpose.length > 200) error(where, `${name} needs a purpose of at most 200 characters`);
    if (!CLASSES.includes(t.actionClass)) error(where, `${name} actionClass must be one of ${CLASSES.join(", ")}`);
    if ((t.access === "read") !== (t.actionClass === "read") || !["read", "write"].includes(t.access)) error(where, `${name} access and actionClass disagree`);
    for (const c of strings(t.calls)) if (!known(c)) error(where, `${name} calls ${c}, which is not in the index`);
    for (const old of strings(t.renamedFrom)) if (renamed[old] !== name) error(where, `${name} says it was ${old}, but "renamed" does not map ${old} to it`);
  }
  for (const [old, now] of Object.entries(renamed)) {
    if (known(old)) error(where, `renamed name ${old} is still a tool`);
    if (!known(now)) error(where, `${old} is renamed to ${now}, which is not in the index`);
  }
  for (const m of inScope) if (!listFiles.some((f) => path.basename(f) === `${m}.json`)) error(where, `lists names ${m}, which has no feature list`);

  const namedBy = new Map();
  for (const entry of [...checked, ...references]) {
    const scoped = entry.list && inScope.has(entry.list.module);
    for (const f of featuresOf(entry)) {
      for (const name of strings(f.tools)) {
        if (known(name)) { if (!namedBy.has(name)) namedBy.set(name, []); namedBy.get(name).push(f.id); }
        if (!checked.includes(entry)) continue;
        if (Object.prototype.hasOwnProperty.call(renamed, name)) error(entry.where, `${f.id} names tool ${name}, which was renamed to ${renamed[name]}`);
        else if (scoped && !known(name)) error(entry.where, `${f.id} names tool ${name}, which is not in ${where}${hint(name)}`);
      }
    }
  }
  if (checked.length === listFiles.length) {
    for (const [name, t] of Object.entries(tools)) {
      const actual = (namedBy.get(name) || []).slice().sort();
      const said = strings(t.features).slice().sort();
      if (JSON.stringify(actual) !== JSON.stringify(said)) error(where, `${name} features should be ${JSON.stringify(actual)}`);
    }
  }

  const contractFiles = fs.existsSync(CONTRACTS) ? fs.readdirSync(CONTRACTS).filter((f) => f.endsWith(".ts")) : [];
  for (const file of contractFiles) {
    const text = fs.readFileSync(path.join(CONTRACTS, file), "utf8");
    for (const m of text.matchAll(/\bname: '([^']+)'/g)) {
      if (!known(m[1])) error(show(path.join(CONTRACTS, file)), `contract ${m[1]} is not in ${where}${hint(m[1])}`);
    }
  }
  const specs = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (!e.name.startsWith("_") && e.name !== "contracts") walk(p); }
      else if (e.name.endsWith(".spec.ts")) specs.push(p);
    }
  };
  if (fs.existsSync(ACCEPTANCE)) walk(ACCEPTANCE);
  for (const file of specs) {
    const text = fs.readFileSync(file, "utf8");
    const uses = text.match(/export const uses\b[^=]*=\s*\{([\s\S]*?)\n\};/);
    if (!uses) continue;
    for (const list of uses[1].matchAll(/\[([^\]]*)\]/g)) {
      for (const m of list[1].matchAll(/['"]([^'"]+)['"]/g)) {
        if (!known(m[1])) error(show(file), `uses names tool ${m[1]}, which is not in ${where}${hint(m[1])}`);
      }
    }
  }
}

const tally = (values) => values.reduce((t, v) => ((t[v] = (t[v] || 0) + 1), t), {});
for (const entry of checked) {
  const features = featuresOf(entry);
  const steps = features.flatMap(stepsOf);
  console.log(`${entry.where}: features ${features.length}, steps ${steps.length}`);
  console.log(`  steps by kind ${JSON.stringify(tally(steps.map((s) => s.kind)))}`);
  console.log(`  steps by principal ${JSON.stringify(tally(steps.map((s) => s.principal || "user")))}`);
  console.log(`  steps with via ${JSON.stringify(tally(steps.filter((s) => s.via).map((s) => s.via)))}, ending in approval ${steps.filter((s) => s.approval === true).length}, with needs ${steps.filter((s) => strings(s.needs).length).length}`);
  console.log(`  surfaces ${JSON.stringify(tally(features.flatMap((f) => strings(f.surfaces))))}`);
  console.log(`  longest behaviour ${features.reduce((m, f) => Math.max(m, String(f.behaviour || "").length), 0)} of 600`);
}
for (const [id, w] of [...waiting].sort(([a], [b]) => a.localeCompare(b))) {
  const parts = [w.features && `${w.features} feature${w.features > 1 ? "s" : ""}`, w.steps && `${w.steps} step${w.steps > 1 ? "s" : ""}`].filter(Boolean);
  console.log(`INFO  ${id} is in no list yet, so it counts as not passing; waiting on it: ${parts.join(", ")}`);
}
console.log(errorCount ? `FAIL ${errorCount} error${errorCount > 1 ? "s" : ""}` : "PASS");
process.exit(errorCount ? 1 : 0);
