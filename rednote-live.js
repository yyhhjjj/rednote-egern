// rednote-live.js — Egern 原生脚本（Response 类型）
// 文档依据：https://egernapp.com/docs/javascript-api
//
// v6 关键改动：实况图只替换「确实带水印标记」的地址，不再无脑覆盖首帧；新增 DUMP 诊断输出
// v5 关键改动：改写后清掉 content-encoding / content-length，否则客户端按旧 gzip 长度解码失败 → 图片全白
// v4 关键改动：不再依赖 ctx.response.json()，改用 arrayBuffer 一次性读全量，
//              任何分支都把原始字节还回去 —— 彻底避免「body 被消费后响应变空导致图片全白」。
//
// v3 → v4 变更：
//   1. 读取方式：arrayBuffer + TextDecoder，失败时原样返回 bytes
//   2. 保存/下载：按字段名自适应解锁（canSave / allowDownload / disableSave ... 全覆盖）
//   3. 默认 DEBUG = true，方便第一次验证，稳定后可改 false

const IMAGE_MODE = "strip";   // strip = 只清水印参数（安全）| origin = 换 originImageKey（个别会 404）
const VIDEO_MODE = "origin";  // origin = 换成 originVideoKey 原始流（实况图去水印关键）
const DEBUG = true;
const DUMP = true;      // 打印每个图片/视频候选（只打前 5 条），用来定位哪条带水印

const CDN_VIDEO = "https://sns-video-bd.xhscdn.com/";
const CDN_IMG = "https://sns-img-bd.xhscdn.com/";

const dec = new TextDecoder("utf-8");
const enc = new TextEncoder();


// 改写响应后必须把压缩相关头部清掉：
// 否则 Egern 发的是解压后的新字节，但头部还写着 content-encoding: gzip / 旧的 content-length，
// 客户端解码失败 → 列表空白、封面不显示。
// 判断这个 URL 是否带水印标记
function looksWatermarked(u) {
  if (typeof u !== "string") return false;
  return /!(nd_dft_)?(wgth|wlteh|wmc|watermark)|watermark|waterMark/i.test(u);
}

let dumpCount = 0;
function dump(label, o, extra) {
  if (!DUMP || dumpCount >= 5) return;
  dumpCount++;
  log(`DUMP ${label}${extra ? " " + extra : ""} url=${(o && o.url) || ""} firstFrame=${(o && o.firstFrame) || ""} keys=${o ? Object.keys(o).slice(0, 8).join(",") : ""}`);
}

function normalizeHeaders(ctx) {
  try {
    const h = ctx.response.headers;
    h.delete("content-encoding");
    h.delete("content-length");
    h.set("content-type", "application/json; charset=utf-8");
  } catch (e) {}
}

function log(s) { if (DEBUG) { try { console.log("[rednote v6] " + s); } catch (e) {} } }

// 去掉 CDN URL 上的水印派生参数，保留 host 与 path
function cleanUrl(u) {
  if (typeof u !== "string" || !/^https?:\/\//i.test(u)) return u;
  let out = u;
  out = out.replace(/!(nd_[a-z0-9_]+)/gi, "");
  out = out.replace(/([?&])(watermark|waterMark|wm)=[^&#]*/gi, "$1");
  out = out.replace(/([?&])imageView2\/[^&#]*/gi, "");
  out = out.replace(/(x-oss-process=image\/[^,&]*),?watermark[^,&]*/gi, "$1");
  out = out.replace(/[?&]+$/, "").replace(/&&+/g, "&").replace(/\?&/, "?");
  return out;
}

// 按字段名自适应解锁保存 / 下载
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

function walk(node, stat) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const v of node) walk(v, stat);
    return;
  }

  const c = (typeof node.consumer === "object" && node.consumer) || {};
  const vk = c.originVideoKey || node.originVideoKey || node.origin_video_key;
  const ik = c.originImageKey || node.originImageKey || node.origin_image_key;

  // ① 视频 / 实况图：只在「当前地址确实带水印」时换成 originVideoKey
  const curVideo = node.url || node.masterUrl || node.videoUrl || "";
  if (vk) dump("video", node, "vk=" + String(vk).slice(0, 12));

  if (VIDEO_MODE === "origin" && vk && curVideo) {
    const needSwap = looksWatermarked(curVideo) || !String(curVideo).includes(String(vk));
    if (needSwap) {
      const u = CDN_VIDEO + vk;
      node.url = u;
      if ("masterUrl" in node) node.masterUrl = u;
      if ("videoUrl" in node) node.videoUrl = u;
      if ("backupUrls" in node) node.backupUrls = [u];
      stat.video++;
    }
  }

  // ② 图片 / 实况图首帧：同样只在带水印时替换，避免把干净的首帧换成带水印的
  if (ik) dump("image", node, "ik=" + String(ik).slice(0, 12));
  if (IMAGE_MODE === "origin" && ik && String(ik).includes("/")) {
    const i = CDN_IMG + ik;
    for (const k of ["firstFrame", "thumbnail"]) {
      if (k in node && looksWatermarked(node[k]) && node[k] !== i) {
        node[k] = i;
        stat.image++;
      }
    }
  }

  // ③ 水印开关老实
  for (const k of ["watermark", "waterMark", "hasWatermark", "watermarkType"]) {
    if (!(k in node)) continue;
    const v = node[k];
    if (v === true || v === 1 || v === "1") {
      node[k] = typeof v === "boolean" ? false : 0;
      stat.flag++;
    }
  }

  // ④ 保存 / 下载权限
  unlockSave(node, stat);

  // ⑤ URL 字段水印参数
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

  // 水印配置接口：直接给「关」
  if (/system_config\/watermark/i.test(url)) {
    log("watermark => off");
    return {
      status: 200,
      headers: { "Content-Type": "application/json" },
      body: '{"enable":false,"watermark":false,"data":{"enable":false}}',
    };
  }

  const ct = (ctx.response.headers && (ctx.response.headers["content-type"] || ctx.response.headers["Content-Type"])) || "";
  if (!/json/i.test(ct)) return;              // 二进制/图片：不碰，也不消费

  // 一次性读全量，任何分支都能原样还回去
  let bytes;
  try {
    bytes = new Uint8Array(await ctx.response.arrayBuffer());
  } catch (e) {
    log("read fail " + e.message);
    return;
  }
  if (!bytes.length) return { body: bytes };

  let data;
  try {
    data = JSON.parse(dec.decode(bytes));
  } catch (e) {
    return { body: bytes };                   // 非标准 JSON：原样返回
  }
  if (!data || typeof data !== "object") return { body: bytes };

  const stat = { video: 0, image: 0, flag: 0, save: 0, url: 0 };
  try { walk(data, stat); } catch (e) { log("walk err " + e.message); return { body: bytes }; }

  const hit = stat.video + stat.image + stat.flag + stat.save + stat.url;
  log(`ce=${(ctx.response.headers && ctx.response.headers["content-encoding"]) || "none"} ${hit ? "改写" : "透传"} v=${stat.video} i=${stat.image} f=${stat.flag} s=${stat.save} u=${stat.url} :: ${url.split("?")[0].slice(0, 80)}`);

  if (!hit) return { body: bytes };           // 没改动就还原始字节，最安全

  try {
    const out = enc.encode(JSON.stringify(data));
    normalizeHeaders(ctx);
    return { status: ctx.response.status, headers: ctx.response.headers, body: out };
  } catch (e) {
    return { body: bytes };
  }
}
