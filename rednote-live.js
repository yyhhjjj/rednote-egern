// rednote-live.js — Egern 原生脚本（Response 类型）
// v18：照 RedNote_Remove_Ads_Lite 的正确思路重写——
//   去水印的关键不是改图片 URL，而是让客户端「不画水印」：
//     media_save_config.disable_watermark = true
//     media_save_config.disable_save       = false
//     function_switch[type=image_download|video_download].enable = true
//     share_info.function_entries 补 video_download
//
// 之前 v16/v17 走的是「把 URL 的 ?imageView2 参数砍掉换原图」，
// 那会让客户端去拉 3MB 原始 JPEG，慢且不是官方口径。v18 默认关闭。

const VERSION = "v44";
const DEBUG = true;
const LOG_URL = "http://172.16.10.207:8899/log";
const STRIP_URLS = true;    // 实测：砍掉 xhscdn URL 的 query/! 后缀 = 无水印原图（普通图已验证有效）

let CTX = null;
let CUR_HP = "";   // clean() 里要用的当前 URL（clean 作用域内拿不到 hp）
let rptN = 0;
let booted = false;
const reportedContainers = new Set();
function snapshotKeys(o) { try { return JSON.stringify(o).slice(0, 500); } catch (e) { return ""; } }

function log(s) {
  if (DEBUG) { try { console.log("[rednote " + VERSION + "] " + s); } catch (e) {} }
}

async function report(obj) {
  if (!CTX || rptN >= 600) return;
  rptN++;
  try { await CTX.http.post(LOG_URL, { body: obj, timeout: 3000 }); } catch (e) {}
}

function isObj(v) { return v !== null && typeof v === "object"; }

// ---------- 核心：解锁保存 + 关水印 ----------
function enableSaving(node) {
  // media_save_config：小红书在这里控制「能不能存」「存的时候要不要烧水印」
  if (isObj(node.media_save_config)) {
    const m = node.media_save_config;
    const isFalse = (v) => v === false || v === "false" || v === 0 || v === "0";
    const isTrue = (v) => v === true || v === "true" || v === 1 || v === "1";
    if (!isFalse(m.disable_save)) {
      m.disable_save = typeof m.disable_save === "string" ? "false" : (typeof m.disable_save === "number" ? 0 : false);
    }
    if (!isTrue(m.disable_watermark)) {
      m.disable_watermark = typeof m.disable_watermark === "string" ? "true" : (typeof m.disable_watermark === "number" ? 1 : true);
    }
  }

  // function_switch：数组，元素形如 {type:"image_download", enable:false, reason:"作者已关闭下载"}
  if (Array.isArray(node.function_switch)) {
    for (const entry of node.function_switch) {
      const t = entry && entry.type;
      if (t === "image_download" || t === "video_download" || t === "live_photo_download") {
        if (entry.enable !== true) entry.enable = true;
        if (entry.reason) delete entry.reason;
      }
    }
  }

  // share_info：长按/分享面板里的下载入口
  if (isObj(node.share_info)) {
    if (!Array.isArray(node.share_info.function_entries)) node.share_info.function_entries = [];
    const fe = node.share_info.function_entries;
    for (const type of ["image_download", "video_download"]) {
      if (!fe.some(e => e && e.type === type)) fe.unshift({ type });
    }
  }

  // 部分接口平铺的开关
  // 通用：任何 *watermark* 布尔/数值开关，一律关掉
  for (const k of Object.keys(node)) {
    const n = k.toLowerCase().replace(/[_-]/g, "");
    if (!n.includes("watermark")) continue;
    const v = node[k];
    if (n.startsWith("disable") || n.startsWith("no") || n.startsWith("hide") || n.startsWith("close")) {
      if (v !== true) { node[k] = typeof v === "number" ? 1 : true; }
    } else if (v === true || v === 1 || v === "1") {
      node[k] = typeof v === "boolean" ? false : 0;
    }
  }

  for (const k of ["can_save", "canSave", "can_download", "allow_download", "saveable", "downloadable"]) {
    if (k in node && (node[k] === false || node[k] === 0 || node[k] === "0")) node[k] = true;
  }
  for (const k of ["disable_save", "disable_download", "forbid_save", "forbid_download"]) {
    if (k in node && (node[k] === true || node[k] === 1 || node[k] === "1")) node[k] = false;
  }
}

// ---------- 可选：把 CDN URL 砍成原图 ----------
// 视频节点判定：这些键出现说明该对象装的是视频流，URL 的 query 不能砍
const VIDEO_KEYS = /^(video|videoinfo|videoinfov2|media|stream|livephoto|livephotoinfo|videourl|masterurl|backupurl)$/;

function stripUrls(node, stat, depth) {
  if (!isObj(node) || depth > 8) return;
  if (Array.isArray(node)) { for (const v of node) stripUrls(v, stat, depth); return; }

  const keys = Object.keys(node);
  const isVideoNode = keys.some(k => VIDEO_KEYS.test(k.toLowerCase().replace(/[_-]/g, "")));

  for (const k of keys) {
    const v = node[k];
    if (typeof v === "string" && /^https?:\/\/[^/]*xhscdn\.com\//.test(v)) {
      let clean = v;
      if (isVideoNode || /master|backup|\.mp4|\/stream\//i.test(v)) {
        // 视频：只砍 ! 后面的水印派生后缀，query（sign/t）必须保留，否则播不动
        clean = v.split("!")[0];
        if (clean !== v) stat.url++;
      } else {
        // 图片：query 和 ! 一起砍，取 CDN 原始文件
        clean = v.split("?")[0].split("#")[0].split("!")[0];
        if (clean !== v) stat.url++;
      }
      if (clean !== v) node[k] = clean;
    } else if (isObj(v)) {
      stripUrls(v, stat, depth + 1);
    }
  }
}

let vidSample = 0;
function reportVideo(node) {
  if (vidSample >= 4) return;
  const keys = Object.keys(node);
  const urlKeys = keys.filter(k => /url|src|master|backup|stream/i.test(k));
  if (!urlKeys.length) return;
  vidSample++;
  const sample = {};
  for (const k of urlKeys.slice(0, 6)) {
    if (typeof node[k] === "string" && /^https?:/.test(node[k])) sample[k] = node[k].slice(0, 150);
    else if (Array.isArray(node[k])) sample[k] = "[array]";
    else if (node[k] && typeof node[k] === "object") sample[k] = "[obj:" + Object.keys(node[k]).slice(0, 6).join(",") + "]";
  }
  report({ type: "vid", keys: keys.slice(0, 14), urls: sample });
}

function clean(node, depth, stat, path) {
  if (!isObj(node) || depth > 8) return;
  if (Array.isArray(node)) { for (const it of node) clean(it, depth, stat, path); return; }

  const nk = Object.keys(node);
  const nkn = nk.map(k => k.toLowerCase().replace(/[_-]/g, ""));
  if (!reportedContainers.has("attrs") && nkn.includes("noteattributes")) {
    reportedContainers.add("attrs");
    report({ type: "attrs", keys: Object.keys(node.note_attributes || {}) });
  }
  if (!reportedContainers.has("vinfo") && nkn.includes("videoinfov2")) {
    reportedContainers.add("vinfo");
    const vi = node.video_info_v2 || node.video_info || {};
    report({ type: "vinfo", keys: Object.keys(vi), media: vi.media ? Object.keys(vi.media) : null });
  }
  const saveKeys = nk.filter(k => /save|download|watermark/i.test(k));
  if (saveKeys.length && !reportedContainers.has("savekeys" + saveKeys.join())) {
    reportedContainers.add("savekeys" + saveKeys.join());
    const snap = {};
    for (const k of saveKeys.slice(0, 6)) snap[k] = JSON.stringify(node[k]).slice(0, 160);
    report({ type: "savekeys", path: path, keys: snapshotKeys(snap) });
  }
  if (nk.some(k => /^(video|video_info|video_info_v2|media|stream|live_photo|livephoto)$/i.test(k))) {
    reportVideo(node);
  }

  // ---- 实况图：完整结构上报（最多 6 次，按 URL 去重）----
  {
    const lpKey = nk.find(k => /^live_?photo$/i.test(k));
    const fidKey0 = nk.find(k => /^live_?photo_?file_?id$/i.test(k));
    const tag = "lp2:" + CUR_HP + ":" + (fidKey0 ? node[fidKey0] : "noid");
    if ((lpKey || fidKey0) && !reportedContainers.has(tag) && reportedContainers.size < 20) {
      reportedContainers.add(tag);
      const lpVal = lpKey ? node[lpKey] : null;
      report({
        type: "lp2",
        url: CUR_HP,
        fid: fidKey0 ? node[fidKey0] : null,
        nodeKeys: nk.slice(0, 16),
        lp: lpKey ? JSON.stringify(lpVal).slice(0, 900) : null,
      });
    }
  }

  // ---- 实况图：live_photo_file_id -> 原始视频（实测 sns-video-bd 返回 200 video/quicktime 原片）----
  try {
    const fidKey = nk.find(k => /^live_?photo_?file_?id$/i.test(k));
    if (fidKey && typeof node[fidKey] === "string" && node[fidKey].includes("/")) {
      const origin = "https://sns-video-bd.xhscdn.com/" + node[fidKey];
      const lp = node.live_photo || node.livePhoto;
      let touched = 0;

      const fixStreams = (streams) => {
        if (!Array.isArray(streams)) return;
        for (const st of streams) {
          if (!st || typeof st !== "object") continue;
          for (const k of ["master_url", "masterUrl", "url", "video_url", "videoUrl"]) {
            if (k in st && st[k] !== origin) { st[k] = origin; touched++; }
          }
          if (Array.isArray(st.backup_urls)) { st.backup_urls = [origin]; touched++; }
        }
      };

      if (lp && typeof lp === "object") {
        const media = lp.media || {};
        // 真实结构：live_photo.media.stream.{h264,h265,av1,...}[].master_url
        if (media.stream && typeof media.stream === "object") {
          for (const codec of Object.keys(media.stream)) fixStreams(media.stream[codec]);
        }
        const vid = media.video || {};
        for (const k of ["master_url", "masterUrl", "url", "video_url", "videoUrl"]) {
          if (k in vid && vid[k] !== origin) { vid[k] = origin; touched++; }
        }
      }

      if (touched && !reportedContainers.has("lpfix:" + path)) {
        reportedContainers.add("lpfix:" + path);
        report({ type: "lpfix", path, fid: node[fidKey], origin, touched });
      }
    }
  } catch (e) {}

  // 兜底：笔记对象没有 media_save_config 就补一个（detailfeed/preload 就没有）
  // ⚠️ 必须保留原字段类型：homefeed 里是字符串 "true"/"false"，imagefeed 里是布尔。
  //    以前无条件写布尔 true，会把 "true" 覆盖成 true，客户端按字符串比对时判定失败 → 水印又出现。
  {
    const setFlag = (obj, key, want) => {
      const cur = obj[key];
      let same;
      if (want === true) same = cur === true || cur === "true" || cur === 1 || cur === "1";
      else same = cur === false || cur === "false" || cur === 0 || cur === "0";
      if (same) return false;
      if (cur === undefined) obj[key] = want;
      else if (typeof cur === "string") obj[key] = want ? "true" : "false";
      else if (typeof cur === "number") obj[key] = want ? 1 : 0;
      else obj[key] = want;
      return true;
    };

    const looksNote = nkn.includes("imageslist") || nkn.includes("imagelist") || nkn.includes("noteattributes");
    if (looksNote) {
      if (!isObj(node.media_save_config)) {
        node.media_save_config = { disable_save: false, disable_watermark: true, disable_weibo_cover: false };
        stat.save++;
      } else {
        if (setFlag(node.media_save_config, "disable_save", false)) stat.save++;
        if (setFlag(node.media_save_config, "disable_watermark", true)) stat.save++;
      }
    }
  }

  const before = JSON.stringify(node.media_save_config || null);
  enableSaving(node);   // 内部已按类型判断
  if (before !== JSON.stringify(node.media_save_config || null)) stat.save++;

  for (const k of Object.keys(node)) {
    if (isObj(node[k])) clean(node[k], depth + 1, stat, path + "." + k);
  }
}

export default async function (ctx) {
  CTX = ctx;
  const __u = (ctx.request && ctx.request.url) || "";
  CUR_HP = __u.split("?")[0];
  if (!booted) {
    booted = true;
    try {
      if (CTX.storage.get("ver") !== VERSION) {
        CTX.storage.set("ver", VERSION);
        CTX.storage.delete("seen");
        CTX.storage.delete("rptN");
        CTX.storage.delete("mscDone");
        report({ type: "boot", version: VERSION });
      }
    } catch (e) {}
  }

  const url = (ctx.request && ctx.request.url) || "";
  const hp = url.split("?")[0];
  const ct = (ctx.response.headers && (ctx.response.headers["content-type"] || ctx.response.headers["Content-Type"])) || "";

  // 每次进入都留痕（前 12 次），确认脚本真的被调用
  if (!reportedContainers.has("in:" + hp)) {
    reportedContainers.add("in:" + hp);
    report({ type: "in", v: VERSION, url: hp, ct: ct.slice(0, 40) });
  }

  if (!/json|text/i.test(ct)) {
    if (/\/note\//.test(hp)) report({ type: "req", url: hp, ct: ct.slice(0, 40), skipped: "ct" });
    return;
  }

  // 一次性拿字节：先按 UTF-8 解，解不出 JSON 再试 gunzip / brotli
  let rawBytes;
  try {
    rawBytes = new Uint8Array(await ctx.response.arrayBuffer());
  } catch (e) {
    log("read fail " + e.message);
    return;
  }

  const dec = new TextDecoder("utf-8");
  let text = dec.decode(rawBytes);

  const looksJson = (t) => {
    const s2 = (t || "").trimStart();
    return s2.startsWith("{") || s2.startsWith("[");
  };

  if (!looksJson(text)) {
    let fixed = null;
    try {
      const un = await ctx.compress.gunzip(rawBytes);
      if (un && un.length) fixed = dec.decode(un);
    } catch (e) {}
    if (!fixed) {
      try {
        const un = await ctx.compress.unbrotli(rawBytes);
        if (un && un.length) fixed = dec.decode(un);
      } catch (e) {}
    }
    if (fixed && looksJson(fixed)) {
      text = fixed;
      report({ type: "decompress", url: hp, how: "gunzip/brotli", len: text.length });
    } else {
      report({ type: "notjson", url: hp, len: text.length, head: text.slice(0, 80) });
      return { body: rawBytes };
    }
  }

  // 原始字节里直接找「保存/水印」关键字段，绕开层级猜测
  for (const needle of ["media_save_config", "disable_save", "disable_watermark", "function_switch", "live_photo", "video_info_v2"]) {
    if (text.includes(needle) && !reportedContainers.has("raw:" + needle)) {
      reportedContainers.add("raw:" + needle);
      const i = text.indexOf(needle);
      report({ type: "mscraw", needle, url: hp, snippet: text.slice(Math.max(0, i - 60), i + 220) });
    }
  }

  // 实况图：把 live_photo / live_photo_file_id 的完整结构抓回来
  if (/live_photo_file_id/.test(text)) {
    const key = "lp:" + hp;
    if (!reportedContainers.has(key) && reportedContainers.size < 12) {
      reportedContainers.add(key);
      const i = text.indexOf("live_photo_file_id");
      report({ type: "lpraw2", url: hp, snip: text.slice(Math.max(0, i - 80), i + 900) });
    }
  }

  // 诊断：对笔记类接口上报原始文本特征，确认引号是否被转义
  if (/note\/(detailfeed|imagefeed|feed)|homefeed/i.test(hp)) {
    report({
      type: "scan",
      url: hp,
      len: text.length,
      hasMSC: text.includes("media_save_config"),
      plainFalse: /"disable_watermark"\s*:\s*false/.test(text),
      escFalse: text.includes('\\"disable_watermark\\"'),
      snip: text.slice(text.indexOf("media_save_config"), text.indexOf("media_save_config") + 120),
    });
  }

  // ---- 文本级替换：兼容 true/false 与 "true"/"false"，也兼容被转义的引号 ----
  let flipped = 0;
  {
    const flipVal = (src, key, fromVal, toVal) => {
      let n = 0;
      const re = new RegExp('\\\\?"' + key + '\\\\?"\\s*:\\s*\\\\?"?(\\w+)', "g");
      const out = src.replace(re, (m, val) => {
        if (String(val).toLowerCase() !== fromVal) return m;
        n++;
        return m.replace(val, toVal);
      });
      return [out, n];
    };

    const pairs = [
      ["disable_watermark", "false", "true"],
      ["disable_save", "true", "false"],
      ["disable_weibo_cover", "true", "false"],
      ["watermark", "true", "false"],
      ["has_watermark", "true", "false"],
    ];
    for (const [k, from, to] of pairs) {
      const [t2, n] = flipVal(text, k, from, to);
      text = t2;
      flipped += n;
    }

    // function_switch 里的下载项：enable:false -> true，并去掉 reason
    const fsRe = /\{[^{}]*"type"\s*:\s*"(?:image_download|video_download|live_photo_download)"[^{}]*\}/g;
    text = text.replace(fsRe, (blk) => {
      let out = blk.replace(/"enable"\s*:\s*(?:false|"false")/g, '"enable":true');
      out = out.replace(/,\s*"reason"\s*:\s*"[^"]*"/g, "");
      if (out !== blk) flipped++;
      return out;
    });
  }

  if (/media_save_config|disable_watermark|function_switch/.test(text) || flipped) {
    report({ type: "flip", n: flipped, url: hp, len: text.length });
    log(`FLIP ${flipped} :: ${hp.slice(0, 70)}`);
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    log(`parse fail ${hp.slice(0, 60)} :: ${e.message}`);
    report({
      type: "parsefail",
      url: hp,
      len: text.length,
      err: e.message,
      head: text.slice(0, 120),
      tail: text.slice(-120),
    });
    return { body: text };   // 文本级替换已生效，原样回传
  }
  if (!isObj(data)) return { body: text };

  const stat = { save: 0, url: 0 };
  try {
    clean(data, 0, stat, "");
    if (STRIP_URLS) stripUrls(data, stat, 0);
  } catch (e) {
    log("err " + e.message);
    return { body: data };
  }

  const hit = stat.save + stat.url;
  if (hit || /note|feed/i.test(hp)) {
    log(`OUT save=${stat.save} url=${stat.url} :: ${hp.slice(0, 80)}`);
    report({ type: "out", v: VERSION, save: stat.save, urlN: stat.url, url: hp });

    // 第一次命中 media_save_config 时，把它改后的样子报上来核对
    if (stat.save && rptN < 40) {
      try {
        const m = JSON.stringify(data).match(/"media_save_config":\{[^}]*\}/);
        if (m) report({ type: "msc", value: m[0].slice(0, 300) });
      } catch (e) {}
    }
  }

  // 返回 data 的序列化结果：flip 已写进 data，clean 的修改也在 data 上
  try {
    return { body: JSON.stringify(data) };
  } catch (e) {
    return { body: text };
  }
}
