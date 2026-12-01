// rednote-live.js — Egern 原生脚本（Response 类型）
// 返回 { body } 由 Egern 自动替换响应体；不使用 ctx.response.body 赋值
// API 依据：https://egernapp.com/docs/javascript-api
//
// 能力：
//  1. 普通图 / 视频 / 实况图：把带水印的 CDN 地址换回 originImageKey / originVideoKey 原始流
//  2. 水印配置接口 system_config/watermark：直接返回「关闭」
//  3. 恢复 canSave / canSaveImage / canSaveVideo 保存权限
//
// 挂载：http_response，body_required: true

const CDN_VIDEO = "https://sns-video-bd.xhscdn.com/";
const CDN_IMG = "https://sns-img-bd.xhscdn.com/";
const DEBUG = false;

// 去掉 CDN URL 上的水印派生参数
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
  if (vk && (node.url || node.masterUrl || node.videoUrl || Array.isArray(node.backupUrls))) {
    const u = CDN_VIDEO + vk;
    node.url = u;
    if ("masterUrl" in node) node.masterUrl = u;
    if ("videoUrl" in node) node.videoUrl = u;
    if ("backupUrls" in node) node.backupUrls = [u];
    stat.video++;
  }

  // ② 首帧 / 封面
  if (ik) {
    const i = CDN_IMG + ik;
    if ("firstFrame" in node) { node.firstFrame = i; stat.image++; }
    if ("thumbnail" in node) { node.thumbnail = i; stat.image++; }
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

  // ④ 恢复保存权限
  for (const k of ["canSave", "canSaveImage", "canSaveVideo", "saveable"]) {
    if (k in node && node[k] === false) { node[k] = true; stat.perm++; }
  }
  if (node.permission && typeof node.permission === "object") {
    for (const k of ["canSave", "canSaveImage", "canSaveVideo", "saveable"]) {
      if (k in node.permission && node.permission[k] !== true) {
        node.permission[k] = true;
        stat.perm++;
      }
    }
  }

  // ⑤ 所有 URL 字段清水印参数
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

  // 水印配置接口：直接给「关」，不用 Map Local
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
    data = await ctx.response.json();   // body 只能消费一次
  } catch (e) {
    return;
  }
  if (!data || typeof data !== "object") return;

  const stat = { video: 0, image: 0, flag: 0, perm: 0, url: 0 };
  walk(data, stat);

  const hit = stat.video + stat.image + stat.flag + stat.perm + stat.url;
  if (DEBUG) {
    console.log(`[rednote] ${hit ? "改写" : "扫描"} v=${stat.video} i=${stat.image} f=${stat.flag} p=${stat.perm} u=${stat.url} :: ${url.slice(0, 90)}`);
  }
  if (!hit) return;

  return { body: data };   // 对象自动 JSON 序列化
}
