// src/search.js —— 分词 + BM25 + 片段（snippet）
// 分词：英文/数字转小写按非字母数字切词；连续中日韩字符切成重叠二元组（长度 1 保留单字）。
// 打分：BM25（k1=1.2, b=0.75），标题命中 ×2.5，heading 命中 ×1.6；短语命中额外加分。
const K1 = 1.2;
const B = 0.75;
const SNIPPET_RADIUS = 60;
const MAX_LIMIT = 20;

// u 标志：\u{20000}-\u{2fa1f} 覆盖 CJK 扩展 B 区（码点迭代，避免拆散代理对）
const TOKEN_RE = /[a-z0-9]+|[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af\u{20000}-\u{2fa1f}]+/gu;
const CJK_SINGLE_RE = /^[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af\u{20000}-\u{2fa1f}]$/u;

/** 分词（输入通常已小写） */
export function tokenize(text) {
  const tokens = [];
  const str = String(text || "").toLowerCase();
  TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = TOKEN_RE.exec(str)) !== null) {
    const s = m[0];
    if (s.length > 1 && !/^[a-z0-9]+$/.test(s)) {
      // 按码点切二元组（扩展 B 区等 astral 字符不会被拆成代理半字）
      const cps = Array.from(s);
      if (cps.length > 1) {
        for (let i = 0; i + 1 < cps.length; i++) tokens.push(cps[i] + cps[i + 1]);
      } else {
        tokens.push(s);
      }
    } else {
      tokens.push(s);
    }
  }
  return tokens;
}

/** 查询解析：双引号短语 + 普通词 */
export function parseQuery(query) {
  const phrases = [];
  const terms = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m;
  while ((m = re.exec(String(query || ""))) !== null) {
    if (m[1] !== undefined && m[1]) phrases.push(m[1]);
    else terms.push(...tokenize(m[2]));
  }
  return { phrases, terms: [...new Set(terms)] };
}

function clampLimit(limit) {
  const n = Number(limit);
  if (!Number.isInteger(n) || n <= 0) return 8;
  return Math.min(n, MAX_LIMIT);
}

/** 片段：首个命中词前后约 60 字，换行替空格，超长两端加省略号 */
export function makeSnippet(text, queryTokens, radius = SNIPPET_RADIUS) {
  const lower = String(text || "").toLowerCase();
  let bestIdx = -1;
  let bestLen = 0;
  for (const tok of queryTokens) {
    if (!tok) continue;
    const idx = lower.indexOf(tok);
    if (idx !== -1 && tok.length > bestLen) { bestIdx = idx; bestLen = tok.length; }
  }
  if (bestIdx === -1) {
    const head = text.slice(0, radius * 2);
    return head.length < text.length ? head + "…" : head;
  }
  const start = Math.max(0, bestIdx - radius);
  const end = Math.min(text.length, bestIdx + bestLen + radius);
  let snippet = text.slice(start, end).replace(/\s*\n\s*/g, " ");
  if (start > 0) snippet = "…" + snippet;
  if (end < text.length) snippet = snippet + "…";
  return snippet;
}

// 每个索引对象只构建一次倒排表（WeakMap 缓存，1 万 chunk 规模秒级内完成）
const INDEX_CACHE = new WeakMap();

function buildIndex(indexObj) {
  const cached = INDEX_CACHE.get(indexObj);
  if (cached) return cached;
  const docs = [];
  const postings = new Map(); // term -> Map(docIdx -> tf)
  const titleTokenSets = [];
  const headingTokenSets = [];
  let totalLen = 0;
  const fileNames = Object.keys(indexObj.files || {});
  for (const rel of fileNames) {
    const file = indexObj.files[rel];
    const chunks = file.chunks || [];
    chunks.forEach((chunk, ci) => {
      const docIdx = docs.length;
      const textTokens = tokenize(chunk.text);
      const titleTokens = tokenize(file.title || "");
      const headingTokens = tokenize(chunk.heading || "");
      titleTokenSets[docIdx] = new Set(titleTokens);
      headingTokenSets[docIdx] = new Set(headingTokens);
      totalLen += Math.max(1, textTokens.length);
      for (const tok of textTokens) {
        let pm = postings.get(tok);
        if (!pm) { pm = new Map(); postings.set(tok, pm); }
        pm.set(docIdx, (pm.get(docIdx) || 0) + 1);
      }
      for (const tok of titleTokens) {
        if (!textTokens.includes(tok)) {
          let pm = postings.get(tok);
          if (!pm) { pm = new Map(); postings.set(tok, pm); }
          pm.set(docIdx, (pm.get(docIdx) || 0) + 0.5); // 标题词也计入 tf（半权重）
        }
      }
      docs.push({
        library: indexObj.library,
        path: rel, // 相对路径（统一 / 分隔），read_doc / outline_doc 同时接受相对与绝对路径
        rel,
        title: file.title || "",
        heading: chunk.heading || "",
        lineStart: chunk.lineStart,
        lineEnd: chunk.lineEnd,
        text: chunk.text,
        tokens: textTokens,
      });
    });
  }
  const avgLen = totalLen / Math.max(1, docs.length);
  const entry = { docs, postings, titleTokenSets, headingTokenSets, avgLen, n: docs.length };
  INDEX_CACHE.set(indexObj, entry);
  return entry;
}

function idf(df, n) {
  return Math.log(1 + (n - df + 0.5) / (df + 0.5));
}

/**
 * 检索。
 * @param {Array<{name: string, index: object}>} libraries [{name, index}]
 * @param {object} [options] { query, library, limit, pathPrefix }
 * @returns {Array<{library, path, title, heading, lineStart, lineEnd, score, snippet}>}
 */
export function searchDocs(libraries, options = {}) {
  const { query, library, limit, pathPrefix } = options;
  if (!query || !String(query).trim()) return [];
  const { phrases, terms } = parseQuery(query);
  if (!terms.length && !phrases.length) return [];

  const queryTokens = terms;
  // 单字 CJK 查询：索引侧只收二元组，单字查询用子串兜底召回（查询侧方案，不改索引与排序）
  const singleCharTerms = terms.filter((t) => CJK_SINGLE_RE.test(t));
  const wanted = library ? [library] : libraries.map((l) => l.name);
  const results = [];
  let hitQueryTokens = [...queryTokens];

  for (const lib of libraries) {
    if (!wanted.includes(lib.name)) continue;
    const indexObj = lib.index;
    if (!indexObj || !indexObj.files) continue; // 未建索引的库跳过
    const entry = buildIndex(indexObj);
    const { docs, postings, titleTokenSets, headingTokenSets, avgLen, n } = entry;
    const prefix = pathPrefix ? String(pathPrefix) : null;

    for (let di = 0; di < docs.length; di++) {
      const doc = docs[di];
      if (prefix && !doc.path.toLowerCase().includes(prefix.toLowerCase()) &&
          !doc.rel.toLowerCase().includes(prefix.toLowerCase())) continue;
      let score = 0;
      for (const term of terms) {
        const pm = postings.get(term);
        if (!pm) continue;
        const tf = pm.get(di) || 0;
        if (!tf) continue;
        const df = pm.size;
        let s = idf(df, n) * (tf * (K1 + 1)) / (tf + K1 * (1 - B + B * (doc.tokens.length || 1) / avgLen));
        if (titleTokenSets[di].has(term)) s *= 2.5;
        else if (headingTokenSets[di].has(term)) s *= 1.6;
        score += s;
      }
      // 单字 CJK 兜底：BM25 未命中但正文含该字时给固定分（标题含则 ×2.5）
      if (score === 0 && singleCharTerms.length) {
        const lowerText = doc.text.toLowerCase();
        const lowerTitle = String(doc.title || "").toLowerCase();
        for (const term of singleCharTerms) {
          if (lowerText.includes(term)) {
            score += lowerTitle.includes(term) ? 2.5 : 1;
            break;
          }
        }
      }
      // 短语命中额外加分
      const lowerText = doc.text.toLowerCase();
      for (const phrase of phrases) {
        const p = lowerText.split(String(phrase).toLowerCase()).length - 1;
        if (p > 0) score += p * 5;
      }
      if (score > 0) {
        results.push({
          library: lib.name,
          path: doc.path,
          title: doc.title,
          heading: doc.heading,
          lineStart: doc.lineStart,
          lineEnd: doc.lineEnd,
          score,
          snippet: makeSnippet(doc.text, hitQueryTokens),
        });
      }
    }
  }

  results.sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : a.path > b.path ? 1 : a.lineStart - b.lineStart));
  return results.slice(0, clampLimit(limit));
}

/** 汇总各库统计（供 library_stats / CLI stats 使用） */
export function librarySummaries(libraries) {
  return libraries.map((lib) => {
    const indexObj = lib.index;
    if (!indexObj || !indexObj.files) {
      return { library: lib.name, files: 0, chunks: 0, indexSize: 0, builtAt: null, skipped: null };
    }
    let chunks = 0;
    for (const rel of Object.keys(indexObj.files)) chunks += (indexObj.files[rel].chunks || []).length;
    return {
      library: lib.name,
      root: indexObj.root,
      files: Object.keys(indexObj.files).length,
      chunks,
      indexSize: indexObj.indexSize || 0,
      builtAt: indexObj.builtAt,
      skipped: indexObj.skipped || null,
    };
  });
}
