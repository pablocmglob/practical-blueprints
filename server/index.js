/** index.js — HTTP server for the Practical Blueprinting tool.
 *
 * Plain node:http, no external dependencies, no build step.
 * - Serves static files from ui/ (index.html at /).
 * - REST API under /api/ with optimistic concurrency (If-Match / body.version).
 * - SSE stream per blueprint at GET /api/blueprints/{id}/events; every
 *   mutation broadcasts a JSON event to all subscribers of that blueprint.
 * - Text-only enforcement on layer-item content (shared validator in db.js).
 *
 * Run: node server/index.js   (env: PORT, BB_DB_PATH)
 */
"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const {
  openDatabase,
  validateLayerCategory,
  validateTextContent,
  getBlueprint,
  getStepWithBlueprint,
  getBlueprintHierarchy,
  bumpVersion,
} = require("./db");

const PORT = Number(process.env.PORT || 8787);
const UI_DIR = path.join(__dirname, "..", "ui");
const db = openDatabase();

// --- SSE ---------------------------------------------------------------------

/** blueprintId → Set<ServerResponse> */
const sseSubscribers = new Map();

function broadcast(blueprintId, event) {
  const subscribers = sseSubscribers.get(Number(blueprintId));
  if (!subscribers) return;
  const payload = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
  for (const res of subscribers) {
    try {
      res.write(payload);
    } catch {
      subscribers.delete(res);
    }
  }
}

// --- Helpers -------------------------------------------------------------------

/**
 * Internal cross-process notify (POST /api/blueprints/{id}/notify).
 * The MCP stdio server runs in its own process; when it writes, it POSTs the
 * event here so this process's SSE subscribers receive it. Not part of the
 * public API contract.
 */
function handleNotify(req, res, blueprintId) {
  readBody(req)
    .then((event) => {
      // Hardening (T2-M5): the notify route is the MCP bridge's write path
      // into SSE. Reject anything that could spoof or split frames.
      if (!event || typeof event !== "object" || Array.isArray(event)) {
        throw new HttpError(400, "notify payload must be a JSON object");
      }
      const KNOWN_EVENT_TYPES = new Set([
        "phase_created", "phase_updated", "phase_deleted",
        "step_created", "step_updated", "step_deleted",
        "layer_item_created", "layer_item_updated", "layer_item_deleted",
        "blueprint_deleted", "reordered",
      ]);
      if (typeof event.type !== "string" || !KNOWN_EVENT_TYPES.has(event.type)) {
        throw new HttpError(400, `unknown event type '${event.type}'`);
      }
      if (/[\r\n]/.test(event.type)) {
        throw new HttpError(400, "event type must not contain newlines");
      }
      broadcast(blueprintId, event);
      sendJson(res, 200, { notified: true });
    })
    .catch((err) => {
      if (err instanceof HttpError) {
        sendJson(res, err.status, { error: err.message });
      } else {
        sendJson(res, 400, { error: "invalid notify payload" });
      }
    });
}

class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

function sendJson(res, status, body, headers) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...headers,
  });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    let tooLarge = false;
    req.on("data", (c) => {
      if (tooLarge) return; // drain the rest so the 413 can flush (T2-M7)
      raw += c;
      if (raw.length > 1_000_000) {
        tooLarge = true;
        raw = "";
        reject(new HttpError(413, "request body too large"));
        // Do NOT destroy the socket here — the response would never reach
        // the client. The remaining body is drained above.
      }
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new HttpError(400, "request body must be valid JSON"));
      }
    });
    req.on("error", reject);
  });
}

/**
 * Optimistic concurrency: the client must prove it saw the current version
 * via If-Match header or body.version. Returns the expected version.
 * Throws 409 with the current version when stale/missing-mismatch.
 */
function checkVersion(req, body, blueprint) {
  const expected =
    req.headers["if-match"] !== undefined
      ? Number(req.headers["if-match"])
      : body && body.version !== undefined
        ? Number(body.version)
        : undefined;
  if (expected === undefined || Number.isNaN(expected)) {
    throw new HttpError(428, "mutation requires If-Match: <version> (or body.version)", {
      current_version: blueprint.version,
    });
  }
  if (expected !== blueprint.version) {
    throw new HttpError(409, `version conflict: expected ${blueprint.version}, client had ${expected}`, {
      current_version: blueprint.version,
    });
  }
  return expected;
}

function requireFields(body, fields) {
  for (const f of fields) {
    if (body[f] === undefined || body[f] === null || body[f] === "") {
      throw new HttpError(400, `missing required field '${f}'`);
    }
  }
}

// --- Static files ----------------------------------------------------------------

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function serveStatic(req, res, urlPath) {
  let rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
  const filePath = path.normalize(path.join(UI_DIR, rel));
  if (!filePath.startsWith(UI_DIR)) {
    sendJson(res, 403, { error: "forbidden" });
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      sendJson(res, 404, { error: "not found" });
      return;
    }
    res.writeHead(200, { "content-type": MIME[path.extname(filePath)] || "application/octet-stream" });
    res.end(data);
  });
}

// --- API handlers ------------------------------------------------------------------

function handleCreateBlueprint(req, res) {
  return readBody(req).then((body) => {
    requireFields(body, ["name", "state_type"]);
    if (!["CURRENT_STATE", "FUTURE_STATE"].includes(body.state_type)) {
      throw new HttpError(400, "state_type must be CURRENT_STATE or FUTURE_STATE");
    }
    if (typeof body.name !== "string" || body.name.trim().length === 0) {
      throw new HttpError(400, "name must be a non-empty string");
    }
    const nameCheck = validateTextContent(body.name);
    if (!nameCheck.ok) throw new HttpError(400, nameCheck.reason);
    const result = db
      .prepare("INSERT INTO blueprints (name, state_type) VALUES (?, ?)")
      .run(String(body.name), body.state_type);
    const blueprint = getBlueprint(db, Number(result.lastInsertRowid));
    broadcast(blueprint.id, { type: "blueprint_created", blueprint_id: blueprint.id, blueprint });
    sendJson(res, 201, blueprint);
  });
}

function handleListBlueprints(res) {
  const rows = db.prepare("SELECT * FROM blueprints ORDER BY id").all();
  sendJson(res, 200, rows);
}

function handleGetBlueprint(res, id) {
  const hierarchy = getBlueprintHierarchy(db, id);
  if (!hierarchy) throw new HttpError(404, `blueprint ${id} not found`);
  sendJson(res, 200, hierarchy, { etag: String(hierarchy.version) });
}

function handleDeleteBlueprint(res, id) {
  const hierarchy = getBlueprintHierarchy(db, id);
  if (!hierarchy) throw new HttpError(404, `blueprint ${id} not found`);
  db.prepare("DELETE FROM blueprints WHERE id = ?").run(id);
  broadcast(id, { type: "blueprint_deleted", blueprint_id: id });
  sendJson(res, 200, { deleted: id });
}

function handleCreatePhase(req, res, id) {
  const blueprint = getBlueprint(db, id);
  if (!blueprint) throw new HttpError(404, `blueprint ${id} not found`);
  return readBody(req).then((body) => {
    requireFields(body, ["name"]);
    checkVersion(req, body, blueprint);
    if (body.display_order !== undefined && !Number.isFinite(Number(body.display_order))) {
      throw new HttpError(400, `invalid display_order '${body.display_order}'`, { current_version: blueprint.version });
    }
    const nameCheck = validateTextContent(body.name);
    if (!nameCheck.ok) throw new HttpError(400, nameCheck.reason, { current_version: blueprint.version });
    const maxOrder = db
      .prepare("SELECT COALESCE(MAX(display_order), -1) AS m FROM phases WHERE blueprint_id = ?")
      .get(id).m;
    const result = db
      .prepare("INSERT INTO phases (blueprint_id, name, display_order) VALUES (?, ?, ?)")
      .run(id, String(body.name), body.display_order !== undefined ? Number(body.display_order) : maxOrder + 1);
    const version = bumpVersion(db, id);
    const phase = db.prepare("SELECT * FROM phases WHERE id = ?").get(Number(result.lastInsertRowid));
    broadcast(id, { type: "phase_created", blueprint_id: id, phase, version });
    sendJson(res, 201, { phase, version });
  });
}

function handleCreateStep(req, res, id) {
  const blueprint = getBlueprint(db, id);
  if (!blueprint) throw new HttpError(404, `blueprint ${id} not found`);
  return readBody(req).then((body) => {
    requireFields(body, ["phase_id", "title"]);
    checkVersion(req, body, blueprint);
    if (body.display_order !== undefined && !Number.isFinite(Number(body.display_order))) {
      throw new HttpError(400, `invalid display_order '${body.display_order}'`, { current_version: blueprint.version });
    }
    const titleCheck = validateTextContent(body.title);
    if (!titleCheck.ok) throw new HttpError(400, titleCheck.reason, { current_version: blueprint.version });
    const phase = db
      .prepare("SELECT * FROM phases WHERE id = ? AND blueprint_id = ?")
      .get(Number(body.phase_id), id);
    if (!phase) throw new HttpError(400, `phase ${body.phase_id} not found in blueprint ${id}`);
    const maxOrder = db
      .prepare("SELECT COALESCE(MAX(display_order), -1) AS m FROM steps WHERE phase_id = ?")
      .get(phase.id).m;
    const result = db
      .prepare("INSERT INTO steps (phase_id, title, is_visible, display_order) VALUES (?, ?, ?, ?)")
      .run(
        phase.id,
        String(body.title),
        body.is_visible === false || body.is_visible === 0 ? 0 : 1,
        body.display_order !== undefined ? Number(body.display_order) : maxOrder + 1
      );
    const version = bumpVersion(db, id);
    const step = db.prepare("SELECT * FROM steps WHERE id = ?").get(Number(result.lastInsertRowid));
    broadcast(id, { type: "step_created", blueprint_id: id, step, version });
    sendJson(res, 201, { step, version });
  });
}

function handleCreateLayerItem(req, res, id) {
  const blueprint = getBlueprint(db, id);
  if (!blueprint) throw new HttpError(404, `blueprint ${id} not found`);
  return readBody(req).then((body) => {
    requireFields(body, ["step_id", "layer_category", "content"]);
    checkVersion(req, body, blueprint);
    const step = getStepWithBlueprint(db, Number(body.step_id));
    if (!step || step.blueprint_id !== id) {
      throw new HttpError(400, `step ${body.step_id} not found in blueprint ${id}`);
    }
    // Shared state gate (same function the MCP tools use).
    const categoryCheck = validateLayerCategory(blueprint.state_type, body.layer_category);
    if (!categoryCheck.ok) throw new HttpError(400, categoryCheck.reason, { current_version: blueprint.version });
    // Text-only enforcement.
    const textCheck = validateTextContent(body.content);
    if (!textCheck.ok) throw new HttpError(400, textCheck.reason, { current_version: blueprint.version });
    const result = db
      .prepare("INSERT INTO layer_items (step_id, layer_category, content, owner_id) VALUES (?, ?, ?, ?)")
      .run(step.id, body.layer_category, String(body.content), body.owner_id ? String(body.owner_id) : null);
    const version = bumpVersion(db, id);
    const layerItem = db.prepare("SELECT * FROM layer_items WHERE id = ?").get(Number(result.lastInsertRowid));
    broadcast(id, { type: "layer_item_created", blueprint_id: id, layer_item: layerItem, version });
    sendJson(res, 201, { layer_item: layerItem, version });
  });
}

function handleDelete(req, res, id, kind, childId) {
  const blueprint = getBlueprint(db, id);
  if (!blueprint) throw new HttpError(404, `blueprint ${id} not found`);
  return readBody(req).then((body) => {
    checkVersion(req, body || {}, blueprint);
    const table = { phases: "phases", steps: "steps", "layer-items": "layer_items" }[kind];
    if (!table) throw new HttpError(400, `unknown resource '${kind}'`);
    // Verify the child belongs to this blueprint before deleting.
    const row = db
      .prepare(
        kind === "phases"
          ? "SELECT id FROM phases WHERE id = ? AND blueprint_id = ?"
          : kind === "steps"
            ? `SELECT s.id FROM steps s JOIN phases p ON p.id = s.phase_id WHERE s.id = ? AND p.blueprint_id = ?`
            : `SELECT li.id FROM layer_items li JOIN steps s ON s.id = li.step_id JOIN phases p ON p.id = s.phase_id WHERE li.id = ? AND p.blueprint_id = ?`
      )
      .get(Number(childId), id);
    if (!row) throw new HttpError(404, `${kind}/${childId} not found in blueprint ${id}`);
    db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(Number(childId));
    const version = bumpVersion(db, id);
    broadcast(id, { type: `${kind.replace("-", "_")}_deleted`, blueprint_id: id, id: Number(childId), version });
    sendJson(res, 200, { deleted: Number(childId), version });
  });
}

/**
 * PATCH /api/blueprints/{id}/(phases|steps|layer-items)/{childId}
 * Partial update for inline editing:
 * - layer-items: {content} (text-only enforced)
 * - steps: {title?, is_visible?}
 * - phases: {name}
 * Requires If-Match: <version>; broadcasts an SSE event on success.
 */
function handlePatch(req, res, id, kind, childId) {
  const blueprint = getBlueprint(db, id);
  if (!blueprint) throw new HttpError(404, `blueprint ${id} not found`);
  return readBody(req).then((body) => {
    checkVersion(req, body || {}, blueprint);
    if (kind === "layer-items") {
      const row = db
        .prepare(
          `SELECT li.id FROM layer_items li JOIN steps s ON s.id = li.step_id JOIN phases p ON p.id = s.phase_id WHERE li.id = ? AND p.blueprint_id = ?`
        )
        .get(childId, id);
      if (!row) throw new HttpError(404, `layer-items/${childId} not found in blueprint ${id}`);
      if (body.content === undefined) throw new HttpError(400, "missing required field 'content'");
      if (typeof body.content !== "string" || body.content.trim().length === 0) {
        throw new HttpError(400, "content must be a non-empty string", { current_version: blueprint.version });
      }
      const textCheck = validateTextContent(body.content);
      if (!textCheck.ok) throw new HttpError(400, textCheck.reason, { current_version: blueprint.version });
      db.prepare("UPDATE layer_items SET content = ? WHERE id = ?").run(String(body.content), childId);
      const layerItem = db.prepare("SELECT * FROM layer_items WHERE id = ?").get(Number(childId));
      const version = bumpVersion(db, id);
      broadcast(id, { type: "layer_item_updated", blueprint_id: id, layer_item: layerItem, version });
      sendJson(res, 200, { layer_item: layerItem, version });
      return;
    }
    if (kind === "steps") {
      const row = db
        .prepare(`SELECT s.id FROM steps s JOIN phases p ON p.id = s.phase_id WHERE s.id = ? AND p.blueprint_id = ?`)
        .get(childId, id);
      if (!row) throw new HttpError(404, `steps/${childId} not found in blueprint ${id}`);
      const updates = [];
      const params = [];
      if (body.title !== undefined) {
        const titleCheck = validateTextContent(body.title);
        if (!titleCheck.ok) throw new HttpError(400, titleCheck.reason, { current_version: blueprint.version });
        updates.push("title = ?");
        params.push(String(body.title));
      }
      if (body.is_visible !== undefined) {
        if (typeof body.is_visible !== "boolean") {
          throw new HttpError(400, "is_visible must be a boolean", { current_version: blueprint.version });
        }
        updates.push("is_visible = ?");
        params.push(body.is_visible ? 1 : 0);
      }
      if (updates.length === 0) throw new HttpError(400, "no updatable fields (title, is_visible)");
      db.prepare(`UPDATE steps SET ${updates.join(", ")} WHERE id = ?`).run(...params, childId);
      const step = db.prepare("SELECT * FROM steps WHERE id = ?").get(Number(childId));
      const version = bumpVersion(db, id);
      broadcast(id, { type: "step_updated", blueprint_id: id, step, version });
      sendJson(res, 200, { step, version });
      return;
    }
    if (kind === "phases") {
      const row = db
        .prepare("SELECT id FROM phases WHERE id = ? AND blueprint_id = ?")
        .get(childId, id);
      if (!row) throw new HttpError(404, `phases/${childId} not found in blueprint ${id}`);
      if (body.name === undefined) throw new HttpError(400, "missing required field 'name'");
      if (typeof body.name !== "string" || body.name.trim().length === 0) {
        throw new HttpError(400, "name must be a non-empty string", { current_version: blueprint.version });
      }
      const nameCheck = validateTextContent(body.name);
      if (!nameCheck.ok) throw new HttpError(400, nameCheck.reason, { current_version: blueprint.version });
      db.prepare("UPDATE phases SET name = ? WHERE id = ?").run(String(body.name), childId);
      const phase = db.prepare("SELECT * FROM phases WHERE id = ?").get(Number(childId));
      const version = bumpVersion(db, id);
      broadcast(id, { type: "phase_updated", blueprint_id: id, phase, version });
      sendJson(res, 200, { phase, version });
      return;
    }
    throw new HttpError(400, `PATCH not supported for '${kind}'`);
  });
}

/**
 * POST /api/blueprints/{id}/reorder
 * Body: { steps: [{id, phase_id, display_order}], phases?: [{id, display_order}] }
 * Reorders steps left-to-right (optionally moving a step to another phase)
 * and reorders phases. Requires If-Match; broadcasts one SSE event.
 */
function handleReorder(req, res, id) {
  const blueprint = getBlueprint(db, id);
  if (!blueprint) throw new HttpError(404, `blueprint ${id} not found`);
  return readBody(req).then((body) => {
    checkVersion(req, body || {}, blueprint);
    if (!Array.isArray(body.steps)) throw new HttpError(400, "missing required field 'steps' (array)");
    const phaseIds = new Set(
      db.prepare("SELECT id FROM phases WHERE blueprint_id = ?").all(id).map((r) => r.id)
    );

    // Validate every entry BEFORE writing anything, so an invalid payload
    // cannot leave the blueprint partially reordered.
    const stepWrites = [];
    for (const entry of body.steps) {
      if (!entry || entry.id === undefined) throw new HttpError(400, "each step entry needs an id");
      const stepId = Number(entry.id);
      if (!Number.isInteger(stepId)) throw new HttpError(400, `invalid step id '${entry.id}'`);
      const row = db
        .prepare(`SELECT s.id FROM steps s JOIN phases p ON p.id = s.phase_id WHERE s.id = ? AND p.blueprint_id = ?`)
        .get(stepId, id);
      if (!row) throw new HttpError(404, `step ${entry.id} not found in blueprint ${id}`);
      const order = entry.display_order === undefined ? 0 : Number(entry.display_order);
      if (!Number.isFinite(order)) throw new HttpError(400, `invalid display_order '${entry.display_order}'`);
      if (entry.phase_id !== undefined) {
        const phaseId = Number(entry.phase_id);
        if (!phaseIds.has(phaseId)) {
          throw new HttpError(400, `phase ${entry.phase_id} not found in blueprint ${id}`);
        }
        stepWrites.push({ kind: "phase", stepId, phaseId, order });
      } else {
        stepWrites.push({ kind: "order", stepId, order });
      }
    }
    const phaseWrites = [];
    if (Array.isArray(body.phases)) {
      for (const entry of body.phases) {
        if (!entry || entry.id === undefined) throw new HttpError(400, "each phase entry needs an id");
        const phaseId = Number(entry.id);
        if (!phaseIds.has(phaseId)) {
          throw new HttpError(400, `phase ${entry.id} not found in blueprint ${id}`);
        }
        const order = entry.display_order === undefined ? 0 : Number(entry.display_order);
        if (!Number.isFinite(order)) throw new HttpError(400, `invalid display_order '${entry.display_order}'`);
        phaseWrites.push({ phaseId, order });
      }
    }

    // All entries validated — apply atomically.
    db.exec("BEGIN");
    try {
      const updateStepOrder = db.prepare("UPDATE steps SET display_order = ? WHERE id = ?");
      const updateStepPhase = db.prepare("UPDATE steps SET phase_id = ?, display_order = ? WHERE id = ?");
      for (const write of stepWrites) {
        if (write.kind === "phase") {
          updateStepPhase.run(write.phaseId, write.order, write.stepId);
        } else {
          updateStepOrder.run(write.order, write.stepId);
        }
      }
      const updatePhase = db.prepare("UPDATE phases SET display_order = ? WHERE id = ?");
      for (const write of phaseWrites) {
        updatePhase.run(write.order, write.phaseId);
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }

    const version = bumpVersion(db, id);
    broadcast(id, { type: "reordered", blueprint_id: id, version });
    sendJson(res, 200, { reordered: true, version });
  });
}

function handleSse(req, res, id) {
  const blueprint = getBlueprint(db, id);
  if (!blueprint) throw new HttpError(404, `blueprint ${id} not found`);
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  res.write(`retry: 2000\n\n`);
  if (!sseSubscribers.has(id)) sseSubscribers.set(id, new Set());
  sseSubscribers.get(id).add(res);
  req.on("close", () => {
    sseSubscribers.get(id)?.delete(res);
  });
}

// --- Router ---------------------------------------------------------------------------

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const pathName = decodeURIComponent(url.pathname);

  const run = async () => {
    if (!pathName.startsWith("/api/")) {
      serveStatic(req, res, pathName);
      return;
    }
    try {
      const parts = pathName.split("/").filter(Boolean); // ["api", ...]
      // /api/blueprints
      if (pathName === "/api/blueprints" && req.method === "POST") return await handleCreateBlueprint(req, res);
      if (pathName === "/api/blueprints" && req.method === "GET") return handleListBlueprints(res);
      // /api/blueprints/{id}/...
      if (parts[1] === "blueprints" && /^\d+$/.test(parts[2] || "")) {
        const id = Number(parts[2]);
        const rest = parts.slice(3).join("/");
        if (rest === "" && req.method === "GET") return handleGetBlueprint(res, id);
        if (rest === "" && req.method === "DELETE") return handleDeleteBlueprint(res, id);
        if (rest === "phases" && req.method === "POST") return await handleCreatePhase(req, res, id);
        if (rest === "steps" && req.method === "POST") return await handleCreateStep(req, res, id);
        if (rest === "layer-items" && req.method === "POST") return await handleCreateLayerItem(req, res, id);
        if (rest === "events" && req.method === "GET") return handleSse(req, res, id);
        // Internal cross-process notify: the MCP stdio server POSTs here so
        // its writes reach this process's SSE subscribers. Not part of the
        // public API contract.
        if (rest === "notify" && req.method === "POST") return handleNotify(req, res, id);
        const deleteMatch = /^(phases|steps|layer-items)\/(\d+)$/.exec(rest);
        if (deleteMatch && req.method === "DELETE") {
          return await handleDelete(req, res, id, deleteMatch[1], deleteMatch[2]);
        }
        const patchMatch = /^(phases|steps|layer-items)\/(\d+)$/.exec(rest);
        if (patchMatch && req.method === "PATCH") {
          return await handlePatch(req, res, id, patchMatch[1], patchMatch[2]);
        }
        if (rest === "reorder" && req.method === "POST") {
          return await handleReorder(req, res, id);
        }
      }
      throw new HttpError(404, `no route for ${req.method} ${pathName}`);
    } catch (err) {
      if (err instanceof HttpError) {
        sendJson(res, err.status, { error: err.message, ...err.extra });
      } else {
        console.error("unhandled error:", err);
        sendJson(res, 500, { error: "internal server error" });
      }
    }
  };
  run();
});

if (require.main === module) {
  // Seed the demo blueprint on boot (idempotent). In ephemeral-container
  // environments (Cloud Run, App Runner) the DB file does not survive
  // restarts, so the demo data is re-seeded every start.
  const { seed } = require("./seed");
  seed(process.env.BB_DB_PATH);

  // Bind to 0.0.0.0: container platforms (Cloud Run, App Runner, Docker)
  // route traffic through the container's external interface; binding to
  // 127.0.0.1 would make the service unreachable.
  const HOST = process.env.HOST || "0.0.0.0";
  server.listen(PORT, HOST, () => {
    console.log(`business-blueprints backend listening on http://${HOST}:${PORT}`);
  });
}

module.exports = { server, broadcast };
