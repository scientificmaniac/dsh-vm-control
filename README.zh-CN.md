<div align="center">

# dsh-vm-control

**简体中文** | [English](README.md)

![dsh-vm-control 海报，DeepSeek Harness 的 VMware 虚拟机管理插件](assets/readme-poster.webp)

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
- **设置页** —— 紧凑列表显示虚拟机状态、实时占用或配置。点名称查看网卡、路径并管理快照和参数，点行末的「…」打开操作菜单；设置集中在右上角齿轮的管理页，单机操作有独立页面，先选任务再显示相关字段。CPU 与内存同时提供滑块和精确输入，范围按 VMware 官方规格。列表定时刷新，页面隐藏时停止。
- **对话里的 `/vm` 命令** —— 不经过模型直接看状态、开关机、拍快照。
- 虚拟机可关联 SSH Vault 主机，显示 Tools 与连接状态，启动后可等待并诊断。地址变更须核对主机密钥并确认，凭据由 Vault 原生表单处理。

插件管理本地 VMware 虚拟机。磁盘维护使用 VMware 自带的 `vmware-vdiskmanager`，不做磁盘格式转换。

### 客户机系统图标

列表与单机页面使用内置 SVG。悬停图标可查看系统名称及 VMX 中的 `guestOS`。搜索、筛选和按系统分组也会显示识别出的名称。Kali 等 Linux 发行版可能沿用 Debian 的配置类型，插件会参考 VMware Tools 上次记录的发行版，保留原配置供核对。识别图标无需联网或启动虚拟机。

参见[客户机兼容范围与图标对照表](GUEST_OS.zh-CN.md)。具体版本和架构的支持状态以 [Broadcom 兼容性指南](https://compatibilityguide.broadcom.com/search?program=software) 为准。

## 界面截图

以下截图使用示例虚拟机数据。

### 虚拟机列表

![深色模式的虚拟机列表，显示系统图标、电源状态和 CPU、内存占用](assets/screenshots/vm-list-zh.webp)

### 快照管理

![Debian 虚拟机的快照页面，显示当前快照以及创建、回滚和删除操作](assets/screenshots/snapshots-zh.webp)

### CPU、内存与网卡配置

![虚拟硬件配置页面，提供 vCPU 和内存滑块、精确输入框以及网卡连接模式](assets/screenshots/vm-config-zh.webp)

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
2. 点击右上角齿轮，在「搜索目录」中加入虚拟机根目录（例如 `E:\Virtual Machines`）。插件会扫描其中的 `*.vmx`，之后新建的虚拟机自动出现。也可以用「添加虚拟机」单独登记 `.vmx` 文件。
3. 点击行末的「启动」「关机」或「恢复」。列表中的关机使用软关机，确认后执行。点击虚拟机名称可查看详情、管理快照和参数，或在「电源选项」中选择其他启动方式及软硬模式。
4. 在对话里说「把 Kali 启动起来，然后看一眼内存占用」，模型调用 `vm_power` 与 `vm_list`。

## 创建、迁移与日常管理

在插件 Loader 配置的 `permissions` 中按需开启 `provision`（新建）、`ovf`（导入和导出）、`logs`（读取脱敏日志）。三项默认关闭。路径均指运行插件的宿主机。选择尚不存在的输出目录，父目录必须已存在。

- **新建**。从列表添加入口选择「从零创建」，选择 x64 系统、ISO 绝对路径（可留空）、vCPU、内存、磁盘和网络。需要 `vmware-vdiskmanager`，可用 `vdiskmanagerPath` 指定。插件生成硬件版本 20 的 EFI 虚拟机和稀疏 VMDK，检查文件后登记到插件库存。后续需自行启动并安装系统。
- **Windows 11**。模板检查 2 vCPU、4096 MB 内存和 64 GB 磁盘下限，开启 EFI 与安全启动。安装前请在 VMware 中配置加密和 TPM 2.0，核对处理器等[系统要求](https://learn.microsoft.com/en-us/windows/whats-new/windows-11-requirements)。插件只展示可识别的 vTPM 状态，加密隐藏的值显示为未知。
- **迁移**。添加入口可导入本地单机 OVF/OVA。单机更多操作可在关机后导出 OVF 或 OVA。自动查找 [VMware OVF Tool](https://developer.broadcom.com/tools/open-virtualization-format-ovf-tool/latest/)，也可指定 `ovftoolPath`。OVF 需保留配套文件。导出排除 ISO，拒绝加密或带 TPM 的机器。失败后先检查残留文件，重试使用新目录。
- **快照**。展开树查看分支，删除子树前核对受影响的快照。树变化后需刷新重选。回滚默认先创建并核实 `DSH-before-revert-*` 保护快照，核实失败会中止。保护快照会保留并占用磁盘。仅明确放弃保护时使用 `protect:false`。
- **客户机**。在配置页通过 `config` 权限设置用户名和 DSH 凭据引用，可切换为继承 `guestCredentials` 或禁用。Tools 诊断不尝试登录。目录上传/下载需要 `transfer`、`guestExec` 和 `exchangeRoot`，支持 Windows PowerShell 或 Linux GNU find，目标目录须为新目录。每次最多 2048 个条目、32 层、4 GiB，传输中断后检查部分结果。
- **硬件与资源**。配置页可调整插槽和每插槽核心数，乘积须等于 vCPU。通过 `devices` 修改网卡型号、EFI 和安全启动。批量启动、克隆、扩容、新建磁盘或虚拟机前，设置页按需估算可用内存和各卷空间。稀疏盘按逻辑容量估算，扩容按新增容量估算。预检只提示，不预留资源，不改滑块范围。
- **结果和日志**。电源操作绿色表示已确认，蓝色表示命令已执行但终态未核实，橙色表示结果未知，红色表示失败。未知时先刷新，避免重复执行。单机更多操作可筛选并导出脱敏的 VMware 日志，最多读取末尾 512 KiB、1500 行。开启审计后可定位最近一次失败操作及前后各一分钟的日志。

`vm_config` 对应动作包括 `createVm`、`importOvf`、`exportOvf`、`toolsHealth`、`uploadDirectory`、`downloadDirectory` 和 `vmLogs`。新建示例使用已存在的 D:/VMs 作为父目录。

```json
{"action":"createVm","name":"Ubuntu-Lab","guestOS":"ubuntu-64","destination":"D:/VMs/Ubuntu-Lab","isoPath":"D:/ISO/ubuntu.iso","cpus":4,"coresPerSocket":4,"memoryMB":4096,"capacityGB":64,"nicMode":"nat","confirm":true}
```

## 工具

DSH Desktop 0.4.1-alpha.1 的默认 `ptc` 预设通过 `run_code` 调用工具，例如 `inspect(await tools.vm_config({ action: "tasks" }))`。本机测试中，`standard` 和 `minimal` 直接列出四个工具，`chat` 不提供这些工具。子代理还受继承的工具限制约束。宿主审批、只读会话和插件权限分别生效，`confirm: true` 不能替代审批。

后台回执中的 `accepted: true` 只表示任务已受理。用 `vm_config` 的 `action: "tasks"` 和 `taskId` 查询同一任务，只有 `succeeded` 确认完成。对话卡片会跟踪回执。在任务中心请求取消后，请等待执行结束，已发生的更改不会回滚。遇到 `unknown`、`VM_UNCONFIRMED` 或查不到任务时，请先核实 VMware 和目标文件，勿重复提交。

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

在 DSH 中启用两个插件，打开虚拟机详情或「… → SSH 连接」。选已有主机并确认，或点「新建并关联」使用 SSH Vault 原生表单。重名（包括大小写差异）不会覆盖。旧导入的来源只作提示，需要手动选择。可随时更改或解除关联，原主机和凭据保留。

列表显示别名、最近一分钟的 SSH 检查结果和 VMware Tools 状态。Tools 状态缓存约 30 秒。刷新列表不连接 SSH。普通启动保持原样，「启动并检查 SSH」或「等待并检查 SSH」最多等待两分钟，可取消检查，电源状态不回滚。诊断只检查服务和主机密钥，不能证明账号能登录。

诊断要求 `vmrun list` 确认虚拟机正在运行。优先使用该 VMX 在 `staticIps` 配置的单个 IP，否则只取 VMware Tools 当前返回的地址。缺少 Tools 和静态地址时停止，不尝试旧地址、邻居或其他端口。仅支持直接连接。启用 Vault 的 `localTerminal: true` 后，可确认打开 DSH 所在 Windows 桌面的交互终端。

首次信任仅限地址未变时，请先在虚拟机控制台独立核对 SHA256 指纹。DHCP 变化时，先检查旧地址、新地址、端口和身份结果。旧密钥匹配且无冲突才可确认更新，确认有效两分钟且限用一次。提交时重新检查 VM、地址来源、指纹和记录版本。保留旧信任，新增匹配的密钥，清除原端点的远端目录关联、同步基线和探测缓存。身份不符、缺旧指纹、目标被占用或正在轮换密钥时不会迁移。

关联保存在 Vault 自己的加密主机记录中，使用独立关联 ID、规范化 VMX 路径摘要和可用的 VM UUID 摘要。改显示名、SSH 别名或 IP 不影响关联。同路径 UUID 改变需重新核实，移动 VMX 前请先解除关联。删除后重建同名主机、从备份恢复均不继承关联。手动更改主机地址、端口或跳板会要求确认解除关联。

联动要求同一 DSH 内的 Cordis `vmControlSsh` 和 `sshVaultVmEditor` 接口。`POST /vm-control/sshTools` 只读 Tools。`POST /ssh-vault/vmLinks` 处理列表、查看、关联、解绑、诊断、信任、迁移和连接，不接受凭据或指定网络目标。`POST /ssh-vault/vmCreate` 仅由 Vault 表单创建并关联。写入需宿主鉴权、VM 可写、`permissions.config` 和用户确认，启动另需 `permissions.power`。锁库请先解锁。Vault 缺失、版本过旧或 `vmControl: false` 时仍可复制 SSH 命令并独立管理虚拟机。

验证时将 `DSH_SSH_VAULT_ROOT` 指向 SSH Vault 源码根目录，运行 `npm test`。`test/ssh-lifecycle.mjs` 使用临时 VMX 和保险库，替换 vmrun、密钥读取和终端启动。未提供对方源码会跳过跨仓库用例。真机可依次验证启动等待、取消、控制台核对指纹、DHCP 变更前后及解除关联。

## 故障判断和备份处理

### 虚拟机已启动，Tools 却没有就绪

1. 只需 SSH 时，先用 `vm_power` 查询 `status`。确认关机且获准启动后，传 `{"vm":"CentOS 7","action":"start","gui":false}`，省略 `stage`。若已在运行，直接验证 SSH。普通电源状态和 VMX 查询无需客户机 IP。
2. 若启动时带了 `stage`，`confirmed: true` 且 `to: "running"` 表示已确认开机。即使就绪检查失败，工具也会在错误中保留这一结论。单独等待返回的 `reached: "running"` 只代表轮询时观察到运行。遇到 `waitingFor: "tools"` 不要重复开机。只有 vmrun 明确报告版本过旧且没有可用的静态探测路径时，等待才会提前返回 `reason: "tools-outdated"`。
3. 有已授权且核对过身份的 SSH Vault 记录时，可用 `ssh_probe` 指定该记录的 `host` 别名，再按需用 `ssh_run` 执行只读检查。若配置了 `staticIps`，可用 `stage: "port"` 检查 TCP。端口可达不能证明 SSH 登录成功或 Tools 正常。
4. 用 `vm_config` 传 `{"vm":"CentOS 7","action":"toolsHealth"}`，无需登录即可分别查看 `health`、`readOnly` 和有效插件权限。管理员 SSH 登录不会授予下列权限。遇到插件拒绝时先核对只读策略，获准调整 Loader 配置后需重启 DSH。

| 客户机操作 | 所需插件权限 |
| --- | --- |
| `listProcessesInGuest` | `permissions.guest` |
| `guestMetrics` | `permissions.guestExec` |
| `captureScreen` | `permissions.capture` |

**共享机上的容器测试**　拉取镜像超时先保留现场。未经授权不要关机、重启 `dockerd` 或清理其他任务的容器。需要离线导入时，先核对镜像来源和摘要。只清理本次创建且未被其他服务使用的资源。运行 Playwright 前，检查所选镜像中的 Node、npm、pnpm 和 Corepack，按项目指定版本在隔离容器内补齐依赖。本次 CentOS 7 实测使用的镜像缺少 pnpm 和 Corepack，其他标签需单独检查。

### 网络、等待与备份

- 本机 vmrest 写操作未能建立连接时返回 `ok:false`、`reason:"not-sent"`、`sent:false`（例如 `code:"ECONNREFUSED"`），先检查服务、端口和 TLS；HTTP 4xx 按错误返回。连接后断连、超时、收到 HTTP 202 或 5xx 时返回 `unconfirmed`，请求可能已经生效，重试前先核对网络、端口转发或 DHCP 保留记录。
- `wait-ready` 先看 `ok`、`reached`，超时再用 `waitingFor` 排查。配置 `staticIps` 后不同阶段行为不同：`port` 在 `auto` / `static` 下只测静态地址，不回退 Tools；`ip` / `guest` 的 `auto` 才会在静态探测失败后回退 Tools；`tools` 始终不探测静态 TCP。详见下方就绪矩阵。冷启动可增加 `timeoutMs`，随开机等待则增加 `readyTimeoutMs`。
- `deleteDisk` 成功后会检查默认 `.bak` 与该 VM 的**定时备份**：引用已删盘的副本改名为带时间戳和唯一编号的 `.invalid` 归档，返回 `backupStatus:"invalidated"` 和 `backupPath`；没有新可用备份时仍可只读预览最近的失效副本。即便后来创建同名盘，插件也拒绝恢复这些归档。若返回 `archive-failed`，磁盘已删除，请检查残留备份，避免再次删盘。旧版遗留的缺盘备份不会自动消失，先用 `inspectBackups` 预览，确认后用 `migrateBackups confirm=true` 归档；不要手工还原，彻底清理仍需自行决定。

## 1.6 设置页交互与硬件规格

- **三层导航分开。** 列表只保留状态、规格或实时占用和当前可用的主操作（启动 / 关机 / 恢复）；筛选、多选与排序按需展开。右上角齿轮进入独立管理页，集中放置版本与权限、搜索目录、错误日志、端口转发、回收站与审计，不再与虚拟机列表同时展开。页面底部的 GitHub 与 npm 按钮分别指向项目仓库和软件包页面。
- **先选任务，再填参数。** 单机「…」菜单提供常用操作和「更多操作」；「更多操作」是独立页面，可按类别浏览或搜索动作，选中任务后才显示它需要的字段。例如 `wait-ready` 初始只显示阶段选择，选 `port` 才出现端口，`running` 阶段不显示无关字段；`manageSchedule` 只有选 `save` 才显示间隔、保留数与错过策略。切换动作会清空上一次的输入与结果，有未保存改动的确认类操作或搜索目录修改在离开前会先要求确认。
- **保存只提交改动。** 配置面板以打开时的值为基线，只提交实际改动的字段；只改备注不会连带提交 CPU、内存或网卡配置，标签仅逗号或空格排版不同也不算改动。保存成功后显示后端返回的信息。
- **CPU 与内存使用官方规格。** 配置面板提供并排的 vCPU 与内存滑块，可拖动，也可在旁边的数字框直接输入精确值；内存框旁显示 GiB 换算。范围统一按 VMware 官方单台虚拟机规格：vCPU 为 1–32 的整数，内存为 4–131072 MB（4 MB–128 GB，4 MB 的倍数）。内存滑块使用常用档位刻度（4 MB、256 MB、512 MB、1 GB、2 GB、3 GB、4 GB……最高 128 GB），精确值由数字框输入。设置页、`vm_config` 参数说明与后端校验使用同一组上限；滑块范围固定为官方规格，不读取或提示宿主机资源，宿主机实际能提供多少由 VMware 在保存时决定。

## 1.5 定时任务、备份与客户机维护

- **定时任务可以安全地运营和调整。** 新动作 `manageSchedule`（受 `permissions.schedule` 控制）支持 `save` / `pause` / `resume` / `run` / `remove` / `reset`，在设置页或操作面板也能管理；`schedules` 除配置和历史条目外，还会返回本机策略是否被覆盖、暂停/只读/权限禁用原因、运行与待恢复状态、下次到期/重试时间、最近成功与失败分类、连续失败次数、最近错过的周期、保留清理状态及最近 20 次尝试（仅保留有限字段，不暴露原始报错）。时间戳沿用 Unix 毫秒，界面按本地时区展示。
- **计划保存在本机，不改 Loader 配置。** 保存、暂停、恢复、移除或重置写入 `<dataDir>/scheduled/overrides.json` 并原子替换；`reset` 撤销本机覆盖、恢复配置来源。暂停或移除计划不删除已有快照、备份或归档。保存间隔 `intervalMinutes` 为 1–525600；`keep` 为 1–10000，留空表示不自动清理；`missedPolicy` 默认 `once`（多次错过合并补跑一次），可设为 `skip`。缺少 `snapshot` 权限时快照任务的 `save` / `resume` / `run` / `reset` 在界面禁用并由后端拒绝，`pause` / `remove` 仍可用来止损；缺少 `retention` 时只读裁剪保留数，保存其他字段不会抹掉原有 `keep`，但该权限下不会执行保留清理。
- **调度按持久状态推进，失败不假装成功。** DSH 运行时约每分钟检查一次，首次挂载也立即检查；DSH 停止期间不会执行。创建前先写入待处理 ID，完成后才发布任务索引；进程中断后由后续检查先核对 VMware 的实际快照名或定时 VMX 字节，再决定补记或重试。失败保留固定原因分类和封顶退避（`min(间隔, 5 分钟)`），`interrupted` 等待下次检查恢复；处于待处理或待重试状态时，`skip` 也不能绕过核对。`run` 立即执行并应用保留规则；手动提前执行不会消耗未来排期。保留清理有独立状态和重试，不会因创建失败而遗忘，也只处理本任务已登记的旧记录，不碰手工快照或未知文件。旧 `.bak.invalid` 不计入可用份数且不会被清理。这些语义由离线回环和模拟 `vmrun` 验证，尚未在真实 VMware 上验证 v1.5 的全部崩溃/重启时序。
- **删盘前后都防止旧 VMX 备份“复活”。** 默认备份和当前定时副本若引用待删磁盘，`deleteDisk` 在真正 `unlink` 前写入与备份文件代际绑定的 `.blocked` 保护标记：同一路径、同一字节内容重新生成的备份是新代际，不会被旧标记误伤。VMX 编辑或写入保护标记中途失败时，只在原盘身份未变的前提下撤销本次标记并恢复原 VMX/旧备份；若已进入删除完成后阶段则沿用失效归档语义。归档成功后清除标记，`.invalid` 仍可检查但不可恢复。保护标记是插件的保守防线，不是文件系统 ACL、加密或安全擦除；崩溃可能留下需要人工检查的标记或归档。
- **快照备注跟随真实删除范围。** 创建同名快照时，有备注则更新并记录时间，无备注则清掉旧备注，避免把旧描述套到新快照上；仅新建其他名字不影响现有备注。单删清对应名字；递归删子快照时先读取真实快照树并确认目标唯一，只清确实随目标子树消失、且没有存活分支同名快照占用的备注。树无法核实、目标重名或删除失败时保留旧备注。
- **客户机指标临时输出先删文件、再删私有目录。** 每次在客户机的 Linux `/tmp` 或 Windows `%TEMP%` 下创建独立随机目录，下载后清理本地与客户机产物；Linux 脚本设 `umask 077`。采集超时或外部取消后，清理仍使用独立约 3 秒预算多轮删除文件并重试目录，目录删除成功才算 `cleaned:true`；未能确认时为 `cleaned:false`，不谎报干净，本地临时目录始终回收。残留的客户机目录需人工检查，不能把 `cleaned:false` 当作无数据残留。
- **1.5 历史行为 · SSH 导入与调度面板防串数据。** SSH 面板以 VM 标识与 `knownHost` 组成 `planKey`：目标切换或卸载会中止旧请求，丢弃旧方案和未保存输入，迟到响应不能覆盖当前目标；加载失败不保留可提交的旧表单。提交保存时立即清空密码或密钥口令输入，并在请求体序列化后擦除内存源对象里的秘密字段；成功、业务失败或网络失败后输入均保持为空，切换认证方式也清空输入。实际发出的同源保存请求仍须按保险库协议携带本次凭据。调度面板选择 `schedules` 后每 7 秒串行刷新，切换 VM 或卸载会中止请求并清除计时器。无 `snapshot` 权限时既隐藏状态卡的手动运行按钮，也禁用高级表单的相关写入；服务端仍独立强制校验。

## 1.3 新增操作

在单台虚拟机行末「…」→「更多操作」打开独立操作页，可按类别浏览或搜索动作，并在其中管理磁盘、定时记录和备份。以下示例使用虚构的 Ubuntu 路径，权限按需单独开启。

~~~text
/vm Ubuntu createDisk {"device":"scsi0:1","diskName":"data.vmdk","capacityGB":1,"confirm":true}
/vm Ubuntu media {"device":"scsi0:1","media":"detach","confirm":true}
/vm Ubuntu wait-ready port 22
/vm Ubuntu schedules
~~~

- **建盘**需要 `permissions.disk`。关机后用 `vmware-vdiskmanager` 新建单文件稀疏 VMDK，备份配置后挂到空槽。`capacityGB` 取 1 至 65536，`diskAdapter` 默认 lsilogic，另支持 buslogic、ide。请按 VMware 版本和控制器选择。新盘尚未分区或格式化。
- **卸载**需要 `devices`，清理整个槽位并保留文件。**永久删除**需要独立的 `diskDelete`。`deleteDisk` 要求原槽位 `device`、原文件名 `diskName` 和 `confirm:true`，可直接卸载并删盘，也可处理刚卸载的盘。只接受本插件在这台 VM 创建且身份一致的盘，归属记录保存在 `dataDir/managed-disks`，不放进虚拟机目录。先自行确认没有其他目录、未登记虚拟机或链接克隆引用。备份恢复会拦截缺失的 VMDK。
- **删盘后的备份**：删除前写下的默认 `.bak`、以及仍引用该盘的定时副本会归档为 `.invalid`，内容原样保留但插件拒绝恢复。`inspectBackups` 只读列出默认备份和定时副本（含 `missingDisks`、`invalidated`、`restorable`），不改文件，不受 `restore` 限制；`migrateBackups confirm=true` 需要 `restore`，仅归档引用了缺失盘的旧副本，不删除任何 `.invalid` 文件。归档不是安全擦除，副本可能仍含敏感配置，确认无用后请自行妥善清理。
- **静态地址与就绪阶段**：`staticIps` 按绝对 VMX 路径绑定，`stage` 支持 `running`、`tools`、`ip`、`port`、`guest`。默认 `ipMode:auto`；`tools` 只经 VMware Tools，`static` 要求已绑定静态地址且只认该地址。只有 `ip`、`port`、`guest` 使用地址。

| 阶段 | `ipMode:auto`（默认） | `ipMode:tools` | `ipMode:static` |
| --- | --- | --- | --- |
| `running` | VM 运行即可 | 同左 | 同左 |
| `tools` | Tools 运行中，或报告已安装且能返回有效客户机 IP；从不探测静态 TCP | 同左 | 同左 |
| `ip` | 有静态绑定先探测其 TCP；不通再回退 Tools 获取有效 IP | 忽略静态绑定，经 Tools 获取 IP | 要求静态绑定，仅静态 TCP 可达才通过，不回退 |
| `port` | 有静态绑定只探测静态 TCP，不查 Tools、不回退；无绑定时用 Tools IP 连接端口 | 忽略静态绑定，用 Tools IP 连接端口 | 要求静态绑定，仅静态 TCP 可达才通过，不回退 |
| `guest` | 有静态绑定先探测其 TCP；不通再回退 Tools（运行中，或已安装且有有效 IP） | 仅经 Tools | 要求静态绑定，仅静态 TCP 可达才通过，不回退 |

  TCP 探测使用指定的 `port`（默认 22）。`ipSource=static` / `readyVia=tcp` 只说明配置地址端口可达，不证明客户机身份或 Tools 健康；Tools 冷启动较慢时可增加预算，或按需使用 `staticIps + stage=port`。超时判断以 `ok`、`reached` 为准：例如 `stage=port` 经 Tools 拿到 IP 但端口不通时，可能同时出现 `reached:"ip"`、`waitingFor:"port"`，`readyVia` 仍为上次成功的手段 `tools`。单独的 `wait-ready` 配 `ipMode:static` 却未绑定地址会在探测时报错，`start` 则会在开机前拒绝。SSH 导入优先使用手填地址，其次用静态地址。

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

启用 `schedule` 后插件启动即检查到期任务，以后每分钟检查一次。首次会立即执行。`backup` 仅在关机后复制 VMX，磁盘数据需另行备份。`snapshot` 还需同名权限。仅当显式开启 `retention` 且设置 `keep`，才会在成功创建后按数量清理本任务记录的旧项目。不会递归删除子快照。未开启清理时请留意磁盘空间。数据保存在 `dataDir/scheduled`。`schedules` 列出编号，`backup` 和 `restoreBackup` 可传 `backupId`，省略时使用上次编辑前的 .bak。还原需要 `restore`。若定时备份引用了缺失磁盘而被归档为 `.invalid`，它不再算有效备份、不占 `keep` 名额，也不会被保留策略自动删除。

**虚拟网络（vmrest）**可选用宿主已配置的 VMware REST 服务。在 Loader 的 `config` 下设置 `vmrest: { port: 8697, username: vmadmin, credentialRef: vmrest-login }` 并开启 `permissions.networkAdmin`。仅访问本机 127.0.0.1，默认 HTTP，`tls: true` 使用 HTTPS 并验证证书。默认 HTTP 会用 Basic 认证明文承载凭据，仅在信任本机服务时启用。插件不会启动服务或自动提权。

| 动作 | 参数 |
| --- | --- |
| `createNetwork` | `network` 例如 VMnet9，`networkType` 取 nat 或 hostOnly |
| `dhcpBindings` | `network` |
| `setDhcpBinding` / `deleteDhcpBinding` | `network`、`mac`，设置时还需 `guestIp` |

写入仍需 `confirm:true`。`portforwards`、`setPortForwarding`、`deletePortForwarding` 默认仍经 vmrun；同时传入 `natBackend:"vmrest"` 时改走已配置的本地 REST 服务，也需要 `networkAdmin`，不需要 `network` 权限。写入结果按上文区分 `not-sent` 与 `unconfirmed`。VMware Workstation 管理员侧操作失败时，检查管理员权限、NAT 服务和端口占用。

**Windows 宿主网络配置（不依赖 vmrest）**　Windows 上还可读取并调整 VMware Workstation 的宿主虚拟网络。以下动作全部受 `networkConfig` 控制且默认关闭，全局 `readOnly: true` 时也不可用；包括两个只读查询。非 Windows 平台会明确拒绝。

| 动作 | 参数 | 行为 |
| --- | --- | --- |
| `networkSettings` | `network` | 只读解析该 VMnet 的 VMware 配置与 `DHCP` / NAT 范围，返回 `settings` |
| `bridgeAdapters` | 无 | 只读列出物理网卡 GUID、名称及 `vmware_bridge` 绑定状态 `enabled` |
| `configureNetwork` | `network`、`confirm:true`，可选 `subnet`、`mask`、`hostIp`、`gateway`、`dhcpStart`、`dhcpEnd` | 调整单个 DHCP 地址范围的 NAT / hostOnly 配置。没有变化时直接返回 `changed:false`；有变化才要求管理员权限并写入 |
| `setBridgeBinding` | `adapterId`（物理网卡 GUID）、`enabled`、`confirm:true` | 只切换选中物理网卡上的 VMware 桥接协议绑定，读回核对，返回 `adapters` |

`configureNetwork` 需要 Windows 管理员权限，以及和 `vmrun` 同目录的 `vnetlib64.exe`；非管理员会得到明确错误。写入前在 `dataDir/network-backups/VMnetN-*` 保存原配置文件与 `settings.json`；发现配置在检查后被其他程序改动就拒绝继续。成功后返回 `settings` 与 `backupPath`。明确失败时会尝试反向操作：只有回读确认恢复才返回 `reason:"rolled-back"`；超时、取消或无法确认时返回 `reason:"unconfirmed"`（可能带 `rolledBack:false`、`failedStep`），不会盲目回滚，操作前应确认没有其他 VMware 网络任务。写 VMnet 配置或切换桥接绑定可能中断虚拟机网络或宿主机连接；先用只读动作核对，保留返回的备份目录。`setBridgeBinding` 读回不一致时返回 `ok:false`、`reason:"unconfirmed"`、`adapterId`，须人工核对网卡状态。子网、网关、DHCP 池也可继续在 VMware 原生 `networkEditor` 中调整。

`guestWrite` 还支持 `CreateTempfileInGuest`，单独的 `download` 可调用 `downloadPhotonVM` 下载到新目录。

运行 `npm run test:disk-live` 可在本机临时目录创建独立的无系统虚拟机并测试离线操作，脚本结束时清理。真实在用的 VM 只用 `npm run test:live` 只读检查。

## 1.2 扩展操作

点击右上角齿轮可查看版本、权限、搜索目录和错误日志，或打开「端口转发、回收站与审计」。虚拟机行末的「…」菜单中，「更多操作」打开独立操作页，可分为管理与恢复、硬件与磁盘、共享与变量、客户机操作等类别浏览或搜索，选定任务后才显示对应参数。「筛选」可按状态、标签、系统过滤列表或切换排序与分组。「多选」可对当前可见的选中项批量启动、软关机或拍快照，确认后按台报告。页面底部的 GitHub 和 npm 按钮分别打开项目仓库和软件包页面。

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

| 扩展权限 | 操作和边界 |
| --- | --- |
| `network` | 经 vmrun 的 `setPortForwarding`、`deletePortForwarding`：network、protocol、hostPort，新增时还需 guestIp、guestPort |
| `hostNetwork` | `networkEditor` 打开 VMware 原生编辑器，可在其中应用网络的子网、DHCP、网关与桥接设置。可配置 `networkEditorPath` |
| `networkAdmin` | 本机 vmrest 的 `createNetwork`、`dhcpBindings`、`setDhcpBinding`、`deleteDhcpBinding`，以及 `natBackend:"vmrest"` 的端口转发。须先配置 `vmrest` 与 `credentialRef` |
| `networkConfig` | Windows 宿主网络的只读与写入动作：`networkSettings`、`bridgeAdapters`、`configureNetwork`、`setBridgeBinding`。读取网络配置或网卡绑定也需要此权限，写动作还需 `confirm:true` 及系统管理员权限 |
| `restore` | 恢复回收站或 VMX 备份，以及 `migrateBackups confirm=true`。旧回收站须传同卷新目录 destination；数据目录跨卷时，原盘的 `.dsh-vm-control-trash` 存放文件，插件回收站保存索引。还原 VMX 前另存回退文件 |
| `clone` | `clone` 需要关机、name 和尚不存在的 destination，可选 full / linked、snapshot、register |
| `devices`、`capture` | 多网卡、ISO、已有本地 VMDK 挂接与移除、控制器、固件、启动顺序、外设和在线设备；`media` 卸载需要 `devices`。截图单独授权，保存到 dataDir/screenshots |
| `maintenance`、`disk`、`diskDelete` | `maintenance` 安装 Tools 或关机升级硬件，安装请求发出后可能仍需客户机交互。`disk` 创建空白盘和离线磁盘维护（expand、compact、defrag）；`diskDelete` 允许永久删除受管盘。先备份并排除共享磁盘和链接克隆 |
| `schedule`、`retention` | `schedule` 启用定时快照和 VMX 备份，快照任务还需 `snapshot`；`retention` 单独允许定时任务在成功后按 `keep` 清理自身旧记录。两者默认关闭 |
| `guest`、`guestExec`、`guestWrite`、`guestControl` | 分别控制查询、执行程序或脚本、文件操作、终止进程和按键。`guestMetrics` 用固定脚本按需采集 Linux / Windows 客户机指标，需 `guestExec`；`CreateTempfileInGuest` 需 `guestWrite` |
| `transfer`、`download`、`shares`、`variables` | `transfer` 执行文件传输，`download` 允许 `downloadPhotonVM` 下载到新目录；新增或更新共享路径限制在 exchangeRoot，变量读写单独授权 |

**凭据与访问**　客户机使用绝对 VMX 路径绑定 DSH 凭据引用。运行期间 `-gu/-gp/-vp` 可能在进程列表短暂可见。只对可信虚拟机启用，避免在脚本、按键或变量中放秘密。顶层 `readOnly: true` 禁止变更，`allowVms` 和 `readOnlyVms` 均为绝对 VMX 路径数组。省略前者表示不限制，空数组表示全部隐藏。

**就绪与统计**　`vm_power` 支持 `action=wait-ready` 或 `start` 携带 `stage`（running、tools、ip、port、guest）与 `ipMode`（auto、tools、static）。默认等待 IP 240 秒，每 2500 ms 轮询，端口默认 22。单独等待用 timeoutMs，开机后等待用 readyTimeoutMs；各阶段对静态地址和 Tools 的采用规则见 1.3 的就绪矩阵。超时或取消后先检查状态再重试。storage 按文件长度统计，快照估算含增量盘，与磁盘大小有重叠。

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
| `staticIps` | 未设置 | 绝对 VMX 路径到字面 IP 的映射，供 `wait-ready` 静态探测和 SSH 导入使用；不验证地址归属 |
| `schedules` | `[]` | 定时任务列表，每项含绝对 `vm`、`kind`（`backup` / `snapshot`）、`intervalMinutes`、可选 `keep`（1–10000）和 `missedPolicy`（`once` 默认 / `skip`）。启用 `permissions.schedule` 后生效；设置页或 `manageSchedule` 的修改存为 `<dataDir>/scheduled/overrides.json` 本地覆盖，不回写配置来源 |
| `vmrest` | 未设置 | `{ port, username, credentialRef, tls }`；仅本机 REST，`tls` 默认 `false`，写操作和 DHCP 查询还需 `permissions.networkAdmin` |
| `audit`、`sampleIntervalMs`、`cpuAlert`、`rssAlertMB` | `true`、未启用后台采样、`90`、`8192` | 审计与宿主采样开关及阈值；`audit:false` 停止审计，`collectMetrics:false` 停止采样 |
| `readOnly`、`allowVms`、`readOnlyVms` | `false`、未限制、`[]` | 全局只读禁写（含 `networkConfig` 查询）；允许清单和只读 VM 清单均为绝对 VMX 路径数组，空允许清单隐藏全部 |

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
| `tools` | VMware Tools 或客户机操作失败，需进一步检查 |
| `tools-outdated` | vmrun 明确报告 VMware Tools 版本过旧 |
| `permission` | 宿主拒绝了文件或进程操作 |
| `encrypted` | 虚拟机加密，需要 `-vp` 口令（配置 `credential_ref`） |
| `bad-host-type` | `-T` 类型不对（Workstation 用 `ws`，Player 用 `player`，Fusion 用 `fusion`） |
| `vmrun-missing` | 找不到 `vmrun` |
| `timeout` | 命令在时限内没有返回；先确认状态再决定是否重试 |

设置页右上角齿轮进入的管理页中，错误日志仅在打开对应页签时读取；日志默认关闭，开启后工具与接口的失败会带堆栈写入 `dataDir/logs/diagnostics.log`，形如 `-vp <口令>` 的内容在落盘前被抹成 `***`。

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
- `deleteDisk` 归档的 `.bak.invalid` 只是改名并拒绝插件恢复，不是安全擦除；保留策略不会删除这些归档，仍需人工清理。插件只能核验自己的归属记录和已知快照引用，无法发现所有外部或未登记引用。
- 定时任务仅在 DSH 运行时推进，DSH 停机期间不执行；补跑与重试基于持久化状态尽力收敛，不是数据库事务或跨进程锁。`cleaned:false` 表示客户机临时目录未确认删除；插件会清掉本地临时文件，但残留的客户机副本需人工处置。调度、回滚与清理的 v1.5 自动化均为离线模拟，不等同于真实 VMware 故障注入。
- `configureNetwork` / `setBridgeBinding` 是 Windows 宿主网络写操作，需要管理员权限及可用的 VMware `vnetlib64.exe`；其他平台不可用。写操作可能中断网络；超时或返回 `unconfirmed` 时先核对 VMware 网络编辑器与实际连通性再决定是否重试。
- vmrest 相关动作只连接已配置的本机服务，不负责安装、启动或提权；默认 HTTP。真实建网、修改 DHCP 保留和回滚的最终效果取决于对应 vmrest / VMware 服务。
- 加密虚拟机的口令只能通过命令行 `-vp` 传给 vmrun（VMware 没有别的通道），因此那个进程存活期间本机进程列表里能看到它。插件只在 VMware 明确要求时才这么做。
- 只管理本机 VMware 产品；ESXi / vCenter 的 `-T viserver` 形态不在范围内。
- CPU 与内存范围固定为 VMware 官方单机规格 32 vCPU / 128 GB，不随宿主机资源变化；超过该范围的 `vm_config set` 或设置页输入会被插件拒绝，范围内但宿主机无法提供的配置由 VMware 在实际保存时拒绝。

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
| `lib/readiness.js` | `wait-ready` 状态机：Tools / 静态 IP 探测、端口与 guest 阶段、`ipMode` |
| `lib/encoding.js`、`lib/disks.js`、`lib/schedules.js` | GBK / 陈旧编码读写；受管盘创建与删除；定时快照、VMX 备份、索引和保留 |
| `lib/recovery.js` | VMX 备份预览、缺盘检查、失效归档与旧备份迁移；与定时任务共用失效标记 |
| `lib/vmrest.js`、`lib/windows-network.js` | 本机 vmrest 的 REST 调用与 NAT 后端；Windows Workstation 宿主网络只读查询、`configureNetwork` 写入和桥接绑定 |
| `lib/i18n.js`、`lib/locales/vm.js` | 中英文案与运行时切换 |
| `lib/diagnostics.js` | 可开关的错误日志（落盘前抹除 `-vp` 口令） |
| `test/*.mjs` | 单元、接口、客户端冒烟、只读联调 |

分层的规矩很简单：新增一条动作时，**参数拼装进 `vmrun.js`，语义检查进 `inventory.js`，出口进 `index.js` 与 `vm-api.js`，人话进 `format.js`**。这样加动作不需要改动界面，也不会出现「工具能做、界面不能」的两套逻辑。

## 已验证环境

| 环境 | 结果 |
| --- | --- |
| Windows 11 · VMware Workstation 17.6（vmrun 1.17.0）· Node 26 | 7 台真实虚拟机：状态、规格、网卡、磁盘、网络表、进程采集全部通过 |
| Windows 11 · VMware Workstation 17.6（vmrun 1.17.0）· Node 26 · v1.3.0 已发布基线 | 离线回归 110 项通过（5 项 SSH 源码联动因缺同级源码跳过）；在真实 CentOS 7 客户机验证 1、2、3 GB 建盘、冷启动识别整盘、运行中写保护、整槽卸载、永久删盘、缺盘拦截、VMX 备份与恢复、定时快照与保留、静态 IP 探测、残留锁克隆、GBK 读取及运行态采集。当时 vmrest 写宿主网络未真机验证 |
| 同上 · 已发行 v1.4.0 真实场景复测 | `npm test` **114 项通过**（单元 60、接口 19、客户端冒烟 5、扩展 30），SSH 保险库源码联动 5 项按环境跳过；`npm run check` 通过。新增 4 组正式回归覆盖 `ipMode` / `guest` 回环矩阵、vmrest NAT 写入分类、缺盘备份归档/迁移/保留与同名盘重建，以及 `deleteDisk` 自动归档默认和定时备份。真实 VMware 只读 `networkSettings` 解析 `VMnet1/2/3/8`，`bridgeAdapters` 列出 2 个物理适配器，三次同值 `configureNetwork` 返回 `changed:false`；真实 vmrest 只读验证错误口令 HTTP 401、正确认证查询 NAT 转发与 DHCP 保留为空、停服后端口关闭。当前为非管理员，**未真机执行** `configureNetwork` / `setBridgeBinding` 的实际改动、回滚或提权，也未向真实 vmrest 写入；这些写入与异常分支仅由离线回环桩验证 |
| 同上 · v1.5.0 离线回归（Node v26.13.0） | `npm test` **174 项通过**：单元 60、接口 19、客户端冒烟 5、扩展 30、新增 v1.5 回归 60（调度 16、恢复与防复活 8、客户机清理 10、状态与快照备注 18、独立客户端交互 8）；SSH 保险库源码联动 5 项因缺少同级源码跳过。`npm run check` 与发行构建流程通过。v1.5 验证为临时目录、真实 Store 落盘、node:vm 客户端钩子、模拟 vmrun/时钟/故障注入的离线回归，未新增真实 VMware 写入或真机故障注入结论。 |
| v1.7.0 · Windows，Node 26.13.0 | 接入本机 SSH Vault 源码后 214 项回归通过。使用 VMware 工具在临时关机虚拟机上验证了创建、OVF 与 OVA 往返转换、保护回滚和分支删除。目录传输通过本地脚本和模拟调用验证。 |
| 同上 · v1.6.0 离线回归（Node v26.13.0） | `npm test` **178 项通过**：单元 60、接口 19、客户端冒烟 5、扩展 30、v1.5 回归 52、独立客户端交互 12；SSH 保险库源码联动 5 项因缺少同级源码跳过。`npm run check` 与发行构建流程通过。v1.6 新增客户端回归覆盖紧凑列表、配置面板只提交改动项、CPU/内存滑块与数字框联动及官方规格校验、操作目录先选任务再显示字段；另以无头浏览器对设置页管理、操作目录、配置面板与滑块做了交互复核（离线模拟接口数据，未在真实 VMware 上写入）。 |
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
5. 需要发布到 npm 时，在维护者本机用官方 registry 执行（部分账号可能要求 2FA 一次性口令）：

   ```bash
   npm publish --registry=https://registry.npmjs.org
   ```

   npm 包由同一提交在本机打包，文件内容与 Actions 附件一致，但压缩包时间戳与校验和以各自渠道为准。

`SHA256SUMS.txt` 对应的是 **Actions 打出的那一个包**。本地重新 `npm run release` 得到的字节数会略有不同（npm 会把文件时间写进 tar 头），所以校验和要以发行附件里的那份为准；包的**内容**（文件清单与各文件内容）由第 5 步逐条核对，与本地一致。

标签与 `package.json` 版本不一致时，发行工作流会直接失败——打错标签的发行版比不发更糟。

## 测试

```bash
npm test                                   # 单元 + 接口 + 客户端 + 扩展 + v1.5/v1.6 离线回归，不需要 VMware
node test/live.mjs                         # 只读联调：真的去问本机的 VMware
node test/live.mjs "E:\Virtual Machines"   # 指定搜索目录
```

联调测试**不**会开关机、拍快照或删除任何东西；它验证版探测、真实 `vmrun list`、真实 VMX 解析、网络表与进程占用采集。离线和联调测试分工如下。

- `test/extended.mjs` 覆盖新增动作、权限和异常分支，使用临时目录、模拟 vmrun 和本地 TCP 服务。
- `test/v150-schedules.mjs`（16 项）覆盖本地计划覆盖与权限、手动执行、`once` / `skip` 补跑、失败退避重试、保留清理债务、写前待处理恢复、重启及损坏索引；`test/v150-recovery.mjs`（8 项）覆盖备份代际保护、归档可见性、删盘失败回滚与保留过滤；`test/v150-guest-cleanup.mjs`（10 项）覆盖 Linux/Windows 超时、取消、失败目录 tombstone 与诚实 `cleaned`；`test/v150-state.mjs` 覆盖客户机指标与快照备注清理。`test/v150-client-tests.mjs`驱动真实客户端组件验证 SSH 串目标、调度轮询、权限按钮与保留策略展示，以及 v1.6 的紧凑列表、配置面板只提交改动项、滑块与官方规格校验、操作目录字段按任务显示。
- `test/disk-live.mjs`（`npm run test:disk-live`）在临时目录用真实 `vmware-vdiskmanager` / `vmrun` 驱动一台隔离的无系统测试虚拟机并清理产物；它不是实际客户机测试。
- `test/unit.mjs` —— 解析、归类、存储、库存语义、权限与 SSH 导入的建议值（把 vmrun 换成假对象）；
- `test/api.mjs` —— 设置接口的信封、信任栅栏、权限二次判定与路径来源；
- `test/client-smoke.mjs` —— 在 `node:vm` 里跑 `client.js` 的工厂，检查注册接线与中英文案双向一致；
- `test/ssh-vault-link.mjs` 验证旧版保存契约。新联动由 `test/ssh-lifecycle.mjs` 验证。
- `test/live.mjs` —— 对着真实 VMware 的只读联调。

`ssh-vault-link` 需要把 dsh-ssh-vault 克隆在本仓库旁边；找不到就打印一行 skip 并退出 0，因此 CI 里不会因为它缺席而失败。

## 许可

MIT
