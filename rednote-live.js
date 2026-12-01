// rednote-live.js — Egern 原生脚本（Response 类型）
// 文档依据：https://egernapp.com/docs/javascript-api
//
// v9：加「端点侦察」——把经过脚本的每条 host+path 去重记到 ctx.storage，
//     日志里只打一次 SEEN，避免刷屏，同时能一次看清小红书到底走了哪些接口。
//     还会把疑似笔记对象的字段名 DUMP 出来，用来定位 note 数据在哪个响应里。
//
// 现状：v8 已验证 ct=json/ce=none 正常、封面正常；但 feed/detail 响应里
//       v=i=f=s=u 全 0，说明「带 URL 的笔记 JSON」没有经过脚本，或字段名不同。

const MODE = "rewrite";     // "observe" | "rewrite"
const DEBUG = true;
const DISCOVER = true;      // 端点去重记录

const CDN_VIDEO = "https://sns-video-bd.xhscdn.com/";
const CDN_IMG = "https://sns-img-bd.xhscdn.com/";

let CTX = null;

function log(s) {
  if (DEBUG) { try { console.log("[rednote v10] " + s); } catch (e) {} }
}

// 端点去重（持久化，避免日志刷屏）
function markSeen(hp) {
  if (!DISCOVER || !CTX) return false;
  try {
    const arr = CTX.storage.getJSON("seen") || [];
    if (arr.includes(hp) || arr.length >= 80) return false;
    arr.push(hp);
    CTX.storage.setJSON("seen", arr);
    return true;
  } catch (e) { return false; }
}

function looksWatermarked(u) {
  return typeof u === "string" && /!(nd_dft_)?(wgth|wlteh|wmc|watermark)|watermark|waterMark/i.test(u);
}

function cleanUrl(u) {
  if (typeof u !== "string" || !/^https?:\/\//i.test(u)) return u;
  let out = u;
  out = out.replace(/!(nd_[a-z0-9_]+)/gi, "");
  out = out.replace(/([?&])(watermark|waterMark|wm)=[^&#]*/gi, "$1");
  out = out.replace(/[?&]+$/, "").replace(/&&+/g, "&").replace(/\?&/, "?");
  return out;
}

function unlockSave(node, stat) {
  for (const k of Object.keys(node)) {
    const v = node[k];
    if (typeof v !== "boolean" && typeof v !== "number" && typeof v !== "string") continue;
    if (/^(can|allow|is)?_?(save|download)/i.test(k) || /^(saveable|downloadable)$/i.test(k)) {
      if (v === false || v === 0 || v === "0" || v === "false") {
        node[k] = typeof v === "boolean" ? true : typeof v === "number" ? 1 : "1";
        stat.save++;
      }
    }
    if (/^(disable|forbid|ban|no|close)_?(save|download)/i.test(k)) {
      if (v === true || v === 1 || v === "1" || v === "true") {
        node[k] = typeof v === "boolean" ? false : typeof v === "number" ? 0 : "0";
        stat.save++;
      }
    }
  }
}

let dumped = 0;
function walk(node, stat, path) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) { for (const v of node) walk(v, stat, path); return; }

  const c = (typeof node.consumer === "object" && node.consumer) || {};
  const vk = c.originVideoKey || node.originVideoKey;
  const ik = c.originImageKey || node.originImageKey;

  // DUMP：疑似笔记对象（含 imageList/noteId/desc/title 任一个）
  const keys = Object.keys(node);
  if (dumped < 8 && keys.some(k => /^(imageList|noteId|note_id|desc|title|time|user|interactInfo)$/.test(k))) {
    dumped++;
    log(`DUMP${path} keys=[${keys.slice(0, 14).join(",")}] vk=${String(vk || "").slice(0, 16)} ik=${String(ik || "").slice(0, 16)}`);
    if (node.permission) log(`DUMP${path}.permission=${JSON.stringify(node.permission).slice(0, 160)}`);
  }

  const curVideo = node.url || node.masterUrl || node.videoUrl || "";
  if (vk && curVideo && (looksWatermarked(curVideo) || !String(curVideo).includes(String(vk)))) {
    const u = CDN_VIDEO + vk;
    node.url = u;
    if ("masterUrl" in node) node.masterUrl = u;
    if ("videoUrl" in node) node.videoUrl = u;
    if ("backupUrls" in node) node.backupUrls = [u];
    stat.video++;
  }

  if (ik && String(ik).includes("/")) {
    const i = CDN_IMG + ik;
    for (const k of ["firstFrame", "thumbnail"]) {
      if (k in node && looksWatermarked(node[k]) && node[k] !== i) { node[k] = i; stat.image++; }
    }
  }

  for (const k of ["watermark", "waterMark", "hasWatermark", "watermarkType"]) {
    if (!(k in node)) continue;
    const v = node[k];
    if (v === true || v === 1 || v === "1") {
      node[k] = typeof v === "boolean" ? false : 0;
      stat.flag++;
    }
  }

  unlockSave(node, stat);

  for (const k of ["url", "urlDefault", "urlPre", "urlTrace", "masterUrl", "videoUrl", "firstFrame", "thumbnail"]) {
    if (typeof node[k] === "string") {
      const n = cleanUrl(node[k]);
      if (n !== node[k]) { node[k] = n; stat.url++; }
    }
  }

  for (const k of Object.keys(node)) walk(node[k], stat, path + "." + k);
}

export default async function (ctx) {
  CTX = ctx;
  const url = (ctx.request && ctx.request.url) || "";
  let hp = url.split("?")[0];

  const ct = (ctx.response.headers && (ctx.response.headers["content-type"] || ctx.response.headers["Content-Type"])) || "";
  const ce = (ctx.response.headers && (ctx.response.headers["content-encoding"] || ctx.response.headers["Content-Encoding"])) || "none";

  if (markSeen(hp)) {
    let n = 0;
    try { n = (CTX.storage.getJSON("seen") || []).length; } catch (e) {}
    log(`SEEN#${n} ct=${ct.slice(0, 30) || "-"} :: ${hp}`);
  }

  if (MODE === "observe") {
    log(`IN ct=${ct.slice(0, 40)} ce=${ce} :: ${hp.slice(0, 100)}`);
    return;
  }

  if (/system_config\/watermark/i.test(url)) {
    log("watermark => off");
    return {
      status: 200,
      headers: { "Content-Type": "application/json" },
      body: '{"enable":false,"watermark":false,"data":{"enable":false}}',
    };
  }

  if (!/json|text/i.test(ct)) return;

  let data;
  try {
    data = await ctx.response.json();
  } catch (e) {
    log(`parse fail ${hp.slice(0, 60)} :: ${e.message}`);
    return;
  }
  if (!data || typeof data !== "object") return { body: data };

  const stat = { video: 0, image: 0, flag: 0, save: 0, url: 0 };
  try { walk(data, stat, ""); } catch (e) { log("walk err " + e.message); return { body: data }; }

  const hit = stat.video + stat.image + stat.flag + stat.save + stat.url;
  if (!hit) {
    try {
      const raw = JSON.stringify(data);
      if (/"imageList"|"originVideoKey"|"noteId"|"note_id"|"watermark"/.test(raw)) {
        log(`NOHIT note-json keys=[${Object.keys(data).slice(0, 12).join(",")}] :: ${hp.slice(0, 80)}`);
      }
    } catch (e) {}
  }
  // 只打有改动的，或疑似笔记接口，避免刷屏
  if (hit || /feed|note|detail|share/i.test(hp)) {
    log(`OUT ${hit ? "改写" : "透传"} v=${stat.video} i=${stat.image} f=${stat.flag} s=${stat.save} u=${stat.url} :: ${hp.slice(0, 90)}`);
  }

  return { body: data };
}
