# iOS 版 AMO Studio

> 状态：进行中。工程已改为个人开发签名，待用真机验证安装、配对、会话和文件查看。安装步骤见 [移动版说明](../mobile/README.md)。

## 个人安装（2026-12-17 用户决定）

- 当前项目只用自己的 Apple 账号在 Xcode 里选 Personal Team，直接安装到 iOS 16 及以上的 iPhone。更新时从同一份工程重新运行。免费账号的描述文件有效期为 7 天。
- `mobile/iosApp/Config.xcconfig` 对 Debug 和 Release 都使用自动开发签名。仓库不预设账号、证书编号或描述文件。可选的本地文件 `Personal.xcconfig` 只需设置自己的 `DEVELOPMENT_TEAM`，Git 忽略它。
- Bundle ID 由 `dev.amo.studio.personal` 加所选个人账号的 Team ID 小写形式组成。同一账号的标识稳定，不同账号的应用分别安装。模拟器可不选账号。
- 版本号和构建号在 `Version.xcconfig`。iOS 安装只在本机完成，`npm run release` 仅处理桌面工具和中转服务。
- Xcode 的「Compile Kotlin」阶段从环境或 macOS 本机查找 JDK 21，通过 Gradle Wrapper 跑 `:shared:embedAndSignAppleFrameworkForXcode`，构建 Shared.framework 并拷贝 Compose 资源。Kotlin/Native 的 Release 链接需要更多内存，单次构建给 JVM 6 GB 堆并限制为两个 worker。Windows 跳过 iOS 目标。

## 工程结构

2026-11-02 决定用 Kotlin Multiplatform 和 Compose Multiplatform 共用 Android、iOS 的数据层和界面。代码在 `mobile/shared`，Android 和 iPhone 外壳分别在 `mobile/app` 和 `mobile/iosApp`。后续的界面统一方案见 [整机远程](remote-machine.md)。

### 第 2 步怎么拆（用户 11-02 确认了拆法）

只动 `shared` 里的源码，不再动模块结构；Android 的外壳、包名、版本号、APK 都不变。每段都跑一遍 Android 的编译、lint 和 `test.ps1`。

| 段 | 内容 | 平台相关的换成什么 |
|---|---|---|
| 2a 数据层 | `Models`、`HistoryCache`、`StudioRepository` 进 commonMain | `org.json` → `Json.kt`（kotlinx.serialization 上的同名 `JSONObject` / `JSONArray`）；OkHttp → Ktor（Android 用 OkHttp 引擎，iOS 用 Darwin 引擎）；`File`/`MessageDigest` → okio；java.time → kotlinx-datetime；Keystore、SharedPreferences、数据目录 → 一个 `Platform` 接口，Android 和 iOS 各实现一份 |
| 2b 界面 | `AmoTheme`、`AmoControls`、`Icons`、`Markdown`、`ChatUi`、`StudioUi` 进 commonMain | 字体换成 Compose 资源；`BackHandler` 换成 CMP 自带的；`Context` 只留在 Android 那份实现里 |
| 2c 文件 | `FileUi` 进 commonMain | HTML 预览和图片解码用 `expect/actual`（`HtmlView`、`decodeImage`）：Android 用 WebView 和 BitmapFactory，iOS 用 WKWebView 和 Skia |
| 2d iOS | 加 `iosArm64`、`iosSimulatorArm64` 目标，写 iosMain，`MainViewController()` | 只能在 Mac 上编 |

`AppUpdate`（Android 自更新）和 `MainActivity` 一直留在 Android 那边。iOS 用 Xcode 重新安装，设置页显示「版本」和当前版本号。

### 共用代码里的取舍（代码里不一定看得出来）

- `Json.kt` 照 Android 自带 org.json 的规则写（JSON null 的 optString 是 "null"，字符串能转数字和布尔值，put null 就是删掉这个键，2.0 输出成 2，键保持插入顺序，相等按对象本身比较），这样一百多处调用只要删掉 import。
- Ktor 用 3.5.2：3.6 带的 okhttp 5.5 要求 compileSdk 37。
- 服务器地址是 http:// 时，Ktor 的 WebSocket 地址要换成 ws://，不然发出去的是普通 GET，服务器回 404，连接一直悄悄重试。
- 草稿键的 SHA-256 换成 okio，结果和原来一样，已有草稿不丢；`percentDecode()` 照 Android `Uri.decode` 的规则（`+` 不变，坏的转义变 U+FFFD）。
- `JSONObject.NULL` 在 Objective-C 头文件里叫 `NULL` 会撞 C 的宏，加了 `@ObjCName("jsonNull")`。
- `BackHandler` 用的是 CMP 的 `ui-backhandler`（1.11 里标了过时、建议 NavigationEventHandler，先用着）。

### iOS 这边的做法

- iosMain：`IosPlatform.kt`（版本号读 Info.plist；文件放 Application Support；设置用 NSUserDefaults，草稿用 suite `chat-drafts`；Ktor Darwin 引擎，WebSocket 每 15 秒 ping；**账号密钥加密**：钥匙串里一把 EC 私钥（`dev.amo.studio.token`，`AfterFirstUnlockThisDeviceOnly`），ECIES + AES-GCM 加解密，设置里只存密文，跟 Android 的 Keystore 一个意思；没有自更新）、`FileViews.ios.kt`（WKWebView：非持久的数据存储，只放行页面本身和它的 #锚点，别的链接一律取消、交给 `localFileTarget`；没有 viewport 的报告补一个；图片用 Skia 解码，超大的缩小，规则跟 Android 一样）、`MainViewController.kt`（回到前台 refresh，进后台 persist）。

## 真机验证

- 在自己的 iPhone 上安装，检查本地网络权限提示、连接中转、登录、配对、任务和会话、审批、提问和文件预览。
- 检查本机钥匙串保存的登录状态、切回前台后的 WebSocket 重连以及 WKWebView 对外部资源的拦截。应用不提供后台常驻或消息推送。
- `Info.plist` 配置了 `NSAllowsLocalNetworking` 和 `NSLocalNetworkUsageDescription`。局域网和 Tailscale 下的可达性需分别验证，保留 TLS 证书校验。
