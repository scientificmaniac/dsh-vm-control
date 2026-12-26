<div align="center">

# dsh-vm-control

**简体中文** | [English](README.md)

**DeepSeek Harness 的 VMware 虚拟机管理插件：电源、快照、实时占用、网络配置与 VMX 参数，一处管完。**

<!-- npm -->
[![npm 版本](https://img.shields.io/npm/v/dsh-vm-control.svg)](https://www.npmjs.com/package/dsh-vm-control)
[![npm 月下载量](https://img.shields.io/npm/dm/dsh-vm-control.svg)](https://www.npmjs.com/package/dsh-vm-control)
[![npm 许可证](https://img.shields.io/npm/l/dsh-vm-control.svg)](https://www.npmjs.com/package/dsh-vm-control)
[![Node 版本](https://img.shields.io/node/v/dsh-vm-control.svg)](https://nodejs.org/)
[![运行时依赖](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)

<!-- 仓库 -->
[![测试](https://github.com/scientificmaniac/dsh-vm-control/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/scientificmaniac/dsh-vm-control/actions/workflows/test.yml)
[![GitHub stars](https://img.shields.io/github/stars/scientificmaniac/dsh-vm-control.svg)](https://github.com/scientificmaniac/dsh-vm-control)
[![GitHub issues](https://img.shields.io/github/issues/scientificmaniac/dsh-vm-control.svg)](https://github.com/scientificmaniac/dsh-vm-control/issues)
[![欢迎 PR](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](https://github.com/scientificmaniac/dsh-vm-control/pulls)

[更新日志](CHANGELOG.zh-CN.md) · [安全说明](SECURITY.zh-CN.md)

</div>

## 概述

插件调用 VMware 自带的 `vmrun`（Workstation / Player / Fusion 都带），提供三条互补的通道：

- **模型面向的四个工具** —— `vm_list`、`vm_power`、`vm_snapshot`、`vm_config`，智能体可以按虚拟机名或 vmx 路径操作本机虚拟机。
- **设置页** —— 卡片式列出台数、规格、实时 CPU/内存占用、网卡与路径，并提供电源、快照、参数与删除按钮。列表按固定间隔自动刷新，页面隐藏时停止。
- **对话里的 `/vm` 命令** —— 不经过模型直接看状态、开关机、拍快照。
- **与 dsh-ssh-vault 的联动** —— 选中虚拟机后一键把地址、端口、账号与认证方式导入 SSH 保险库；对方未安装时降级为可复制的命令。见[联动说明](#与-dsh-ssh-vault-的联动)。

插件管理本地 VMware 虚拟机。磁盘维护使用 VMware 自带的 `vmware-vdiskmanager`，不做磁盘格式转换。

## 环境要求

| 项目 | 要求 |
| --- | --- |
| Node | ≥ 20 |
| VMware | Workstation Pro / Workstation / Player / Fusion（自带 `vmrun`） |
| 平台 | Windows、macOS、Linux |
| 权限 | 运行 DSH 的账号能读写虚拟机目录；GUI 启动需要交互式桌面会话 |

`vmrun` 的发现顺序：显式配置 `vmrunPath` → 环境变量 `VMRUN_PATH` → Windows 注册表（`HKLM\SOFTWARE\...\VMware Workstation|Player`）→ 常见安装目录 → `PATH`。找不到时设置页与工具都会说明「装什么、或配哪个字段」，而不是抛一个 `ENOENT`。

## 安装

```bash
# 作为 DSH 插件安装
dsh plugin --profile desktop install dsh-vm-control

# 或在插件目录里从本地安装
dsh plugin --profile desktop install .
```

安装后**重启 DSH**：Host 侧工具与设置路由在启动时加载。

## 快速开始

1. 打开 **设置 → VMware 虚拟机**。
2. 「搜索目录」里加入存放虚拟机的根目录（例如 `E:\Virtual Machines`）。插件会扫描其中的 `*.vmx`，之后新建的虚拟机自动出现；不在搜索目录里的虚拟机也可以直接「添加虚拟机」指向某个 `.vmx`。
3. 卡片上直接开机关机、拍快照、改参数。
4. 在对话里说「把 Kali 启动起来，然后看一眼内存占用」，模型调用 `vm_power` 与 `vm_list`。

## 工具

| 工具 | 作用 | 典型说法 |
| --- | --- | --- |
| `vm_list` | 列出虚拟机：状态、规格、实时占用、网卡、路径；`vm=` 给单台详情 | 「现在有哪些虚拟机在跑」 |
| `vm_power` | `start` / `stop` / `suspend` / `pause` / `unpause` / `reset` / `status` / `wait-ready` | 「把 CentOS 7 关掉」 |
| `vm_snapshot` | `list` / `create` / `revert` / `delete` | 「给 Ubuntu 拍一个升级前的快照」 |
| `vm_config` | `list` / `show` / `set` / `networks` / `ssh` / `register` / `unregister` / `delete` 及下方扩展动作 | 「把 Kali 的 CPU 调到 4 核」 |

约定：

- **先看状态再动手。** `vm_power` 会先判定当前状态：对已关机的虚拟机执行 `stop`、对运行中的执行 `start` 都会被拒绝并说明原因，而不是让 vmrun 抛一句 `The virtual machine is not powered on`。
- **动作之后确认。** `vmrun start` 成功返回只代表命令被接受；工具会等状态真的变化再报告结果。等不到时会明说「已发出但未能确认」，并明确「没看到结果」不等于「操作失败」——此时应当先读一次状态，而不是重发命令。`timeoutMs` 是**整次调用**的总额（覆盖 vmrun 本身与随后的状态确认），不是两段各自计时。
- **超时不算失败。** vmrun 被超时杀掉只说明「没在时限内返回」，启动请求其实早已交给 VMware。此时工具不会判失败，而是继续查真实状态并据此收尾，同时说明结论来自实际状态而非退出码；只有 vmrun 明确报错（如 vmx 不存在）才算失败。
- **优先无头启动。** `gui: true` 会等 VMware 窗口起来才返回，明显更慢，还需要桌面会话；脚本化场景用默认的 `nogui`，要看画面时再单独打开 VMware 窗口。GUI 启动的默认超时因此单独设为 60 秒。
- **软/硬两种力度。** `stop` / `suspend` / `reset` 默认 `soft`（请客户机自行处理，需要 VMware Tools），`hard` 相当于拔电源。
- **加密虚拟机**用 `credential_ref` 指向 DSH 凭据，插件只存引用；口令仅在 VMware 明确报「这台虚拟机是加密的」时才向凭据服务索取。
- **删除分三种。** `keep_files`（只移除记录）、默认（把目录移到插件回收站）、`purge`（`vmrun deleteVM`，连磁盘一起删，需要显式 `confirm` 与 `permissions.delete`）。

## `/vm` 命令

```
/vm                             列出全部虚拟机
/vm Kali Linux status           单台详情（含快照）
/vm Kali Linux start            开机（另有 stop / suspend / pause / resume / reset）
/vm Kali Linux snapshots        列出快照
/vm Kali Linux snap before-upgrade   新建快照
/vm Kali Linux delete confirm   移到回收站（需要 permissions.delete）
```

名称可以带空格。名称包含动作词时请加双引号。使用 `/vm help` 查看动作和参数。

## 与 dsh-ssh-vault 的联动

虚拟机装好 sshd 之后，最顺手的下一步是把它加进 SSH 保险库（`dsh-ssh-vault`）。插件把这一步做成「选中虚拟机 → 点导入 → 确认」。

**触发入口**

| 入口 | 行为 |
| --- | --- |
| 设置页 · 虚拟机卡片 ·「SSH 导入」 | 打开导入面板：探测保险库、准备建议值、确认后写入 |
| `vm_config action=ssh vm=<名字>` | 只给建议（别名 / 地址 / 账号 / 认证 / 等价命令）与入口说明 |

工具刻意**不能**直接写保险库：密文由 dsh-ssh-vault 用自己的密钥加密，其它插件没有正当途径写那个文件。模型能做的是把数据准备好、告诉你点哪里；写入由你在设置页确认。

**导入的字段范围**

| 字段 | 来源 |
| --- | --- |
| `alias` | 虚拟机名规范化（非 ASCII 折成分隔符）；同批虚拟机重名时自动加 `-2` |
| `host` | VMware Tools 报告的客户机 IP；取不到就留空由你填 |
| `port` | 默认 22，可在面板里改 |
| `username` | Linux / BSD 客户机建议 `root`，其它留空 |
| `authType` / `privateKeyPath` / `password` / `passphrase` | 存在默认私钥（`~/.ssh/id_ed25519` → `id_ecdsa` → `id_rsa`）就用私钥认证，否则选口令认证，由你输入 |
| `description` / `tags` | `<虚拟机名> · VMware`，标签为 `vmware` + 虚拟机自身的标签 |

**不导入的字段**：`sudoPassword`、`bindAddress`、私钥文件上传、别名改名。这些要么与虚拟机无关，要么需要你在保险库页面里自己决定——字段范围固定在一个白名单里，多传一个字段就等于替用户做了他没同意的决定。

**成功与失败**

- 成功：`已导入到 SSH 保险库：<别名>`，并提示之后可以用 `ssh_run` 的别名执行命令。同名主机存在时是**更新**，提示会写明「已更新」。
- 失败：原样显示 dsh-ssh-vault 的报错（别名字符非法、缺口令、私钥不可读……），判定权在对方；本地只做格式预检，省一次往返。
- 面板提前警告「保险库里已有同名主机，保存会覆盖」，并给一个「换一个别名」按钮。

**未安装 / 不可用时**

面板打开时先 `POST ssh-vault/list` 探测（2.5 秒超时）：

| 探测结果 | 表现 |
| --- | --- |
| 路由不存在（404，或返回 HTML fallback） | 「未检测到 dsh-ssh-vault」+ 安装命令 + **仍然可复制** SSH 命令，手工加进任何 SSH 客户端 |
| 401 / 403 | 提示宿主拒绝了这次请求，刷新后重试 |
| 其它错误 | 显示具体原因；编辑与复制不受影响 |

也就是说，联动缺席时**没有任何功能被锁死**：电源、快照、参数、删除照常，导入退化成「帮你把命令拼好」。

**权限**：导入受 `permissions.config` 影响——为 `false` 时面板里的导入按钮禁用并说明原因（写另一个插件的配置属于 config 级操作）。探测与复制不受影响。

**安全**：口令只出现在提交给 dsh-ssh-vault 的那一次请求里，本插件不落盘、不写日志、也不回读保险库；不会把虚拟机的加密口令当作 SSH 口令复用。

## 1.3 新增操作

设置页可在单台虚拟机的「更多操作」中管理磁盘、定时记录和备份。以下示例使用虚构的 Ubuntu 路径，权限按需单独开启。

~~~text
/vm Ubuntu createDisk {"device":"scsi0:1","diskName":"data.vmdk","capacityGB":1,"confirm":true}
/vm Ubuntu media {"device":"scsi0:1","media":"detach","confirm":true}
/vm Ubuntu wait-ready port 22
/vm Ubuntu schedules
~~~

- **建盘**需要 `permissions.disk`。关机后用 `vmware-vdiskmanager` 新建单文件稀疏 VMDK，备份配置后挂到空槽。`capacityGB` 取 1 至 65536，`diskAdapter` 默认 lsilogic，另支持 buslogic、ide。请按 VMware 版本和控制器选择。新盘尚未分区或格式化。
- **卸载**需要 `devices`，清理整个槽位并保留文件。**永久删除**需要独立的 `diskDelete`。`deleteDisk` 要求原槽位 `device`、原文件名 `diskName` 和 `confirm:true`，可直接卸载并删盘，也可处理刚卸载的盘。只接受本插件在这台 VM 创建且身份一致的盘。先自行确认没有其他目录、未登记虚拟机或链接克隆引用。备份恢复会拦截缺失的 VMDK。
- **静态地址**按绝对路径绑定。端口等待先验证运行状态，再直接探测配置的 IP。返回 `ipSource=static` 仅说明该地址端口可达。`tools` 和 `ip` 阶段仍独立验证 VMware Tools。SSH 导入优先使用手填地址，其次用静态地址。

~~~yaml
config:
  staticIps:
    'E:\Virtual Machines\Ubuntu\Ubuntu.vmx': '192.168.80.20'
  permissions:
    schedule: true
    snapshot: true
    retention: false
  schedules:
    - { vm: 'E:\Virtual Machines\Ubuntu\Ubuntu.vmx', kind: backup, intervalMinutes: 1440, keep: 7 }
    - { vm: 'E:\Virtual Machines\Ubuntu\Ubuntu.vmx', kind: snapshot, intervalMinutes: 720, keep: 3 }
~~~

启用 `schedule` 后插件启动即检查到期任务，以后每分钟检查一次。首次会立即执行。`backup` 仅在关机后复制 VMX，磁盘数据需另行备份。`snapshot` 还需同名权限。仅当显式开启 `retention` 且设置 `keep`，才会在成功创建后按数量清理本任务记录的旧项目。不会递归删除子快照。未开启清理时请留意磁盘空间。数据保存在 `dataDir/scheduled`。`schedules` 列出编号，`backup` 和 `restoreBackup` 可传 `backupId`，省略时使用上次编辑前的 .bak。还原需要 `restore`。

**虚拟网络**可选用宿主已配置的 VMware REST 服务。在 Loader 的 `config` 下设置 `vmrest: { port: 8697, username: vmadmin, credentialRef: vmrest-login }` 并开启 `permissions.networkAdmin`。仅访问本机 127.0.0.1，默认 HTTP，`tls: true` 使用 HTTPS 并验证证书。仅在信任本机服务时启用。插件不会启动服务或自动提权。

| 动作 | 参数 |
| --- | --- |
| `createNetwork` | `network` 例如 VMnet9，`networkType` 取 nat 或 hostOnly |
| `dhcpBindings` | `network` |
| `setDhcpBinding` / `deleteDhcpBinding` | `network`、`mac`，设置时还需 `guestIp` |

写入仍需 `confirm:true`。指定子网、网关、DHCP 地址池或桥接网卡请用 `networkEditor`。NAT 转发仍走 vmrun，Windows 拒绝时检查管理员权限、NAT 服务和端口占用。`guestWrite` 还支持 `CreateTempfileInGuest`，单独的 `download` 可调用 `downloadPhotonVM` 下载到新目录。

运行 `npm run test:disk-live` 可在本机临时目录创建独立的无系统虚拟机并测试离线操作，脚本结束时清理。真实在用的 VM 只用 `npm run test:live` 只读检查。

## 1.2 扩展操作

设置页顶部的「端口转发、回收站与审计」管理宿主功能。单机卡片的「更多操作」包含管理与恢复、硬件与磁盘、共享与变量、客户机操作。列表支持搜索、筛选、按首个标签或系统分组。批量启动、软关机和快照仅处理当前可见的选中项，确认后按台报告。

```text
/vm help
/vm "Kali Linux" wait-ready port 22
/vm Ubuntu storage
/vm Ubuntu backup
/vm Ubuntu restoreBackup confirm
/vm networks
/vm portforwards VMnet8
/vm trash
/vm restore {"trashId":"从回收站列表复制的编号","confirm":true}
/vm Ubuntu set {"cpus":4,"confirm":true}
```

扩展动作可用 `vm_config.action`、同名 POST 路由或上面的命令执行。参数见 `/vm help`。变更需要 `confirm:true`。配置示例仅开启恢复能力。

```yaml
config:
  permissions:
    restore: true
  exchangeRoot: 'E:\VM-Exchange'
  guestCredentials:
    'E:\Virtual Machines\Ubuntu\Ubuntu.vmx':
      username: student
      credentialRef: ubuntu-guest
```

| 新权限 | 操作和边界 |
| --- | --- |
| `network` | `setPortForwarding`、`deletePortForwarding` 使用 network、protocol、hostPort，新增时还需 guestIp、guestPort |
| `hostNetwork` | `networkEditor` 打开 VMware 原生编辑器，子网、DHCP、网关和桥接须在编辑器中应用。可配置 `networkEditorPath` |
| `restore` | 恢复回收站或 VMX 备份。旧回收站须传同卷新目录 destination。数据目录跨卷时，原盘的 `.dsh-vm-control-trash` 存放文件，插件回收站保存索引。还原 VMX 前另存回退文件 |
| `clone` | `clone` 需要关机、name 和尚不存在的 destination，可选 full / linked、snapshot、register |
| `devices`、`capture` | 多网卡、ISO、已有本地 VMDK 挂接与移除、控制器、固件、启动顺序、外设和在线设备。截图单独授权，保存到 dataDir/screenshots |
| `maintenance`、`disk` | 安装 Tools 或关机升级硬件。安装请求发出后可能仍需客户机交互。离线磁盘维护支持 expand、compact、defrag，可指定 vdiskmanagerPath。先备份并排除共享磁盘和链接克隆 |
| `guest`、`guestExec`、`guestWrite`、`guestControl` | 分别控制查询、执行程序或脚本、文件操作、终止进程和按键。guestMetrics 用固定脚本按需采集 Linux / Windows 客户机指标，需 guestExec |
| `transfer`、`shares`、`variables` | 文件传输、新增或更新共享路径限制在 exchangeRoot。变量读写单独授权 |

**凭据与访问**　客户机使用绝对 VMX 路径绑定 DSH 凭据引用。运行期间 `-gu/-gp/-vp` 可能在进程列表短暂可见。只对可信虚拟机启用，避免在脚本、按键或变量中放秘密。顶层 `readOnly: true` 禁止变更，`allowVms` 和 `readOnlyVms` 均为绝对 VMX 路径数组。省略前者表示不限制，空数组表示全部隐藏。

**就绪与统计**　`vm_power` 支持 `action=wait-ready` 或 `start` 携带 stage（running、tools、ip、port）。默认等待 IP 240 秒，每 2500 ms 轮询，端口默认 22。单独等待用 timeoutMs，开机后等待用 readyTimeoutMs。超时或取消后先检查状态再重试。storage 按文件长度统计，快照估算含增量盘，与磁盘大小有重叠。

**历史**　默认在 dataDir 保存最近 500 条操作审计和最多 5000 条宿主样本。审计仅含通道、时间、动作、目标、耗时和结果，不记录请求正文。用 `audit: false` 停止审计。默认刷新列表时采样，后台采样可设 `sampleIntervalMs: 30000`，`collectMetrics: false` 停止采样。CPU 和 RSS 阈值默认 `cpuAlert: 90`、`rssAlertMB: 8192`。

## 权限模型

基础权限位于 Loader 配置的 `permissions` 下。所有新增权限默认关闭。

| 作用域 | 默认 | 覆盖的能力 |
| --- | --- | --- |
| `power` | `true` | 启动、关机、挂起、暂停、恢复、重置 |
| `snapshot` | `true` | 创建 / 回滚 / 删除快照（列快照始终允许） |
| `config` | `true` | 改写 VMX、登记 / 取消登记 |
| `delete` | **`false`** | `delete` 的三种模式，包括移入回收站。`unregister` 仍由 `config` 控制 |

被关掉的能力在**工具层与设置接口层各拒绝一次**：只拦一层的话，另一条通道就成了绕过它的后门。拒绝消息会明确指出这是插件配置，而不是 VMware 的拒绝。

```yaml
- id: vm-control
  name: 'dsh-vm-control'
  config:
    permissions:
      delete: false      # 需要彻底删除时改成 true 并重启 DSH
```

## 配置项

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `dataDir` | `%DSH_HOME%/vm-control` | 插件数据（`vms.json`、日志、回收站） |
| `searchRoots` | 平台默认的 VMware 目录 | 首次运行时写入的搜索目录，之后以设置页为准 |
| `scanDepth` | `3` | 扫描深度；更深的虚拟机需要直接添加或提高此值 |
| `vmrunPath` | 自动发现 | `vmrun` 绝对路径 |
| `vmType` | `auto` | `ws` / `player` / `fusion` / `auto`；auto 会逐个尝试 |
| `vmrunTimeoutMs` | `90000` | 单次 vmrun 调用的默认超时 |
| `timeoutMs` | 按动作 | 整次电源调用的总预算（vmrun 耗时 + 状态确认）；GUI 启动默认 60 秒 |
| `permissions` | 见上表 | 基础和扩展权限 |
| `collectMetrics` | `true` | 是否采集宿主侧 CPU/内存占用 |
| `logging` | `false` | `true` 或 `{ enabled, dir, maxBytes }`；只控制诊断日志，审计单独配置 |

## 状态与资源是怎么判断的

这部分值得说清楚，因为它决定了界面上的数字能不能信：

- **运行态**以 `vmrun list` 为准。它把暂停中的虚拟机也算「运行中」，所以「暂停」这一状态由插件自己记住（`pause` 之后写入记录）——通过 VMware 窗口暂停的虚拟机会显示为运行中，这是已知且无法从命令行消除的差别。
- **残留的 `.vmx.lck` 目录不可信。** VMware 崩溃或强制断电后不会清理它；早期实现按锁目录判断，结果把七台关机状态的虚拟机全部显示成「运行中」。现在只有在 `vmrun list` 读取失败时才退回文件启发式。
- **挂起**看 `.vmss` 镜像文件：挂起本质上是关机 + 内存镜像，`vmrun list` 不会包含它。注意 VMware 写的是 `<name>-<hash>.vmss`（如 `CentOS 7-b846c30e.vmss`），哈希由 VMware 生成且不写进 vmx，所以这里按目录前缀扫描而不是拼固定文件名。
- **资源占用**来自宿主进程：每台运行中的虚拟机对应一个 `vmware-vmx` 进程，命令行里带着它服务的 vmx 路径，于是「进程 → 虚拟机」的映射是确定的。Windows 用 PowerShell 一次取回 CPU%、工作集、私有字节、线程数与 IO；macOS 和 Linux 用 `ps` 读取 CPU 和 RSS。Linux 还会尝试读取 `/proc` 线程数和相邻样本的磁盘 IO 速率。
- **网络信息**读自 VMX：连接方式（nat / bridged / hostonly / custom）、虚拟网络名（17.x 在 `vnet`，老版本在 `networkName`）、虚拟设备型号、MAC。客户机内部 IP 需要 VMware Tools，只在点「客户机信息」时按需查询。
- **采集失败不会让列表消失**：占用读不到时那一栏留空并给出原因，虚拟机本身照常可管。

## 错误处理

vmrun 的报错是英文散文，同一句 `Cannot open VM` 既可能是路径错、也可能是被锁。插件把失败归成固定类别，并在结果里给出「该往哪里修」：

| 类别 | 含义 |
| --- | --- |
| `vm-missing` | vmx 不存在、被移动，或所在磁盘没挂载 |
| `vm-state` | 当前状态不允许这个动作 |
| `busy` | 文件被占用：另一个 VMware 窗口持有它，或上一次切换还没结束 |
| `tools` | VMware Tools 未安装 / 未运行，客户机相关的操作不可用 |
| `permission` | 宿主拒绝了文件或进程操作 |
| `encrypted` | 虚拟机加密，需要 `-vp` 口令（配置 `credential_ref`） |
| `bad-host-type` | `-T` 类型不对（Workstation 用 `ws`，Player 用 `player`，Fusion 用 `fusion`） |
| `vmrun-missing` | 找不到 `vmrun` |
| `timeout` | 命令在时限内没有返回；先确认状态再决定是否重试 |

设置页的「错误日志」默认关闭；开启后工具与接口的失败会带堆栈写入 `dataDir/logs/diagnostics.log`，形如 `-vp <口令>` 的内容在落盘前被抹成 `***`。

## 版本兼容与可扩展性

- **能力探测而非版本号比较。** 插件直接跑一次不带参数的 `vmrun`，从它的用法输出里读出命令表，于是「这个版本支不支持 `deleteVM` / `clone` / `listHostNetworks`」有确定答案；界面会据此禁用不支持的按钮，工具会解释是哪一版缺了什么。
- **主机类型自动协商。** `vmType: auto` 时依次用 `ws` / `player` / `fusion` 试一次 `list`，第一个成功的胜出；之后所有调用沿用该类型。
- **加一条新动作**：在 `lib/vmrun.js` 里加一个方法（参数拼装 + 超时），在 `lib/inventory.js` 里加语义检查（状态、权限边界），在 `index.js`/`lib/vm-api.js` 里暴露出去，最后在 `lib/format.js` 里给它一句人话。分层是刻意的：新增动作不需要碰 UI 的其它部分。
- **加一个新工具**：`index.js` 里 `ctx.effect(() => ctx.tools.register(registerTool({...})))` 即可；客户端只要在 `tool.call.toolview` 的键列表里加上工具名，就会自动获得同一套卡片。

## 已知限制

- 通过 VMware 界面暂停的虚拟机，插件显示为「运行中」（没有可查的命令行状态位）。
- macOS 上只有 CPU 与 RSS。Linux 线程与 IO 数据取决于 `/proc` 权限。
- 改写 VMX 需通过最新的 `vmrun list` 确认关机。挂起、磁盘锁、内存锁或列表不完整都会阻止改写。单独残留的 `.vmx.lck` 不阻止改写，插件不会清除锁。
- `purge` 删除不可恢复；回收站只是「目录搬走」，不写入系统回收站。
- 加密虚拟机的口令只能通过命令行 `-vp` 传给 vmrun（VMware 没有别的通道），因此那个进程存活期间本机进程列表里能看到它。插件只在 VMware 明确要求时才这么做。
- 只管理本机 VMware 产品；ESXi / vCenter 的 `-T viserver` 形态不在范围内。

## 安全

- 设置接口挂在 `/vm-control/` 前缀下，经宿主 `connection.requestRejection` 做 Host/Origin 校验与浏览器认证；与内置 `/api` 使用同一套判定。
- 单机操作必须解析到允许的库存项。克隆、恢复、光盘及传输等路径各有校验规则，详见[安全说明](SECURITY.zh-CN.md)。
- 打开目录只打开插件自己算出来的路径（虚拟机目录、回收站、日志目录），不接受调用方指定。

## 插件结构

| 文件 | 职责 |
| --- | --- |
| `index.js` | 插件入口：四个工具、权限闸门、`/vm` 命令、设置路由与语言同步 |
| `client.js` | 浏览器半边：设置页、工具卡片、`/vm` 命令视图、dock 兜底面板 |
| `lib/vmrun.js` | vmrun 发现、主机类型协商、能力探测、命令封装与失败归类 |
| `lib/vmx.js` | VMX 文本解析与定点改写（改写前留 `.bak`） |
| `lib/inventory.js` | 把「磁盘上的 vmx」「vmrun 说谁在运行」「插件记住了什么」合成一张表，并提供带状态检查的动作 |
| `lib/metrics.js` | 宿主进程占用采集（PowerShell / `ps`）与字节格式化 |
| `lib/store.js` | `vms.json` 的读写：原子写、串行化、损坏自愈 |
| `lib/vm-api.js` | 设置接口 `/vm-control/*`（信任栅栏 + 权限二次判定） |
| `lib/format.js` | 把数据渲染成模型可读的文本 |
| `lib/i18n.js`、`lib/locales/vm.js` | 中英文案与运行时切换 |
| `lib/diagnostics.js` | 可开关的错误日志（落盘前抹除 `-vp` 口令） |
| `test/*.mjs` | 单元、接口、客户端冒烟、只读联调 |

分层的规矩很简单：新增一条动作时，**参数拼装进 `vmrun.js`，语义检查进 `inventory.js`，出口进 `index.js` 与 `vm-api.js`，人话进 `format.js`**。这样加动作不需要改动界面，也不会出现「工具能做、界面不能」的两套逻辑。

## 已验证环境

| 环境 | 结果 |
| --- | --- |
| Windows 11 · VMware Workstation 17.6（vmrun 1.17.0）· Node 26 | 7 台真实虚拟机：状态、规格、网卡、磁盘、网络表、进程采集全部通过 |
| Windows 11 · VMware Workstation 17.6（vmrun 1.17.0）· Node 26 · v1.3.0 | 离线回归 110 项通过（5 项 SSH 源码联动因缺同级源码跳过）；在真实 CentOS 7 客户机验证 1、2、3 GB 建盘、冷启动识别整盘、运行中写保护、整槽卸载、永久删盘、缺盘拦截、VMX 备份与恢复、定时快照与保留、静态 IP 探测、残留锁克隆、GBK 读取及运行态采集。vmrest 写宿主网络未真机验证 |
| dsh-ssh-vault 2.3.0（真实源码，临时保险库） | 口令 / 私钥两种认证的保存、覆盖语义、别名校验、列表脱敏全部通过 |
| 无 VMware 的机器 | 单元 / 接口 / 客户端测试全部通过；列表与工具给出「找不到 vmrun」的引导 |

macOS（Fusion）与 Linux 走同一套代码路径与 `ps` 采集，但未在真实 Fusion 主机上跑过；如果你遇到了差异，欢迎提 issue 并附上 `vmrun` 的版本与输出。

## 发行与打包

插件没有编译步骤（Host 侧是纯 ESM，客户端是手写 React 元素），所以「构建」实际是**校验**：

```bash
npm run check      # 版本 / 变更日志 / 发行说明三者一致 + 全部模块语法
npm run release    # 检查 → 测试 → 打包 → 校验产物
npm run pack:dist  # 跳过测试直接出包（离线出包用）
```

`npm run release` 在 `dist/` 生成 `dsh-vm-control-<版本>.tgz` 与 `SHA256SUMS.txt`，并核对包内含 `index.js`、`client.js`、`lib/**`、`cordis.patch.yml`、`dsh-market-entry.yml`、`README*`、`LICENSE`，同时确保 `test/`、`scripts/`、`RELEASE_NOTES/`、`.npm-cache/` 与内部调研报告没有被带进去。

**发一次版**

1. 改 `package.json` 的版本，在两份 `CHANGELOG` 里加同版本小节，写 `RELEASE_NOTES/v<版本>.md`；
2. `npm run release` —— 三者不一致会立刻失败，不必等 CI 告诉你；
3. 提交、打标签、推送：

   ```bash
   git commit -am "chore(release): v1.1.0"
   git tag -a v1.1.0 -m "dsh-vm-control 1.1.0"
   git push origin main && git push origin v1.1.0
   ```

4. 推标签会触发 `.github/workflows/release.yml`：**重新**跑测试与打包（不复用旧产物），把 `.tgz` 与 `SHA256SUMS.txt` 附到 GitHub Release，正文取自 `RELEASE_NOTES/v<版本>.md`。

`SHA256SUMS.txt` 对应的是 **Actions 打出的那一个包**。本地重新 `npm run release` 得到的字节数会略有不同（npm 会把文件时间写进 tar 头），所以校验和要以发行附件里的那份为准；包的**内容**（文件清单与各文件内容）由第 5 步逐条核对，与本地一致。

标签与 `package.json` 版本不一致时，发行工作流会直接失败——打错标签的发行版比不发更糟。

## 测试

```bash
npm test                                   # 单元 + 接口 + 客户端冒烟，不需要 VMware
node test/live.mjs                         # 只读联调：真的去问本机的 VMware
node test/live.mjs "E:\Virtual Machines"   # 指定搜索目录
```

联调测试**不**会开关机、拍快照或删除任何东西；它验证版探测、真实 `vmrun list`、真实 VMX 解析、网络表与进程占用采集。离线和联调测试分工如下。

- `test/extended.mjs` 覆盖新增动作、权限和异常分支，使用临时目录、模拟 vmrun 和本地 TCP 服务。
- `test/unit.mjs` —— 解析、归类、存储、库存语义、权限与 SSH 导入的建议值（把 vmrun 换成假对象）；
- `test/api.mjs` —— 设置接口的信封、信任栅栏、权限二次判定与路径来源；
- `test/client-smoke.mjs` —— 在 `node:vm` 里跑 `client.js` 的工厂，检查注册接线与中英文案双向一致；
- `test/ssh-vault-link.mjs` —— 加载 **dsh-ssh-vault 的真实源码**，把我们的 payload 提交给它的保存接口，验证字段名、别名校验、覆盖语义与口令不外泄；
- `test/live.mjs` —— 对着真实 VMware 的只读联调。

`ssh-vault-link` 需要把 dsh-ssh-vault 克隆在本仓库旁边；找不到就打印一行 skip 并退出 0，因此 CI 里不会因为它缺席而失败。

## 许可

MIT
