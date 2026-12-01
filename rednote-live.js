// rednote-live.js — Egern 原生脚本（Response 类型）
// API 依据：https://egernapp.com/docs/javascript-api
//
// v3 修复两个问题：
//   1. 【图片加载不出来】ctx.response.json() 会消费 body 流，之前未命中改写就 return undefined，
//      导致响应体变空 → App 拿不到数据 → 图片全白。现在无论是否改写都返回 { body }。
//   2. 【博主关闭下载】改为「按字段名自适应解锁」，不再只认 canSave 一个名字。
//
// 开关：
//   IMAGE_MODE = "strip"  只去掉 URL 上的水印派生参数，保留原 CDN 域名（最安全，推荐）
//              = "origin" 额外用 originImageKey 拼原始图（更干净，但个别 key 会 404）

const IMAGE_MODE = "strip";
const VIDEO_MODE = "origin";
const DEBUG = false;

const CDN_VIDEO = "https://sns-video-bd.xhscdn.com/";
const CDN_IMG = "https://sns-img-bd.xhscdn.com/";

// 去掉 CDN URL 上的水印派生参数，保留 host 和 path
function cleanUrl(u) {
  if (typeof u !== "string" || !/^https?:\/\//i.test(u)) return u;
  let out = u;
  out = out.replace(/!(nd_[a-z0-9_]+)/gi, "");                        // !nd_dft_wgth_webp
  out = out.replace(/([?&])(watermark|waterMark|wm)=[^&#]*/gi, "$1"); // ?watermark=1
  out = out.replace(/([?&])imageView2\/[^&#]*/gi, "");
  out = out.replace(/(x-oss-process=image\/[^,&]*),?watermark[^,&]*/gi, "$1");
  out = out.replace(/[?&]+$/, "").replace(/&&+/g, "&").replace(/\?&/, "?");
  return out;
}

// 按字段名自适应解锁「保存 / 下载」权限
function unlockSave(node, stat) {
  for (const k of Object.keys(node)) {
    const v = node[k];
    if (typeof v !== "boolean" && typeof v !== "number" && typeof v !== "string") continue;

    // canSave / allowSave / isSaveable / canDownload / downloadable ...
    if (/^(can|allow|is)?_?(save|download)/i.test(k) || /^(saveable|downloadable)$/i.test(k)) {
      if (v === false || v === 0 || v === "0" || v === "false") {
        node[k] = typeof v === "boolean" ? true : typeof v === "number" ? 1 : "1";
        stat.save++;
      }
    }
    // disableSave / forbidDownload / noSave / banSave ...（语义相反）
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

  // ① 视频 / 实况图：换成 originVideoKey 原始流（实况图去水印的关键）
  if (VIDEO_MODE === "origin" && vk &&
      (node.url || node.masterUrl || node.videoUrl || Array.isArray(node.backupUrls))) {
    const u = CDN_VIDEO + vk;
    node.url = u;
    if ("masterUrl" in node) node.masterUrl = u;
    if ("videoUrl" in node) node.videoUrl = u;
    if ("backupUrls" in node) node.backupUrls = [u];
    stat.video++;
  }

  // ② 图片：默认只清参数；origin 模式才换域名
  if (ik) {
    if (IMAGE_MODE === "origin" && ik.includes("/")) {
      const i = CDN_IMG + ik;
      if ("firstFrame" in node) { node.firstFrame = i; stat.image++; }
      if ("thumbnail" in node) { node.thumbnail = i; stat.image++; }
    }
  }

  // ③ 水印开关归零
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
  if (node.permission && typeof node.permission === "object") unlockSave(node.permission, stat);

  // ⑤ URL 字段清理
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
    if (DEBUG) console.log("[rednote] watermark => off");
    return {
      status: 200,
      headers: { "Content-Type": "application/json" },
      body: '{"enable":false,"watermark":false,"data":{"enable":false}}',
    };
  }

  // 只处理 JSON
  const ct = (ctx.response.headers && (ctx.response.headers["content-type"] || ctx.response.headers["Content-Type"])) || "";
  if (!/json/i.test(ct)) return;

  let data;
  try {
    data = await ctx.response.json();   // ⚠️ body 只能消费一次
  } catch (e) {
    return;                             // 解析失败：流已消费，但内容非标准 JSON，交给原样
  }
  if (!data || typeof data !== "object") {
    return { body: data };              // ⚠️ 关键：消费了就必须还回去，否则响应变空
  }

  const stat = { video: 0, image: 0, flag: 0, save: 0, url: 0 };
  try { walk(data, stat); } catch (e) { if (DEBUG) console.log("[rednote] walk err " + e.message); }

  const hit = stat.video + stat.image + stat.flag + stat.save + stat.url;
  if (DEBUG) {
    console.log(`[rednote] ${hit ? "改写" : "透传"} v=${stat.video} i=${stat.image} f=${stat.flag} s=${stat.save} u=${stat.url} :: ${url.slice(0, 90)}`);
  }

  // ⚠️ 无论改没改，都返回 body —— 这是图片能正常加载的前提
  return { body: data };
}
