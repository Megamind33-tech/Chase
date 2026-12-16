export function validateScope(scope, now = Date.now()) {
  const errors = [];
  if (scope?.authorised !== true) errors.push("scope.authorised must be true");
  if (!scope?.authorization_ref) errors.push("authorization_ref is required");
  if (!scope?.expires_at || !Number.isFinite(Date.parse(scope.expires_at)) || Date.parse(scope.expires_at) <= now) errors.push("scope must have a future expires_at");
  if (!Array.isArray(scope?.allowed_origins) || !scope.allowed_origins.length) errors.push("allowed_origins is required");
  const origins = [];
  for (const raw of scope?.allowed_origins ?? []) {
    try {
      const u = new URL(raw);
      if (!["https:", "http:"].includes(u.protocol) || u.origin !== raw.replace(/\/$/, "") || u.username || u.password) throw new Error();
      if (u.protocol !== "https:" && !["localhost", "127.0.0.1", "::1"].includes(u.hostname)) throw new Error();
      origins.push(u.origin);
    } catch { errors.push("invalid allowed origin: " + raw); }
  }
  if (new Set(origins).size !== origins.length) errors.push("allowed_origins must be unique");
  const l = scope?.limits ?? {};
  if (!Number.isInteger(l.max_steps) || l.max_steps < 1 || l.max_steps > 200) errors.push("limits.max_steps must be 1..200");
  if (!Number.isInteger(l.max_runtime_seconds) || l.max_runtime_seconds < 1 || l.max_runtime_seconds > 3600) errors.push("limits.max_runtime_seconds must be 1..3600");
  if (!Number.isInteger(l.max_accounts) || l.max_accounts < 0 || l.max_accounts > 20) errors.push("limits.max_accounts must be 0..20");
  if (errors.length) throw new Error("Invalid authorisation scope: " + errors.join("; "));
  return { ...scope, allowed_origins: origins };
}
export function assertAllowedUrl(value, scope) {
  const u = new URL(value);
  if (!scope.allowed_origins.includes(u.origin)) throw new Error("Blocked out-of-scope navigation: " + u.origin);
  return u;
}
export function validateJourney(journey, scope) {
  if (!Array.isArray(journey?.steps) || !journey.steps.length) throw new Error("journey.steps must be non-empty");
  if (journey.steps.length > scope.limits.max_steps) throw new Error("journey exceeds authorised step limit");
  const supported = new Set(["goto","click","fill","select","check","wait","assertText","assertVisible","screenshot"]);
  for (const [i,s] of journey.steps.entries()) {
    if (!supported.has(s.action)) throw new Error("Unsupported action at step " + (i+1) + ": " + s.action);
    if (s.action === "goto") assertAllowedUrl(s.url, scope);
    if (["click","fill","select","check","assertText","assertVisible"].includes(s.action) && !s.selector) throw new Error("selector required at step " + (i+1));
    if (s.action === "wait" && (!Number.isInteger(s.ms) || s.ms < 0 || s.ms > 10000)) throw new Error("wait.ms must be 0..10000");
  }
  return journey;
}
