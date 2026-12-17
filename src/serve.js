// src/serve.js —— （P1）本地检索面板：零依赖单页 HTML + JSON API
// GET /           单页检索面板（原生 CSS/JS，无外链；深浅色跟随系统）
// GET /api/libraries 资料库列表
// GET /api/search?q=&library=&limit=&path_prefix= 检索 JSON
// GET /api/read?path=&library=&start_line=&end_line= 读原文 JSON
import http from "node:http";
import { docdexHome } from "./paths.js";
import { loadLibraries, callTool } from "./mcp.js";
import { searchDocs } from "./search.js";

const PAGE_HTML = buildPageHtml();

function esc(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function buildPageHtml() {
  // 页面为静态模板；所有动态内容由前端 textContent 写入，防 XSS
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>docdex 本地检索面板</title>
<style>
:root { --bg:#f7f8fa; --fg:#1c2430; --card:#ffffff; --border:#e3e6ea; --muted:#6b7480; --hit:#fff3bf; --accent:#3b5bdb; }
@media (prefers-color-scheme: dark) { :root { --bg:#111418; --fg:#e6e9ef; --card:#1a1f26; --border:#2a313a; --muted:#9aa4b2; --hit:#5a4a12; --accent:#7aa2f7; } }
* { box-sizing: border-box; }
body { margin:0; font-family:"Segoe UI",system-ui,-apple-system,sans-serif; background:var(--bg); color:var(--fg); }
main { max-width:860px; margin:0 auto; padding:24px 16px 64px; }
h1 { font-size:20px; margin:0 0 4px; }
.sub { color:var(--muted); font-size:13px; margin-bottom:16px; }
.controls { display:flex; gap:8px; flex-wrap:wrap; margin-bottom:16px; }
input[type=search], select { padding:9px 12px; border:1px solid var(--border); border-radius:8px; background:var(--card); color:var(--fg); font-size:14px; }
input[type=search] { flex:1; min-width:220px; }
button { padding:9px 16px; border:none; border-radius:8px; background:var(--accent); color:#fff; font-size:14px; cursor:pointer; }
button:disabled { opacity:.6; cursor:default; }
#status { color:var(--muted); font-size:13px; margin-bottom:12px; min-height:18px; }
.result { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:12px 14px; margin-bottom:10px; cursor:pointer; }
.result:hover { border-color:var(--accent); }
.rhead { display:flex; gap:8px; align-items:baseline; flex-wrap:wrap; }
.rtitle { font-weight:600; font-size:15px; }
.rpath { color:var(--muted); font-size:12px; word-break:break-all; }
.rline { color:var(--muted); font-size:12px; white-space:nowrap; }
.rscore { margin-left:auto; color:var(--muted); font-size:12px; }
.rsnippet { margin-top:6px; font-size:13px; line-height:1.6; color:var(--fg); }
mark { background:var(--hit); color:inherit; border-radius:2px; padding:0 1px; }
.detail { margin-top:10px; border-top:1px dashed var(--border); padding-top:8px; display:none; }
.detail.open { display:block; }
.dline { font-family:Consolas,Menlo,monospace; font-size:12.5px; white-space:pre-wrap; word-break:break-all; }
.dline .ln { color:var(--muted); margin-right:10px; user-select:none; }
.empty { text-align:center; color:var(--muted); padding:40px 0; font-size:14px; }
</style>
</head>
<body>
<main>
  <h1>docdex 本地检索面板</h1>
  <div class="sub">数据只留在本机 · 命中高亮 · 点击结果展开原文</div>
  <div class="controls">
    <input type="search" id="q" placeholder="输入关键词（支持双引号短语）…" autofocus>
    <select id="library"><option value="">全部资料库</option></select>
    <button id="go">检索</button>
  </div>
  <div id="status"></div>
  <div id="results"></div>
</main>
<script>
"use strict";
var statusEl = document.getElementById("status");
var resultsEl = document.getElementById("results");
var libEl = document.getElementById("library");
var qEl = document.getElementById("q");

function setStatus(text) { statusEl.textContent = text || ""; }

function loadLibraries() {
  fetch("/api/libraries").then(function (r) { return r.json(); }).then(function (data) {
    data.libraries.forEach(function (name) {
      var opt = document.createElement("option");
      opt.value = name; opt.textContent = name;
      libEl.appendChild(opt);
    });
  }).catch(function () { setStatus("无法加载资料库列表"); });
}

function highlight(text, terms) {
  // 全部通过 textContent / createElement 写入，不做 innerHTML，防 XSS
  var frag = document.createDocumentFragment();
  if (!terms.length) { frag.appendChild(document.createTextNode(text)); return frag; }
  var lower = text.toLowerCase();
  var re = new RegExp("(" + terms.map(escapeRe).join("|") + ")", "gi");
  var last = 0; var m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
    var mark = document.createElement("mark");
    mark.textContent = m[0];
    frag.appendChild(mark);
    last = m.index + m[0].length;
    if (m.index === re.lastIndex) re.lastIndex++;
  }
  if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
  return frag;
}
function escapeRe(s) { return s.replace(/[.*+?^$^{}()|[\]\\]/g, "\\$&"); }

function renderResults(items, terms) {
  resultsEl.textContent = "";
  if (!items.length) {
    var empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "没有找到匹配文档。换个关键词试试。";
    resultsEl.appendChild(empty);
    return;
  }
  items.forEach(function (item) {
    var card = document.createElement("div");
    card.className = "result";

    var head = document.createElement("div");
    head.className = "rhead";
    var title = document.createElement("span");
    title.className = "rtitle"; title.textContent = item.title;
    var p = document.createElement("span");
    p.className = "rpath"; p.textContent = item.path;
    var line = document.createElement("span");
    line.className = "rline"; line.textContent = "L" + item.lineStart + "-L" + item.lineEnd;
    var score = document.createElement("span");
    score.className = "rscore"; score.textContent = "分数 " + item.score.toFixed(2);
    head.appendChild(title); head.appendChild(p); head.appendChild(line); head.appendChild(score);

    var snip = document.createElement("div");
    snip.className = "rsnippet";
    snip.appendChild(highlight(item.snippet, terms));

    var detail = document.createElement("div");
    detail.className = "detail";
    card.appendChild(head); card.appendChild(snip); card.appendChild(detail);
    card.addEventListener("click", function () { toggleDetail(card, item, terms); });
    resultsEl.appendChild(card);
  });
}

function toggleDetail(card, item, terms) {
  var detail = card.querySelector(".detail");
  if (detail.classList.contains("open")) { detail.classList.remove("open"); return; }
  setStatus("加载原文…");
  fetch("/api/read?path=" + encodeURIComponent(item.path) +
    (item.library ? "&library=" + encodeURIComponent(item.library) : "") +
    "&start_line=" + item.lineStart + "&end_line=" + item.lineEnd)
    .then(function (r) { return r.json(); })
    .then(function (data) {
      detail.textContent = "";
      data.lines.forEach(function (l) {
        var div = document.createElement("div");
        div.className = "dline";
        var ln = document.createElement("span");
        ln.className = "ln"; ln.textContent = l.n + "|";
        var body = document.createElement("span");
        body.appendChild(highlight(l.text, terms));
        div.appendChild(ln); div.appendChild(body);
        detail.appendChild(div);
      });
      detail.classList.add("open");
      setStatus("");
    })
    .catch(function () { setStatus("加载原文失败"); });
}

function doSearch() {
  var q = qEl.value.trim();
  if (!q) { setStatus("请输入关键词"); return; }
  setStatus("检索中…");
  var params = new URLSearchParams({ q: q });
  if (libEl.value) params.set("library", libEl.value);
  fetch("/api/search?" + params.toString())
    .then(function (r) { return r.json(); })
    .then(function (data) {
      if (data.error) { setStatus(data.error); return; }
      renderResults(data.results || [], extractTerms(q));
      setStatus("共 " + (data.results || []).length + " 条");
    })
    .catch(function () { setStatus("检索失败"); });
}

function extractTerms(q) {
  var terms = [];
  var re = /"([^"]*)"|(\\S+)/g; var m;
  while ((m = re.exec(q)) !== null) {
    if (m[1]) terms.push(m[1]);
    else m[2].split(/[^\\u4e00-\\u9fff\\u3040-\\u30ff\\uac00-\\ud7afa-z0-9]+/i).forEach(function (t) {
      if (t) terms.push.apply(terms, t.toLowerCase().match(/[\\u4e00-\\u9fff]{1}|[a-z0-9]+/g) || []);
    });
  }
  return terms.filter(function (v, i, a) { return v && a.indexOf(v) === i; });
}

document.getElementById("go").addEventListener("click", doSearch);
qEl.addEventListener("keydown", function (e) { if (e.key === "Enter") doSearch(); });
loadLibraries();
</script>
</body>
</html>`;
}

function sendJson(res, status, obj) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}

export function startServeServer(options = {}) {
  const host = options.host || "127.0.0.1";
  const port = Number(options.port) || 4319;
  const home = options.home || docdexHome();

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (req.method === "GET" && url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(PAGE_HTML);
      return;
    }
    if (req.method !== "GET") {
      sendJson(res, 405, { error: "method not allowed：仅支持 GET" });
      return;
    }
    if (url.pathname === "/api/libraries") {
      sendJson(res, 200, { libraries: loadLibraries(home).map((l) => l.name) });
      return;
    }
    if (url.pathname === "/api/search") {
      const q = url.searchParams.get("q") || "";
      if (!q.trim()) { sendJson(res, 400, { error: "缺少参数 q（关键词）" }); return; }
      const library = url.searchParams.get("library") || undefined;
      const limit = Number(url.searchParams.get("limit"));
      const pathPrefix = url.searchParams.get("path_prefix") || undefined;
      const libs = loadLibraries(home).filter((l) => !library || l.name === library);
      if (library && !libs.length) { sendJson(res, 404, { error: `没有名为 ${library} 的资料库` }); return; }
      const results = searchDocs(
        libs.map((l) => ({ name: l.name, index: l.index })),
        { query: q, library, limit: Number.isFinite(limit) ? limit : undefined, pathPrefix }
      );
      sendJson(res, 200, { results });
      return;
    }
    if (url.pathname === "/api/read") {
      const reqPath = url.searchParams.get("path") || "";
      if (!reqPath) { sendJson(res, 400, { error: "缺少参数 path" }); return; }
      const library = url.searchParams.get("library") || undefined;
      const startLine = Number(url.searchParams.get("start_line"));
      const endLine = Number(url.searchParams.get("end_line"));
      const result = callTool("read_doc", {
        path: reqPath,
        ...(library ? { library } : {}),
        ...(Number.isFinite(startLine) && startLine > 0 ? { start_line: startLine } : {}),
        ...(Number.isFinite(endLine) && endLine > 0 ? { end_line: endLine } : {}),
      }, home);
      if (result.isError) { sendJson(res, 404, { error: result.content[0].text }); return; }
      const lines = result.content[0].text.split("\n")
        .filter((l) => /^\d+\| /.test(l))
        .map((l) => ({ n: Number(/^(\d+)\|/.exec(l)[1]), text: l.replace(/^\d+\| /, "") }));
      sendJson(res, 200, { path: reqPath, lines });
      return;
    }
    sendJson(res, 404, { error: `未知路径：${url.pathname}` });
  });
  return new Promise((resolve) => server.listen(port, host, () => resolve(server)));
}
