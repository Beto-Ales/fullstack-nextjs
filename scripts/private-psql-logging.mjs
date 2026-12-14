const loggingTargets = {
  log_parameter_max_length: "0",
  log_parameter_max_length_on_error: "0",
  log_error_verbosity: "terse",
};
const loggingInputs = [
  ...Object.keys(loggingTargets), "log_statement", "log_min_duration_statement", "log_min_duration_sample",
  "log_statement_sample_rate", "log_transaction_sample_rate", "log_duration", "log_min_error_statement",
  "debug_print_plan", "shared_preload_libraries", "session_preload_libraries", "local_preload_libraries",
  "pgaudit.log", "pgaudit.role", "pgaudit.log_parameter", "auto_explain.log_min_duration", "auto_explain.sample_rate",
];
export const loggingSetupSql = String.raw`SELECT ${Object.entries(loggingTargets).map(([name, value]) =>
    `pg_catalog.current_setting('${name}') <> '${value}' AS change_${name}`).join(",\n       ")}
\gset
${Object.entries(loggingTargets).map(([name, value]) => String.raw`
\set state_${name} 00000
\if :change_${name}
SAVEPOINT bootstrap_logging;
\set ON_ERROR_STOP off
SET LOCAL ${name} = '${value}';
\set state_${name} :SQLSTATE
\set ON_ERROR_STOP on
\if :ERROR
ROLLBACK TO SAVEPOINT bootstrap_logging;
\endif
RELEASE SAVEPOINT bootstrap_logging;
\endif`).join("\n")}`;

export const loggingResultFields = `  'loggingOk', pg_catalog.current_setting('log_parameter_max_length_on_error') = '0'
    AND pg_catalog.current_setting('log_error_verbosity') = 'terse',
  'loggingAttemptsOk', ${Object.keys(loggingTargets).map((name) =>
    `:'state_${name}' IN ('00000', '42501')`).join(" AND ")},
  'loggingSetStates', pg_catalog.json_build_object(${Object.keys(loggingTargets).map((name) =>
    `'${name}', :'state_${name}'`).join(", ")}),
  'loggingSettings', (
    SELECT pg_catalog.json_object_agg(name, setting) FROM pg_catalog.pg_settings
    WHERE name IN (${loggingInputs.map((name) => `'${name}'`).join(", ")})
  ),
  'pgAuditInstalled', EXISTS (SELECT 1 FROM pg_catalog.pg_extension WHERE extname = 'pgaudit')`;

const knownPreloads = new Set([
  "neon", "neon_rmgr", "pg_stat_statements", "pgaudit", "auto_explain",
  // Exact names observed and approved for the pinned Neon environment.
  "timescaledb", "pg_cron", "pg_partman_bgw", "rag_bge_small_en_v15",
  "rag_jina_reranker_v1_tiny_en", "lakebase_vector", "lakebase_text",
]);
const errorStatementLevels = new Set([
  "debug5", "debug4", "debug3", "debug2", "debug1", "info", "notice", "warning", "error", "log", "fatal", "panic",
]);

const preloadNames = ["shared_preload_libraries", "session_preload_libraries", "local_preload_libraries"];

function readLibraries(value) {
  return value.split(",")
    .map((entry) => entry.trim().replace(/^"([^"]+)"$/, "$1").replace(/^\$libdir\/(?:plugins\/)?/, ""))
    .filter(Boolean);
}

export function* loggingIssues(setup) {
  const issue = (phase, control, category) => ({ phase, diagnostic: { control, category } });
  const settings = setup.loggingSettings;
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    yield issue("logging-unknown", "pg_settings", "invalid-result");
    return;
  }
  if (typeof setup.pgAuditInstalled !== "boolean") yield issue("logging-unknown", "pgAuditInstalled", "invalid-result");
  const unavailable = (phase, name) => issue(phase, name, settings[name] == null ? "not-visible" : "invalid-result");

  let settingIssue = false;
  for (const [name, target] of Object.entries(loggingTargets)) {
    const state = setup.loggingSetStates?.[name];
    if (typeof state !== "string" || !/^[A-Z0-9]{5}$/.test(state)) {
      yield issue("logging-settings", name, "invalid-result");
      settingIssue = true;
      continue;
    }
    if (state !== "00000" && state !== "42501") {
      yield issue("logging-settings", name, "set-failed");
      settingIssue = true;
      continue;
    }
    if (name === "log_parameter_max_length") continue;
    if (typeof settings[name] !== "string") {
      yield unavailable("logging-settings", name);
      settingIssue = true;
    } else if (settings[name] !== target) {
      yield issue("logging-settings", name, state === "42501" ? "permission-denied" : "incompatible-value");
      settingIssue = true;
    }
  }
  if (!settingIssue && (setup.loggingAttemptsOk !== true || setup.loggingOk !== true)) {
    yield issue("logging-settings", "logging-settings-result", "invalid-result");
  }
  for (const [name, valid] of [
    ["log_min_error_statement", (value) => errorStatementLevels.has(value)],
    ["log_duration", (value) => ["on", "off"].includes(value)],
    ["log_parameter_max_length", (value) => /^(?:-1|\d+)$/.test(value)],
  ]) {
    if (typeof settings[name] !== "string" || !valid(settings[name])) yield unavailable("logging-unknown", name);
  }

  const preloads = [];
  for (const name of preloadNames) {
    if (typeof settings[name] !== "string") {
      yield unavailable("logging-unknown", name);
      continue;
    }
    const libraries = readLibraries(settings[name]);
    if (libraries.some((library) => !knownPreloads.has(library))) yield issue("logging-unknown", name, "unknown-module");
    preloads.push(...libraries);
  }

  const auditSettings = [settings["pgaudit.log"], settings["pgaudit.role"], settings["pgaudit.log_parameter"]];
  if ((setup.pgAuditInstalled || preloads.includes("pgaudit") || auditSettings.some((value) => value !== undefined))
    && settings["pgaudit.log_parameter"] !== "off"
    && !(settings["pgaudit.log"] === "none" && settings["pgaudit.role"] === "")) {
    const name = "pgaudit.log_parameter";
    if (!["on", "off"].includes(settings[name])) yield unavailable("logging-pgaudit", name);
    else yield issue("logging-pgaudit", name, "incompatible-value");
  }

  const planThreshold = settings["auto_explain.log_min_duration"];
  const planSampleRate = settings["auto_explain.sample_rate"];
  if (!["on", "off"].includes(settings.debug_print_plan)) yield unavailable("logging-plans", "debug_print_plan");
  else if (settings.debug_print_plan !== "off") yield issue("logging-plans", "debug_print_plan", "incompatible-value");
  if ((preloads.includes("auto_explain")
    || planThreshold !== undefined || planSampleRate !== undefined)
    && planThreshold !== "-1" && planSampleRate !== "0") {
    if (typeof planThreshold !== "string") yield unavailable("logging-plans", "auto_explain.log_min_duration");
    if (typeof planSampleRate !== "string") yield unavailable("logging-plans", "auto_explain.sample_rate");
    if (typeof planThreshold === "string" && typeof planSampleRate === "string") {
      yield issue("logging-plans", "auto_explain.log_min_duration", "incompatible-value");
    }
  }

  if (settings.log_parameter_max_length === "0") return;
  for (const [name, safe] of [
    ["log_statement", settings.log_statement === "none"],
    ["log_min_duration_statement", settings.log_min_duration_statement === "-1"],
    ["log_min_duration_sample", settings.log_min_duration_sample === "-1" || settings.log_statement_sample_rate === "0"],
    ["log_transaction_sample_rate", settings.log_transaction_sample_rate === "0"],
  ]) {
    if (safe) continue;
    if (typeof settings[name] !== "string") yield unavailable("logging-statements", name);
    else if (name === "log_min_duration_sample" && typeof settings.log_statement_sample_rate !== "string") {
      yield unavailable("logging-statements", "log_statement_sample_rate");
    } else {
      yield issue("logging-statements", name, "incompatible-value");
    }
  }
}

export function loggingDetails(setup) {
  const blockers = [...loggingIssues(setup)];
  const deniedSetLocal = Object.keys(loggingTargets).filter((name) => setup.loggingSetStates?.[name] === "42501");
  const preloads = Object.fromEntries(preloadNames.map((name) => {
    const value = setup.loggingSettings?.[name];
    if (value == null) return [name, { status: "not-visible" }];
    if (typeof value !== "string") return [name, { status: "invalid-result" }];
    const libraries = readLibraries(value);
    const unknown = [...new Set(libraries.filter((library) => !knownPreloads.has(library)))];
    if (!unknown.length) return [name, { status: libraries.length ? "recognized" : "empty" }];
    // A quoted name containing a comma must never be reported as two separate names.
    const simpleList = /^(?:\s*(?:"[^",]+"|[^",]*)\s*,)*\s*(?:"[^",]+"|[^",]*)\s*$/.test(value);
    const names = simpleList
      ? unknown.filter((library) => /^[a-zA-Z_][a-zA-Z0-9_-]{0,47}$/.test(library)).slice(0, 8)
      : [];
    return [name, { status: "unknown-module", names, omitted: unknown.length - names.length }];
  }));
  return { blockers, deniedSetLocal, preloads };
}
