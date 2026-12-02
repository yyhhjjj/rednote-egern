// rednote-live.js — Egern 原生脚本（Response 类型）
// v45：按 ucmao/media-parser 的解析策略重写
//   图片 → https://sns-img-qc.xhscdn.com/{fileId}?imageView2/2/w/1920/format/jpg
//   视频 → consumer.originVideoKey → sns-video-bd；其次 mediaV2 投屏流；再按 streamType 258/301 过滤（排除 259/309）
//   实况 → live_photo_file_id → sns-video-bd 原片；否则保留 image.stream.h264[0].masterUrl
//   另：media_save_config 的 disable_watermark/disable_save 按原字段类型翻转

const VERSION = "v54";
const DEBUG = false;   // 稳定后关闭，不再往 Mac 发日志
const LOG_URL = "http://172.16.10.207:8899/log";   // Mac 不在线时自动静默失败

let CTX = null;
let CUR_HP = "";
let booted = false;
let rptN = 0;
const seen = new Set();

function log(s) { if (DEBUG) { try { console.log("[rednote " + VERSION + "] " + s); } catch (e) {} } }

async function report(obj) {
  if (!CTX || rptN >= 800) return;
  rptN++;
  try { await CTX.http.post(LOG_URL, { body: obj, timeout: 3000 }); } catch (e) {}
}

function isObj(v) { return v !== null && typeof v === "object"; }
function norm(k) { return String(k).toLowerCase().replace(/[_-]/g, ""); }

const URL_KEYS = new Set([
  "url", "urldefault", "urlpre", "urltrace", "urlraw", "masterurl", "videourl",
  "firstframe", "thumbnail", "thumb", "coverurl", "imgurl", "imageurl",
]);

// ===== 参考 ucmao/media-parser =====
// 保留原始 host 与 path，只把 query 规范成 1920 JPG。
// 重建域名（sns-img-qc）在部分 id 上会 403/404，导致封面整片空白。
// 轻量清洗：只删水印派生后缀与 watermark 参数，保留 host/path/sign/t
// （重建 URL 会让部分 id 404/403，导致封面空白）
// 图片：保留完整 path（含 notes_pre_post/ 这类目录前缀），统一重建为 1920 JPG。
// 实测 sns-img-qc.xhscdn.com/{完整path}?imageView2/2/w/1920/format/jpg = 200（media-parser 同款）
// 之前只取最后一段会丢掉目录前缀 -> 404，封面就整片空白。
function cleanImage(u) {
  if (typeof u !== "string" || !/^https?:\/\//.test(u)) return u;
  const s0 = u.replace(/\\u002F/g, "/");
  const rest = s0.split("//")[1];
  if (!rest) return u;
  const host = rest.split("/")[0];
  const path = rest.split("/").slice(1).join("/").split("?")[0].split("#")[0].split("!")[0];
  if (!path) return u;
  const newHost = /^sns-(img|na-i|webpic)/i.test(host) ? "sns-img-qc.xhscdn.com" : host;
  return `https://${newHost}/${path}?imageView2/2/w/1920/format/jpg`;
}

function extractImageId(u) {
  if (typeof u !== "string") return null;
  const s = u.replace(/\\u002F/g, "/");
  const m = s.match(/\/([0-9a-f]{32})\/([^!?]+)/i);
  if (m) return m[2];
  const seg = s.split("?")[0].split("!")[0].split("/").pop() || "";
  if (/^[0-9a-z]{20,}$/i.test(seg)) return seg;
  return null;
}

function isVideoUrl(u) { return /\.mp4|\/stream\//i.test(u) || /sns-video/i.test(u); }

function pickCleanVideo(vid) {
  if (!isObj(vid)) return null;
  const c = isObj(vid.consumer) ? vid.consumer : {};
  const ok = c.originVideoKey || c.origin_video_key || vid.originVideoKey || vid.origin_video_key;
  if (ok) return VID(ok);

  const mv2 = vid.mediaV2 || vid.media_v2;
  if (mv2) {
    let o = mv2;
    if (typeof o === "string") { try { o = JSON.parse(o); } catch (e) { o = {}; } }
    const op = (isObj(o.media) && isObj(o.media.video) && o.media.video.opaque1) || o.opaque1 || {};
    if (op.hd_screencast_stream) return op.hd_screencast_stream;
    if (op.default_screencast_stream) return op.default_screencast_stream;
  }

  const stream = (isObj(vid.media) && vid.media.stream) || vid.stream || {};
  let fallback = null;
  for (const codec of ["h264", "h265", "av1"]) {
    const arr = stream[codec];
    if (!Array.isArray(arr)) continue;
    for (const st of arr) {
      if (!isObj(st)) continue;
      const u = st.masterUrl || st.master_url;
      if (!u) continue;
      const t = Number(st.streamType != null ? st.streamType : st.stream_type);
      const desc = String(st.streamDesc || st.stream_desc || "");
      if (t === 258 || t === 301 || /X264_MP4/i.test(desc)) return u;
      if (t !== 259 && t !== 309 && !fallback) fallback = u;
    }
  }
  return fallback;
}

// 图片重建 / 视频选流
function rewriteUrls(node, stat, depth) {
  if (!isObj(node) || depth > 8) return;
  if (Array.isArray(node)) { for (const it of node) rewriteUrls(it, stat, depth); return; }

  for (const k of Object.keys(node)) {
    const v = node[k];
    if (typeof v === "string" && /^https?:\/\//.test(v)) {
      const n = norm(k);
      if (!(URL_KEYS.has(n) || /url/i.test(k))) continue;

      if (isVideoUrl(v)) {
        const clean = pickCleanVideo(node);
        if (clean && clean !== v) { node[k] = clean; stat.video++; }
        continue;
      }
      const clean = cleanImage(v);
      if (clean !== v) { node[k] = clean; stat.image++; }
    } else if (isObj(v)) {
      rewriteUrls(v, stat, depth + 1);
    }
  }
}

// ===== 保存/水印开关（保留原字段类型）=====
function setFlag(obj, key, want) {
  const cur = obj[key];
  const same = want
    ? (cur === true || cur === "true" || cur === 1 || cur === "1")
    : (cur === false || cur === "false" || cur === 0 || cur === "0");
  if (same) return false;
  if (cur === undefined) obj[key] = want;
  else if (typeof cur === "string") obj[key] = want ? "true" : "false";
  else if (typeof cur === "number") obj[key] = want ? 1 : 0;
  else obj[key] = want;
  return true;
}

function enableSaving(node, stat) {
  if (isObj(node.media_save_config)) {
    const m = node.media_save_config;
    if (setFlag(m, "disable_save", false)) stat.save++;
    if (setFlag(m, "disable_watermark", true)) stat.save++;
  }
  if (Array.isArray(node.function_switch)) {
    for (const e of node.function_switch) {
      const t = e && e.type;
      if (t === "image_download" || t === "video_download" || t === "live_photo_download") {
        if (e.enable !== true) { e.enable = true; stat.save++; }
        if (e.reason) delete e.reason;
      }
    }
  }
}

// ===== 实况图：保留 App 自己的 stream 地址（实测 sns-video-v3 + sign 可用，585KB）
// 只有地址缺失时才用 live_photo_file_id 兜底；水印交给 disable_watermark 控制
function fixLivePhoto(node, stat) {
  const keys = Object.keys(node);
  const fidKey = keys.find(k => /^live_?photo_?file_?id$/i.test(k));
  const lpKey = keys.find(k => /^live_?photo$/i.test(k));
  if (!lpKey || !isObj(node[lpKey])) return;

  const media = node[lpKey].media;
  if (!isObj(media) || !isObj(media.stream)) return;

  const origin = fidKey && typeof node[fidKey] === "string" && node[fidKey].includes("/")
    ? VID(node[fidKey]) : null;

  for (const codec of Object.keys(media.stream)) {
    const arr = media.stream[codec];
    if (!Array.isArray(arr)) continue;
    for (const st of arr) {
      if (!isObj(st)) continue;
      const u = st.masterUrl || st.master_url;
      if (u) continue;                       // 已有地址 → 一律不动
      if (origin) {
        st.masterUrl = origin;
        stat.live++;
      }
    }
  }
}

// 通用：任何 *watermark* 字段一律关掉（播放浮层也可能由它控制），保留原字段类型
function killWatermarkFlags(node, stat) {
  for (const k of Object.keys(node)) {
    const v = node[k];
    const n = norm(k);
    if (!n.includes("watermark")) continue;
    if (typeof v === "boolean" || typeof v === "number" || typeof v === "string") {
      const isDisable = /^(disable|no|hide|close|remove)/.test(n);
      const want = isDisable;
      const cur = typeof v === "boolean" ? v : String(v);
      const same = want ? (cur === true || cur === "true" || cur === 1 || cur === "1")
                        : (cur === false || cur === "false" || cur === 0 || cur === "0");
      if (!same) {
        node[k] = typeof v === "boolean" ? want : (typeof v === "number" ? (want ? 1 : 0) : (want ? "true" : "false"));
        stat.wm++;
      }
    }
  }
}

let lpReported = 0;
function reportLiveStreams(node) {
  if (lpReported >= 2) return;
  const keys = Object.keys(node);
  const lpKey = keys.find(k => /^live_?photo$/i.test(k));
  const fidKey = keys.find(k => /^live_?photo_?file_?id$/i.test(k));
  if (!lpKey && !fidKey) return;
  if (!lpKey || !isObj(node[lpKey])) {
    // 只有 file_id、没有 stream 的情况，也报一条
    lpReported++;
    report({ type: "lpstream", url: CUR_HP, onlyFid: String(node[fidKey] || "").slice(0, 80), streams: [] });
    return;
  }
  const media = node[lpKey].media;
  if (!isObj(media) || !isObj(media.stream)) return;
  lpReported++;
  // 在 stream 里找 _19 / type=19 的干净流；找到就把所有 stream 指向它
  let cleanUrl = null;
  for (const codec of Object.keys(media.stream)) {
    const arr = media.stream[codec];
    if (!Array.isArray(arr)) continue;
    for (const st of arr) {
      if (!isObj(st)) continue;
      const u = String(st.masterUrl || st.master_url || "");
      const t = Number(st.streamType != null ? st.streamType : st.stream_type);
      if (t === 19 || /_19\.mp4/i.test(u)) { cleanUrl = u; break; }
    }
    if (cleanUrl) break;
  }
  if (cleanUrl) {
    for (const codec of Object.keys(media.stream)) {
      const arr = media.stream[codec];
      if (!Array.isArray(arr)) continue;
      for (const st of arr) {
        if (!isObj(st)) continue;
        if (st.masterUrl && st.masterUrl !== cleanUrl) { st.masterUrl = cleanUrl; stat.live++; }
        if (st.master_url && st.master_url !== cleanUrl) { st.master_url = cleanUrl; stat.live++; }
      }
    }
  }
  const out = [];
  for (const codec of Object.keys(media.stream)) {
    const arr = media.stream[codec];
    if (!Array.isArray(arr)) continue;
    for (const st of arr) {
      if (!isObj(st)) continue;
      out.push({
        codec,
        type: st.streamType != null ? st.streamType : st.stream_type,
        desc: String(st.streamDesc || st.stream_desc || "").slice(0, 40),
        url: String(st.masterUrl || st.master_url || "").slice(0, 110),
      });
    }
  }
  report({ type: "lpstream", url: CUR_HP, streams: out });
}

function clean(node, depth, stat, path) {
  if (!isObj(node) || depth > 8) return;
  if (Array.isArray(node)) { for (const it of node) clean(it, depth, stat, path); return; }

  enableSaving(node, stat);
  fixLivePhoto(node, stat);
  killWatermarkFlags(node, stat);
  reportLiveStreams(node);
  for (const k of Object.keys(node)) {
    if (/^(video|videoinfo|videov2|videoinfov2|media)$/i.test(norm(k)) && isObj(node[k])) {
      fixVideoContainer(node[k], stat);
    }
  }

  // 笔记对象兜底注入
  const nkn = Object.keys(node).map(norm);
  if (nkn.includes("imageslist") || nkn.includes("imagelist") || nkn.includes("noteattributes")) {
    if (!isObj(node.media_save_config)) {
      node.media_save_config = { disable_save: false, disable_watermark: true };
      stat.save++;
    }
  }

  for (const k of Object.keys(node)) clean(node[k], depth + 1, stat, path + "." + k);
}

export default async function (ctx) {
  CTX = ctx;
  const url = (ctx.request && ctx.request.url) || "";
  const hp = url.split("?")[0];
  CUR_HP = hp;

  if (!booted) {
    booted = true;
    try {
      if (ctx.storage.get("ver") !== VERSION) {
        ctx.storage.set("ver", VERSION);
        report({ type: "boot", version: VERSION });
      }
    } catch (e) {}
  }

  // 一次性把小红书请求里的 Cookie 交上来（用于本地 media-parser 登录态测试）
  try {
    const ck = (ctx.request.headers && (ctx.request.headers["cookie"] || ctx.request.headers["Cookie"])) || "";
    if (ck && /a1=|web_session|webId/i.test(ck) && !seen.has("cookie")) {
      seen.add("cookie");
      report({ type: "cookie", url: hp, cookie: ck.slice(0, 900) });
    }
  } catch (e) {}

  if (!seen.has("in:" + hp) && seen.size < 220) {
    seen.add("in:" + hp);
    report({ type: "in", v: VERSION, url: hp });
  }

  const ct = (ctx.response.headers && (ctx.response.headers["content-type"] || ctx.response.headers["Content-Type"])) || "";
  if (!/json|text/i.test(ct)) return;

  let bytes;
  try {
    bytes = new Uint8Array(await ctx.response.arrayBuffer());
  } catch (e) { return; }

  const dec = new TextDecoder("utf-8");
  let text = dec.decode(bytes);
  const looksJson = (t) => { const s = (t || "").trimStart(); return s.startsWith("{") || s.startsWith("["); };

  if (!looksJson(text)) {
    let fixed = null;
    try { const u = await ctx.compress.gunzip(bytes); if (u && u.length) fixed = dec.decode(u); } catch (e) {}
    if (!fixed) { try { const u = await ctx.compress.unbrotli(bytes); if (u && u.length) fixed = dec.decode(u); } catch (e) {} }
    if (!fixed || !looksJson(fixed)) return { body: bytes };
    text = fixed;
  }

  // 文本级翻转（兼容字符串/布尔/转义引号）
  let flipped = 0;
  {
    const flip = (src, key, fromVal, toVal) => {
      let n = 0;
      const re = new RegExp('\\\\?"' + key + '\\\\?"\\s*:\\s*\\\\?"?(\\w+)', "g");
      const out = src.replace(re, (m, val) => {
        if (String(val).toLowerCase() !== fromVal) return m;
        n++;
        return m.replace(val, toVal);
      });
      return [out, n];
    };
    for (const [k, f, t] of [["disable_watermark", "false", "true"], ["disable_save", "true", "false"]]) {
      const [s2, n] = flip(text, k, f, t);
      text = s2; flipped += n;
    }
  }

  let data;
  try { data = JSON.parse(text); } catch (e) { return { body: text }; }
  if (!isObj(data)) return { body: text };

  const stat = { video: 0, image: 0, live: 0, save: 0, wm: 0 };
  try {
    clean(data, 0, stat, "");
    rewriteUrls(data, stat, 0);
  } catch (e) {
    log("err " + e.message);
    return { body: data };
  }

  const hit = stat.video + stat.image + stat.live + stat.save + stat.wm;
  if (hit || /note|feed/i.test(hp)) {
    const tag = "out:" + hp;
    if (!seen.has(tag)) {
      seen.add(tag);
      report({ type: "out", v: VERSION, video: stat.video, image: stat.image, live: stat.live, save: stat.save, wm: stat.wm, url: hp });
    }
  }

  try { return { body: JSON.stringify(data) }; } catch (e) { return { body: text }; }
}
