#!/usr/bin/env node
// The service-binding and Queue allow-list check (docs/BUILD_PLAN.md step 3, infra/CLAUDE.md,
// D-057, D-058). Finds every Wrangler config in the repository and fails on:
//   - a Wrangler config anywhere but a known Worker folder, or not named wrangler.jsonc
//     (wrangler.json, wrangler.toml and wrangler.<x>.jsonc are refused, so none can hide);
//   - a Worker whose `name` is not heydovo-<its folder> (heydovo-<folder>-<env> in env blocks),
//     a service folder outside services/, or two Workers claiming one name;
//   - a service binding to a guarded service (REQUIRED_GUARDED below and every service the
//     allow-list guards) that names no entrypoint or one the Worker is not listed for in
//     infra/bindings/allow-list.json, a binding to a heydovo Worker this check does not know, and
//     any binding whose environment is not the block's own (staging binds staging);
//   - any other reference to a guarded Worker (a Durable Object or Workflow `script_name`), and
//     `unsafe` bindings;
//   - a queue that is not ours (heydovo-<env>-…) or not in the block's environment; a producer on
//     a dead-letter queue, or on a private lane or the re-check queue from anyone but their
//     sender; a consumer on another service's inbox, lane or dead-letter queue, a re-check
//     consumer other than auth-security; a consumer without a dead-letter queue, or with one that
//     is not its own;
//   - any config key not on this check's list (KNOWN_KEYS: so `previews`, `tail_consumers`,
//     `dispatch_namespaces`, `unsafe`, `legacy_env` and future keys are refused until a rule is
//     added), a `script_name` naming any Worker but itself, two configs deploying one name,
//     `__proto__` keys, sections of an unexpected shape (comments end at a carriage return or a
//     newline, as in Wrangler);
//   - `workers_dev` or `preview_urls` not set to false (no *.workers.dev address); a route not
//     listed for the Worker and environment under `routes` (internal services have none); a
//     service binding with any key but binding, service and entrypoint (no `props`);
//   - a KV namespace, R2 bucket, Hyperdrive config or Secrets Store secret in an env block that is
//     not listed for this Worker under `resources`, and a real-looking one at the top level, which
//     is local development (made-up ids only);
//   - a rate limiting binding (`ratelimits`, D-080) whose name is not listed for its Worker under
//     `ratelimits`, that is not exactly { name, namespace_id, simple: { limit, period } } (a numeric
//     namespace id, a whole positive limit, a period of 10 or 60 seconds), whose limit and period
//     are not the ones the allow-list pins for that name, or whose namespace id is used twice
//     (staging and production share one account, so ids are unique across them); and a Worker whose
//     allow-list pins rate limits but whose config section (the top level, each env block: Wrangler
//     does not inherit bindings) leaves one out, or has no `ratelimits` at all;
//   - `.wrangler/deploy/config.json`, `wrangler.config.ts` or `cloudflare.config.ts` anywhere;
//   - in any file git holds (Markdown aside; each command of a chain on its own, comment lines
//     skipped): Wrangler run with another config, name, route or domain, a queue consumer
//     change, a deploy without --env after it, arguments in a shell variable or a GitHub
//     expression (bar fixed ones), wrangler-action, or
//     Wrangler started from code. This scan is a backstop that catches the plain forms; the
//     control is that only the deploy workflow holds the deploy token (infra/CLAUDE.md).
// Usage: node scripts/check-bindings.mjs [repository root]. Exits 1 and lists every problem.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ENVIRONMENTS = ["staging", "prod"];
/** Always guarded, whatever the allow-list says (an entry removed from it cannot unguard one). */
const REQUIRED_GUARDED = [
  "wallet-payments-service",
  "auth-security-service",
  "messaging-gateway",
  "notification-service",
  "r2-backup",
  "user-service",
  "vendor-service",
  "admin-service",
];
const APPS = ["secure-pages", "vendor-portal", "admin-portal", "website"];
const SKIP_DIRS = new Set(["node_modules", ".git"]);
/** The keys a service binding may have: `props` or a legacy `environment` would change what the callee sees. */
const SERVICE_BINDING_KEYS = new Set(["binding", "service", "entrypoint"]);
/** What a real Cloudflare id looks like; local development uses made-up ones. */
const REAL_ID = /^[0-9a-f]{32}$/i;
/** Config keys a Worker may use (top level, and in env blocks except `env`). Anything else fails. */
const KNOWN_KEYS = new Set([
  "$schema",
  "name",
  "main",
  "compatibility_date",
  "compatibility_flags",
  "observability",
  "send_metrics",
  "workers_dev",
  "preview_urls",
  "vars",
  "env",
  "routes",
  "placement",
  "limits",
  "upload_source_maps",
  "triggers",
  "assets",
  "services",
  "queues",
  "kv_namespaces",
  "r2_buckets",
  "hyperdrive",
  "durable_objects",
  "migrations",
  "workflows",
  "analytics_engine_datasets",
  "ai",
  "images",
  "secrets_store_secrets",
  "version_metadata",
  "send_email",
  "ratelimits",
]);
/** Never-deployed Workers used only by tests: checked like the rest, but not named heydovo-*. */
const TEST_WORKERS = { "packages/sdk/test/workers/wrangler.jsonc": "sdk-rpc-probe" };

/** Parses JSON with comments and trailing commas as Wrangler does, refusing what it cannot be sure of. */
export function parseJsonc(text) {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === "\\") {
        out += text[i + 1] ?? "";
        i += 1;
      } else if (ch === '"') {
        inString = false;
      }
    } else if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === "/" && text[i + 1] === "/") {
      // Wrangler ends a line comment at a carriage return as well as a newline.
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i += 1;
      out += "\n";
    } else if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end === -1) throw new Error("unterminated comment");
      i = end + 1;
    } else {
      out += ch;
    }
  }
  return JSON.parse(removeTrailingCommas(out), (key, value) => {
    if (key === "__proto__") throw new Error("a __proto__ key");
    return value;
  });
}

function removeTrailingCommas(text) {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === "\\") {
        out += text[i + 1] ?? "";
        i += 1;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j += 1;
      if (text[j] === "}" || text[j] === "]") continue;
    }
    out += ch;
  }
  return out;
}

/** Every file that looks like a Wrangler config, anywhere in the repository. */
export function findWranglerFiles(root) {
  const found = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (SKIP_DIRS.has(name)) continue;
      const path = join(dir, name);
      const stats = statSync(path);
      if (stats.isDirectory()) walk(path);
      else if (/^wrangler.*\.(json|jsonc|toml)$/.test(name)) found.push(path);
      else if (/^(wrangler|cloudflare)\.config\.[cm]?[jt]s$/.test(name)) found.push(path);
      else if (
        name === "config.json" &&
        basename(dir) === "deploy" &&
        basename(dirname(dir)) === ".wrangler"
      ) {
        found.push(path);
      }
    }
  };
  walk(root);
  return found.sort();
}

/** Who a config belongs to, from where it is; undefined if it is not a place a Worker may live. */
function ownerOf(file, root, services) {
  const rel = relative(root, file).split(sep).join("/");
  if (Object.hasOwn(TEST_WORKERS, rel)) return { owner: `test:${TEST_WORKERS[rel]}`, test: true };
  if (basename(file) !== "wrangler.jsonc") return undefined;
  const parts = rel.split("/");
  if (parts.length !== 3 && parts.length !== 4) return undefined;
  if (parts.length === 3 && parts[0] === "services" && services.has(parts[1])) {
    return { owner: parts[1] };
  }
  if (parts.length === 3 && parts[0] === "apps" && APPS.includes(parts[1]))
    return { owner: parts[1] };
  if (parts.length === 3 && parts[0] === "templates") return { owner: `${parts[1]}-template` };
  if (
    parts.length === 4 &&
    parts[0] === "infra" &&
    parts[1] === "workers" &&
    !services.has(parts[2]) &&
    !APPS.includes(parts[2]) &&
    !ENVIRONMENTS.some((env) => parts[2].endsWith(`-${env}`))
  ) {
    return { owner: parts[2] };
  }
  return undefined;
}

/** "heydovo-wallet-payments-service-staging" → { worker, env: "staging" }; undefined if not ours. */
export function workerFromName(name, known) {
  if (typeof name !== "string" || !name.startsWith("heydovo-")) return undefined;
  const rest = name.slice("heydovo-".length);
  if (known.has(rest)) return { worker: rest, env: "local" };
  for (const env of ENVIRONMENTS) {
    const base = rest.slice(0, -env.length - 1);
    if (rest.endsWith(`-${env}`) && known.has(base)) return { worker: base, env };
  }
  return null;
}

/**
 * What a queue name means: "heydovo-<env>-<service>[-from-<sender>][-dlq]" or
 * "heydovo-<env>-secret-recheck[-dlq]", env being local, staging or prod.
 */
export function parseQueue(name, services) {
  const match = /^heydovo-(local|staging|prod)-(.+)$/.exec(typeof name === "string" ? name : "");
  if (!match) return { kind: "foreign" };
  const env = match[1];
  let rest = match[2];
  const deadLetter = rest.endsWith("-dlq");
  if (deadLetter) rest = rest.slice(0, -"-dlq".length);
  if (rest === "secret-recheck") return { kind: "secret-recheck", env, deadLetter };
  const lane = /^(.+)-(from-auth-security|from-wallet|from-vendor)$/.exec(rest);
  if (lane && services.has(lane[1])) {
    return { kind: "lane", receiver: lane[1], lane: lane[2], env, deadLetter };
  }
  if (services.has(rest)) return { kind: "inbox", receiver: rest, env, deadLetter };
  return { kind: "unknown", env, deadLetter };
}

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const listed = (record, key) => (Object.hasOwn(record, key) ? record[key] : []);

/** Each place a config can declare bindings: the top level (local) and every env block. */
function sections(config, problem) {
  const out = [["(top level)", "local", config]];
  if (config.env === undefined) return out;
  if (!isObject(config.env)) {
    problem("(top level)", "`env` is not an object");
    return out;
  }
  for (const [env, block] of Object.entries(config.env)) {
    if (!ENVIRONMENTS.includes(env)) problem(`env.${env}`, `unknown environment ${env}`);
    else if (!isObject(block)) problem(`env.${env}`, "is not an object");
    else if (block.env !== undefined) problem(`env.${env}`, "has an `env` of its own");
    else out.push([`env.${env}`, env, block]);
  }
  return out;
}

/** Every value under a key named `script_name` (Durable Objects, Workflows), and any `unsafe`. */
function crossWorkerReferences(value, path = []) {
  const found = [];
  if (Array.isArray(value)) {
    value.forEach((item, i) => found.push(...crossWorkerReferences(item, [...path, i])));
  } else if (isObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (key === "unsafe") found.push({ kind: "unsafe", path: [...path, key] });
      else if (key === "script_name")
        found.push({ kind: "script_name", path: [...path, key], value: item });
      else if (key !== "env") found.push(...crossWorkerReferences(item, [...path, key]));
    }
  }
  return found;
}

/** Workers rate limiting (D-080): the only keys, and the periods Cloudflare offers. */
const RATELIMIT_KEYS = new Set(["name", "namespace_id", "simple"]);
const RATELIMIT_PERIODS = new Set([10, 60]);

function checkRatelimits({ owner, env, block, allow, namespaces, problem }) {
  // { NAME: { limit, period } }: the only names this Worker may declare, each with its pinned values.
  const allowed =
    allow.ratelimits !== undefined && Object.hasOwn(allow.ratelimits, owner)
      ? allow.ratelimits[owner]
      : {};
  const required = isObject(allowed) ? Object.keys(allowed) : [];
  if (block.ratelimits === undefined) {
    // A Worker the allow-list gives rate limits must declare them: without them it cannot limit.
    for (const name of required)
      problem(`rate limit ${name} is missing (pinned on the allow-list)`);
    return;
  }
  if (!Array.isArray(block.ratelimits)) {
    problem("`ratelimits` is not a list");
    return;
  }
  const names = new Set();
  for (const entry of block.ratelimits) {
    if (!isObject(entry) || typeof entry.name !== "string") {
      problem("a rate limiting binding without a name");
      continue;
    }
    const { name } = entry;
    for (const key of Object.keys(entry)) {
      if (!RATELIMIT_KEYS.has(key)) problem(`rate limit ${name}: \`${key}\` is not allowed`);
    }
    const pinned = isObject(allowed) && Object.hasOwn(allowed, name) ? allowed[name] : undefined;
    if (!isObject(pinned)) {
      problem(`${owner} may not bind rate limit ${name} (not on the allow-list)`);
    }
    if (names.has(name)) problem(`rate limit ${name} is declared twice`);
    names.add(name);
    const id = entry.namespace_id;
    if (typeof id !== "string" || !/^[1-9][0-9]{0,9}$/.test(id)) {
      problem(`rate limit ${name}: namespace_id must be a positive whole number, as a string`);
    } else if (namespaces) {
      const key = `${env === "local" ? "local" : "deployed"}:${id}`;
      const other = namespaces.get(key);
      if (other !== undefined)
        problem(`rate limit ${name}: namespace_id ${id} is also used by ${other}`);
      else namespaces.set(key, `${owner} ${name}`);
    }
    const simple = entry.simple;
    if (
      !isObject(simple) ||
      Object.keys(simple).some((key) => key !== "limit" && key !== "period") ||
      !Number.isInteger(simple.limit) ||
      simple.limit < 1 ||
      !RATELIMIT_PERIODS.has(simple.period)
    ) {
      problem(
        `rate limit ${name}: simple must be { limit: a whole number from 1, period: 10 or 60 }`,
      );
    } else if (
      isObject(pinned) &&
      (simple.limit !== pinned.limit || simple.period !== pinned.period)
    ) {
      problem(
        `rate limit ${name}: must be ${String(pinned.limit)} per ${String(pinned.period)} s, as the allow-list pins it`,
      );
    }
  }
  for (const name of required) {
    if (!names.has(name)) problem(`rate limit ${name} is missing (pinned on the allow-list)`);
  }
}

export function checkConfig({
  owner,
  test,
  file,
  config,
  allow,
  services,
  workers,
  deployed,
  namespaces,
}) {
  const problems = [];
  const problem = (section, text) => problems.push(`${file} (${section}): ${text}`);

  if (!isObject(config)) {
    problem("(top level)", "is not an object");
    return problems;
  }
  for (const [section, env, block] of sections(config, problem)) {
    const expectedName = test
      ? owner.slice("test:".length)
      : env === "local"
        ? `heydovo-${owner}`
        : `heydovo-${owner}-${env}`;
    // An env block without a name gets "<top-level name>-<env>" from Wrangler.
    const name = section === "(top level)" ? config.name : (block.name ?? `${config.name}-${env}`);
    if (name !== expectedName) problem(section, `name must be ${expectedName}`);
    if (deployed) {
      if (deployed.has(name)) problem(section, `${name} is also deployed by ${deployed.get(name)}`);
      else deployed.set(name, file);
    }

    for (const key of Object.keys(block)) {
      if (!KNOWN_KEYS.has(key) || (key === "env" && section !== "(top level)")) {
        problem(section, `\`${key}\` is not on this check's list of config keys`);
      }
    }
    // Both default to on, which would give the Worker a public *.workers.dev address.
    if (!test) {
      for (const key of ["workers_dev", "preview_urls"]) {
        if (block[key] !== false) problem(section, `\`${key}\` must be false`);
      }
    }
    if (block.routes !== undefined) {
      const allowed = allow.routes?.[owner]?.[env] ?? [];
      if (!Array.isArray(block.routes)) problem(section, "`routes` is not a list");
      for (const route of Array.isArray(block.routes) ? block.routes : []) {
        const pattern = typeof route === "string" ? route : route?.pattern;
        if (section === "(top level)" || !allowed.includes(pattern)) {
          problem(section, `route ${pattern} is not on the allow-list for ${owner} in ${env}`);
        }
      }
    }
    for (const reference of crossWorkerReferences(block)) {
      if (reference.kind === "unsafe") {
        problem(section, "`unsafe` bindings are not allowed");
        continue;
      }
      // Another Worker's Durable Object or Workflow is that Worker's data (golden rule 3).
      if (reference.value !== name) {
        problem(section, `${reference.path.join(".")} names ${reference.value}, not this Worker`);
      }
    }

    const bindings = block.services ?? [];
    if (!Array.isArray(bindings)) problem(section, "`services` is not a list");
    for (const binding of Array.isArray(bindings) ? bindings : []) {
      if (!isObject(binding) || typeof binding.service !== "string") {
        problem(section, "a service binding without a service name");
        continue;
      }
      for (const key of Object.keys(binding)) {
        if (!SERVICE_BINDING_KEYS.has(key)) {
          problem(
            section,
            `binding ${binding.binding}: \`${key}\` is not allowed on a service binding`,
          );
        }
      }
      const target = workerFromName(binding.service, workers);
      if (target === null) {
        problem(section, `binding ${binding.binding} to unknown Worker ${binding.service}`);
        continue;
      }
      if (target === undefined) {
        problem(
          section,
          `binding ${binding.binding} to ${binding.service}, which is not a Hey Dovo Worker`,
        );
        continue;
      }
      if (target.env !== env) {
        problem(section, `binding ${binding.binding} reaches ${binding.service}, outside ${env}`);
      }
      if (!Object.hasOwn(allow.guarded, target.worker)) continue;
      if (typeof binding.entrypoint !== "string" || binding.entrypoint === "") {
        problem(section, `binding ${binding.binding} to ${target.worker} names no entrypoint`);
      } else if (!listed(allow.guarded[target.worker], binding.entrypoint).includes(owner)) {
        problem(section, `${owner} may not bind ${target.worker} entrypoint ${binding.entrypoint}`);
      }
    }

    problems.push(...checkResources({ owner, env, section, file, block, allow, services }));
    checkRatelimits({
      owner,
      env,
      block,
      allow,
      namespaces,
      problem: (text) => problem(section, text),
    });

    // send_email (D-061): only listed Workers, and never with an address in the config (the
    // repository is public; a recipient is a Worker secret).
    if (block.send_email !== undefined) {
      if (!Array.isArray(block.send_email)) problem(section, "`send_email` is not a list");
      else if (!(allow.send_email ?? []).includes(owner))
        problem(section, `${owner} may not send email`);
      for (const entry of Array.isArray(block.send_email) ? block.send_email : []) {
        if (!isObject(entry) || Object.keys(entry).some((key) => key !== "name")) {
          problem(
            section,
            "a send_email binding may have only a `name` (no addresses in the config)",
          );
        }
      }
    }

    const queues = block.queues ?? {};
    if (!isObject(queues)) {
      problem(section, "`queues` is not an object");
      continue;
    }
    for (const key of Object.keys(queues)) {
      if (key !== "producers" && key !== "consumers") problem(section, `unknown queues.${key}`);
    }
    const ours = (name, role) => {
      const queue = parseQueue(name, services);
      if (queue.kind === "foreign")
        problem(section, `${role} on ${name}, which is not a Hey Dovo queue`);
      else if (queue.kind === "unknown") problem(section, `${role} on unknown queue ${name}`);
      else if (queue.env !== env) problem(section, `${role} on ${name}, outside ${env}`);
      else return queue;
      return undefined;
    };
    const producers = queues.producers ?? [];
    if (!Array.isArray(producers)) problem(section, "`queues.producers` is not a list");
    for (const producer of Array.isArray(producers) ? producers : []) {
      const queue = ours(producer?.queue, "producer");
      if (!queue) continue;
      if (queue.deadLetter) {
        problem(section, `producer on dead-letter queue ${producer.queue}`);
      } else if (queue.kind === "lane" && !allow.queues.senders[queue.lane].includes(owner)) {
        problem(section, `${owner} may not send to private lane ${producer.queue}`);
      } else if (
        queue.kind === "secret-recheck" &&
        !allow.queues.senders["secret-recheck"].includes(owner)
      ) {
        problem(section, `${owner} may not send to ${producer.queue}`);
      }
    }
    const consumers = queues.consumers ?? [];
    if (!Array.isArray(consumers)) problem(section, "`queues.consumers` is not a list");
    for (const consumer of Array.isArray(consumers) ? consumers : []) {
      const queue = ours(consumer?.queue, "consumer");
      if (!queue) continue;
      const mayConsume =
        queue.kind === "secret-recheck"
          ? allow.queues.consumers["secret-recheck"].includes(owner)
          : queue.receiver === owner;
      if (!mayConsume) problem(section, `${owner} may not consume ${consumer.queue}`);
      const dead = consumer.dead_letter_queue;
      if (queue.deadLetter) {
        if (dead !== undefined)
          problem(section, `${consumer.queue} is a dead-letter queue and may not have one`);
        continue;
      }
      if (dead === undefined) {
        problem(section, `${consumer.queue} has no dead-letter queue`);
        continue;
      }
      const target = ours(dead, "dead-letter link");
      if (!target) continue;
      const own =
        target.deadLetter &&
        (queue.kind === "secret-recheck"
          ? target.kind === "secret-recheck"
          : target.kind === "inbox" && target.receiver === queue.receiver);
      if (!own)
        problem(
          section,
          `${consumer.queue} must dead-letter into its own dead-letter queue, not ${dead}`,
        );
    }
  }
  return problems;
}

/** KV, R2, Hyperdrive and Secrets Store bindings: real resources only for their listed owners. */
function checkResources({ owner, env, section, file, block, allow, services }) {
  const problems = [];
  const problem = (text) => problems.push(`${file} (${section}): ${text}`);
  const resources = allow.resources ?? {};
  // [kind, the key the allow-list uses, whether a binding looks like a real resource]
  const kinds = [
    ["kv_namespaces", (b) => b?.id, (b) => REAL_ID.test(b.id)],
    ["r2_buckets", (b) => b?.bucket_name, (b) => b.bucket_name.startsWith("heydovo-")],
    ["hyperdrive", (b) => b?.id, (b) => REAL_ID.test(b.id)],
    [
      "secrets_store_secrets",
      (b) => (b ? `${b.store_id}/${b.secret_name}` : undefined),
      (b) => REAL_ID.test(String(b.store_id)),
    ],
  ];
  for (const [kind, keyOf, looksReal] of kinds) {
    const list = block[kind] ?? [];
    if (!Array.isArray(list)) {
      problem(`\`${kind}\` is not a list`);
      continue;
    }
    const known = resources[kind] ?? {};
    for (const binding of list) {
      const key = keyOf(binding);
      if (typeof key !== "string" || key === "") {
        problem(`a ${kind} binding without an id or name`);
        continue;
      }
      // The top level is local development: made-up ids only, so a deploy that forgot --env
      // cannot reach a real resource. A deployed environment binds only what the allow-list knows.
      if (env === "local") {
        if (looksReal(binding)) problem(`${kind} ${key} looks real; the top level is local only`);
        continue;
      }
      if (!Object.hasOwn(known, key)) {
        problem(`${kind} ${key} is not on the allow-list`);
        continue;
      }
      // Staging and prod share one account: a resource's name says whose it is (secrets excepted).
      const name = kind === "r2_buckets" ? key : known[key].name;
      if (kind !== "secrets_store_secrets" && !String(name).startsWith(`heydovo-${env}-`)) {
        problem(`${kind} ${key} is not a ${env} resource`);
        continue;
      }
      const boundBy = known[key].bound_by;
      const allowed =
        boundBy === "*" ? services.has(owner) : Array.isArray(boundBy) && boundBy.includes(owner);
      if (!allowed) problem(`${owner} may not bind ${kind} ${key}`);
    }
  }
  return problems;
}

export function checkRepository(root) {
  const allow = JSON.parse(readFileSync(join(root, "infra/bindings/allow-list.json"), "utf8"));
  const services = new Set(
    JSON.parse(readFileSync(join(root, "infra/terraform/modules/platform/services.json"), "utf8")),
  );
  const problems = [];
  for (const required of REQUIRED_GUARDED) {
    if (!isObject(allow.guarded?.[required])) {
      problems.push(
        `allow-list: ${required} must stay guarded (an empty list means nobody may bind it)`,
      );
      allow.guarded = { ...(allow.guarded ?? {}), [required]: {} };
    }
  }
  for (const [target, entrypoints] of Object.entries(allow.guarded)) {
    for (const [entrypoint, binders] of Object.entries(entrypoints)) {
      for (const binder of binders) {
        if (!services.has(binder)) {
          problems.push(`allow-list: ${target} ${entrypoint} lists unknown service ${binder}`);
        }
      }
    }
  }

  const files = findWranglerFiles(root);
  const owners = new Map();
  const deployed = new Map();
  const namespaces = new Map();
  for (const file of files) {
    const found = ownerOf(file, root, services);
    const shown = relative(root, file);
    if (!found) {
      problems.push(
        `${shown}: a Wrangler config outside the Worker folders, or not named wrangler.jsonc`,
      );
      continue;
    }
    if (owners.has(found.owner)) problems.push(`${shown}: a second Worker named ${found.owner}`);
    owners.set(found.owner, { ...found, file, shown });
  }
  const workers = new Set([...services, ...APPS]);
  for (const found of owners.values()) if (!found.test) workers.add(found.owner);

  for (const { owner, test, file, shown } of owners.values()) {
    let config;
    try {
      config = parseJsonc(readFileSync(file, "utf8"));
    } catch (error) {
      problems.push(`${shown}: cannot be read for sure (${error.message})`);
      continue;
    }
    problems.push(
      ...checkConfig({
        owner,
        test,
        file: shown,
        config,
        allow,
        services,
        workers,
        deployed,
        namespaces,
      }),
    );
  }
  problems.push(...checkWranglerOverrides(root));
  return problems;
}

/**
 * Wrangler run in a way this check cannot follow, in any file but Markdown. A backstop for the
 * plain forms only: arguments built at run time can still slip past it, so deploys run only from
 * the deploy workflow, the one place the deploy token is (infra/CLAUDE.md).
 */
export function checkWranglerOverrides(root) {
  const problems = [];
  const before = String.raw`(?:^|[\s"'\[,(=])`;
  // Flags that point Wrangler at another config or Worker, or give it a route or domain.
  const flag = String.raw`(?:-c|--config|--name|--experimental-new-config|--experimentalNewConfig|--dispatch-namespace|--routes?|--domains?)(?=[\s"'=,\])]|$)`;
  // Commands where --name means something else (a Secrets Store secret, a certificate).
  const otherName = /\bwrangler\S*\s+(?:secrets-store|cert)\b/;
  const code = /\.(?:[cm]?[jt]sx?|py)$/;
  // GitHub expressions that are fixed values, not arguments someone can choose.
  const fixedExpression = /\$\{\{\s*github\.(?:sha|run_id|run_number|run_attempt)\s*\}\}/g;
  const deploy = /\bwrangler\S*(?:\s+\S+)*?\s+(?:deploy|versions\s+(?:upload|deploy))\b/;
  const rules = [
    [
      (command) =>
        !otherName.test(command) &&
        new RegExp(String.raw`\bwrangler\b.*?(?:${before}${flag}|${before}-c[^\s"',\])])`).test(
          command,
        ),
      "wrangler with another config, name, route or domain",
    ],
    [(command) => /\bwrangler\b.*?\squeues\s+consumer\b/.test(command), "a queue consumer change"],
    [
      (command) => {
        const found = deploy.exec(command);
        // --env must come after the deploy itself, not in an earlier command or tool.
        // An empty value (`--env=""`, `-e ''`, escaped or substituted quotes) is the top level
        // too (step 17's review), and so is a second --env after a real one.
        // Everything after a standalone `--` is positional to Wrangler, never a flag.
        const after = command
          .slice(found?.index ?? 0)
          .slice(found?.[0].length ?? 0)
          .split(/(?:^|\s)--(?=\s|$)/)[0];
        const flags = after.match(/(?:^|[\s"'])(?:--(?:no-)?env|--?e)(?=[=\s"']|$)/g) ?? [];
        const env = /\s(?:--env|-e)(?:=|\s+)["']?[A-Za-z0-9]/;
        return found && (flags.length !== 1 || !env.test(after));
      },
      "wrangler deploy without --env (the top level is local only)",
    ],
    [
      // A shell variable or a GitHub expression; only a few fixed expressions are read as safe.
      (command) => /\bwrangler\b.*\$/.test(command.replace(fixedExpression, "X")),
      "wrangler with arguments in a variable, which this check cannot read",
    ],
    [
      (command) => /cloudflare\/wrangler-action/.test(command),
      "wrangler-action (deploy only with wrangler in the deploy workflow)",
    ],
  ];
  // In code, Wrangler named as an argument ("wrangler", or a path ending in /wrangler). The one
  // form allowed is packaging a Worker for a real test (D-126 item 2): the call's next argument is
  // the array literal itself, opening with "deploy", "--dry-run", "--outdir", with no second or
  // negated dry-run flag, no --env and no spread anywhere in it. Its other flags (another Worker's
  // --config) only shape the bundle. Anything else is refused.
  const fromCode = /["'`](?:[^"'`\s]*\/)?wrangler["'`]\s*[,)\]]/g;
  const packagingAt = (text, end) => {
    const open = /^\s*,?\s*\[/.exec(text.slice(end, end + 200));
    if (!open) return false;
    // Read the array element by element, knowing strings: a comment, a spread or a nested
    // bracket inside it, or anything but `,` or `)` after it, and it is not the packaging form.
    const elements = [];
    let current = "";
    let depth = 0;
    let i = end + open[0].length;
    for (; i < text.length && i < end + 3000; i++) {
      const c = text[i];
      if (c === '"' || c === "'" || c === "`") {
        let j = i + 1;
        while (j < text.length && text[j] !== c) j += text[j] === "\\" ? 2 : 1;
        current += text.slice(i, j + 1);
        i = j;
      } else if (c === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
        return false;
      } else if (c === "#" && depth === 0 && !current.trim()) {
        return false;
      } else if (c === "[" || c === "{") {
        return false;
      } else if (c === "(") {
        depth++;
        current += c;
      } else if (c === ")") {
        depth--;
        current += c;
      } else if (c === "," && depth === 0) {
        elements.push(current.trim());
        current = "";
      } else if (c === "]" && depth === 0) {
        if (current.trim()) elements.push(current.trim());
        break;
      } else {
        current += c;
      }
    }
    if (text[i] !== "]" || !/^\s*[,)]/.test(text.slice(i + 1, i + 50))) return false;
    const literal = (value) => /^(["'`])[^"'`$\\]*\1$/.test(value) && value.slice(1, -1);
    // A value is one argument whatever it holds (a path or a call building one), never a spread
    // and never a literal flag.
    const plain = (value) => value !== "" && !/\.\.\./.test(value);
    const valueOk = (value) => plain(value) && !/["'`]\s*-|\/["'`]/.test(value);
    if (literal(elements[0]) !== "deploy" || literal(elements[1]) !== "--dry-run") return false;
    if (literal(elements[2]) !== "--outdir" || !valueOk(elements[3] ?? "")) return false;
    // After the out directory, only `--config <value>` pairs.
    for (let k = 4; k < elements.length; k += 2) {
      if (literal(elements[k]) !== "--config" || !valueOk(elements[k + 1] ?? "")) return false;
    }
    return true;
  };
  const fromCodeProblems = (text, python) => {
    const found = [];
    for (const match of text.matchAll(fromCode)) {
      // A comment runs nothing: a `//` line (`#` in Python), or the inside of a block comment
      // that opened at the start of a line and has not closed before the mention.
      const before = text.slice(0, match.index);
      const lineHead = before.slice(before.lastIndexOf("\n") + 1);
      if ((python ? /^\s*#/ : /^\s*\/\//).test(lineHead)) continue;
      const opened = [...before.matchAll(/^\s*\/\*/gm)].at(-1)?.index ?? -1;
      if (!python && opened > before.lastIndexOf("*/")) continue;
      if (packagingAt(text, match.index + match[0].length)) continue;
      const line = text.slice(0, match.index).split("\n").length;
      found.push([line, "Wrangler started from code (deploy only from the deploy workflow)"]);
    }
    return found;
  };
  /** A line whose only Wrangler is an allowed packaging call: the command rules do not apply. */
  const packagingOnly = (command) => {
    const mentions = [...command.matchAll(fromCode)];
    return (
      mentions.length > 0 &&
      mentions.every((m) => packagingAt(command, m.index + m[0].length)) &&
      (command.match(/\bwrangler\b(?!\.jsonc?\b)/g) ?? []).length === mentions.length
    );
  };
  for (const rel of filesToScan(root)) {
    if (/\.md$/i.test(rel) || rel.endsWith("pnpm-lock.yaml")) continue;
    if (rel === "scripts/check-bindings.mjs" || rel === "scripts/check-bindings.test.mjs") continue;
    const path = join(root, rel);
    let stats;
    try {
      stats = statSync(path);
    } catch {
      continue; // listed by git but deleted in the working tree
    }
    if (!stats.isFile() || stats.size > 1_000_000) continue;
    const text = readFileSync(path, "utf8");
    if (text.includes("\u0000")) continue; // binary
    const isCode = code.test(rel);
    for (const [line, command] of commands(text, isCode)) {
      if (isCode && packagingOnly(command)) continue;
      for (const [rule, why] of rules) {
        if (rule(command, rel)) problems.push(`${rel}:${line}: ${why}`);
      }
    }
    if (isCode)
      for (const [line, why] of fromCodeProblems(text, rel.endsWith(".py")))
        problems.push(`${rel}:${line}: ${why}`);
  }
  return [...new Set(problems)];
}

/**
 * Each command in a file, with the line it starts on. A comment line runs nothing and continues
 * nothing; a line ending in a backslash continues on the next; outside code, a trailing # comment
 * is dropped; and a chain (&&, ||, ;, |, &) is split into its commands.
 */
export function commands(text, isCode) {
  const out = [];
  let pending = "";
  let start = 0;
  text.split("\n").forEach((raw, i) => {
    let line = raw.replace(/\r$/, "");
    if (!pending && /^\s*(?:#|\/\/)/.test(line)) return;
    if (!pending) start = i + 1;
    if (!isCode) line = line.replace(/\s#.*$/, "");
    if (/\\$/.test(line)) {
      pending += `${line.slice(0, -1)} `;
      return;
    }
    for (const command of `${pending}${line}`.split(/[;&|]/)) out.push([start, command]);
    pending = "";
  });
  if (pending) for (const command of pending.split(/[;&|]/)) out.push([start, command]);
  return out;
}

/** The files a checkout holds: git's list (tracked, and new files not ignored), or every file. */
function filesToScan(root) {
  if (existsSync(join(root, ".git"))) {
    try {
      const out = execFileSync(
        "git",
        ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
      );
      return out.split("\0").filter(Boolean);
    } catch {
      // fall through to the walk
    }
  }
  const found = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (SKIP_DIRS.has(name) || name === ".turbo" || name === ".wrangler") continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else found.push(relative(root, path).split(sep).join("/"));
    }
  };
  walk(root);
  return found;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const root = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), ".."));
  const problems = checkRepository(root);
  if (problems.length > 0) {
    for (const problem of problems) console.error(`not allowed: ${problem}`);
    console.error(`${problems.length} binding problem(s)`);
    process.exit(1);
  }
  console.log(`bindings: ${findWranglerFiles(root).length} Worker config(s) checked, all allowed`);
}
