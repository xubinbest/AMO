# AMO Studio 移动版

手机上的 Studio 远程客户端。账号、配对和流量经过团队 Relay，任务、模型调用和命令均在电脑 Host 上执行。创建任务同时启动首个会话，与桌面客户端保持一致。

## 在自己的 iPhone 上安装

需要 Mac、Xcode、JDK 21 和 iOS 16 或更高版本。用普通 Apple 账号即可。首次启动 Xcode 时，按提示装好附加组件。

1. 在 Xcode 的 Settings → Apple Accounts 里登录自己的 Apple 账号。
2. 连接并解锁 iPhone，在手机上点「信任」。如果手机提示开启开发者模式，在「设置 → 隐私与安全性 → 开发者模式」开启并按提示重启。
3. 在本目录执行 `open iosApp/iosApp.xcodeproj`。选中左侧工程，在 TARGETS 下选择 iosApp，打开 Signing & Capabilities，保持 Automatically manage signing 开启，Team 选自己名字下的 **Personal Team**。
4. 在顶部选择自己的 iPhone，按 ⌘R。首次编译需要联网下载依赖。若手机提示开发者尚未受信任，按提示在「设置 → 通用 → VPN 与设备管理」确认自己的开发者身份。
5. 更新时用同一账号重新运行。免费账号的描述文件有效期为 7 天，到期后重新运行即可。

工程根据所选个人账号的 Team ID 自动生成 Bundle ID。切换账号会生成另一个应用，原应用的数据不会自动迁移。模拟器无需选择账号。

Xcode 直接选账号可能把 Team ID 写进 `project.pbxproj`，不要提交这项本地改动。想保持工程文件干净，可以改用本机的 `iosApp/Personal.xcconfig`，写一行 `DEVELOPMENT_TEAM = 你的个人TeamID`，然后重新打开工程。此文件已加入 Git 忽略清单。

## Android 构建

使用 JDK 17、Android SDK API 36 / Build Tools 36.0.0；Gradle Wrapper 固定 9.5.0，AGP 固定 9.3.1。最低支持 Android 9（API 28）。

Windows 在本目录执行：

```powershell
./build.ps1
./build.ps1 -Tasks ':app:assembleDebug', ':app:assembleDebugAndroidTest', ':app:lintDebug'
```

脚本只为本次进程指定 JDK/SDK，低优先级、最多 4 个 worker；优先检查 JAVA_HOME，再使用本机已发现的 Unity JDK。其他机器请设置 JAVA_HOME 和 ANDROID_HOME。也可直接执行 gradlew。local.properties、构建输出和密钥不进入版本控制。

调试 APK：app/build/outputs/apk/debug/app-debug.apk。调试签名用于本次内部验收；正式分发前需要确定长期发布签名，不能把调试密钥作为正式发布密钥。

## 使用

1. 电脑在 AMO 平台登录团队服务器，Studio 打开远程，并配置远端允许的项目与模型。
2. 手机填写可达的团队服务器地址，登录自己的账号；从同账号在线设备列表选择电脑申请配对。
3. 在电脑确认配对；手机进入设备的任务页，新建任务，或打开电脑已授权的任务。
4. 在会话内收发消息、处理审批与提问、打开模型回复里的文件链接。切到后台不会停止电脑的任务；回到应用后同步状态。

Wi-Fi 地址和 Tailscale IP/MagicDNS 地址均可填写。两端必须连接同一团队服务器；Tailscale 不代替 AMO 的登录和配对。推荐稳定的服务器地址，避免将同一服务的地址别名当成可自动迁移的账号空间。

当前团队服务器是 HTTP；应用为此允许明文连接。需要传输加密时使用 HTTPS/WSS 或覆盖到服务器的 Tailscale 链路。应用不忽略 TLS 证书错误。

## 测试

构建 app 与 androidTest APK 后，可在 mobile 目录使用统一入口（自动安装、运行、保存日志并清除临时测试凭据）：

```powershell
./test.ps1 -FixtureReady '<ready.json路径>'
# 真实模型夹具只运行这一项
./test.ps1 -FixtureReady '<ready.json路径>' -Classes 'RepositoryIntegrationTest'
```

在 studio 目录启动独立夹具，不使用用户正在运行的 Studio 数据：

```powershell
node scripts/android-fixture.mjs
# 或使用团队服务器（会创建独立 android-* 测试账号）
node scripts/android-fixture.mjs --server http://172.16.8.85:47120 --port 47972 --control-port 47973
```

夹具打印 ready.json 路径。密码和 key 保存在相邻的 DPAPI 加密文件中，不输出。通过 android-provision.mjs 将测试密码临时放到模拟器，且为本地服务建立 adb reverse：

```powershell
node scripts/android-provision.mjs <ready.json路径> emulator-5580
adb -s emulator-5580 install -r mobile/app/build/outputs/apk/debug/app-debug.apk
adb -s emulator-5580 install -r mobile/app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk
adb -s emulator-5580 shell am instrument -w -e class dev.amo.studio.RepositoryIntegrationTest dev.amo.studio.test/androidx.test.runner.AndroidJUnitRunner
adb -s emulator-5580 shell am instrument -w -e class dev.amo.studio.UiFlowTest,dev.amo.studio.FilePolicyTest,dev.amo.studio.ReliabilityIntegrationTest dev.amo.studio.test/androidx.test.runner.AndroidJUnitRunner
adb -s emulator-5580 shell rm /data/local/tmp/amo-android-test.json
```

UI 测试截图在模拟器 /sdcard/Android/data/dev.amo.studio/files/screenshots，可用 adb pull 保存到 studio/screenshots/android。需要先构建桌面 workspace 包供夹具引用。测试模型默认 mock，夹具的控制端只监听回环地址；结束后 POST 控制端 /shutdown 关闭夹具。

真实 Dxx-DS 验证：夹具加 --real-dxx，从指定开发 Host 的只读 API 识别名称完全匹配的 Dxx-DS 渠道；仅使用该渠道，固定隔离项目和只读权限。每次真实调用先记额度，默认最多 5 次。只运行 RepositoryIntegrationTest；UiFlowTest 和 ReliabilityIntegrationTest 使用 mock 的特定响应，不应用于真实模型夹具。

## 实现和边界

- 网络与协议：StudioRepository.kt；复用 Relay devices 协议和 Host rt.* 命令，认证使用 Bearer header。
- 凭据：Android Keystore AES-GCM；不保存明文密码，备份关闭。
- 历史：按服务器与账号分区的私有缓存（HistoryCache.kt），任务一个文件、每个会话一个文件，后台线程写；每会话最后 3000 项、最多 60 个会话；服务器保留正本。打开会话从缓存的最后一条往后拉，还会变的条目（等审批、在跑、流式中）从最早一条重拉。
- 消息：断线和超时不自动重发；草稿及待确认状态在手机保存，用户核实后可解除等待。
- 查看：20 MiB 文件上限、分块 SHA-256 校验；HTML 内联脚本在不含凭据和原生桥接的 WebView 中运行，禁止网络请求与外部子资源。
- 视觉源：../packages/ui/src/styles/base.css、chat/chat.css、lib/theme.ts；图标几何来自 ../design/icon/tools/studio.svg。字体许可随 APK 存在 assets/licenses。
- 第一版没有手机后台实时推送、附件上传或完整桌面 Markdown 扩展；不运行本地模型与 Focus。
