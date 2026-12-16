#!/usr/bin/env bun
/**
 * Pocket-Chara Pull-on-Demand Sync Server & Modern TS Motion Studio.
 *
 * Workflow:
 *   1. Open http://<lan-ip>:8787 in your phone or desktop browser.
 *   2. Queue characters (.l2d.pak), scenes (.scene.pak), or write/compile
 *      Modern TS motions (.mot.pak) in the built-in editor.
 *   3. Tap "Sync" on StopWatch (or plug in USB-C) -> Watch pulls only changed
 *      packs via `/api/device/:token/manifest.json` and powers Wi-Fi right off.
 */

import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { packMotionFile } from "../pack-motion.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PORT = Number(process.env.SYNC_PORT || 8787);

const DIRS = {
  character: path.join(ROOT, "dist/chars"),
  scene: path.join(ROOT, "dist/scenes"),
  motion: path.join(ROOT, "dist/motions"),
};
for (const d of Object.values(DIRS)) mkdirSync(d, { recursive: true });

const STATE_PATH = path.join(ROOT, "dist/sync-queue.json");
const SAMPLE_MOTION_PATH = path.join(ROOT, "assets/motions/coffee-stretch.ts");

function loadState() {
  if (existsSync(STATE_PATH)) {
    try {
      return JSON.parse(readFileSync(STATE_PATH, "utf8"));
    } catch {
      // fall through
    }
  }
  return {
    updatedAt: Math.floor(Date.now() / 1000),
    active: { character: "", scene: "" },
    disabled: {},
  };
}

let state = loadState();

function saveState() {
  state.updatedAt = Math.floor(Date.now() / 1000);
  mkdirSync(path.dirname(STATE_PATH), { recursive: true });
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), "utf8");
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function scanAllPacks() {
  const packs = [];
  const specs = [
    { kind: "character", dir: DIRS.character, ext: ".l2d.pak", route: "chars" },
    { kind: "scene", dir: DIRS.scene, ext: ".scene.pak", route: "scenes" },
    { kind: "motion", dir: DIRS.motion, ext: ".mot.pak", route: "motions" },
  ];
  for (const sp of specs) {
    if (!existsSync(sp.dir)) continue;
    for (const file of readdirSync(sp.dir).sort()) {
      if (!file.toLowerCase().endsWith(sp.ext)) continue;
      const full = path.join(sp.dir, file);
      const st = statSync(full);
      if (!st.isFile()) continue;
      const id = file.slice(0, -sp.ext.length);
      const key = `${sp.kind}:${file}`;
      packs.push({
        kind: sp.kind,
        id,
        file,
        size: st.size,
        sha256: sha256File(full),
        url: `/packs/${sp.route}/${encodeURIComponent(file)}`,
        enabled: !state.disabled[key],
      });
    }
  }
  return packs;
}

function getLanIp() {
  const nets = networkInterfaces();
  for (const list of Object.values(nets)) {
    if (!list) continue;
    for (const addr of list) {
      if (addr.family === "IPv4" && !addr.internal) return addr.address;
    }
  }
  return "127.0.0.1";
}

function buildManifest() {
  const packs = scanAllPacks().filter((p) => p.enabled);
  return {
    version: 1,
    updatedAt: state.updatedAt,
    active: state.active,
    packs: packs.map(({ kind, id, file, sha256, size, url }) => ({
      kind,
      id,
      file,
      sha256,
      size,
      url,
    })),
  };
}

const DEFAULT_TS = existsSync(SAMPLE_MOTION_PATH)
  ? readFileSync(SAMPLE_MOTION_PATH, "utf8")
  : `import { defineMotion, ease, tween, wait } from "@pocket-chara/motion";

export default defineMotion({
  id: "happy-hop",
  name: "Happy Hop",
  priority: 40,
  trigger: (env) => env.touch.justTapped && env.touch.zone === "head",
  *run(ctx) {
    yield* tween(320, (p) => {
      ctx.rig.bodyY = -14 * Math.sin(p * Math.PI);
      ctx.rig.eyesHappy = true;
      ctx.rig.mouth = "happy";
    }, ease.outCubic);
    ctx.fx.particle("heart", 3);
    yield* wait(200);
  },
});
`;

function renderHtml(lanIp) {
  const serverUrl = `http://${lanIp}:${PORT}`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Pocket-Chara Sync Studio</title>
  <style>
    :root {
      --bg: #0f172a;
      --surface: #1e293b;
      --surface-2: #162032;
      --border: #334155;
      --text: #f8fafc;
      --muted: #94a3b8;
      --accent: #fb7185;
      --blue: #38bdf8;
      --green: #34d399;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 28px 20px 60px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    .wrap { max-width: 980px; margin: 0 auto; display: grid; gap: 20px; }
    header {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: baseline;
      gap: 12px;
      padding-bottom: 14px;
      border-bottom: 1px solid var(--border);
    }
    h1 { margin: 0; font-size: 24px; font-weight: 700; }
    h2 { margin: 0 0 12px; font-size: 17px; font-weight: 600; }
    .sub { color: var(--muted); font-size: 14px; }
    .url-box {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 8px 12px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 13px;
      color: var(--blue);
    }
    .grid { display: grid; grid-template-columns: 1fr 1.15fr; gap: 20px; }
    @media (max-width: 820px) { .grid { grid-template-columns: 1fr; } }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 20px;
    }
    .pack-list { display: grid; gap: 10px; margin-top: 12px; }
    .pack-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 11px 14px;
      border-radius: 12px;
      background: var(--surface-2);
      border: 1px solid var(--border);
    }
    .pack-title { font-weight: 600; font-size: 14px; }
    .pack-meta { color: var(--muted); font-size: 12px; }
    input, textarea, select {
      width: 100%;
      padding: 10px 12px;
      border-radius: 10px;
      border: 1px solid var(--border);
      background: #0b1220;
      color: var(--text);
      font-size: 14px;
    }
    textarea {
      min-height: 290px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 13px;
      line-height: 1.45;
      resize: vertical;
    }
    .row { display: flex; gap: 10px; align-items: center; }
    button {
      padding: 10px 16px;
      border: 0;
      border-radius: 10px;
      background: var(--accent);
      color: #fff;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
    }
    button.secondary { background: #334155; }
    .status { margin-top: 10px; font-size: 13px; color: var(--green); min-height: 20px; }
    .status.err { color: #f87171; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>Pocket-Chara Sync Studio</h1>
        <div class="sub">Queue characters, scenes, and Modern TS motions, then tap Sync on StopWatch.</div>
      </div>
      <div class="url-box" title="Enter this URL in StopWatch Wi-Fi QR setup">Server URL: ${serverUrl}</div>
    </header>

    <div class="grid">
      <section class="card">
        <h2>Queued Packs for Watch</h2>
        <div class="sub">Only checked packs are listed in <code>manifest.json</code> and pulled incrementally.</div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:14px">
          <div>
            <label class="sub" style="display:block;margin-bottom:4px">Active Character</label>
            <input id="activeChar" placeholder="e.g. mika or sora" />
          </div>
          <div>
            <label class="sub" style="display:block;margin-bottom:4px">Active Scene</label>
            <input id="activeScene" placeholder="e.g. Night Desk" />
          </div>
        </div>
        <div style="margin-top:10px">
          <button class="secondary" onclick="saveActive()">Save Active Selection</button>
        </div>
        <div id="packList" class="pack-list"></div>
      </section>

      <section class="card">
        <h2>Modern TS Motion Compiler</h2>
        <div class="sub">Compiles TypeScript into a 2–5 KB <code>.mot.pak</code> (OXBC v5) and queues it automatically.</div>
        <div class="row" style="margin:12px 0 10px">
          <input id="motId" value="coffee-stretch" placeholder="motion-id" style="max-width:220px" />
          <button onclick="compileMotion()">Compile &amp; Queue .mot.pak</button>
        </div>
        <textarea id="motCode"></textarea>
        <div id="motStatus" class="status"></div>
      </section>
    </div>
  </div>

  <script>
    const defaultCode = ${JSON.stringify(DEFAULT_TS)};
    document.getElementById("motCode").value = defaultCode;

    async function refresh() {
      const res = await fetch("/api/packs");
      const data = await res.json();
      document.getElementById("activeChar").value = data.active?.character || "";
      document.getElementById("activeScene").value = data.active?.scene || "";
      const list = document.getElementById("packList");
      if (!data.packs.length) {
        list.innerHTML = '<div class="sub" style="padding:14px 0">No packs in dist/{chars,scenes,motions} yet. Compile a motion on the right to test!</div>';
        return;
      }
      list.innerHTML = data.packs.map((p) => {
        const kb = (p.size / 1024).toFixed(1);
        return \`
          <div class="pack-row">
            <div>
              <div class="pack-title">\${p.file}</div>
              <div class="pack-meta">\${p.kind} · \${kb} KB · \${p.sha256.slice(0, 10)}</div>
            </div>
            <input type="checkbox" style="width:18px;height:18px" \${p.enabled ? "checked" : ""}
              onchange="togglePack('\${p.kind}', '\${p.file}', this.checked)" />
          </div>\`;
      }).join("");
    }

    async function togglePack(kind, file, enabled) {
      await fetch("/api/queue", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ toggle: { kind, file, enabled } }),
      });
      refresh();
    }

    async function saveActive() {
      await fetch("/api/queue", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          active: {
            character: document.getElementById("activeChar").value.trim(),
            scene: document.getElementById("activeScene").value.trim(),
          },
        }),
      });
      refresh();
    }

    async function compileMotion() {
      const st = document.getElementById("motStatus");
      st.className = "status";
      st.textContent = "Compiling to OXBC v5...";
      const res = await fetch("/api/motion/compile", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: document.getElementById("motId").value.trim(),
          source: document.getElementById("motCode").value,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        st.className = "status err";
        st.textContent = data.error || "Compile failed";
      } else {
        st.textContent = \`Queued \${data.id}.mot.pak (\${data.totalBytes} B). Tap Sync on Watch!\`;
        refresh();
      }
    }

    refresh();
  </script>
</body>
</html>`;
}

export function startSyncServer(port = PORT) {
  const lanIp = getLanIp();
  const server = Bun.serve({
    port,
    hostname: "0.0.0.0",
    async fetch(req) {
      const url = new URL(req.url);
      const pathname = url.pathname;

      if (req.method === "GET" && pathname === "/") {
        return new Response(renderHtml(lanIp), {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }

      if (req.method === "GET" && pathname === "/api/packs") {
        return Response.json({ active: state.active, packs: scanAllPacks() });
      }

      if (req.method === "GET" && /^\/api\/device\/[^/]+\/manifest\.json$/.test(pathname)) {
        return Response.json(buildManifest());
      }

      if (req.method === "POST" && pathname === "/api/queue") {
        const body = await req.json();
        if (body.toggle) {
          const key = `${body.toggle.kind}:${body.toggle.file}`;
          if (body.toggle.enabled) delete state.disabled[key];
          else state.disabled[key] = true;
        }
        if (body.active) {
          state.active = {
            character: String(body.active.character || ""),
            scene: String(body.active.scene || ""),
          };
        }
        saveState();
        return Response.json({ ok: true, manifest: buildManifest() });
      }

      if (req.method === "POST" && pathname === "/api/motion/compile") {
        try {
          const body = await req.json();
          const slug = String(body.id || "custom-motion")
            .toLowerCase()
            .replace(/[^a-z0-9_-]+/g, "-")
            .slice(0, 31);
          const srcPath = path.join(ROOT, "dist/motions", `${slug}.ts`);
          const outPath = path.join(DIRS.motion, `${slug}.mot.pak`);
          writeFileSync(srcPath, String(body.source || ""), "utf8");
          const res = packMotionFile(srcPath, outPath, slug);
          delete state.disabled[`motion:${slug}.mot.pak`];
          saveState();
          return Response.json({ ok: true, ...res });
        } catch (err) {
          return Response.json(
            { ok: false, error: err instanceof Error ? err.message : String(err) },
            { status: 400 },
          );
        }
      }

      const packMatch = pathname.match(/^\/packs\/(chars|scenes|motions)\/([^/]+)$/);
      if (req.method === "GET" && packMatch) {
        const map = { chars: DIRS.character, scenes: DIRS.scene, motions: DIRS.motion };
        const file = decodeURIComponent(packMatch[2]);
        if (file.includes("..") || file.includes("/")) {
          return new Response("Invalid file", { status: 400 });
        }
        const full = path.join(map[packMatch[1]], file);
        if (!existsSync(full)) return new Response("Not found", { status: 404 });
        return new Response(Bun.file(full), {
          headers: { "content-type": "application/octet-stream" },
        });
      }

      return new Response("Not found", { status: 404 });
    },
  });

  console.log(`Pocket-Chara Sync Studio listening on http://${lanIp}:${server.port}`);
  console.log(`Manifest endpoint: http://${lanIp}:${server.port}/api/device/<token>/manifest.json`);
  return server;
}

if (import.meta.main) {
  startSyncServer(PORT);
}
