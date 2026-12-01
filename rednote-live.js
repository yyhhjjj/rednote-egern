// rednote-live.js — Egern 原生脚本（Response 类型）
// 文档依据：https://egernapp.com/docs/javascript-api
//
// v8：观察模式确认 MITM 正常（ct=json / ce=none），切成改写模式。
//     结论：返回「对象」是 Egern 唯一稳妥的写法，返回 Uint8Array 会丢 body。
// v7：默认「观察模式」，只打日志不碰 body，用来把问题一刀切开。
//     观察模式图片正常 → 说明 MITM 没问题，问题在改写逻辑
//     观察模式图片也不出 → 说明 MITM 把 CDN 解密坏了，跟脚本无关
//
// 用法：先 MODE = "observe" 跑一轮，确认图片正常后改成 "rewrite"

const MODE = "rewrite";   // "observe" | "rewrite"
const DEBUG = true;

const CDN_VIDEO = "https://sns-video-bd.xhscdn.com/";
const CDN_IMG = "https://sns-img-bd.xhscdn.com/";

const dec = new TextDecoder("utf-8");

function log(s) {
  if (DEBUG) { try { console.log("[rednote v8] " + s); } catch (e) {} }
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
function walk(node, stat) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) { for (const v of node) walk(v, stat); return; }

  const c = (typeof node.consumer === "object" && node.consumer) || {};
  const vk = c.originVideoKey || node.originVideoKey;
  const ik = c.originImageKey || node.originImageKey;

  if (dumped < 6 && (vk || ik)) {
    dumped++;
    log(`DUMP vk=${String(vk).slice(0, 20)} ik=${String(ik).slice(0, 20)} url=${String(node.url || "").slice(0, 90)} ff=${String(node.firstFrame || "").slice(0, 70)}`);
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

  for (const k of Object.keys(node)) walk(node[k], stat);
}

export default async function (ctx) {
  const url = (ctx.request && ctx.request.url) || "";
  const ct = (ctx.response.headers && (ctx.response.headers["content-type"] || ctx.response.headers["Content-Type"])) || "";
  const ce = (ctx.response.headers && (ctx.response.headers["content-encoding"] || ctx.response.headers["Content-Encoding"])) || "none";

  log(`IN mode=${MODE} ct=${ct.slice(0, 40)} ce=${ce} :: ${url.split("?")[0].slice(0, 90)}`);

  // 观察模式：一个字节都不读，纯透传
  if (MODE === "observe") return;

  if (/system_config\/watermark/i.test(url)) {
    log("watermark => off");
    return {
      status: 200,
      headers: { "Content-Type": "application/json" },
      body: '{"enable":false,"watermark":false,"data":{"enable":false}}',
    };
  }

  if (!/json/i.test(ct)) return;

  let data;
  try {
    data = await ctx.response.json();
  } catch (e) {
    log("parse fail " + e.message);
    return;                       // 极少发生：ct 声明 json 但内容不是
  }

  // ⚠️ 关键：json() 已消费 body，之后每个分支都必须把对象还回去
  if (!data || typeof data !== "object") return { body: data };

  const stat = { video: 0, image: 0, flag: 0, save: 0, url: 0 };
  try {
    walk(data, stat);
  } catch (e) {
    log("walk err " + e.message);
    return { body: data };
  }

  const hit = stat.video + stat.image + stat.flag + stat.save + stat.url;
  log(`OUT ${hit ? "改写" : "透传"} v=${stat.video} i=${stat.image} f=${stat.flag} s=${stat.save} u=${stat.url}`);

  return { body: data };          // 无论 hit 与否都返回对象
}
