# VMware 客户机兼容范围与图标对照表

在虚拟机列表或单机页面悬停图标，可查看系统名称和 VMX 的 `guestOS` 标识。展开虚拟机也能看到这两项。搜索框接受名称和原始标识，例如 `Kali Linux` 和 `debian13-64`。

**查询能否安装或获得支持时，请以 [Broadcom 兼容性指南](https://compatibilityguide.broadcom.com/search?program=software&productName=%5BFusion%7C%7CWorkstation%5D) 为准。** 选择对应产品、发行版、客户机系统版本和架构。图标用于辨认虚拟机，历史配置和从其他产品导入的配置也会显示图标。它不表示当前主机能够启动该虚拟机。

## 官方发布说明中列出的客户机

下表按发布时公布的新增支持列举，未逐项核验所有历史版本的当前支持状态。宿主机支持列表和 VMware Tools 支持列表有各自的适用范围。

| 产品版本与来源 | 发布时列出的客户机示例 | 适用范围 |
| --- | --- | --- |
| [Workstation Pro / Player 17](https://blogs.vmware.com/cloud-foundation/2022/11/17/announcing-vmware-workstation-17-pro-and-player/) | Windows 11、Windows Server 2022、Ubuntu 20.04 / 22.04 / 22.10、Debian 11.5 / 12、Fedora 36 / 37、RHEL 9、FreeBSD 12 / 13 | 这一行针对 Workstation 产品线 |
| [Workstation / Fusion 25H2](https://blogs.vmware.com/cloud-foundation/2025/10/14/vmware-workstation-fusion-25h2-embracing-calendar-versioning-and-new-features/) | Debian 13、Fedora 42、RHEL 10、Oracle Linux 10、openSUSE Leap 16.0 RC、SUSE Linux 16 Beta、ESX 9.0、macOS Tahoe | ESX 9.0 在 Fusion 上限 Intel Mac。macOS Tahoe 客户机限 Intel Mac 上的 Fusion |
| [Workstation / Fusion 26H1](https://blogs.vmware.com/cloud-foundation/2026/05/14/announcing-vmware-workstation-and-fusion-26h1/) | Ubuntu 26.04 LTS、Fedora 43 / 44、SUSE Linux Enterprise 16、openSUSE 16.0、FreeBSD 15.0 | 具体架构需单独核对 |

在 Apple 芯片的 Mac 上，Fusion 本地虚拟机需要 64 位 Arm 客户机。Windows 11 Arm 与 x64 的图标相同，可通过 `arm-windows11-64` 与 `windows11-64` 区分。[Broadcom 的 Fusion 架构说明](https://community.broadcom.com/vmware-cloud-foundation/blogs/jahnin-rajamoni/2026/12/02/compatibility-considerations-for-arm-guest-operating-systems-in-fusion-vms-on-apple-silicon)

## 插件如何识别系统

1. 从 VMX 读取 `guestOS`，匹配时忽略大小写，识别 `arm-` 前缀和 `-32`、`-64` 后缀。保留原值供显示和搜索。
2. Linux 衍生版经常共用配置类型。插件会读取 `guestInfo.detailed.data` 中的 `distroName`，优先采用能识别的具体发行版。例如，Kali 可能配置为 Debian，Linux Mint 也可能配置为 Ubuntu。若两者不同，悬停图标可查看来源。已知 Windows、macOS、BSD 等非 Linux 类型不会被 Linux 记录覆盖。
3. [VMware Tools 的详细系统记录](https://developer.broadcom.com/xapis/virtual-infrastructure-json-api/latest/data-structures/GuestInfo/)可能缺失，关机后也可能保留上次启动时的数据。若重装系统后图标仍旧，可核对原始标识与 Tools 上次记录。插件不会仅凭虚拟机名称、目录或备注猜测系统。
4. 识别在本地完成，不主动启动虚拟机、不执行客户机命令、不改写 VMX。上报的发行版仅用于界面显示与检索，不改变 SSH 用户名建议或指标采集命令。

### 标识与图案

| 系统 | VMX 标识示例 | 显示方式 |
| --- | --- | --- |
| Windows 桌面版 | `winXPPro-64`、`windows7-64`、`windows8-64`、`windows9-64`、`windows11-64` | 经典彩窗、透视窗或方窗。`windows9-64` 对应 Windows 10 |
| Windows Server | `longhorn`、`windows7srv-64`、`windows8srv-64`、`windows9srv-64` | 独立服务器图案，依次对应 2008、2008 R2、2012、2016 |
| Windows Server 近代版本 | `windows2019srv-64`、`windows2019srvNext-64`、`windows2022srvNext-64` | 依次对应 2019、2022、2025 |
| Debian 系 | `debian13-64`、`ubuntu-64`、`linuxMint-64` | Debian、Ubuntu、Linux Mint，可结合 Tools 识别 Kali |
| Red Hat 系与 Fedora | `redhat`、`rhel10-64`、`fedora-64`、`centos9-64`、`rockyLinux-64`、`almaLinux-64` | Red Hat、Fedora、CentOS、Rocky Linux、AlmaLinux |
| SUSE 系 | `suse-64`、`sles16-64`、`opensuse-64` | SUSE 和 openSUSE 分色显示 |
| 云和容器系统 | `oraclelinux10-64`、`amazonlinux3-64`、`vmware-photon-64`、`flatcar-64`、`coreos-64` | Oracle Linux、Amazon Linux、Photon OS、Flatcar、CoreOS |
| 其他 Linux 发行版 | `kylinlinux-64`、`asianux8-64`、`fusionos-64`、`miraclelinux-64`、`prolinux-64`、`pardus-64`、`mandriva`、`turbolinux`、`nld9`、`oes`、`sjds` | 名称缩写徽标。也可根据发行版名称显示 Arch Linux 和 Alpine Linux 图标 |
| 通用 Linux | `genericLinux`、`otherlinux-64`、`other6xlinux-64`、`arm-other7xlinux-64` | 能确定发行版时用对应图标，其余用企鹅 |
| macOS | `darwin22-64`、`darwin24-64`、`darwin25-64` | macOS 图案，随明暗主题调整 |
| BSD 与 UNIX | `freeBSD15-64`、`solaris11-64`、`openserver6`、`unixware7` | FreeBSD、Solaris 图案与 SCO、UnixWare 徽标，另识别 OpenBSD 和 NetBSD |
| 虚拟化平台与系统虚拟机 | `vmkernel65`、`vmkernel9`、`CRXPod1-64`、`CRXSys2-64`、`winHyperV` | ESXi、CRX、Hyper-V |
| 历史系统 | `dos`、`os2`、`eComStation2`、`netware6` | DOS 终端与 OS/2、eComStation、NetWare 徽标 |
| 其他或无法识别 | `other`、`other-64`、`arm-other-64`、`vmware-encrypted`、空值 | 无可用系统信息时显示通用虚拟机图标 |

### 核对范围与图形来源

- 本次核对从 Workstation 25.0.1 build 25219725 的 `messages/zh_CN/vmware.vmsg` 提取 232 个 `msg.gostable8.guest.*` 资源键，并从 VMware [open-vm-tools 映射表](https://github.com/vmware/open-vm-tools/blob/master/open-vm-tools/lib/include/guest_os_tables.h) 提取 267 个 VMX 键。另参考[架构前缀和系统名称](https://github.com/vmware/open-vm-tools/blob/master/open-vm-tools/lib/include/guest_os.h)。
- 按大小写不敏感方式合并后共 298 个标识。仅输入配置类型时，295 个匹配系统图案或缩写，3 个 Other 类型回退到通用图标。位数、架构、版本和历史别名分别计数。资源表也包含明确标为不支持的条目，例如 `solaris8`、`solaris9`、`winHyperV`。这些数字仅衡量标识识别范围。
- 插件内置 45 种系统图案与缩写徽标，另有通用虚拟机图标。Arch Linux、FreeBSD、Kali Linux、Linux Mint、openSUSE 和 Red Hat 的 SVG 路径取自 [Simple Icons 16.0.0](https://github.com/simple-icons/simple-icons/tree/16.0.0/icons)。参阅其[项目许可](https://github.com/simple-icons/simple-icons/blob/16.0.0/LICENSE.md)与[品牌使用说明](https://github.com/simple-icons/simple-icons/blob/16.0.0/DISCLAIMER.md)。商标归各自权利人所有。
