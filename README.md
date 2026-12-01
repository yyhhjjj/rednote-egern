# rednote-egern

Egern 模块：小红书 / RedNote 去水印（含实况图 Live Photo）。

## 仓库结构

```
rednote-egern/
├── rednote-egern.module.yaml   # 模块本体，profile 里引用它
├── rednote-live.js             # 脚本，模块内以 URL 引用
└── README.md
```

## 安装

### 1. 上传到你的 GitHub

```bash
mkdir rednote-egern && cd rednote-egern
# 把这两个文件拷进来
# rednote-egern.module.yaml
# rednote-live.js

git init
git add .
git commit -m "feat: rednote watermark remover for Egern"
git branch -M main
git remote add origin git@github.com:yyhhjjj/rednote-egern.git
git push -u origin main
```

没有 git 环境就直接在 GitHub 网页 `New repository` → `Add file` → `Upload files`。

### 2. 改掉模块里的占位符

用户名已填好（yyhhjjj），无需再改：

```yaml
compat_arguments:
  BASE: "https://raw.githubusercontent.com/你的ID/rednote-egern/main"
```

```yaml
homepage: "https://github.com/你的ID/rednote-egern"
```

### 3. 在 Egern profile 里引用

编辑当前 profile，末尾追加：

```yaml
modules:
  - url: "https://raw.githubusercontent.com/你的ID/rednote-egern/main/rednote-egern.module.yaml"
    enabled: true
    update_interval: 86400
```

保存 → 「全部连接」关一次再开。

**国内直连不了 raw.githubusercontent.com 时换 jsDelivr：**

```yaml
modules:
  - url: "https://cdn.jsdelivr.net/gh/你的ID/rednote-egern@main/rednote-egern.module.yaml"
    enabled: true
```

jsDelivr 会缓存约 12 小时，改完等一会儿或换版本号 `@v1` 强制刷新。

### 4. 装证书（唯一必须手动的一步）

- Egern → `工具` → `证书` → `生成新证书` → `安装新证书`
- `设置` → `通用` → `VPN 与设备管理` → 安装描述文件
- `设置` → `通用` → `关于本机` → `证书信任设置` → 打开 Egern 开关

没装证书，脚本完全不生效。

## 验证

改完 profile 后，先在 Mac / 浏览器确认文件能拉到：

```bash
curl -sI https://raw.githubusercontent.com/你的ID/rednote-egern/main/rednote-egern.module.yaml | head -3
curl -s  https://raw.githubusercontent.com/你的ID/rednote-egern/main/rednote-live.js | head -3
```

两个都返回 200，再回手机测：杀掉小红书重开 → 打开实况图 → 保存 → 播放。

想看脚本有没有跑，把 `rednote-live.js` 里 `const DEBUG = false;` 改成 `true`，Egern 日志会出现：

```
[rednote] 改写 v=1 i=2 f=0 p=1 u=3 :: https://edith.xiaohongshu.com/api/...
```

`v=1` 表示实况图视频源已切到 `originVideoKey` 原始流。

## 模块做了什么

| 层 | 内容 |
|---|---|
| `scriptings` | Response 脚本，改写所有 `*.xiaohongshu.com` / `*.rnote.com` 的 JSON |
| `mitm` | 只解密小红书四域，避免 `*` 把其它 App 的 pinning 一起解开导致网络异常 |
| `rules` | `xhscdn.com` 等 CDN 直连，避免图片视频走代理变慢 |
| `http_captures` | 记录小红书请求，调试用 |

脚本处理三类：

1. **普通图**：`originImageKey` → `sns-img-bd.xhscdn.com/<key>`，并清掉 `!nd_dft_wgth_*` 派生参数
2. **视频**：`originVideoKey` → `sns-video-bd.xhscdn.com/<key>`
3. **实况图**：核心 —— 服务端把水印**预烧录**进视频帧，只改配置没用，必须把 `url` / `masterUrl` / `videoUrl` / `backupUrls` 全部换成 `consumer.originVideoKey` 的原始流

另外把 `watermark` 置 false、`canSave*` 恢复 true、并直接接掉 `system_config/watermark` 配置接口。

## 已知限制

- 字段名随 App 版本变化，`consumer.originVideoKey` 万一改名就不生效，开 `DEBUG` 看日志里 `v=0` 即是这种情况
- 能省掉的是「客户端叠加水印」和「水印转码流」，服务端硬烧的图需要 App 提供无水印源才有解
- 若小红书开了 SSL Pinning，MITM 会失败：表现为 App 报网络异常，此时只能关掉模块

## License

MIT
