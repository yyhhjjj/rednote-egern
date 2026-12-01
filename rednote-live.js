// rednote-live.js — Egern 原生脚本（Response 类型）
// v11：按真实接口字段名改写。v10 的 DUMP 已确认小红书用的是 snake_case：
//   data.note_list[].media_save_config / function_switch / note_text_press_options
//   所以之前找 camelCase（imageList / originVideoKey / canSave）全部落空。
//   v11 统一做 key 归一化（去下划线、转小写）再匹配，两种命名都吃。

const MODE = "rewrite";
const DEBUG = true;
const DISCOVER = true;
const FULLKEY = true;   // 打印第一个笔记对象的全部字段名（只打一次）

// 把诊断信息 POST 到 Mac 上的接收服务（同 Wi-Fi）
const VERSION = "v17";
const LOG_URL = "http://172.16.10.207:8899/log";

const CDN_VIDEO = "https://sns-video-bd.xhscdn.com/";
const CDN_IMG = "https://sns-img-bd.xhscdn.com/";

let CTX = null;
let ORIGIN_MODE = false;   // 详情/保存类接口：去掉 imageView2 参数直接取原图
let fullKeyDone = 0;
let origSample = 0;

function log(s) {
  if (DEBUG) { try { console.log("[rednote v17] " + s); } catch (e) {} }
}

// 上报一条诊断记录到 Mac（失败静默）
async function report(obj) {
  if (!CTX) return;
  try {
    let n = CTX.storage.getJSON("rptN") || 0;
    if (n >= 120) return;
    CTX.storage.setJSON("rptN", n + 1);
    await CTX.http.post(LOG_URL, { body: obj, timeout: 3000 });
  } catch (e) {}
}

function markSeen(hp) {
  if (!DISCOVER || !CTX) return false;
  try {
    const arr = CTX.storage.getJSON("seen") || [];
    if (arr.includes(hp) || arr.length >= 100) return false;
    arr.push(hp);
    CTX.storage.setJSON("seen", arr);
    return true;
  } catch (e) { return false; }
}

// 关键：字段名归一化。url_default / urlDefault / URL_DEFAULT → urldefault
function norm(k) { return String(k).toLowerCase().replace(/[_-]/g, ""); }

const URL_KEYS = new Set([
  "url", "urldefault", "urlpre", "urltrace", "urlraw", "masterurl", "videourl",
  "firstframe", "thumbnail", "thumb", "coverurl", "imgurl", "imageurl", "backupurl",
]);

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

// 保存 / 下载权限：按归一化字段名自适应
function unlockSave(node, stat) {
  for (const k of Object.keys(node)) {
    const v = node[k];
    const n = norm(k);

    // 白名单：can_save / canSave / allow_download / saveable / downloadable
    if (/^(can|allow|is)?(save|download)/.test(n) || /^(saveable|downloadable)$/.test(n)) {
      if (v === false || v === 0 || v === "0" || v === "false") {
        node[k] = typeof v === "boolean" ? true : typeof v === "number" ? 1 : "1";
        stat.save++;
      }
    }
    // 反向：disable_save / forbid_download / no_save / ban_save
    if (/^(disable|forbid|ban|no|close)(save|download)/.test(n)) {
      if (v === true || v === 1 || v === "1" || v === "true") {
        node[k] = typeof v === "boolean" ? false : typeof v === "number" ? 0 : "0";
        stat.save++;
      }
    }
    // media_save_config / function_switch / note_text_press_options 这些容器：里面的 save 布尔值也松绑
    if (/^(mediasaveconfig|functionswitch|notetextpressoptions|saveconfig|shareconfig)$/.test(n) && v && typeof v === "object") {
      unlockDeep(v, stat);
    }
  }
}

// 容器内部：凡是名字带 save/download/enable 的布尔，统一放开（只动 false → true）
function unlockDeep(o, stat) {
  if (!o || typeof o !== "object") return;
  if (Array.isArray(o)) { for (const v of o) unlockDeep(v, stat); return; }
  for (const k of Object.keys(o)) {
    const v = o[k];
    const n = norm(k);
    if (/save|download|press|longpress|menu/.test(n)) {
      if (v === false) { o[k] = true; stat.save++; continue; }
      if (v === 0) { o[k] = 1; stat.save++; continue; }
      if (typeof v === "string" && /^(false|0|disabled?|hidden)$/i.test(v)) { o[k] = "true"; stat.save++; continue; }
    }
    if (v && typeof v === "object") unlockDeep(v, stat);
  }
}

function walk(node, stat, path) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) { for (const v of node) walk(v, stat, path); return; }

  const c = (typeof node.consumer === "object" && node.consumer) || {};
  const vk = c.originVideoKey || c.origin_video_key || node.originVideoKey || node.origin_video_key;
  const ik = c.originImageKey || c.origin_image_key || node.originImageKey || node.origin_image_key;

  // 第一个笔记对象：打印全部字段名，方便一次性看清结构
  const normKeys = Object.keys(node).map(norm);
  const isNoteLike = normKeys.some(k => /^(mediasaveconfig|imagelist|imageslist|videolist|livephoto)$/.test(k));
  if (FULLKEY && isNoteLike && fullKeyDone < 3) {
    fullKeyDone++;
    log(`FULLKEY ${path} => [${Object.keys(node).join(",")}]`);
    report({ type: "fullkey", path, keys: Object.keys(node) });
  }

  // 视频 / 实况图：换 originVideoKey 原始流
  const curVideo = node.url || node.master_url || node.masterUrl || node.video_url || node.videoUrl || "";
  if (vk && curVideo && (looksWatermarked(curVideo) || !String(curVideo).includes(String(vk)))) {
    const u = CDN_VIDEO + vk;
    node.url = u;
    for (const k of ["master_url", "masterUrl", "video_url", "videoUrl"]) if (k in node) node[k] = u;
    if (Array.isArray(node.backup_urls)) node.backup_urls = [u];
    if (Array.isArray(node.backupUrls)) node.backupUrls = [u];
    stat.video++;
  }

  // 首帧：只在带水印时替换
  if (ik) {
    const i = CDN_IMG + ik;
    for (const k of Object.keys(node)) {
      if (!URL_KEYS.has(norm(k))) continue;
      const n2 = norm(k);
      if ((n2 === "firstframe" || n2 === "thumbnail" || n2 === "thumb") &&
          looksWatermarked(node[k]) && node[k] !== i) {
        node[k] = i;
        stat.image++;
      }
    }
  }

  // 水印开关
  for (const k of Object.keys(node)) {
    const n = norm(k);
    if (n === "watermark" || n === "haswatermark" || n === "needwatermark") {
      const v = node[k];
      if (v === true || v === 1 || v === "1") {
        node[k] = typeof v === "boolean" ? false : 0;
        stat.flag++;
      }
    }
    if (n === "watermarktype") {
      const v = node[k];
      if (v === 1 || v === "1") { node[k] = 0; stat.flag++; }
    }
  }

  // 保存 / 下载
  unlockSave(node, stat);

  // 把 media_save_config 原样上报一次，弄清它的字段
  try {
    for (const k of Object.keys(node)) {
      if (norm(k) === "mediasaveconfig" && node[k] && typeof node[k] === "object") {
        const flag = CTX && CTX.storage.getJSON("mscDone");
        if (!flag) {
          CTX.storage.setJSON("mscDone", true);
          report({ type: "msc", path: path + "." + k, value: JSON.stringify(node[k]).slice(0, 500) });
        }
      }
    }
  } catch (e) {}

  // 详情类接口：直接去掉 query，拿 CDN 原始图（实测 3.2MB jpeg 原图，无水印）
  if (ORIGIN_MODE) {
    for (const k of Object.keys(node)) {
      if (!URL_KEYS.has(norm(k))) continue;
      const v = node[k];
      if (typeof v !== "string" || !/^https?:\/\//.test(v)) continue;
      const host = v.split("/")[2] || "";
      if (!/xhscdn\.com$/.test(host)) continue;

      // 去掉 query 和 ! 后缀，只留 host + 路径 = CDN 原始文件（实测无水印）
      let clean = v.split("?")[0].split("#")[0];
      clean = clean.split("!")[0];

      if (clean && clean !== v) {
        if (origSample < 3) {
          origSample++;
          report({ type: "origin", from: v.slice(0, 130), to: clean.slice(0, 130) });
        }
        node[k] = clean;
        stat.image++;
      }
    }
  }

  // 所有 URL 字段清水印参数（两种命名都覆盖）
  for (const k of Object.keys(node)) {
    if (!URL_KEYS.has(norm(k))) continue;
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
  const hp = url.split("?")[0];

  // 版本变了就重置去重表，保证每次升级都能重新看到完整接口清单
  try {
    if (CTX.storage.get("ver") !== VERSION) {
      CTX.storage.set("ver", VERSION);
      CTX.storage.delete("seen");
      CTX.storage.delete("rptN");
      CTX.storage.delete("mscDone");
    }
  } catch (e) {}

  const ct = (ctx.response.headers && (ctx.response.headers["content-type"] || ctx.response.headers["Content-Type"])) || "";

  if (markSeen(hp)) {
    let n = 0;
    try { n = (CTX.storage.getJSON("seen") || []).length; } catch (e) {}
    log(`SEEN#${n} ct=${ct.slice(0, 30) || "-"} :: ${hp}`);
    await report({ type: "seen", n, ct: ct.slice(0, 60), url: hp });
  }

  if (MODE === "observe") return;
  if (!/json|text/i.test(ct)) return;

  // 用 text() 读一次，解析失败也把字符串原样还回去（json() 失败会丢 body）
  let text;
  try {
    text = await ctx.response.text();
  } catch (e) {
    log(`read fail ${hp.slice(0, 60)} :: ${e.message}`);
    return;
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    log(`parse fail ${hp.slice(0, 60)} :: 原样返回 ${text.length}B`);
    await report({ type: "parsefail", url: hp, len: text.length, head: text.slice(0, 120) });
    return { body: text };            // 不是 JSON（加密/HTML），原样透传
  }
  if (!data || typeof data !== "object") return { body: text };

  ORIGIN_MODE = /detailfeed|imagefeed|note\/detail|note_detail|detail/i.test(hp);

  // 重点接口：把 body 样本和里面的 URL 样本报上来
  if (/homefeed|detailfeed|imagefeed|localfeed|note\/detail|feed/i.test(hp)) {
    try {
      const urls = (text.match(/https?:\/\/[^"'\s\\]+/g) || []).slice(0, 6);
      report({ type: "body", url: hp, len: text.length, head: text.slice(0, 500), urls });
    } catch (e) {}
  }

  const stat = { video: 0, image: 0, flag: 0, save: 0, url: 0 };
  try { walk(data, stat, ""); } catch (e) { log("walk err " + e.message); return { body: data }; }

  const hit = stat.video + stat.image + stat.flag + stat.save + stat.url;
  {
    log(`OUT ${hit ? "改写" : "透传"} v=${stat.video} i=${stat.image} f=${stat.flag} s=${stat.save} u=${stat.url} :: ${hp.slice(0, 80)}`);
    report({ type: "out", hit, v: stat.video, i: stat.image, f: stat.flag, s: stat.save, u: stat.url, url: hp });
  }

  return { body: data };
}
