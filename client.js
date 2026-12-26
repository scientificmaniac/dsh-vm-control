/**
 * 虚拟机插件的浏览器半边：设置页 + 对话内卡片。
 *
 * 与 Host 侧一样零依赖、零构建——手写 React 元素，只 require 宿主提供的 'react'。
 * 数据经同源、document-relative 的 POST 走 `/vm-control/*`（见 lib/vm-api.js）。
 * 文案交给宿主的 locale 服务：注册 `vm-control` 命名空间的中英字典，slot 组件用宿主
 * 注入的 t，所以切换语言后设置页与对话卡片会立刻跟着变；没有 locale 服务的老宿主
 * 退回按 <html lang> 判断。
 *
 * 界面这一层的取舍：
 * - **状态实时化**：打开设置页后按固定间隔拉一次 `list`，页面隐藏时停止。资源占用本来
 *   就有 2.5 秒的宿主侧缓存，所以这个间隔不会真的每秒去问 PowerShell。
 * - **危险动作分三级**：「只移除记录」「移到回收站」「彻底删除」是三个不同的按钮，
 *   而不是一个「删除」加一个复选框。默认关闭的 `permissions.delete` 只会禁掉第三个。
 * - **失败就地显示**：动作的错误出现在那张卡片上，而不是页面顶端——点按钮的人正看着
 *   按钮旁边。
 */
window.__ModuleLoader__.load({
  id: 'dsh-vm-control',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useContext, useEffect, useRef, useState } = React

    // —— 文案 ——
    const DICT = {
      zh: {
        advanced: '更多操作',
        overview: '管理与恢复',
        hardware: '硬件与磁盘',
        sharing: '共享与变量',
        guest: '客户机操作',
        hostActions: '端口转发、回收站与审计',
        guestRisk: '使用配置绑定的 DSH 凭据。vmrun 运行时，本机进程列表可能短暂显示客户机账号和口令。',
        diskRisk: '请先备份磁盘，并确认没有快照、链接克隆或其他虚拟机共用此盘。中断操作可能损坏数据。',
        diskDeleteRisk: '永久删除此磁盘及全部数据。请先备份并确认没有其他虚拟机共用此盘。',
        missingDisks: '无法恢复，缺少磁盘',
        invalidBackup: '旧备份引用了已删除的磁盘，已禁止恢复，仅供查看。',
        archiveFailed: '磁盘已删除，部分备份归档失败。请在备份巡检中重试归档。',
        backupScope: '备份仅保存本机明文 VMX 配置。虚拟磁盘和客户机文件需另行备份。',
        scheduleScope: '仅在 DSH 运行时检查，每分钟一次。默认将错过的周期合并补跑一次。VMX 备份需要关机。时间为本地预计时间。',
        scheduleHelp: '保存会覆盖本机配置，保留份数留空时不清理。移除仅停用计划，恢复配置会撤销本地覆盖。立即执行会应用保留规则。',
        scheduleNext: '下次运行',
        scheduleDue: '已到期，等待检查',
        scheduleRetry: '下次重试',
        scheduleLast: '最近成功',
        scheduleAttempt: '最近尝试',
        scheduleFailed: '最近失败',
        scheduleCount: '连续失败 {n} 次',
        scheduleCleanup: '保留清理',
        schedulePending: '等待处理',
        scheduleRunning: '执行中',
        scheduleMissed: '最近错过 {n} 个周期',
        scheduleDetail: '最近执行记录',
        scheduleOverride: '本地覆盖',
        scheduleSave: '新增或修改',
        schedulePause: '暂停',
        scheduleResume: '恢复',
        scheduleRemove: '移除计划',
        scheduleReset: '恢复配置',
        scheduleRun: '立即执行',
        scheduleOnce: '合并补跑一次',
        scheduleSkip: '跳过错过的周期',
        scheduleSkipped: '已跳过',
        scheduleOk: '成功',
        schedulePaused: '已暂停',
        scheduleReadOnly: '虚拟机只读或不在允许范围',
        schedulePermission: '缺少所需权限或无法写入',
        scheduleSpace: '存储空间不足',
        scheduleBusy: '虚拟机正忙',
        scheduleOffline: '需要关机且 vmrun 能确认关机状态',
        scheduleLocked: '仍有磁盘或内存锁',
        scheduleTarget: '未找到或无法确认目标虚拟机',
        scheduleVerify: '无法确认快照列表或快照重名',
        scheduleSnapshot: '创建快照失败，请检查 vmrun 和审计记录',
        scheduleBackup: '无法读取 VMX 或写入备份',
        schedulePrune: '无法清理旧记录',
        scheduleStorage: '无法读取或保存调度配置、索引或状态',
        scheduleTimeout: '操作超时',
        scheduleInterrupted: '执行中断，等待恢复',
        scheduleVmrun: '找不到 vmrun，请检查 VMware 安装路径',
        scheduleVmState: '当前虚拟机状态不允许此操作',
        scheduleEncrypted: '虚拟机已加密，无法直接操作',
        scheduleHostType: 'vmrun 的宿主类型配置不正确',
        scheduleUnsupported: '当前 VMware 版本不支持此操作',
        ipv4Scope: '子网、NAT 转发和 DHCP 保留使用 IPv4。管理员写入及回滚仍待真机验证。',
        recordCleanupFailed: '磁盘已删除，归属记录清理失败。',
        networkNotSent: '未能连接本机 vmrest，写入请求未发出。请检查服务、端口及 TLS 配置。',
        toolsDelayed: 'VMware Tools 尚未就绪。冷启动时可延长超时，或配置静态 IP 后选择端口探测。',
        ipDelayed: 'VMware Tools 已运行，尚未获取 IP。请检查客户机网络或延长超时。',
        portDelayed: 'TCP 端口尚不可达。请核对目标地址、端口和客户机服务。',
        vmxBackup: 'VMX 备份',
        previewBackup: '查看差异',
        schedulePolicy: '每 {minutes} 分钟 · 保留 {keep} 份',
        scheduleDisabled: '未启用定时任务',
        staticReady: '优先探测静态 IP 的 TCP 端口。auto 模式下，ip 和 guest 还可通过 Tools 确认。',
        netConfigRisk: '此操作需要管理员权限，可能中断宿主或虚拟机网络。桥接开关作用于所选物理网卡的 VMware 桥接协议。',
        migrateHint: '检查本虚拟机的默认和定时备份，将缺盘副本改名为 .invalid，保留原文并阻止还原。',
        toggleBridge: '切换桥接协议',
        editNetwork: '修改网络配置',
        invalidated: '已失效',
        natWarning: '仅适用于 NAT 网络。Windows 写入可能需要管理员权限，请确认 NAT 服务已运行且端口可用。',
        confirmAction: '确认对以上目标执行此操作？',
        readonlyVm: '只读',
        unavailable: '本机缺少所需命令',
        noSamples: '尚无采样。运行虚拟机并开启资源采集后可查看趋势。',
        avgPeak: '平均 / 峰值',
        threshold: '告警阈值',
        noItems: '没有匹配的记录',
        totalBytes: '目录总大小',
        diskBytes: '虚拟磁盘',
        snapshotBytes: '快照估算',
        freeBytes: '宿主可用',
        capacity: '虚拟容量',
        sizeHint: '按目录内文件长度统计。快照估算含增量磁盘，已计入总量。',
        partial: '有跳过或截断的文件，统计不完整',
        recover: '还原',
        uncertain: '操作结果未确认，请先检查目标状态再决定是否重试。',
        selectVm: '选择',
        searchVm: '搜索名称、路径、系统、标签或备注',
        allStates: '全部状态',
        allTags: '全部标签',
        allSystems: '全部系统',
        byState: '运行优先',
        byName: '按名称排序',
        byTag: '按首个标签分组',
        byOs: '按系统分组',
        selectVisible: '全选 / 取消本页',
        batchCount: '已选 {count} / {total} 台',
        waitSsh: '等待客户机 SSH 端口',
        readySsh: '客户机端口已连通',
        waitStart: '开机并等待 IP',
        sectionTitle: 'VMware 虚拟机',
        heading: 'VMware 虚拟机',
        intro: '集中管理本机的 VMware 虚拟机：电源、快照、实时占用与网络配置。',
        refresh: '刷新',
        refreshing: '刷新中…',
        add: '添加虚拟机',
        addHint: '指向磁盘上已有的 .vmx；插件只记录路径，不复制也不移动文件',
        vmxPlaceholder: 'E:\\Virtual Machines\\Kali\\Kali.vmx',
        addSubmit: '添加',
        empty: '还没有发现虚拟机。加一个搜索目录，或直接添加某个 .vmx 文件。',
        loading: '加载中…',
        lastUpdated: '更新于',
        never: '尚未刷新',
        rootsTitle: '搜索目录',
        rootsHint: '插件会扫描这些目录（含子目录）里的 .vmx。把虚拟机根目录加进来，之后新建的虚拟机自动出现。',
        rootsEmpty: '还没有搜索目录：只能手动添加 .vmx。',
        rootsPlaceholder: 'E:\\Virtual Machines',
        rootsAdd: '加入目录',
        rootsRemove: '移除',
        rootsSaved: '已保存搜索目录',
        rootsNeedAbsolute: '请填写绝对路径。',
        rootsMissing: '目录不存在',
        vmrunMissing: '找不到 vmrun：装好 VMware Workstation / Player / Fusion，或在插件配置里指定 vmrunPath。',
        permsTitle: '权限',
        permPower: '电源',
        permSnapshot: '快照',
        permConfig: '参数',
        permDelete: '删除',
        permOn: '开启',
        permOff: '关闭',
        permHint: '由插件配置的 permissions 决定，改完需要重启 DSH。',
        stateRunning: '运行中',
        statePaused: '已暂停',
        stateSuspended: '已挂起',
        stateStopped: '已停止',
        stateMissing: '文件缺失',
        stateUnknown: '未知',
        cpuLabel: 'CPU',
        memLabel: '内存',
        threadsLabel: '线程',
        nicLabel: '网卡',
        pathLabel: '路径',
        hwLabel: '硬件版本',
        encryptedBadge: '加密',
        registeredBadge: '已登记',
        externalBadge: '搜索发现',
        missingBadge: '文件已不在磁盘上',
        noNic: '没有网卡',
        start: '启动',
        startGui: '带界面启动',
        stop: '关机',
        suspend: '挂起',
        pause: '暂停',
        resume: '恢复',
        reset: '重启',
        soft: '软',
        hard: '硬',
        modeHint: '软 = 通知客户机自行关机（需要 Tools）；硬 = 立即断电',
        snapshots: '快照',
        snapshotName: '快照名',
        snapshotNote: '说明（可选）',
        snapshotCreate: '拍快照',
        snapshotRevert: '回滚',
        snapshotDelete: '删除快照',
        snapshotEmpty: '这台虚拟机还没有快照。',
        snapshotCurrent: '当前',
        snapshotRevertConfirm: '回滚到「{name}」？该快照之后写入的磁盘内容会丢失。',
        snapshotDeleteConfirm: '删除快照「{name}」？',
        config: '参数',
        configTitle: '虚拟机参数',
        configHint: '参数写在 vmx 里，只能在关机状态下修改；改前会留一份 .bak。',
        configNeedsOff: '虚拟机当前是{state}，请先关机再改参数。',
        cpus: 'vCPU 数量',
        memory: '内存（MB）',
        nicMode: '网卡连接方式',
        nicName: '虚拟网络名',
        nicCustom: '自定义',
        nicNat: 'NAT',
        nicBridged: '桥接',
        nicHostonly: '仅主机',
        toolsSync: '让 VMware Tools 同步客户机时间',
        displayName: '显示名称',
        notesLabel: '备注',
        tagsLabel: '标签（逗号分隔）',
        credentialRef: '加密口令的凭据名（可选）',
        credentialRefHint: '只保存凭据引用，不保存口令本身',
        save: '保存',
        cancel: '取消',
        saved: '已保存',
        openFolder: '打开目录',
        opened: '已打开',
        remove: '删除',
        removeTitle: '删除这台虚拟机',
        removeHint: '三种语义互不相同，请选一个：',
        removeKeep: '只移除记录',
        removeKeepHint: '磁盘上的文件完全不动，下次扫描到还会出现',
        removeTrash: '移到回收站',
        removeTrashHint: '整个虚拟机目录移到插件的 trash 目录，可在回收站面板还原',
        removePurge: '彻底删除',
        removePurgeHint: '调用 vmrun deleteVM，连磁盘文件一起删掉，不可恢复',
        removePurgeConfirm: '彻底删除「{name}」？虚拟机的磁盘文件会一起消失。',
        removeDone: '已删除',
        guestInfo: '客户机信息',
        guestFetching: '查询中…',
        toolsState: 'Tools 状态',
        guestIp: '客户机 IP',
        guestUnavailable: '取不到客户机信息：虚拟机未运行，或 VMware Tools 未就绪。',
        busy: '处理中…',
        invalidValue: '请填写合法的数值。',
        transportError: '无法连接到宿主：路由不可用。',
        routeMissing: '宿主没有注册设置接口：插件文件已更新，但宿主进程仍在运行旧代码。请重启 DSH Desktop。',
        notAuthorized: '请求被宿主拒绝（未认证）。请刷新页面后重试。',
        permDenied: '插件配置禁止该操作（permissions.{scope} = false）。',
        diagTitle: '错误日志',
        diagIntro: '默认不写日志。开启后，工具与设置接口的报错会记进下面的文件，排查问题时可以直接看。',
        diagEnable: '开启日志',
        diagDisable: '关闭日志',
        diagOn: '已开启',
        diagOff: '已关闭',
        diagPath: '日志文件',
        diagOpen: '打开日志目录',
        diagClear: '清空日志',
        diagCleared: '已清空',
        diagEmpty: '暂无日志记录。',
        diagHint: '加密口令不会写进日志：形如 -vp <口令> 的内容会被替换成 ***。',
        diagBusy: '处理中…',
        sshImport: 'SSH 导入',
        sshPanelTitle: '导入到 SSH 保险库',
        sshPanelIntro: '把这台虚拟机的地址、端口、账号与认证方式整理成一条 dsh-ssh-vault 记录。口令只提交给它，本插件不保存，也不复用虚拟机的加密口令。',
        sshChecking: '正在检查 dsh-ssh-vault…',
        sshAvailable: 'dsh-ssh-vault {version} · 已有 {count} 台主机',
        sshUnavailableTitle: '未检测到 dsh-ssh-vault',
        sshUnavailableHint: '安装后重启 DSH，这里就会变成可导入：dsh plugin --profile desktop install dsh-ssh-vault',
        sshUnavailableDegrade: '现在仍可复制下面的 SSH 命令，手工加进保险库或其它 SSH 客户端。',
        sshDenied: 'SSH 保险库路由存在，但宿主拒绝了这次请求（未认证）。刷新页面后重试。',
        sshProbeError: '无法与 SSH 保险库通信：{detail}',
        sshAlias: '别名',
        sshHost: '主机地址',
        sshPort: '端口',
        sshUsername: '登录账号',
        sshAuthType: '认证方式',
        sshAuthKey: '私钥',
        sshAuthPassword: '口令',
        sshKeyPath: '私钥路径',
        sshKeyPassphrase: '私钥口令（可选）',
        sshDescription: '说明',
        sshTags: '标签（逗号分隔）',
        sshAliasTaken: '保险库里已有同名主机「{alias}」，保存会覆盖它的地址与凭据。',
        sshRename: '换一个别名',
        sshGuestHint: '地址取自 VMware Tools 报告的客户机 IP；取不到就手工填写。',
        sshGuestFetched: '已从 VMware Tools 取到客户机 IP。',
        sshNeedHost: '请填写主机地址。',
        sshNeedUser: '请填写登录账号。',
        sshNeedPassword: '请填写口令。',
        sshNeedKey: '请填写私钥路径。',
        sshNeedAlias: '别名只能包含字母、数字、点、下划线与连字符。',
        sshNeedPort: '端口必须是 1 到 65535 之间的整数。',
        sshSave: '导入',
        sshSaving: '导入中…',
        sshSaveDone: '已导入到 SSH 保险库：{alias}。之后智能体可以用 ssh_run 的 alias 直接执行命令。',
        sshSaveUpdated: '已更新 SSH 保险库里的同名主机：{alias}。',
        sshSaveFailed: '导入失败：{message}',
        sshCopy: '复制 SSH 命令',
        sshCopied: '已复制',
        sshCopyFailed: '复制失败，请手动选中文本。',
        sshCommandLabel: 'SSH 命令',
        sshPermissionOff: '插件配置关闭了 permissions.config，导入按钮不可用。',
        dockHint: '虚拟机状态：发送第一条消息后并入对话记录',
        running: '执行中…',
        noOutput: '（无输出）',
        failed: '失败',
        toolList: '列出虚拟机',
      },
      en: {
        advanced: 'More actions',
        overview: 'Manage & restore',
        hardware: 'Hardware & disks',
        sharing: 'Shares & variables',
        guest: 'Guest operations',
        hostActions: 'Port forwarding, trash & audit',
        guestRisk: 'Uses the configured DSH credential. The guest login can briefly appear in the local process list.',
        diskRisk: 'Back up the disk and verify no snapshots, linked clones or other VMs use it. Interrupting maintenance can damage data.',
        diskDeleteRisk: 'Permanently erases the disk and all data. Back it up and verify no other VM shares this disk.',
        missingDisks: 'Restore blocked by missing disks',
        invalidBackup: 'This backup references a deleted disk. Restore is blocked. Preview only.',
        archiveFailed: 'Disk deleted. Some backups could not be archived. Review backups to retry archiving.',
        backupScope: 'Backups store local plaintext VMX settings only. Back up virtual disks and guest files separately.',
        scheduleScope: 'DSH checks once a minute while running. Missed slots are combined into one catch-up by default. VMX backups require shutdown. Estimated times are local.',
        scheduleHelp: 'Save overrides local settings. Leave Keep empty for no pruning. Remove preserves existing items. Reset restores configured settings. Run now applies retention.',
        scheduleNext: 'Next run',
        scheduleDue: 'Due, awaiting check',
        scheduleRetry: 'Next retry',
        scheduleLast: 'Last success',
        scheduleAttempt: 'Last attempt',
        scheduleFailed: 'Last failure',
        scheduleCount: 'Consecutive failures · {n}',
        scheduleCleanup: 'Retention cleanup',
        schedulePending: 'Pending',
        scheduleRunning: 'Running',
        scheduleMissed: 'Last missed slots · {n}',
        scheduleDetail: 'Recent attempts',
        scheduleOverride: 'Local override',
        scheduleSave: 'Add or edit',
        schedulePause: 'Pause',
        scheduleResume: 'Resume',
        scheduleRemove: 'Remove schedule',
        scheduleReset: 'Reset to configuration',
        scheduleRun: 'Run now',
        scheduleOnce: 'Catch up once',
        scheduleSkip: 'Skip missed slots',
        scheduleSkipped: 'Skipped',
        scheduleOk: 'Success',
        schedulePaused: 'Paused',
        scheduleReadOnly: 'VM is read-only or outside the allowed list',
        schedulePermission: 'Insufficient permissions or write access',
        scheduleSpace: 'Insufficient disk space',
        scheduleBusy: 'VM busy',
        scheduleOffline: 'Power off the VM and verify its state with vmrun',
        scheduleLocked: 'Disk or memory lock still present',
        scheduleTarget: 'VM missing or could not be verified',
        scheduleVerify: 'Cannot verify the snapshot list or snapshot name is ambiguous',
        scheduleSnapshot: 'Snapshot creation failed. Check vmrun and the audit log.',
        scheduleBackup: 'Unable to read VMX or write backup',
        schedulePrune: 'Could not prune old items',
        scheduleStorage: 'Cannot access schedule settings, index or state',
        scheduleTimeout: 'Operation timed out',
        scheduleInterrupted: 'Interrupted, awaiting recovery',
        scheduleVmrun: 'vmrun was not found. Check the VMware installation path.',
        scheduleVmState: 'The current VM state prevents this action',
        scheduleEncrypted: 'The VM is encrypted',
        scheduleHostType: 'Incorrect vmrun host type',
        scheduleUnsupported: 'Unsupported by this VMware version',
        ipv4Scope: 'Subnets, NAT rules and DHCP reservations use IPv4. Administrator writes and rollback await live verification.',
        recordCleanupFailed: 'Disk deleted. The ownership record could not be removed.',
        networkNotSent: 'Could not connect to local vmrest. No write was sent. Check the service, port and TLS settings.',
        toolsDelayed: 'VMware Tools is still unavailable. Allow more time for a cold boot or configure a static IP and probe a port.',
        ipDelayed: 'VMware Tools is running but no IP is available. Check guest networking or allow more time.',
        portDelayed: 'TCP port unavailable. Check the address, port and guest service.',
        vmxBackup: 'VMX backups',
        previewBackup: 'Compare',
        schedulePolicy: 'Every {minutes} min · Keep {keep}',
        scheduleDisabled: 'Schedule disabled',
        staticReady: 'Probe static TCP first. In auto mode, ip and guest can also use Tools.',
        netConfigRisk: 'Administrator access required. This may interrupt connectivity. Bridge changes affect the VMware protocol on the selected physical adapter.',
        migrateHint: 'Check default and scheduled backups for this VM. Rename missing-disk copies to .invalid, retaining their contents and blocking restore.',
        toggleBridge: 'Toggle bridge protocol',
        editNetwork: 'Edit network settings',
        invalidated: 'Invalidated',
        natWarning: 'NAT networks only. Windows may require administrator rights. Check NAT service and port availability.',
        confirmAction: 'Apply this action to the targets above?',
        readonlyVm: 'Read only',
        unavailable: 'Unavailable command',
        noSamples: 'No samples yet. Enable metrics and run the VM to collect data.',
        avgPeak: 'Average / peak',
        threshold: 'Alert threshold',
        noItems: 'No matching records',
        totalBytes: 'Directory size',
        diskBytes: 'VMDKs',
        snapshotBytes: 'Snapshot estimate',
        freeBytes: 'Host free',
        capacity: 'Capacity',
        sizeHint: 'Based on file lengths. Snapshot estimates include delta disks already counted in the total.',
        partial: 'Skipped files or truncated scan',
        recover: 'Restore',
        uncertain: 'Outcome unconfirmed. Check the target before retrying.',
        selectVm: 'Select',
        searchVm: 'Search names, paths, OS, tags or notes',
        allStates: 'All states',
        allTags: 'All tags',
        allSystems: 'All systems',
        byState: 'Running first',
        byName: 'Sort by name',
        byTag: 'Group by first tag',
        byOs: 'Group by OS',
        selectVisible: 'Toggle visible',
        batchCount: '{count} of {total} selected',
        waitSsh: 'Wait for guest SSH port',
        readySsh: 'Guest port is reachable',
        waitStart: 'Start & wait for IP',
        sectionTitle: 'VMware VMs',
        heading: 'VMware virtual machines',
        intro: 'Manage local VMware VMs in one place: power, snapshots, live resource use and network configuration.',
        refresh: 'Refresh',
        refreshing: 'Refreshing…',
        add: 'Add VM',
        addHint: 'Point at an existing .vmx; the plugin records the path and never copies or moves files',
        vmxPlaceholder: 'E:\\Virtual Machines\\Kali\\Kali.vmx',
        addSubmit: 'Add',
        empty: 'No VMs found yet. Add a search root, or add a single .vmx file.',
        loading: 'Loading…',
        lastUpdated: 'updated',
        never: 'not refreshed yet',
        rootsTitle: 'Search roots',
        rootsHint: 'These folders (and their subfolders) are scanned for .vmx files. Add your VM root and new VMs show up automatically.',
        rootsEmpty: 'No search roots yet: only manually added .vmx files appear.',
        rootsPlaceholder: 'E:\\Virtual Machines',
        rootsAdd: 'Add folder',
        rootsRemove: 'Remove',
        rootsSaved: 'Search roots saved',
        rootsNeedAbsolute: 'An absolute path is required.',
        rootsMissing: 'folder missing',
        vmrunMissing: 'vmrun was not found: install VMware Workstation / Player / Fusion, or set vmrunPath in the plugin config.',
        permsTitle: 'Permissions',
        permPower: 'Power',
        permSnapshot: 'Snapshots',
        permConfig: 'Config',
        permDelete: 'Delete',
        permOn: 'on',
        permOff: 'off',
        permHint: 'Set by the plugin permissions config; restart DSH after changing it.',
        stateRunning: 'running',
        statePaused: 'paused',
        stateSuspended: 'suspended',
        stateStopped: 'stopped',
        stateMissing: 'file missing',
        stateUnknown: 'unknown',
        cpuLabel: 'CPU',
        memLabel: 'memory',
        threadsLabel: 'threads',
        nicLabel: 'NIC',
        pathLabel: 'path',
        hwLabel: 'hardware',
        encryptedBadge: 'encrypted',
        registeredBadge: 'added',
        externalBadge: 'discovered',
        missingBadge: 'the vmx file is gone',
        noNic: 'no NIC',
        start: 'Start',
        startGui: 'Start with GUI',
        stop: 'Stop',
        suspend: 'Suspend',
        pause: 'Pause',
        resume: 'Resume',
        reset: 'Reset',
        soft: 'soft',
        hard: 'hard',
        modeHint: 'soft asks the guest to shut down (needs Tools); hard cuts power immediately',
        snapshots: 'Snapshots',
        snapshotName: 'Snapshot name',
        snapshotNote: 'Note (optional)',
        snapshotCreate: 'Take snapshot',
        snapshotRevert: 'Revert',
        snapshotDelete: 'Delete',
        snapshotEmpty: 'This VM has no snapshots yet.',
        snapshotCurrent: 'current',
        snapshotRevertConfirm: 'Revert to "{name}"? Disk changes made after that snapshot are lost.',
        snapshotDeleteConfirm: 'Delete snapshot "{name}"?',
        config: 'Config',
        configTitle: 'VM parameters',
        configHint: 'These live in the vmx and can only change while the VM is powered off; a .bak is left behind.',
        configNeedsOff: 'The VM is {state}; power it off before changing parameters.',
        cpus: 'vCPUs',
        memory: 'Memory (MB)',
        nicMode: 'NIC connection type',
        nicName: 'Virtual network',
        nicCustom: 'custom',
        nicNat: 'NAT',
        nicBridged: 'bridged',
        nicHostonly: 'host-only',
        toolsSync: 'Let VMware Tools sync guest time',
        displayName: 'Display name',
        notesLabel: 'Note',
        tagsLabel: 'Tags (comma separated)',
        credentialRef: 'Credential name for the encryption password (optional)',
        credentialRefHint: 'Only the reference is stored, never the password itself',
        save: 'Save',
        cancel: 'Cancel',
        saved: 'Saved',
        openFolder: 'Open folder',
        opened: 'Opened',
        remove: 'Delete',
        removeTitle: 'Delete this VM',
        removeHint: 'Three different meanings; pick one:',
        removeKeep: 'Drop the entry',
        removeKeepHint: 'Files stay untouched; the next scan finds it again',
        removeTrash: 'Move to trash',
        removeTrashHint: 'Move the whole VM folder into the plugin trash so it can be restored from the trash panel',
        removePurge: 'Delete with files',
        removePurgeHint: 'Runs vmrun deleteVM: the disk files go too, and it cannot be undone',
        removePurgeConfirm: 'Delete "{name}" with its disk files? This cannot be undone.',
        removeDone: 'Deleted',
        guestInfo: 'Guest info',
        guestFetching: 'Asking…',
        toolsState: 'Tools state',
        guestIp: 'Guest IP',
        guestUnavailable: 'Guest information is unavailable: the VM is not running, or VMware Tools is not ready.',
        busy: 'Working…',
        invalidValue: 'Enter a valid number.',
        transportError: 'Cannot reach the host: route unavailable.',
        routeMissing: 'The host has no settings route: the plugin files are updated but the host process is still running the old code. Restart DSH Desktop.',
        notAuthorized: 'The host rejected the request (not authenticated). Refresh the page and try again.',
        permDenied: 'The plugin configuration forbids this operation (permissions.{scope} = false).',
        diagTitle: 'Error log',
        diagIntro: 'Nothing is logged by default. Turn it on to record tool and settings failures into the file below.',
        diagEnable: 'Turn on',
        diagDisable: 'Turn off',
        diagOn: 'On',
        diagOff: 'Off',
        diagPath: 'Log file',
        diagOpen: 'Open log folder',
        diagClear: 'Clear log',
        diagCleared: 'Cleared',
        diagEmpty: 'No entries yet.',
        diagHint: 'Encryption passwords are never logged: anything shaped like -vp <password> becomes ***.',
        diagBusy: 'Working…',
        sshImport: 'SSH import',
        sshPanelTitle: 'Import into the SSH vault',
        sshPanelIntro: 'Turns this VM into one dsh-ssh-vault entry: address, port, user and auth. The password is submitted to the vault only; this plugin never stores it and never reuses the VM encryption password.',
        sshChecking: 'Checking for dsh-ssh-vault…',
        sshAvailable: 'dsh-ssh-vault {version} · {count} hosts',
        sshUnavailableTitle: 'dsh-ssh-vault was not detected',
        sshUnavailableHint: 'Install it and restart DSH to enable the import: dsh plugin --profile desktop install dsh-ssh-vault',
        sshUnavailableDegrade: 'You can still copy the SSH command below and add the host by hand, in the vault or any other SSH client.',
        sshDenied: 'The vault route exists but the host rejected this request (not authenticated). Refresh the page and try again.',
        sshProbeError: 'Cannot reach the SSH vault: {detail}',
        sshAlias: 'Alias',
        sshHost: 'Host',
        sshPort: 'Port',
        sshUsername: 'User',
        sshAuthType: 'Auth',
        sshAuthKey: 'private key',
        sshAuthPassword: 'password',
        sshKeyPath: 'Key path',
        sshKeyPassphrase: 'Key passphrase (optional)',
        sshDescription: 'Description',
        sshTags: 'Tags (comma separated)',
        sshAliasTaken: 'The vault already has a host named "{alias}"; saving overwrites its address and credentials.',
        sshRename: 'Use another alias',
        sshGuestHint: 'The address comes from the guest IP reported by VMware Tools; type it if that is unavailable.',
        sshGuestFetched: 'Guest IP taken from VMware Tools.',
        sshNeedHost: 'A host address is required.',
        sshNeedUser: 'A user is required.',
        sshNeedPassword: 'A password is required.',
        sshNeedKey: 'A private key path is required.',
        sshNeedAlias: 'An alias may only contain letters, digits, dots, underscores and hyphens.',
        sshNeedPort: 'The port must be an integer between 1 and 65535.',
        sshSave: 'Import',
        sshSaving: 'Importing…',
        sshSaveDone: 'Imported into the SSH vault as {alias}. The agent can run ssh_run with that alias now.',
        sshSaveUpdated: 'Updated the existing vault host {alias}.',
        sshSaveFailed: 'Import failed: {message}',
        sshCopy: 'Copy SSH command',
        sshCopied: 'Copied',
        sshCopyFailed: 'Copy failed; select the text manually.',
        sshCommandLabel: 'SSH command',
        sshPermissionOff: 'permissions.config is false, so the import button is disabled.',
        dockHint: 'VM state: it moves into the transcript after your first message',
        running: 'Running…',
        noOutput: 'No output',
        failed: 'failed',
        toolList: 'List VMs',
      },
    }

    // —— 语言：交给宿主的 locale 服务 ——
    const NS = 'vm-control'
    const LocaleContext = React.createContext(null)

    /**
     * 兜底取词：没有 locale 服务（或组件不在 withLocale 内）时使用。
     * @param key - 字典键。
     * @param vars - 占位符替换。
     * @returns 文案。
     */
    const fallbackT = (key, vars) => {
      const lang = String(globalThis.document?.documentElement?.lang ?? '').toLowerCase().startsWith('zh') ? 'zh' : 'en'
      const template = DICT[lang]?.[key] ?? DICT.zh[key] ?? key
      if (vars === undefined) return template
      return template.replace(/\{(\w+)\}/g, (match, name) => (vars[name] === undefined ? match : String(vars[name])))
    }

    /** 组件内取 t：优先用 withLocale 注入的那个。 */
    const useT = () => useContext(LocaleContext) ?? fallbackT

    /**
     * 把要注册的 slot 组件包一层：宿主传进来的 t 放进 context。
     * @param Component - 被注册的组件。
     * @returns 包了 Provider 的组件。
     */
    function withLocale(Component) {
      return function LocaleRoot(props) {
        const t = props.t ?? fallbackT
        return h(LocaleContext.Provider, { value: t }, h(Component, props))
      }
    }

    // —— 配色：沿用宿主 primitives 的 token，缺失时退回中性色 ——
    const C = {
      text: 'var(--dsw-alias-label-primary, currentColor)',
      textDim: 'var(--dsw-alias-label-secondary, currentColor)',
      textDimmed: 'var(--dsw-alias-label-dimmed, currentColor)',
      border: 'var(--dsw-alias-border-l3, rgba(127,127,127,0.45))',
      borderSubtle: 'var(--dsw-alias-border-l4, rgba(127,127,127,0.28))',
      inputBg: 'var(--dsw-alias-bg-layer-1, rgba(127,127,127,0.10))',
      primaryFill: 'var(--dsw-alias-button-primary-fill, #4f7cff)',
      primaryText: 'var(--dsw-alias-label-primary-foreground, #ffffff)',
      radiusSm: 'var(--dsw-radius-sm, 6px)',
      radiusMd: 'var(--dsw-radius-md, 8px)',
      surface: 'rgba(127,127,127,0.08)',
      surfaceStrong: 'rgba(127,127,127,0.14)',
      ok: 'var(--dsw-alias-state-success-primary, #2e9e5b)',
      bad: 'var(--dsw-alias-state-error-primary, #d64545)',
      warn: 'var(--dsw-alias-state-warn-primary, #c98a12)',
      info: 'var(--dsw-alias-state-business-primary, #4f7cff)',
    }

    const MONO = 'ui-monospace, SFMono-Regular, Consolas, "Courier New", monospace'

    const S = {
      page: { display: 'flex', flexDirection: 'column', gap: '14px', color: C.text, fontSize: '13px', lineHeight: 1.6 },
      head: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '12px' },
      titleRow: { display: 'flex', alignItems: 'center', gap: '8px' },
      titleIcon: { flex: 'none', color: C.text },
      h: { margin: 0, fontSize: '15px', fontWeight: 600, color: C.text },
      intro: { margin: '4px 0 0', color: C.textDim, maxWidth: '66ch' },
      meta: { marginTop: '6px', color: C.textDim, fontSize: '12px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
      metaRow: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '2px', color: C.textDim, fontSize: '12px', minWidth: 0 },
      metaPath: { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0, fontFamily: MONO },
      button: {
        appearance: 'none', WebkitAppearance: 'none', boxSizing: 'border-box', flex: 'none',
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '4px',
        height: '26px', padding: '0 9px',
        border: `0.5px solid ${C.border}`, borderRadius: C.radiusSm,
        background: 'transparent', color: C.text,
        font: 'inherit', fontSize: '12px', lineHeight: '18px', cursor: 'pointer', whiteSpace: 'nowrap',
      },
      miniButton: {
        appearance: 'none', WebkitAppearance: 'none', boxSizing: 'border-box', flex: 'none',
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        height: '22px', padding: '0 8px',
        border: `0.5px solid ${C.border}`, borderRadius: C.radiusSm,
        background: 'transparent', color: C.text,
        font: 'inherit', fontSize: '11px', lineHeight: '16px', cursor: 'pointer', whiteSpace: 'nowrap',
      },
      primary: { border: 'none', background: C.primaryFill, color: C.primaryText },
      danger: { borderColor: C.bad, color: C.bad },
      card: { border: `0.5px solid ${C.borderSubtle}`, borderRadius: C.radiusMd, background: C.surface, padding: '12px', display: 'flex', flexDirection: 'column', gap: '8px' },
      cardHead: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
      name: { fontWeight: 600, fontSize: '13px' },
      badge: { border: `0.5px solid ${C.border}`, borderRadius: '999px', padding: '1px 8px', fontSize: '11px', color: C.textDim },
      badgeBad: { border: `0.5px solid ${C.bad}`, borderRadius: '999px', padding: '1px 8px', fontSize: '11px', color: C.bad },
      kv: { display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '2px 12px', color: C.textDim, fontSize: '12px' },
      chips: { display: 'flex', gap: '6px', flexWrap: 'wrap' },
      chip: {
        display: 'inline-flex', alignItems: 'baseline', gap: '5px',
        border: `0.5px solid ${C.borderSubtle}`, borderRadius: C.radiusSm,
        padding: '1px 7px', background: C.inputBg, fontSize: '11.5px', color: C.text,
      },
      chipLabel: { color: C.textDim, fontSize: '10.5px', textTransform: 'uppercase', letterSpacing: '.04em' },
      row: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' },
      divider: { height: '0.5px', background: C.borderSubtle, margin: '2px 0' },
      form: { border: `0.5px solid ${C.border}`, borderRadius: C.radiusMd, background: C.surfaceStrong, padding: '12px', display: 'flex', flexDirection: 'column', gap: '10px' },
      fields: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '10px' },
      field: { display: 'flex', flexDirection: 'column', gap: '3px' },
      label: { fontSize: '12px', color: C.textDim },
      input: {
        boxSizing: 'border-box', height: '28px', width: '100%', padding: '0 8px',
        border: `0.5px solid ${C.borderSubtle}`, borderRadius: C.radiusSm,
        background: C.inputBg, color: C.text, font: 'inherit', fontSize: '12px',
      },
      hint: { fontSize: '11px', color: C.textDim },
      error: { color: C.bad, fontSize: '12px' },
      okText: { color: C.ok, fontSize: '12px', fontWeight: 600 },
      badText: { color: C.bad, fontSize: '12px', fontWeight: 600 },
      pre: {
        margin: 0, padding: '8px', borderRadius: C.radiusSm, background: C.inputBg, border: `0.5px solid ${C.borderSubtle}`,
        fontSize: '11.5px', whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: '220px', overflow: 'auto', fontFamily: MONO,
      },
      dot: { width: '8px', height: '8px', borderRadius: '50%', flex: 'none' },
      segmented: { display: 'inline-flex', border: `0.5px solid ${C.border}`, borderRadius: C.radiusSm, overflow: 'hidden' },
      segment: { height: '22px', padding: '0 8px', border: 'none', background: 'transparent', color: C.textDim, font: 'inherit', fontSize: '11px', cursor: 'pointer' },
      segmentActive: { background: C.inputBg, color: C.text, fontWeight: 600 },
    }

    /** 状态点颜色。 */
    const STATE_DOT = {
      running: { background: C.ok },
      paused: { background: C.warn },
      suspended: { background: C.info },
      stopped: { background: C.textDim },
      missing: { background: C.bad },
      unknown: { background: C.textDim },
    }

    const SCOPE = 'dsh-vm-control'
    const CSS = [
      `.${SCOPE} button { transition: background-color .12s ease, border-color .12s ease; }`,
      `.${SCOPE} button:not([data-variant="primary"]):hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.12)); }`,
      `.${SCOPE} button:not([data-variant="primary"]):active:not(:disabled) { background: var(--dsw-alias-interactive-bg-active, rgba(127,127,127,0.18)); }`,
      `.${SCOPE} button[data-variant="primary"]:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover, var(--dsw-alias-button-primary-fill, #4f7cff)); }`,
      `.${SCOPE} button:disabled { opacity: .4; cursor: not-allowed; }`,
      `.${SCOPE} button:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, currentColor); outline-offset: 1px; }`,
      `.${SCOPE} input::placeholder { color: var(--dsw-alias-label-dimmed, currentColor); }`,
    ].join('\n')

    /**
     * 调一次宿主路由。
     * @param action - 路由末段。
     * @param payload - JSON 请求体。
     * @param t - 当前语言的取词函数。
     * @returns `{ ok: true, value }` 或 `{ ok: false, error }`。
     */
    async function call(action, payload, t = fallbackT, signal) {
      let response
      try {
        // document-relative：页面用 <base href="./">，绝对路径会逃出部署前缀。
        response = await fetch(`vm-control/${action}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload ?? {}),
          signal,
        })
      } catch {
        return { ok: false, error: t('transportError') }
      }
      // 404 与 401/403 的含义完全不同：前者是宿主根本没注册路由，后者只是这次请求没被信任。
      if (response.status === 404) return { ok: false, error: t('routeMissing') }
      if (response.status === 401 || response.status === 403) return { ok: false, error: t('notAuthorized') }
      if (!response.ok && response.status !== 500) return { ok: false, error: `${t('transportError')} (HTTP ${response.status})` }
      try {
        const envelope = await response.json()
        if (envelope && envelope.ok === true) return { ok: true, value: envelope.value }
        const message = envelope && envelope.error && envelope.error.message ? envelope.error.message : t('transportError')
        return { ok: false, error: message }
      } catch {
        return { ok: false, error: t('transportError') }
      }
    }

    /**
     * 提交给 dsh-ssh-vault 的字段集合。
     *
     * 必须与 `lib/ssh-import.js` 的 `SSH_VAULT_SAVE_FIELDS` 保持一致——测试会比对两处。
     * 只发这里列出的键，是为了让「导入」这件事的字段范围有一个可审计的边界：多传一个
     * `sudoPassword` 之类的字段，就等于替用户做了他没同意的决定。
     */
    const SSH_SAVE_FIELDS = ['alias', 'host', 'port', 'username', 'shell', 'description', 'tags', 'authType', 'password', 'privateKeyPath', 'passphrase']

    /**
     * 调一次**另一个插件**的接口。
     *
     * dsh-ssh-vault 的保险库由它自己加密，密文只认它自己的密钥，所以写入必须走它的
     * `ssh-vault/save`。请求发自同一个页面：同源、自动带上会话 cookie，因此与它设置页
     * 里的保存是同一权限级别，区别只是表单由我们这边渲染。
     *
     * 三种失败必须分开，因为处置方式不同：
     * - `missing` —— 路由不存在（插件没装）：降级为「复制命令」；
     * - `denied` —— 路由在但请求没被信任：让用户刷新；
     * - `error` —— 对方给出了具体错误（例如别名字符非法）：原样透传它的措辞，那才是
     *   用户需要看的话。
     *
     * @param action - 路由末段，如 `save`。
     * @param payload - JSON 请求体。
     * @param options - 超时。
     * @returns `{ state: 'ok', value }` / `{ state: 'missing' }` / `{ state: 'denied' }` / `{ state: 'error', detail }`。
     */
    async function callSshVault(action, payload, { timeoutMs = 4000 } = {}) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const response = await fetch(`ssh-vault/${action}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload ?? {}),
          signal: controller.signal,
        })
        if (response.status === 404) return { state: 'missing' }
        if (response.status === 401 || response.status === 403) return { state: 'denied' }
        // 路由没注册时，Web 服务器可能用前端 fallback 回一份 200 的 HTML；按内容类型识破它。
        const type = String(response.headers.get('content-type') ?? '')
        if (!type.includes('application/json')) return { state: 'missing' }
        if (!response.ok) return { state: 'error', detail: `HTTP ${response.status}` }
        let envelope
        try {
          envelope = await response.json()
        } catch {
          return { state: 'missing' }
        }
        if (envelope !== null && typeof envelope === 'object' && envelope.ok === true) {
          return { state: 'ok', value: envelope.value }
        }
        return { state: 'error', detail: envelope?.error?.message ?? '' }
      } catch (error) {
        return {
          state: 'error',
          detail: error?.name === 'AbortError' ? 'timeout' : String(error?.message ?? error),
        }
      } finally {
        clearTimeout(timer)
      }
    }

    /**
     * 字节数 → 人类可读。
     * @param bytes - 字节数。
     * @returns 形如 `2.1 GB`。
     */
    function formatBytes(bytes) {
      if (!Number.isFinite(bytes) || bytes <= 0) return '—'
      const units = ['B', 'KB', 'MB', 'GB', 'TB']
      let value = bytes
      let index = 0
      while (value >= 1024 && index < units.length - 1) {
        value /= 1024
        index += 1
      }
      return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[index]}`
    }

    /**
     * ISO 时间 → 本地短格式。
     * @param value - ISO 字符串。
     * @returns `HH:mm:ss`；无效时 `—`。
     */
    function formatClock(value) {
      const date = value instanceof Date ? value : new Date(value)
      if (Number.isNaN(date.getTime())) return '—'
      return date.toLocaleTimeString()
    }

    /** 状态词：把 `running` 之类的键翻成当前语言。 */
    function stateLabel(state, t) {
      const key = `state${String(state ?? 'unknown').replace(/^./, (c) => c.toUpperCase())}`
      const label = t(key)
      return label === key ? t('stateUnknown') : label
    }

    /** 一行表单字段。 */
    function Field(props) {
      return h('label', { style: S.field },
        h('span', { style: S.label }, props.label),
        props.children,
        props.hint ? h('span', { style: S.hint }, props.hint) : null)
    }

    /** 一个小信息块。 */
    function Chip(props) {
      return h('span', { style: S.chip },
        h('span', { style: S.chipLabel }, props.label),
        h('span', null, props.value))
    }

    /** 软/硬切换。 */
    function ModeSwitch(props) {
      const t = useT()
      return h('span', { style: S.segmented, title: t('modeHint') },
        ...['soft', 'hard'].map((mode) => h('button', {
          key: mode,
          style: mode === props.value ? { ...S.segment, ...S.segmentActive } : S.segment,
          onClick: () => props.onChange(mode),
        }, t(mode))))
    }

    /**
     * 诊断日志卡片：一个开关、日志路径、最近几条记录。
     * 自我约束与 SSH 保险库插件一致：关闭时插件完全不写日志。
     */
    function DiagnosticsCard() {
      const t = useT()
      const tRef = useRef(t)
      tRef.current = t
      const [state, setState] = useState({ status: 'loading', enabled: false, path: '', bytes: 0, entries: [], error: '' })
      const [busy, setBusy] = useState(false)
      const [cleared, setCleared] = useState(false)

      const apply = (value) => {
        setState({
          status: 'ready',
          enabled: value?.enabled === true,
          path: typeof value?.path === 'string' ? value.path : '',
          bytes: Number.isFinite(value?.bytes) ? value.bytes : 0,
          entries: Array.isArray(value?.entries) ? value.entries : [],
          error: '',
        })
      }

      const load = useCallback(async () => {
        const result = await call('diagnostics', undefined, tRef.current)
        if (result.ok) apply(result.value)
        else setState((s) => ({ ...s, status: 'ready', error: result.error }))
      }, [])

      useEffect(() => { load() }, [load])

      const run = async (action, payload) => {
        setBusy(true)
        const result = await call(action, payload, tRef.current)
        setBusy(false)
        if (result.ok) apply(result.value)
        else setState((s) => ({ ...s, error: result.error }))
        return result.ok
      }

      const size = state.bytes > 0 ? ` · ${(state.bytes / 1024).toFixed(1)} KB` : ''

      return h('div', { style: S.card },
        h('div', { style: S.cardHead },
          h('span', { style: S.name }, t('diagTitle')),
          h('span', { style: state.enabled ? S.okText : { ...S.badge, borderColor: 'transparent' } },
            state.enabled ? t('diagOn') : t('diagOff'))),
        h('div', { style: S.hint }, t('diagIntro')),
        state.path.length > 0
          ? h('div', { style: S.metaRow },
            h('span', { style: S.label }, t('diagPath')),
            h('span', { style: S.metaPath, title: state.path }, `${state.path}${size}`))
          : null,
        h('div', { style: S.row },
          h('button', {
            ...(state.enabled ? {} : { 'data-variant': 'primary' }),
            style: state.enabled ? S.button : { ...S.button, ...S.primary },
            disabled: busy || state.status === 'loading',
            onClick: () => { setCleared(false); run('setDiagnostics', { enabled: !state.enabled }) },
          }, state.enabled ? t('diagDisable') : t('diagEnable')),
          h('button', { style: S.button, disabled: busy, onClick: () => run('openLogs', {}) }, t('diagOpen')),
          h('button', {
            style: { ...S.button, ...S.danger },
            disabled: busy,
            onClick: async () => { if (await run('clearDiagnostics', {})) setCleared(true) },
          }, t('diagClear')),
          busy ? h('span', { style: S.hint }, t('diagBusy')) : null,
          cleared && !busy ? h('span', { style: S.okText }, t('diagCleared')) : null),
        state.entries.length > 0
          ? h('pre', { style: S.pre }, state.entries.join('\n\n'))
          : h('div', { style: S.hint }, t('diagEmpty')),
        h('div', { style: S.hint }, t('diagHint')),
        state.error.length > 0 ? h('div', { style: S.error }, state.error) : null)
    }

    /**
     * 快照面板：列表 + 新建 + 回滚 + 删除。
     * @param props - 虚拟机条目与刷新回调。
     */
    function SnapshotPanel(props) {
      const t = useT()
      const entry = props.entry
      const [state, setState] = useState({ status: 'loading', items: [], error: '' })
      const [name, setName] = useState('')
      const [note, setNote] = useState('')
      const [busy, setBusy] = useState(false)

      const load = useCallback(async () => {
        const result = await call('snapshots', { id: entry.id }, t)
        if (result.ok) setState({ status: 'ready', items: result.value.snapshots ?? [], error: '' })
        else setState({ status: 'ready', items: [], error: result.error })
      }, [entry.id])

      useEffect(() => { load() }, [load])

      const run = async (action, payload) => {
        setBusy(true)
        const result = await call(action, payload, t)
        setBusy(false)
        if (!result.ok) {
          setState((s) => ({ ...s, error: result.error }))
          return false
        }
        await load()
        props.onChanged(result.value?.message ?? '')
        return true
      }

      return h('div', { style: S.form },
        h('div', { style: S.cardHead }, h('span', { style: S.name }, t('snapshots'))),
        state.items.length === 0
          ? h('div', { style: S.hint }, state.status === 'loading' ? t('loading') : t('snapshotEmpty'))
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
            ...state.items.map((snapshot) => h('div', { key: snapshot.name, style: { ...S.row, justifyContent: 'space-between' } },
              h('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' } },
                h('span', { style: { fontFamily: MONO } }, snapshot.name),
                snapshot.current === true ? h('span', { style: S.badge }, t('snapshotCurrent')) : null,
                snapshot.note ? h('span', { style: { ...S.hint, marginLeft: '6px' } }, snapshot.note) : null,
                snapshot.createdAt ? h('span', { style: { ...S.hint, marginLeft: '6px' } }, formatClock(snapshot.createdAt)) : null),
              h('span', { style: S.row },
                h('button', {
                  style: S.miniButton,
                  disabled: busy || props.readOnly,
                  onClick: () => {
                    if (!window.confirm(t('snapshotRevertConfirm', { name: snapshot.name }))) return
                    run('snapshotRevert', { id: entry.id, name: snapshot.name })
                  },
                }, t('snapshotRevert')),
                h('button', {
                  style: { ...S.miniButton, ...S.danger },
                  disabled: busy || props.readOnly,
                  onClick: () => {
                    if (!window.confirm(t('snapshotDeleteConfirm', { name: snapshot.name }))) return
                    run('snapshotDelete', { id: entry.id, name: snapshot.name })
                  },
                }, t('snapshotDelete')))))),
        h('div', { style: S.fields },
          h(Field, { label: t('snapshotName') },
            h('input', { style: S.input, value: name, onChange: (e) => setName(e.target.value) })),
          h(Field, { label: t('snapshotNote') },
            h('input', { style: S.input, value: note, onChange: (e) => setNote(e.target.value) }))),
        h('div', { style: S.row },
          h('button', {
            'data-variant': 'primary',
            style: { ...S.button, ...S.primary },
            disabled: busy || props.readOnly || name.trim().length === 0,
            onClick: async () => {
              if (await run('snapshotCreate', { id: entry.id, name: name.trim(), description: note.trim() })) {
                setName('')
                setNote('')
              }
            },
          }, t('snapshotCreate')),
          h('button', { style: S.button, disabled: busy, onClick: props.onClose }, t('cancel')),
          busy ? h('span', { style: S.hint }, t('busy')) : null),
        state.error.length > 0 ? h('div', { style: S.error }, state.error) : null)
    }

    /**
     * 参数面板：改 VMX 里可安全调整的几项。
     * @param props - 条目、权限与回调。
     */
    function ConfigPanel(props) {
      const t = useT()
      const entry = props.entry
      const [form, setForm] = useState({
        displayName: entry.name,
        cpus: String(entry.cpus || 1),
        memory: String(entry.memoryMB || 1024),
        nicMode: entry.nics?.[0]?.connectionType ?? 'nat',
        nicName: entry.nics?.[0]?.networkName ?? '',
        toolsSync: entry.toolsSyncTime === true,
        notes: entry.notes ?? '',
        tags: (entry.tags ?? []).join(', '),
        credentialRef: entry.credentialRef ?? '',
      })
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [networks, setNetworks] = useState([])

      useEffect(() => {
        let alive = true
        call('networks', {}, t).then((result) => {
          if (alive && result.ok) setNetworks(result.value.networks ?? [])
        })
        return () => { alive = false }
      }, [])

      const off = entry.state !== 'stopped'
      const update = (key) => (event) => setForm((current) => ({ ...current, [key]: event.target.value }))

      const submit = async () => {
        setError('')
        const cpus = Number(form.cpus)
        const memory = Number(form.memory)
        if (!Number.isInteger(cpus) || cpus < 1 || cpus > 128) {
          setError(t('invalidValue'))
          return
        }
        if (!Number.isInteger(memory) || memory < 4 || memory > 1048576) {
          setError(t('invalidValue'))
          return
        }
        setBusy(true)
        const result = await call('saveConfig', {
          id: entry.id,
          displayName: form.displayName,
          cpus,
          memoryMB: memory,
          nicMode: form.nicMode,
          nicName: form.nicName,
          toolsSyncTime: form.toolsSync,
          notes: form.notes,
          tags: form.tags.split(',').map((tag) => tag.trim()).filter((tag) => tag.length > 0),
          credentialRef: form.credentialRef,
        }, t)
        setBusy(false)
        if (!result.ok) {
          setError(result.error)
          return
        }
        props.onChanged(result.value?.message ?? t('saved'))
      }

      return h('div', { style: S.form },
        h('div', { style: S.cardHead },
          h('span', { style: S.name }, t('configTitle')),
          off ? h('span', { style: S.badgeBad }, t('configNeedsOff', { state: stateLabel(entry.state, t) })) : null),
        h('div', { style: S.hint }, t('configHint')),
        h('div', { style: S.fields },
          h(Field, { label: t('displayName') },
            h('input', { style: S.input, value: form.displayName, onChange: update('displayName') })),
          h(Field, { label: t('cpus') },
            h('input', { style: S.input, value: form.cpus, inputMode: 'numeric', onChange: update('cpus') })),
          h(Field, { label: t('memory') },
            h('input', { style: S.input, value: form.memory, inputMode: 'numeric', onChange: update('memory') })),
          h(Field, { label: t('nicMode') },
            h('select', { style: S.input, value: form.nicMode, onChange: update('nicMode') },
              h('option', { value: 'nat' }, t('nicNat')),
              h('option', { value: 'bridged' }, t('nicBridged')),
              h('option', { value: 'hostonly' }, t('nicHostonly')),
              h('option', { value: 'custom' }, t('nicCustom')))),
          form.nicMode === 'custom'
            ? h(Field, { label: t('nicName') },
              h('input', {
                style: S.input,
                value: form.nicName,
                list: 'dsh-vm-control-networks',
                onChange: update('nicName'),
              }),
              h('datalist', { id: 'dsh-vm-control-networks' },
                ...networks.map((network) => h('option', { key: network.name, value: network.name }))))
            : null,
          h(Field, { label: t('credentialRef'), hint: t('credentialRefHint') },
            h('input', { style: S.input, value: form.credentialRef, onChange: update('credentialRef') }))),
        h('div', { style: S.fields },
          h(Field, { label: t('notesLabel') },
            h('input', { style: S.input, value: form.notes, onChange: update('notes') })),
          h(Field, { label: t('tagsLabel') },
            h('input', { style: S.input, value: form.tags, onChange: update('tags') }))),
        h('label', { style: S.row },
          h('input', {
            type: 'checkbox',
            checked: form.toolsSync,
            onChange: (event) => setForm((current) => ({ ...current, toolsSync: event.target.checked })),
          }),
          t('toolsSync')),
        error.length > 0 ? h('div', { style: S.error }, error) : null,
        h('div', { style: S.row },
          h('button', {
            'data-variant': 'primary',
            style: { ...S.button, ...S.primary },
            disabled: busy || off || props.readOnly === true,
            onClick: submit,
          }, busy ? t('busy') : t('save')),
          h('button', { style: S.button, disabled: busy, onClick: props.onClose }, t('cancel')),
          off ? h('span', { style: S.hint }, t('configNeedsOff', { state: stateLabel(entry.state, t) })) : null))
    }

    /**
     * 删除面板：三种语义各一个按钮。
     * @param props - 条目与回调。
     */
    function RemovePanel(props) {
      const t = useT()
      const entry = props.entry
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')

      const run = async (mode) => {
        setError('')
        if (mode === 'purge' && !window.confirm(t('removePurgeConfirm', { name: entry.name }))) return
        setBusy(true)
        const result = await call('delete', {
          id: entry.id,
          mode,
          confirm: mode === 'purge',
        }, t)
        setBusy(false)
        if (!result.ok) {
          setError(result.error)
          return
        }
        props.onChanged(result.value?.message ?? t('removeDone'))
      }

      return h('div', { style: S.form },
        h('div', { style: S.cardHead }, h('span', { style: S.name }, t('removeTitle'))),
        h('div', { style: S.hint }, t('removeHint')),
        h('div', { style: S.row },
          h('button', {
            style: S.button,
            disabled: busy || !props.canDelete,
            title: t('removeKeepHint'),
            onClick: () => run('keep'),
          }, t('removeKeep')),
          h('button', {
            style: S.button,
            disabled: busy || !props.canDelete,
            title: t('removeTrashHint'),
            onClick: () => run('trash'),
          }, t('removeTrash')),
          h('button', {
            style: { ...S.button, ...S.danger },
            disabled: busy || !props.canDelete || !props.canPurge,
            title: props.canDelete === true ? t('removePurgeHint') : t('permDenied', { scope: 'delete' }),
            onClick: () => run('purge'),
          }, t('removePurge')),
          h('button', { style: S.button, disabled: busy, onClick: props.onClose }, t('cancel'))),
        h('div', { style: S.hint }, t('removeTrashHint')),
        error.length > 0 ? h('div', { style: S.error }, error) : null)
    }

    /**
     * SSH 导入面板：把一台虚拟机接进 dsh-ssh-vault。
     *
     * 三件事同时发生，各自的节奏不同，所以必须分别呈现：
     * 1. **探测对方**（`ssh-vault/list`）：决定导入按钮能不能用；
     * 2. **准备数据**（本插件 `sshPlan`）：给出建议值，必要时问一次 VMware Tools 要客户机 IP；
     * 3. **提交**（`ssh-vault/save`）：只有在用户确认后才发生，口令只在这条请求里出现一次。
     *
     * 降级不是「把按钮变灰就完事」：探测失败时命令仍然可以复制，配置过程不会因为另一个
     * 插件缺席而卡死。
     */
    function SshImportPanel(props) {
      const t = useT()
      const entry = props.entry
      const [vault, setVault] = useState({ state: 'checking', version: '', hosts: [], detail: '' })
      const [plan, setPlan] = useState(null)
      const [form, setForm] = useState(null)
      const [error, setError] = useState('')
      const [done, setDone] = useState('')
      const [busy, setBusy] = useState(false)
      const [copied, setCopied] = useState(false)
      // 方案与表单只对生成它们的虚拟机/地址有效。knownHost 异步更新时，
      // 不能在新方案尚未返回或加载失败时继续展示、提交旧方案。
      const planKey = entry.id + '\n' + (props.knownHost ?? '')

      const probe = useCallback(async () => {
        const result = await callSshVault('list', {}, { timeoutMs: 2500 })
        if (result.state === 'ok') {
          const hosts = Array.isArray(result.value?.hosts) ? result.value.hosts : []
          setVault({ state: 'ready', version: String(result.value?.version ?? ''), hosts, detail: '' })
        } else {
          setVault({ state: result.state, version: '', hosts: [], detail: result.detail ?? '' })
        }
      }, [])

      const loadPlan = useCallback(async signal => {
        const result = await call('sshPlan', { id: entry.id, host: props.knownHost ?? '' }, t, signal)
        if (signal?.aborted) return
        if (!result.ok) {
          setError(result.error)
          return
        }
        const next = result.value.plan
        setPlan({ ...next, key: planKey })
        setForm({
          alias: next.alias,
          host: next.host,
          port: String(next.port),
          username: next.username,
          authType: next.authType,
          privateKeyPath: next.privateKeyPath,
          password: '',
          passphrase: '',
          description: next.description,
          tags: next.tags.join(', '),
        })
      }, [entry.id, props.knownHost, planKey, t])

      useEffect(() => {
        const handle = new AbortController()
        setPlan(null)
        setForm(null)
        setError('')
        setDone('')
        setCopied(false)
        probe()
        loadPlan(handle.signal)
        return () => handle.abort()
      }, [probe, loadPlan])

      const update = (key) => (event) => {
        const value = event.target.value
        setForm(current => key === 'authType'
          ? { ...current, authType: value, password: '', passphrase: '' }
          : { ...current, [key]: value })
      }

      /** 表单校验：错误消息用文案键，渲染时才翻译。 */
      const validate = () => {
        if (form === null) return 'sshChecking'
        const alias = form.alias.trim()
        if (alias.length === 0 || !/^[A-Za-z0-9._-]+$/.test(alias)) return 'sshNeedAlias'
        const port = Number(form.port)
        if (!Number.isInteger(port) || port < 1 || port > 65535) return 'sshNeedPort'
        if (form.host.trim().length === 0) return 'sshNeedHost'
        if (form.username.trim().length === 0) return 'sshNeedUser'
        if (form.authType === 'key' && form.privateKeyPath.trim().length === 0) return 'sshNeedKey'
        if (form.authType !== 'key' && form.password.length === 0) return 'sshNeedPassword'
        return ''
      }

      const submit = async () => {
        setError('')
        setDone('')
        const problem = validate()
        if (problem.length > 0) {
          setError(t(problem))
          return
        }
        const draft = {
          alias: form.alias.trim(),
          host: form.host.trim(),
          port: Number(form.port),
          username: form.username.trim(),
          shell: 'bash',
          description: form.description,
          tags: form.tags.split(',').map((tag) => tag.trim()).filter((tag) => tag.length > 0),
          authType: form.authType,
        }
        if (form.authType === 'key') {
          draft.privateKeyPath = form.privateKeyPath.trim()
          if (form.passphrase.length > 0) draft.passphrase = form.passphrase
        } else {
          draft.password = form.password
        }
        // 只发白名单里的键：认证方式二选一，另一个字段不该跟着过去（哪怕是空串）。
        const payload = {}
        for (const field of SSH_SAVE_FIELDS) {
          if (draft[field] !== undefined) payload[field] = draft[field]
        }
        setForm(current => ({ ...current, password: '', passphrase: '' }))
        delete draft.password
        delete draft.passphrase
        setBusy(true)
        // 保存走对方的路由：本地校验只是省一次往返，真正的判定（别名校验、覆盖、加密）
        // 都在 ssh-vault 里，所以它返回的错误要原样显示。
        let result
        try {
          // callSshVault serializes the payload synchronously before awaiting fetch.
          const request = callSshVault('save', payload, { timeoutMs: 15000 })
          delete payload.password
          delete payload.passphrase
          result = await request
        } finally {
          setBusy(false)
        }
        if (result.state === 'ok') {
          const created = result.value?.created === true
          setDone(t(created ? 'sshSaveDone' : 'sshSaveUpdated', { alias: result.value?.alias ?? payload.alias }))
          await probe()
          return
        }
        if (result.state === 'missing') {
          setError(t('sshUnavailableTitle'))
          return
        }
        if (result.state === 'denied') {
          setError(t('sshDenied'))
          return
        }
        setError(result.detail.length > 0 ? t('sshSaveFailed', { message: result.detail }) : t('sshProbeError', { detail: '—' }))
      }

      const copyCommand = async () => {
        const command = commandText()
        if (command.length === 0) return
        try {
          await navigator.clipboard.writeText(command)
          setCopied(true)
        } catch {
          setError(t('sshCopyFailed'))
        }
      }

      /** 当前表单对应的等价 ssh 命令（地址为空时退回计划里的那条）。 */
      const commandText = () => {
        if (form !== null && form.host.trim().length > 0) {
          const port = Number(form.port) || 22
          const user = form.username.trim()
          return `ssh${port === 22 ? '' : ` -p ${port}`} ${user.length > 0 ? `${user}@` : ''}${form.host.trim()}`
        }
        return plan?.key === planKey ? plan.sshCommand : ''
      }

      const aliasTaken = form !== null && vault.state === 'ready'
        ? vault.hosts.some((host) => String(host.alias).toLowerCase() === form.alias.trim().toLowerCase())
        : false
      const canImport = vault.state === 'ready' && plan?.key === planKey && plan.importAllowed !== false && busy !== true

      const vaultBadge = vault.state === 'ready'
        ? h('span', { style: S.badge }, t('sshAvailable', { version: vault.version.length > 0 ? vault.version : '—', count: vault.hosts.length }))
        : vault.state === 'checking'
          ? h('span', { style: S.badge }, t('sshChecking'))
          : h('span', { style: S.badgeBad }, t('sshUnavailableTitle'))

      const unavailable = vault.state === 'ready' || vault.state === 'checking'
        ? null
        : h('div', { style: S.hint },
          vault.state === 'missing'
            ? `${t('sshUnavailableHint')}　${t('sshUnavailableDegrade')}`
            : vault.state === 'denied'
              ? t('sshDenied')
              : t('sshProbeError', { detail: vault.detail.length > 0 ? vault.detail : '—' }))

      return h('div', { style: S.form },
        h('div', { style: S.cardHead },
          h('span', { style: S.name }, t('sshPanelTitle')),
          vaultBadge),
        h('div', { style: S.hint }, t('sshPanelIntro')),
        unavailable,
        plan !== null && plan.importAllowed === false
          ? h('div', { style: S.badgeBad }, t('sshPermissionOff'))
          : null,
        form === null
          ? h('div', { style: S.hint }, t('sshChecking'))
          : h('div', null,
            h('div', { style: S.fields },
              h(Field, { label: t('sshAlias') },
                h('input', { style: S.input, value: form.alias, onChange: update('alias') })),
              h(Field, { label: t('sshHost'), hint: plan?.guest?.attempted === true && plan?.guest?.ok === true ? t('sshGuestFetched') : t('sshGuestHint') },
                h('input', { style: S.input, value: form.host, onChange: update('host') })),
              h(Field, { label: t('sshPort') },
                h('input', { style: S.input, value: form.port, inputMode: 'numeric', onChange: update('port') })),
              h(Field, { label: t('sshUsername') },
                h('input', { style: S.input, value: form.username, onChange: update('username') })),
              h(Field, { label: t('sshAuthType') },
                h('select', { style: S.input, value: form.authType, onChange: update('authType') },
                  h('option', { value: 'key' }, t('sshAuthKey')),
                  h('option', { value: 'password' }, t('sshAuthPassword')))),
              form.authType === 'key'
                ? h(Field, { label: t('sshKeyPath') },
                  h('input', { style: S.input, value: form.privateKeyPath, onChange: update('privateKeyPath') }))
                : h(Field, { label: t('sshAuthPassword') },
                  h('input', { style: S.input, type: 'password', disabled: busy, value: form.password, onChange: update('password') }))),
            form.authType === 'key'
              ? h('div', { style: S.fields },
                h(Field, { label: t('sshKeyPassphrase') },
                  h('input', { style: S.input, type: 'password', disabled: busy, value: form.passphrase, onChange: update('passphrase') })))
              : null,
            h('div', { style: S.fields },
              h(Field, { label: t('sshDescription') },
                h('input', { style: S.input, value: form.description, onChange: update('description') })),
              h(Field, { label: t('sshTags') },
                h('input', { style: S.input, value: form.tags, onChange: update('tags') }))),
            aliasTaken
              ? h('div', { style: S.row },
                h('span', { style: S.hint }, t('sshAliasTaken', { alias: form.alias })),
                h('button', {
                  style: S.miniButton,
                  onClick: () => setForm((current) => ({ ...current, alias: `${current.alias.trim()}-2` })),
                }, t('sshRename')))
              : null,
            h('div', { style: S.kv },
              h('span', { style: S.label }, t('sshCommandLabel')),
              h('span', { style: { ...S.metaPath, flex: '1 1 auto' }, title: commandText() }, commandText().length > 0 ? commandText() : '—')),
            h('div', { style: S.row },
              h('button', {
                'data-variant': 'primary',
                style: { ...S.button, ...S.primary },
                disabled: canImport !== true,
                title: plan?.importAllowed === false ? t('sshPermissionOff') : t('sshSave'),
                onClick: submit,
              }, busy ? t('sshSaving') : t('sshSave')),
              h('button', {
                style: S.button, disabled: busy || entry.state !== 'running',
                onClick: async () => {
                  setBusy(true)
                  setError('')
                  setDone('')
                  const result = await call('wait-ready', { id: entry.id, stage: 'port', port: Number(form.port) }, t)
                  setBusy(false)
                  if (!result.ok || !result.value.ok) {
                    setError(result.error ?? [result.value.reason, result.value.reached, readinessHint(result.value, t)].filter(Boolean).join(' · '))
                    return
                  }
                  setForm(current => ({ ...current, host: result.value.ip }))
                  setDone(t('readySsh') + ' · ' + result.value.ip + ':' + form.port)
                },
              }, t('waitSsh')),
              h('button', {
                style: S.button,
                disabled: commandText().length === 0,
                onClick: copyCommand,
              }, copied ? t('sshCopied') : t('sshCopy')),
              h('button', { style: S.button, disabled: busy, onClick: props.onClose }, t('cancel')))),
        done.length > 0 ? h('div', { style: S.okText }, done) : null,
        error.length > 0 ? h('div', { style: S.error }, error) : null)
    }

    function Trend({ value }) {
      const t = useT()
      if (!value.samples.length) return h('div', { style: S.hint }, t('noSamples'))
      return h('div', { style: S.fields }, ...['cpu', 'rss'].map(key => {
        const stats = value[key]
        if (!stats) return null
        const threshold = key === 'cpu' ? value.cpuAlert : value.rssAlert
        const scale = Math.max(stats.peak, threshold, 1)
        const fmt = n => key === 'cpu' ? n.toFixed(1) + '%' : formatBytes(n)
        const points = value.samples.map((row, i) =>
          (i * 298 / Math.max(1, value.samples.length - 1) + 1) + ',' + (76 - row[key] * 72 / scale))
        const y = 76 - threshold * 72 / scale
        return h('div', { key, style: S.card },
          h('strong', null, key.toUpperCase() + ' · ' + t('avgPeak') + ' ' + fmt(stats.average) + ' / ' + fmt(stats.peak)),
          h('svg', { viewBox: '0 0 300 80', style: { width: '100%' }, role: 'img', 'aria-label': key },
            h('line', { x1: 0, y1: y, x2: 300, y2: y, stroke: C.warn, strokeDasharray: '4 4' }),
            h('polyline', { fill: 'none', stroke: C.info, strokeWidth: 2, points: points.join(' ') }),
            h('circle', { cx: points.at(-1).split(',')[0], cy: points.at(-1).split(',')[1], r: 2, fill: C.info })),
          h('div', { style: S.hint }, formatClock(value.samples[0].at) + ' → ' + formatClock(value.samples.at(-1).at) + ' · ' + t('threshold') + ' ' + fmt(threshold)))
      }))
    }

    function readinessHint(value, t) {
      if (value.waitingFor === 'tools') return t('toolsDelayed')
      if (value.waitingFor === 'ip') return t('ipDelayed')
      if (value.waitingFor === 'port') return t('portDelayed')
      return ''
    }

    function ScheduleStatus({ kind, job, choose }) {
      const t = useT()
      const date = time => new Date(time).toLocaleString()
      const messages = {
        disabled: 'scheduleDisabled', paused: 'schedulePaused', readOnly: 'scheduleReadOnly',
        permission: 'schedulePermission', space: 'scheduleSpace', busy: 'scheduleBusy',
        offline: 'scheduleOffline', locked: 'scheduleLocked', target: 'scheduleTarget',
        verify: 'scheduleVerify', snapshot: 'scheduleSnapshot', backup: 'scheduleBackup',
        cleanup: 'schedulePrune', storage: 'scheduleStorage', timeout: 'scheduleTimeout',
        interrupted: 'scheduleInterrupted', ok: 'scheduleOk',
        'vmrun-missing': 'scheduleVmrun', 'vm-missing': 'scheduleTarget', 'vm-state': 'scheduleVmState',
        encrypted: 'scheduleEncrypted', 'bad-host-type': 'scheduleHostType', unsupported: 'scheduleUnsupported',
      }
      const explain = code => t(messages[code] ?? 'scheduleStorage')
      const line = (parts, warn) => h('div', { style: warn ? S.error : S.hint }, parts.filter(Boolean).join(' · '))
      const failure = (state, prefix) => state.lastFailureAt != null && line([
        prefix, t('scheduleFailed'), date(state.lastFailureAt), explain(state.lastFailureReason),
        state.consecutiveFailures > 0 && t('scheduleCount', { n: state.consecutiveFailures }),
      ], state.consecutiveFailures > 0)
      const edit = (action, label) => h('button', { type: 'button', style: S.miniButton, disabled: job.running,
        onClick: () => choose('manageSchedule', { scheduleKind: kind, scheduleAction: action,
          ...(action === 'save' ? { intervalMinutes: job.intervalMinutes, keep: job.keep, missedPolicy: job.missedPolicy } : {}) }) }, t(label))
      const cleanup = job.cleanup
      return h('div', null,
        h('strong', null, t(kind === 'backup' ? 'vmxBackup' : 'snapshots')),
        job.configured && line([t('schedulePolicy', { minutes: job.intervalMinutes, keep: job.keep ?? '∞' }),
          t(job.missedPolicy === 'skip' ? 'scheduleSkip' : 'scheduleOnce'), job.overridden && t('scheduleOverride')]),
        job.skipReason && line([explain(job.skipReason)], job.skipReason === 'storage'),
        job.running ? line([t('scheduleRunning')]) : job.nextRunAt != null && line([
          t(job.retryAt != null ? 'scheduleRetry' : 'scheduleNext'), date(job.nextRunAt),
          job.pending && job.retryAt == null && t('scheduleInterrupted'),
          job.nextRunAt <= Date.now() && t('scheduleDue')]),
        job.lastAttemptAt != null && line([t('scheduleAttempt'), date(job.lastAttemptAt)]),
        job.lastSuccessAt != null && line([t('scheduleLast'), date(job.lastSuccessAt)]),
        failure(job),
        job.lastMissedAt != null && line([t('scheduleMissed', { n: job.missedRuns }), date(job.lastMissedAt),
          job.lastSkippedAt === job.lastMissedAt && t('scheduleSkipped')]),
        cleanup?.pending && line([t('scheduleCleanup'), t('schedulePending'),
          cleanup.enabled && cleanup.retryAt != null && t('scheduleRetry') + ' ' + date(cleanup.retryAt)]),
        cleanup?.lastSuccessAt != null && line([t('scheduleCleanup'), t('scheduleLast'), date(cleanup.lastSuccessAt)]),
        cleanup && failure(cleanup, t('scheduleCleanup')),
        job.canManage && h('div', { style: S.row },
          job.canRun && edit('save', 'scheduleSave'),
          job.configured && !job.paused && edit('pause', 'schedulePause'),
          job.configured && job.canRun && job.paused && edit('resume', 'scheduleResume'),
          job.enabled && job.canRun && edit('run', 'scheduleRun'),
          job.configured && edit('remove', 'scheduleRemove'),
          job.overridden && job.canRun && edit('reset', 'scheduleReset')),
        job.attempts?.length > 0 && h('details', null, h('summary', null, t('scheduleDetail')),
          ...job.attempts.map((a, i) => h('div', { key: i, style: S.hint },
            [date(a.at), a.phase === 'cleanup' && t('scheduleCleanup'), explain(a.outcome)].filter(Boolean).join(' · ')))))
    }

    function OperationResult({ action, value, choose }) {
      const t = useT()
      const lines = (items, render) => h('div', { style: { ...S.card, maxHeight: 320, overflow: 'auto', overflowWrap: 'anywhere' } },
        items.length ? items.map((row, i) => h('div', { key: i, style: S.row }, render(row))) : t('noItems'))
      if (action === 'history') return h(Trend, { value })
      if (action === 'networkSettings') return h('div', { style: S.card },
        lines(Object.entries(value.settings), ([key, v]) => key + ' · ' + v),
        h('button', { type: 'button', style: S.button, onClick: () => choose('configureNetwork', value.settings) }, t('editNetwork')))
      if (value.adapters) return lines(value.adapters, row => h('div', { style: S.row },
        h('span', null, row.name, ' · ', row.adapterId, ' · ', String(row.enabled)),
        h('button', { type: 'button', style: S.miniButton, onClick: () => choose('setBridgeBinding', { adapterId: row.adapterId, enabled: !row.enabled }) }, t('toggleBridge'))))
      if (action === 'inspectBackups' || action === 'migrateBackups') return h('div', { style: S.card },
        lines(value.backups, row => [row.status, row.archive || row.file || row.source, row.missingDisks?.join(', '), row.error].filter(Boolean).join(' · ')),
        action === 'inspectBackups' && value.backups.some(row => row.status === 'missing-disks' || (row.invalidated && !row.archive)) &&
          h('button', { type: 'button', style: S.button, onClick: () => choose('migrateBackups') }, t('migrateHint')))
      if (value.schedules) return h('div', { style: S.card }, ...Object.entries(value.schedules).map(([kind, job]) =>
        h('div', { key: kind },
          h(ScheduleStatus, { kind, job, choose }),
          lines(job.items, item => h('div', { style: S.row },
            h('span', null, new Date(item.at).toLocaleString(), ' · ', item.id, item.invalidated && ' · ' + t('invalidated')),
            kind === 'backup' && h('button', { type: 'button', style: S.miniButton, onClick: () => choose('backup', { backupId: item.id }) }, t('previewBackup')))))))
      if (value.bindings) return lines(value.bindings, row => h('div', { style: S.row },
        h('span', null, row.mac + ' → ' + row.ip),
        h('button', { type: 'button', style: S.miniButton, onClick: () => choose('deleteDhcpBinding', { network: value.network, mac: row.mac }) }, t('remove'))))
      if (action === 'wait-ready') return h('div', { style: value.ok ? S.okText : S.error },
        [value.reason, value.reached + ' / ' + value.stage, value.readyVia, value.tools, value.ip, value.ipSource, value.port, value.elapsedMs + ' ms', readinessHint(value, t)].filter(Boolean).join(' · '))
      if (action === 'storage') return h('div', { style: S.card },
        h('div', { style: S.chips }, ...['totalBytes', 'diskBytes', 'snapshotBytes', 'freeBytes'].map(key =>
          h(Chip, { key, label: t(key), value: value[key] === 0 ? '0 B' : formatBytes(value[key]) }))),
        h('div', { style: S.hint }, t('sizeHint')),
        value.skipped || value.truncated ? h('span', { style: S.badgeBad }, t('partial')) : null,
        lines(value.disks, d => [d.file, formatBytes(d.bytes), d.capacityBytes && t('capacity') + ' ' + formatBytes(d.capacityBytes), d.parent && '← ' + d.parent].filter(Boolean).join(' · ')),
        value.snapshots.length ? lines(value.snapshots, s => s.name + ' · ' + s.disks.join(', ')) : null)
      if (value.events) return lines(value.events, e => [new Date(e.at).toLocaleString(), e.channel, e.action, e.vmx, e.result, e.elapsedMs + ' ms'].filter(Boolean).join(' · '))
      if (value.items) return lines(value.items, row => h('div', { style: S.row },
        h('span', null, row.name, ' · ', row.original || row.trashId, ' ', row.deletedAt),
        !row.invalid && h('button', { type: 'button', style: S.miniButton, onClick: () => choose('restore', { trashId: row.trashId }) }, t('recover'))))
      if (value.forwards) return lines(value.forwards, row => h('div', { style: S.row },
        h('span', null, row.raw), row.protocol && h('button', { type: 'button', style: S.miniButton, onClick: () => choose('deletePortForwarding', { protocol: row.protocol, hostPort: row.hostPort, network: value.network, natBackend: value.natBackend }) }, t('remove'))))
      if (action === 'backup') return value.available ? h('div', { style: S.card },
        h('span', { style: { overflowWrap: 'anywhere' } }, value.file + ' · ' + new Date(value.modified).toLocaleString()),
        lines(value.diff, row => row.key + ' · ' + (row.current ?? '—') + ' → ' + (row.backup ?? '—')),
        value.invalidated && h('div', { style: S.error }, t('invalidBackup')),
        value.missingDisks?.length > 0 && h('div', { style: S.error }, t('missingDisks'), ' · ', value.missingDisks.join(', ')),
        value.restorable !== false && !value.missingDisks?.length && h('button', { type: 'button', style: S.button, onClick: () => choose('restoreBackup', value.backupId ? { backupId: value.backupId } : {}) }, t('recover'))) : h('span', null, t('noItems'))
      if (action === 'deleteDisk' && value.deleted) return h('div', { style: { ...S.card, overflowWrap: 'anywhere' } },
        h('div', { style: S.okText }, t('remove'), ' ✓ ', value.file),
        value.backupStatus && h('div', { style: S.error }, t(value.backupStatus === 'invalidated' ? 'invalidBackup' : 'archiveFailed'), ' ', value.backupPath),
        value.recordCleanupFailed && h('div', { style: S.error }, t('recordCleanupFailed')))
      if (value.reason === 'not-sent') return h('div', { style: S.error }, t('networkNotSent'), ' ', value.network, ' · ', value.code)
      if (value.reason === 'unconfirmed') return h('div', { style: S.error }, t('uncertain'), ' ', value.vmx || value.file || value.network || value.adapterId, ' ', value.code, ' ', value.backupPath)
      return h('pre', { style: { margin: 0, color: value.ok === false ? C.bad : C.text, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 300, overflow: 'auto' } },
        value.output || value.value || JSON.stringify(value, null, 2))
    }

    function OperationPanel({ state, vm, load }) {
      const t = useT()
      const groups = vm ? ['overview', 'hardware', 'sharing', 'guest'] : ['host']
      const [group, setGroup] = useState(groups[0])
      const [key, setKey] = useState('')
      const [values, setValues] = useState({})
      const [result, setResult] = useState(null)
      const [busy, setBusy] = useState(false)
      const controller = useRef(null)
      useEffect(() => () => controller.current?.abort(), [])
      // 管理动作成功后视图切到 schedules；它展示的是当时的一次性响应。
      // 调度器在后台继续推进，因此与概览页保持一致，定期用 schedules 刷新结果。
      useEffect(() => {
        if (key !== 'schedules') return undefined
        const handle = new AbortController()
        let timer
        const refresh = async () => {
          const response = await call('schedules', vm ? { id: vm.id } : {}, t, handle.signal)
          if (handle.signal.aborted) return
          setResult(response)
          timer = window.setTimeout(refresh, 7000)
        }
        timer = window.setTimeout(refresh, 7000)
        return () => { handle.abort(); window.clearTimeout(timer) }
      }, [key, vm?.id, t])
      const actions = (state.actions ?? []).filter(a => a.group === group)
      const spec = actions.find(a => a.key === key) ?? actions[0]
      if (!spec) return null
      const choose = (next, fields = {}) => {
        setKey(next)
        setValues(fields)
        setResult(null)
      }
      const viaRest = values.natBackend === 'vmrest'
      const managing = spec.key === 'manageSchedule'
      const visibleInputs = managing ? spec.inputs.filter(field =>
        ['scheduleKind', 'scheduleAction'].includes(field.key) || (values.scheduleAction === 'save'
          && (field.key !== 'keep' || state.permissions.retention))) : spec.inputs
      const denied = viaRest && !state.permissions.networkAdmin ? 'networkAdmin'
        : managing && values.scheduleKind === 'snapshot' && !['pause', 'remove'].includes(values.scheduleAction)
          && !state.permissions.snapshot ? 'snapshot'
        : spec.scope && (!state.permissions[spec.scope] || vm?.readOnly) ? spec.scope : null
      const commands = viaRest ? [] : [spec.command]
      const stage = values.stage || 'ip'
      const staticReady = spec.key === 'wait-ready' && ['port', 'ip', 'guest'].includes(stage) && values.ipMode !== 'tools' && vm?.staticIp
      if (spec.key === 'wait-ready' && stage !== 'running' && !staticReady) {
        commands.push('checkToolsState')
        if (stage === 'ip' || stage === 'port') commands.push('getGuestIPAddress')
      }
      const missing = commands.find(c => c && (!state.vmrun.found || (state.vmrun.capabilitiesKnown && !state.vmrun.capabilities.includes(c))))
        || (['networkEditor', 'diskMaintenance'].includes(spec.key) && !state.platformTools.includes(spec.key) && spec.key)
        || (spec.key === 'createDisk' && !state.platformTools.includes('diskMaintenance') && 'vmware-vdiskmanager')
      const input = field => {
        const value = values[field.key] ?? field.default ?? ''
        const props = { value: String(value), disabled: busy, required: !field.optional, style: S.input,
          onChange: e => {
            if (spec.key === 'configureNetwork' && field.key === 'network') setValues({ network: e.target.value })
            else setValues({ ...values, [field.key]: e.target.value })
          } }
        const choices = field.type === 'boolean' ? ['true', 'false'] : field.enum
        if (managing && field.key === 'intervalMinutes') props.required = true
        const option = v => managing ? t(({ backup: 'vmxBackup', snapshot: 'snapshots',
          save: 'scheduleSave', pause: 'schedulePause', resume: 'scheduleResume', run: 'scheduleRun',
          remove: 'scheduleRemove', reset: 'scheduleReset', once: 'scheduleOnce', skip: 'scheduleSkip' })[v]) : v
        return h(Field, { key: field.key, label: field.label + (props.required ? ' *' : '') },
          choices ? h('select', props, h('option', { value: '' }, '—'), ...choices.map(v => h('option', { key: v, value: v }, option(v))))
            : field.multiline || field.type === 'array' ? h('textarea', { ...props, rows: 4, style: { ...S.input, height: 'auto' } })
              : h('input', { ...props, type: field.type === 'integer' ? 'number' : 'text', autoComplete: 'off' }))
      }
      const submit = async event => {
        event.preventDefault()
        if (busy || denied || missing) return
        const body = { id: vm?.id, confirm: spec.confirm }
        for (const field of visibleInputs) {
          const v = values[field.key] ?? field.default
          if (v === '' || v === undefined) continue
          body[field.key] = field.type === 'integer' ? Number(v) : field.type === 'boolean' ? String(v) === 'true'
            : field.type === 'array' ? v.split(/\r?\n/) : v
        }
        const details = managing ? [vm?.name, ...visibleInputs.filter(f => body[f.key] !== undefined).map(f => f.label + ' · ' + body[f.key]), t('scheduleHelp')]
          : spec.scope === 'networkConfig'
          ? spec.inputs.filter(f => body[f.key] !== undefined).map(f => f.label + ' · ' + body[f.key])
          : [vm?.name ?? body.network ?? body.trashId, body.hostPath ?? body.destination, body.networkType, body.mac, body.natBackend, body.protocol, body.guestIp, body.hostPort, body.guestPort, body.backupId, body.device, body.diskName, body.capacityGB && body.capacityGB + ' GB']
        if (spec.confirm && !window.confirm([spec.title, ...details, spec.key === 'deleteDisk' && t('diskDeleteRisk'), spec.key === 'migrateBackups' && t('migrateHint'), t('confirmAction')].filter(Boolean).join('\n'))) return
        const handle = new AbortController()
        controller.current = handle
        setBusy(true)
        setResult(null)
        const response = await call(spec.key, body, t, handle.signal)
        if (managing && response.ok && !handle.signal.aborted) choose('schedules')
        setResult(handle.signal.aborted ? { error: t('uncertain') } : response)
        setBusy(false)
        if (spec.confirm) await load({ refresh: true })
      }
      return h('form', { style: S.form, onSubmit: submit },
        groups.length > 1 && h('div', { style: S.row }, ...groups.map(g => h('button', {
          key: g, type: 'button', style: { ...S.button, ...(g === group ? S.primary : {}) }, disabled: busy,
          onClick: () => { setGroup(g); choose('') },
        }, t(g)))),
        h('select', { style: S.input, 'aria-label': t('advanced'), disabled: busy, value: spec.key, onChange: e => choose(e.target.value) },
          ...actions.map(a => h('option', { key: a.key, value: a.key }, a.title))),
        group === 'guest' && h('div', { style: S.hint }, t('guestRisk')),
        spec.key === 'diskMaintenance' && h('div', { style: S.error }, t('diskRisk')),
        spec.key === 'deleteDisk' && h('div', { style: S.error }, t('diskDeleteRisk')),
        spec.scope === 'network' && h('div', { style: S.error }, t('natWarning')),
        spec.scope === 'networkConfig' && spec.confirm && h('div', { style: S.error }, t('netConfigRisk')),
        (['network', 'networkAdmin', 'networkConfig'].includes(spec.scope) || spec.key === 'portforwards') && h('div', { style: S.hint }, t('ipv4Scope')),
        ['schedules', 'backup', 'restoreBackup', 'inspectBackups', 'migrateBackups'].includes(spec.key) && h('div', { style: S.hint }, t('backupScope')),
        (spec.key === 'schedules' || managing) && h('div', { style: S.hint }, t('scheduleScope')),
        managing && h('div', { style: S.hint }, t('scheduleHelp')),
        spec.key === 'migrateBackups' && h('div', { style: S.hint }, t('migrateHint')),
        staticReady && h('div', null, t('staticReady'), ' · ', staticReady),
        visibleInputs.length > 0 && h('div', { style: S.fields }, ...visibleInputs.map(input)),
        h('div', { style: S.row },
          h('button', { type: 'submit', style: { ...S.button, ...S.primary }, disabled: busy || !!denied || !!missing }, busy ? t('busy') : spec.title),
          busy && h('button', { type: 'button', style: S.button, onClick: () => controller.current.abort() }, t('cancel')),
          denied && h('span', { style: S.hint }, vm?.readOnly ? t('readonlyVm') : t('permDenied', { scope: denied })),
          missing && h('span', { style: S.badgeBad }, t('unavailable') + ' · ' + missing)),
        result && (result.ok ? h(OperationResult, { action: spec.key, value: result.value, choose })
          : h('div', { style: S.error }, result.error)))
    }

    function Fleet({ state, renderVm, load }) {
      const t = useT()
      const [filters, setFilters] = useState({ query: '', state: '', tag: '', os: '', order: '' })
      const [selected, setSelected] = useState([])
      const [busy, setBusy] = useState(false)
      const [report, setReport] = useState([])
      const update = key => e => setFilters({ ...filters, [key]: e.target.value })
      const visible = state.vms.filter(vm =>
        (!filters.state || filters.state === vm.state) && (!filters.os || vm.guestOS === filters.os)
        && (!filters.tag || vm.tags.includes(filters.tag))
        && [vm.name, vm.vmx, vm.notes, vm.guestOS, ...vm.tags].join(' ').toLowerCase().includes(filters.query.trim().toLowerCase()))
      const groupOf = vm => filters.order === 'byTag' ? vm.tags[0] || '—' : filters.order === 'byOs' ? vm.guestOS || '—' : ''
      if (filters.order) visible.sort((a, b) => groupOf(a).localeCompare(groupOf(b)) || a.name.localeCompare(b.name))
      const chosen = visible.filter(vm => selected.includes(vm.id) && !vm.readOnly && !vm.missing)
      const eligible = visible.filter(vm => !vm.readOnly && !vm.missing)
      const run = async action => {
        const snapshot = action === 'snapshotCreate'
        const name = snapshot ? window.prompt(t('snapshotName'))?.trim() : ''
        if (snapshot && !name) return
        if (!window.confirm([t(action), name, ...chosen.map(vm => vm.name + ' · ' + vm.vmx), t('confirmAction')].filter(Boolean).join('\n'))) return
        setBusy(true)
        setReport([])
        for (const vm of chosen) {
          const res = await call(snapshot ? action : 'power', snapshot ? { id: vm.id, name } : { id: vm.id, action, mode: 'soft' }, t)
          setReport(rows => [...rows, { vm, ok: res.ok && res.value?.ok !== false, text: res.error ?? res.value?.message }])
        }
        setSelected([])
        await load({ refresh: true })
        setBusy(false)
      }
      const menu = (key, label, values, name = v => v) => h('select', {
        value: filters[key], onChange: update(key), style: { ...S.input, flex: '1 1 125px', minWidth: 0 }, 'aria-label': label,
      }, h('option', { value: '' }, label), ...[...new Set(values.filter(Boolean))].map(v => h('option', { key: v, value: v }, name(v))))
      const cards = visible.flatMap((vm, i) => {
        const group = groupOf(vm)
        const toggle = h('input', {
          type: 'checkbox', checked: selected.includes(vm.id), disabled: busy || vm.readOnly || vm.missing,
          'aria-label': t('selectVm') + ' ' + vm.name,
          onChange: e => setSelected(e.target.checked ? [...selected, vm.id] : selected.filter(id => id !== vm.id)),
        })
        return [group && (!i || groupOf(visible[i - 1]) !== group) ? h('strong', { key: 'group-' + group }, group) : null, renderVm(vm, toggle)]
      })
      return h('div', { style: S.page },
        h('div', { style: S.card },
          h('input', { value: filters.query, style: S.input, type: 'search', placeholder: t('searchVm'), 'aria-label': t('searchVm'), onChange: update('query') }),
          h('div', { style: S.row },
            menu('state', t('allStates'), state.vms.map(v => v.state), v => stateLabel(v, t)),
            menu('tag', t('allTags'), state.vms.flatMap(v => v.tags)),
            menu('os', t('allSystems'), state.vms.map(v => v.guestOS)),
            menu('order', t('byState'), ['byName', 'byTag', 'byOs'], v => t(v))),
          h('div', { style: S.row },
            h('button', { style: S.button, disabled: busy || !eligible.length, onClick: () => setSelected(chosen.length === eligible.length ? [] : eligible.map(v => v.id)) }, t('selectVisible')),
            h('span', { style: S.hint }, t('batchCount', { count: chosen.length, total: visible.length })),
            ...['start', 'stop', 'snapshotCreate'].map(action => h('button', {
              key: action, style: S.button, disabled: busy || !chosen.length || !state.permissions[action === 'snapshotCreate' ? 'snapshot' : 'power'],
              onClick: () => run(action),
            }, t(action))), busy && h('span', null, t('busy'))),
          ...report.map(row => h('div', { key: row.vm.id, style: row.ok ? S.okText : S.error }, row.vm.name + ' · ' + row.text))),
        ...cards, !visible.length && h('div', { style: S.hint }, t('noItems')))
    }

    /** 设置页主体。 */
    function VmControlSettings() {
      const t = useT()
      const tRef = useRef(t)
      tRef.current = t
      const [state, setState] = useState({
        status: 'loading',
        vms: [],
        roots: [],
        notes: [],
        permissions: { power: true, snapshot: true, config: true, delete: false },
        vmrun: { found: false, path: '', version: '', hostType: '', capabilities: [], error: '' },
        version: '',
        dataDir: '',
        trashDir: '',
        error: '',
        at: 0,
      })
      const [panel, setPanel] = useState(null)
      const [busy, setBusy] = useState('')
      const [notice, setNotice] = useState(null)
      const [modes, setModes] = useState({})
      const [rootsOpen, setRootsOpen] = useState(false)
      const [rootsDraft, setRootsDraft] = useState('')
      const [addOpen, setAddOpen] = useState(false)
      const [addDraft, setAddDraft] = useState({ vmx: '', name: '' })
      const [guests, setGuests] = useState({})
      const [hostOpen, setHostOpen] = useState(false)

      const load = useCallback(async (options = {}) => {
        const result = await call('list', { refresh: options.refresh === true }, tRef.current)
        if (!result.ok) {
          setState((s) => ({ ...s, status: 'ready', error: result.error }))
          return
        }
        const value = result.value
        setState({
          status: 'ready',
          vms: value.vms ?? [],
          actions: value.actions ?? [],
          platformTools: value.platformTools ?? [],
          roots: value.roots ?? [],
          notes: value.notes ?? [],
          permissions: value.permissions ?? { power: true, snapshot: true, config: true, delete: false },
          vmrun: value.vmrun ?? { found: false },
          version: value.version ?? '',
          dataDir: value.dataDir ?? '',
          trashDir: value.trashDir ?? '',
          error: '',
          at: value.now ?? Date.now(),
        })
      }, [])

      useEffect(() => { load() }, [load])

      // 定时刷新：页面可见时才拉，隐藏时停——后台标签页没有理由每秒问 PowerShell。
      useEffect(() => {
        const timer = setInterval(() => {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          load()
        }, 7000)
        return () => clearInterval(timer)
      }, [load])

      const refresh = async () => {
        setBusy('refresh')
        await load({ refresh: true })
        setBusy('')
      }

      /**
       * 执行一次会改变状态的动作，并在成功后刷新列表。
       * @param key - 忙碌标识。
       * @param action - 路由名。
       * @param payload - 请求体。
       * @param id - 关联的虚拟机 id（用于就地提示）。
       * @param optimisticMessage - 成功后的提示。
       */
      const act = async (key, action, payload, id, optimisticMessage) => {
        setBusy(`${id ?? ''}:${key}`)
        setNotice(null)
        const result = await call(action, payload, tRef.current)
        setBusy('')
        if (!result.ok) {
          setNotice({ id, kind: 'error', text: result.error })
          return false
        }
        setNotice({ id, kind: result.value?.ok === false ? 'error' : 'ok', text: result.value?.message ?? optimisticMessage ?? '' })
        await load({ refresh: true })
        return true
      }

      const permissions = state.permissions
      const capabilities = state.vmrun.capabilities ?? []
      const canCapability = (command) => capabilities.length === 0 || capabilities.includes(command)

      /**
       * 向 VMware Tools 问一次客户机信息。
       *
       * 它是唯一「按需」的慢调用：每台运行中的虚拟机都要问一次 vmrun，Tools 没起来时会等
       * 到超时。所以不做自动轮询，只在用户点按钮时执行，结果留在这张卡片上。
       *
       * @param vm - 虚拟机条目。
       */
      const fetchGuest = async (vm) => {
        setBusy(`${vm.id}:guest`)
        setNotice(null)
        const result = await call('guest', { id: vm.id }, tRef.current)
        setBusy('')
        if (!result.ok) {
          setNotice({ id: vm.id, kind: 'error', text: result.error })
          return
        }
        setGuests((current) => ({ ...current, [vm.id]: result.value.guest }))
        if (result.value.guest.available !== true) {
          setNotice({ id: vm.id, kind: 'error', text: tRef.current('guestUnavailable') })
        }
      }

      const dotFor = (vm) => ({ ...S.dot, ...(STATE_DOT[vm.state] ?? STATE_DOT.unknown) })

      const header = h('div', { style: S.head },
        h('div', { style: { minWidth: 0 } },
          h('div', { style: S.titleRow },
            h('svg', {
              viewBox: '0 0 24 24', width: 18, height: 18, style: S.titleIcon, 'aria-hidden': true,
              fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
            },
            h('rect', { x: 2.5, y: 4, width: 19, height: 13, rx: 2.5 }),
            h('path', { d: 'M8 20.5h8M12 17v3.5' }),
            h('rect', { x: 5.5, y: 7, width: 6, height: 4, rx: 1 }),
            h('path', { d: 'M14.5 7.5h3.5M14.5 10h2.5M5.5 14h12' })),
            h('h3', { style: S.h }, t('heading'))),
          h('p', { style: S.intro }, t('intro')),
          state.status === 'ready' && state.error.length === 0
            ? h('div', { style: { display: 'flex', flexDirection: 'column', minWidth: 0 } },
              h('div', {
                style: S.meta,
                title: state.vmrun.path,
              }, [
                `dsh-vm-control v${state.version || '—'}`,
                state.vmrun.found
                  ? `${state.vmrun.hostType || '—'} · vmrun ${state.vmrun.version || '—'}`
                  : t('vmrunMissing'),
                `${t('lastUpdated')} ${state.at > 0 ? formatClock(state.at) : t('never')}`,
              ].join('　·　')))
            : null),
        h('div', { style: { ...S.row, flex: 'none' } },
          h('button', { style: S.button, disabled: busy === 'refresh', onClick: refresh },
            busy === 'refresh' ? t('refreshing') : t('refresh')),
          h('button', {
            'data-variant': 'primary',
            style: { ...S.button, ...S.primary }, disabled: !permissions.config,
            onClick: () => { setAddOpen(!addOpen); setPanel(null) },
          }, t('add'))))

      const rootsCard = h('div', { style: S.card },
        h('div', { style: S.cardHead },
          h('span', { style: S.name }, t('rootsTitle')),
          h('span', { style: S.hint }, `${state.roots.length}`),
          h('button', {
            style: S.miniButton,
            disabled: !permissions.config,
            onClick: () => setRootsOpen(!rootsOpen),
          }, rootsOpen ? t('cancel') : t('rootsAdd'))),
        h('div', { style: S.hint }, t('rootsHint')),
        rootsOpen
          ? h('div', null,
            h('div', { style: S.fields },
              ...state.roots.map((root) => h('div', { key: root.path, style: { ...S.row, justifyContent: 'space-between' } },
                h('span', { style: { ...S.metaPath, flex: '1 1 auto' }, title: root.path }, root.path),
                root.exists !== true ? h('span', { style: S.badgeBad }, t('rootsMissing')) : null,
                h('button', {
                  style: S.miniButton,
                  disabled: busy === 'roots',
                  onClick: async () => {
                    setBusy('roots')
                    const result = await call('setRoots', {
                      roots: state.roots.filter((item) => item.path !== root.path).map((item) => item.path),
                    }, tRef.current)
                    setBusy('')
                    if (result.ok) {
                      setNotice({ id: null, kind: 'ok', text: t('rootsSaved') })
                      await load({ refresh: true })
                    } else {
                      setNotice({ id: null, kind: 'error', text: result.error })
                    }
                  },
                }, t('rootsRemove'))))),
            h('div', { style: S.row },
              h('input', {
                style: { ...S.input, flex: '1 1 240px' },
                value: rootsDraft,
                placeholder: t('rootsPlaceholder'),
                onChange: (event) => setRootsDraft(event.target.value),
              }),
              h('button', {
                style: S.button,
                disabled: busy === 'roots' || rootsDraft.trim().length === 0,
                onClick: async () => {
                  const candidate = rootsDraft.trim()
                  if (!/^[A-Za-z]:[\\/]/.test(candidate) && !candidate.startsWith('/')) {
                    setNotice({ id: null, kind: 'error', text: t('rootsNeedAbsolute') })
                    return
                  }
                  setBusy('roots')
                  const result = await call('setRoots', {
                    roots: [...state.roots.map((item) => item.path), candidate],
                  }, tRef.current)
                  setBusy('')
                  if (result.ok) {
                    setRootsDraft('')
                    setNotice({ id: null, kind: 'ok', text: t('rootsSaved') })
                    await load({ refresh: true })
                  } else {
                    setNotice({ id: null, kind: 'error', text: result.error })
                  }
                },
              }, t('rootsAdd'))))
          : state.roots.length === 0
            ? h('div', { style: S.hint }, t('rootsEmpty'))
            : h('div', { style: S.kv },
              ...state.roots.flatMap((root) => [
                h('span', { key: `${root.path}-p`, style: S.metaPath, title: root.path }, root.path),
                h('span', { key: `${root.path}-s` }, root.exists === true ? '' : t('rootsMissing')),
              ])))

      const addCard = addOpen
        ? h('div', { style: S.form },
          h('div', { style: S.cardHead }, h('span', { style: S.name }, t('add'))),
          h('div', { style: S.fields },
            h(Field, { label: 'vmx', hint: t('addHint') },
              h('input', {
                style: S.input,
                value: addDraft.vmx,
                placeholder: t('vmxPlaceholder'),
                onChange: (event) => setAddDraft((current) => ({ ...current, vmx: event.target.value })),
              })),
            h(Field, { label: t('displayName') },
              h('input', {
                style: S.input,
                value: addDraft.name,
                onChange: (event) => setAddDraft((current) => ({ ...current, name: event.target.value })),
              }))),
          h('div', { style: S.row },
            h('button', {
              'data-variant': 'primary',
              style: { ...S.button, ...S.primary },
              disabled: busy === 'add' || addDraft.vmx.trim().length === 0,
              onClick: async () => {
                setBusy('add')
                const result = await call('register', {
                  vmx: addDraft.vmx.trim(),
                  name: addDraft.name.trim(),
                }, tRef.current)
                setBusy('')
                if (!result.ok) {
                  setNotice({ id: null, kind: 'error', text: result.error })
                  return
                }
                setAddDraft({ vmx: '', name: '' })
                setAddOpen(false)
                setNotice({ id: null, kind: 'ok', text: result.value?.message ?? '' })
                await load({ refresh: true })
              },
            }, busy === 'add' ? t('busy') : t('addSubmit')),
            h('button', { style: S.button, onClick: () => setAddOpen(false) }, t('cancel'))))
        : null

      const renderVm = (vm, toggle) => {
        const permissions = vm.readOnly ? {} : state.permissions
        const mode = modes[vm.id] ?? 'soft'
        const guest = guests[vm.id]
        const isPanel = panel !== null && panel.id === vm.id
        const vmBusy = busy.startsWith(`${vm.id}:`)
        const noticeHere = notice !== null && notice.id === vm.id ? notice : null
        const running = vm.state === 'running'
        const paused = vm.state === 'paused'
        const stopped = vm.state === 'stopped'
        const suspended = vm.state === 'suspended'

        return h('div', { key: vm.id, style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
          h('div', { style: S.card },
            h('div', { style: S.cardHead },
              toggle,
              vm.readOnly && h('span', { style: S.badge }, t('readonlyVm')),
              ...(vm.alerts ?? []).map(alert => h('span', { key: alert, style: S.badgeBad }, '⚠ ' + alert)),
              h('span', { style: dotFor(vm), title: stateLabel(vm.state, t) }),
              h('span', { style: S.name }, vm.name),
              h('span', { style: { ...S.badge, color: C.text } }, stateLabel(vm.state, t)),
              ...(vm.tags ?? []).map((tag, i) => h('span', { key: i, style: S.badge }, tag)),
              vm.guestOS ? h('span', { style: S.badge }, vm.guestOS) : null,
              vm.encrypted ? h('span', { style: S.badge }, t('encryptedBadge')) : null,
              vm.registered ? h('span', { style: S.badge }, t('registeredBadge')) : h('span', { style: S.badge }, t('externalBadge')),
              vm.missing ? h('span', { style: S.badgeBad }, t('missingBadge')) : null),
            h('div', { style: S.chips },
              h(Chip, { label: 'vCPU', value: vm.cpus > 0 ? String(vm.cpus) : '—' }),
              h(Chip, { label: t('memLabel'), value: vm.memoryMB > 0 ? `${vm.memoryMB} MB` : '—' }),
              vm.resources
                ? h(Chip, { label: t('cpuLabel'), value: `${Number(vm.resources.cpuPercent ?? 0).toFixed(1)}%` })
                : null,
              vm.resources
                ? h(Chip, { label: 'RSS', value: formatBytes(vm.resources.workingSetBytes) })
                : null,
              vm.resources && vm.resources.threads > 0
                ? h(Chip, { label: t('threadsLabel'), value: String(vm.resources.threads) })
                : null,
              vm.hwVersion ? h(Chip, { label: t('hwLabel'), value: vm.hwVersion }) : null),
            vm.metricsError && h('div', { style: S.hint }, vm.metricsError),
            (vm.nics ?? []).length > 0
              ? h('div', { style: S.kv },
                ...vm.nics.flatMap((nic) => [
                  h('span', { key: `${nic.index}-k`, style: S.label }, `${t('nicLabel')} ${nic.index}`),
                  h('span', { key: `${nic.index}-v`, style: { fontFamily: MONO, fontSize: '11.5px' } }, [
                    nic.connectionType,
                    nic.networkName,
                    nic.virtualDev,
                    nic.mac,
                    nic.startConnected ? '' : `(${t('nicLabel')} off)`,
                  ].filter((part) => typeof part === 'string' && part.length > 0).join(' · ')),
                ]))
              : h('div', { style: S.hint }, t('noNic')),
            guest !== undefined
              ? h('div', { style: S.kv },
                h('span', { style: S.label }, t('toolsState')),
                h('span', null, guest.tools || '—'),
                h('span', { style: S.label }, t('guestIp')),
                h('span', { style: { fontFamily: MONO } }, guest.ip || '—'))
              : null,
            h('div', { style: { ...S.metaRow } },
              h('span', { style: S.label }, t('pathLabel')),
              h('span', { style: { ...S.metaPath, flex: '1 1 auto' }, title: vm.vmx }, vm.vmx)),
            h('div', { style: S.divider }),
            h('div', { style: S.row },
              h('button', {
                style: S.button,
                disabled: vmBusy || !(stopped || suspended) || permissions.power !== true,
                onClick: () => act('start', 'power', { id: vm.id, action: 'start' }, vm.id),
              }, t('start')),
              h('button', {
                style: S.button,
                disabled: vmBusy || !(stopped || suspended) || permissions.power !== true,
                onClick: () => act('startGui', 'power', { id: vm.id, action: 'start', gui: true }, vm.id),
              }, t('startGui')),
              h('button', {
                style: S.button,
                disabled: vmBusy || !(stopped || suspended) || !permissions.power || !['start','list','checkToolsState','getGuestIPAddress'].every(canCapability),
                onClick: () => act('waitStart', 'power', { id: vm.id, action: 'start', stage: 'ip' }, vm.id),
              }, t('waitStart')),
              h(ModeSwitch, { value: mode, onChange: (next) => setModes((current) => ({ ...current, [vm.id]: next })) }),
              h('button', {
                style: S.button,
                disabled: vmBusy || !(running || paused) || permissions.power !== true,
                onClick: () => act('stop', 'power', { id: vm.id, action: 'stop', mode }, vm.id),
              }, t('stop')),
              h('button', {
                style: S.button,
                disabled: vmBusy || !running || permissions.power !== true,
                onClick: () => act('suspend', 'power', { id: vm.id, action: 'suspend', mode }, vm.id),
              }, t('suspend')),
              h('button', {
                style: S.button,
                disabled: vmBusy || !running || permissions.power !== true || !canCapability('pause'),
                onClick: () => act('pause', 'power', { id: vm.id, action: 'pause' }, vm.id),
              }, t('pause')),
              h('button', {
                style: S.button,
                disabled: vmBusy || !(paused || running) || permissions.power !== true || !canCapability('unpause'),
                onClick: () => act('resume', 'power', { id: vm.id, action: 'unpause' }, vm.id),
              }, t('resume')),
              h('button', {
                style: S.button,
                disabled: vmBusy || !(running || paused) || permissions.power !== true,
                onClick: () => act('reset', 'power', { id: vm.id, action: 'reset', mode }, vm.id),
              }, t('reset'))),
            h('div', { style: S.row },
              h('button', {
                style: S.button,
                disabled: vm.missing,
                onClick: () => setPanel(isPanel && panel.kind === 'snapshots' ? null : { id: vm.id, kind: 'snapshots' }),
              }, t('snapshots')),
              h('button', {
                style: S.button,
                disabled: vm.missing || permissions.config !== true,
                title: permissions.config === true ? t('configHint') : t('permDenied', { scope: 'config' }),
                onClick: () => setPanel(isPanel && panel.kind === 'config' ? null : { id: vm.id, kind: 'config' }),
              }, t('config')),
              h('button', {
                style: S.button,
                disabled: vm.missing || !(running || paused),
                title: t('guestInfo'),
                onClick: () => fetchGuest(vm),
              }, vmBusy && busy.endsWith(':guest') ? t('guestFetching') : t('guestInfo')),
              h('button', {
                style: S.button,
                disabled: vm.missing,
                title: permissions.config === true ? t('sshPanelIntro') : t('sshPermissionOff'),
                onClick: () => setPanel(isPanel && panel.kind === 'ssh' ? null : { id: vm.id, kind: 'ssh' }),
              }, t('sshImport')),
              h('button', {
                style: S.button,
                disabled: vm.missing,
                onClick: () => act('open', 'openFolder', { id: vm.id }, vm.id, t('opened')),
              }, t('openFolder')),
              h('button', {
                style: { ...S.button, ...S.danger }, disabled: !permissions.delete,
                onClick: () => setPanel(isPanel && panel.kind === 'remove' ? null : { id: vm.id, kind: 'remove' }),
              }, t('remove')),
              h('button', { style: S.button, disabled: vm.missing,
                onClick: () => setPanel(isPanel && panel.kind === 'advanced' ? null : { id: vm.id, kind: 'advanced' }),
              }, t('advanced')),
              vmBusy ? h('span', { style: S.hint }, t('busy')) : null),
            noticeHere !== null
              ? h('div', { style: noticeHere.kind === 'error' ? S.error : S.okText }, noticeHere.text)
              : null),
          isPanel && panel.kind === 'advanced' && h(OperationPanel, { state, vm, load }),
          isPanel && panel.kind === 'snapshots'
            ? h(SnapshotPanel, {
              entry: vm, readOnly: !permissions.snapshot,
              onClose: () => setPanel(null),
              onChanged: (message) => {
                setNotice({ id: vm.id, kind: 'ok', text: message })
                load({ refresh: true })
              },
            })
            : null,
          isPanel && panel.kind === 'config'
            ? h(ConfigPanel, {
              entry: vm,
              readOnly: permissions.config !== true,
              onClose: () => setPanel(null),
              onChanged: (message) => {
                setPanel(null)
                setNotice({ id: vm.id, kind: 'ok', text: message })
                load({ refresh: true })
              },
            })
            : null,
          isPanel && panel.kind === 'ssh'
            ? h(SshImportPanel, {
              entry: vm,
              knownHost: guests[vm.id]?.ip ?? '',
              onClose: () => setPanel(null),
            })
            : null,
          isPanel && panel.kind === 'remove'
            ? h(RemovePanel, {
              entry: vm,
              canDelete: permissions.delete === true, canPurge: canCapability('deleteVM'),
              onClose: () => setPanel(null),
              onChanged: (message) => {
                setPanel(null)
                setNotice(null)
                load({ refresh: true })
                if (typeof message === 'string' && message.length > 0) setNotice({ id: null, kind: 'ok', text: message })
              },
            })
            : null)
      }

      const permBadges = h('div', { style: { ...S.row, marginTop: '4px' } },
        h('span', { style: S.hint }, `${t('permsTitle')}:`),
        ...['power', 'snapshot', 'config', 'delete'].map((scope) => h('span', {
          key: scope,
          style: permissions[scope] === true ? S.badge : S.badgeBad,
          title: t('permHint'),
        }, `${t(`perm${scope.replace(/^./, (c) => c.toUpperCase())}`)} ${permissions[scope] === true ? t('permOn') : t('permOff')}`)))

      return h('div', { className: SCOPE, style: S.page },
        h('style', { key: 'scope-style' }, CSS),
        header,
        permBadges,
        state.error.length > 0 ? h('div', { style: S.error }, state.error) : null,
        state.notes.length > 0
          ? h('div', { style: S.hint }, state.notes.map((note) => (note.kind === 'root-missing' ? `${t('rootsMissing')}: ${note.path}` : `${note.path} (${note.depth})`)).join('　·　'))
          : null,
        rootsCard,
        addCard,
        h('div', { style: S.row }, h('button', { style: S.button, 'aria-expanded': hostOpen, onClick: () => setHostOpen(!hostOpen) }, t('hostActions'))),
        hostOpen && h(OperationPanel, { state, load }),
        notice !== null && notice.id === null
          ? h('div', { style: notice.kind === 'error' ? S.error : S.okText }, notice.text)
          : null,
        state.status === 'loading'
          ? h('div', { style: { color: C.textDim } }, t('loading'))
          : state.vms.length === 0
            ? h('div', { style: { color: C.textDim } }, t('empty'))
            : h(Fleet, { state, renderVm, load }),
        h(DiagnosticsCard, { key: 'diagnostics-card' }))
    }

    // —— 对话内卡片：按工具名分发，只影响本插件自己的四个工具 ——

    /**
     * 从工具节点里取出这次调用的形状。
     * @param block - 工具节点。
     * @returns 归一化视图，或 null。
     */
    function callOf(block) {
      if (block === null || typeof block !== 'object') return null
      const settled = Object.prototype.hasOwnProperty.call(block, 'kind')
      const call = settled ? block.call : block
      if (call === null || typeof call !== 'object') return null
      let args = {}
      try {
        const parsed = JSON.parse(call.argsRaw)
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed
      } catch {
        args = {}
      }
      return {
        settled,
        name: typeof call.name === 'string' ? call.name : '',
        args,
        text: settled ? resultTextOf(block) : '',
        isError: block.isError === true,
      }
    }

    /**
     * 取结果里的唯一文本块。
     * @param block - 已结算的工具节点。
     * @returns 输出文本。
     */
    function resultTextOf(block) {
      const content = block.content
      if (!Array.isArray(content) || content.length !== 1) return ''
      const only = content[0]
      if (only === null || typeof only !== 'object' || only.type !== 'text' || typeof only.text !== 'string') return ''
      const fenced = /^```[a-z]*\n([\s\S]*?)\n```$/.exec(only.text)
      return fenced === null ? only.text : fenced[1]
    }

    /**
     * 卡片标题：尽量复述这次调用做了什么。
     * @param call - 调用视图。
     * @param t - 取词函数。
     * @returns 标题文本。
     */
    function headlineOf(call, t) {
      const vm = typeof call.args.vm === 'string' ? call.args.vm : ''
      if (call.name === 'vm_power') return `${vm} ${call.args.action ?? ''}`.trim()
      if (call.name === 'vm_snapshot') return `${vm} ${call.args.action ?? 'list'}${call.args.name ? ` ${call.args.name}` : ''}`.trim()
      if (call.name === 'vm_config') return `${call.args.action ?? 'list'}${vm ? ` ${vm}` : ''}`.trim()
      if (call.name === 'vm_list') return vm.length > 0 ? vm : t('toolList')
      return call.name
    }

    const T = {
      card: {
        border: `0.5px solid ${C.border}`, borderRadius: C.radiusMd, overflow: 'hidden',
        background: 'rgba(0,0,0,0.14)',
      },
      head: {
        display: 'flex', alignItems: 'center', gap: '8px', padding: '5px 10px',
        borderBottom: `0.5px solid ${C.borderSubtle}`, color: C.textDim,
        fontFamily: MONO, fontSize: '11.5px', lineHeight: 1.5,
      },
      headText: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: C.text },
      pre: {
        margin: 0, padding: '8px 10px', maxHeight: '320px', overflow: 'auto',
        fontFamily: MONO, fontSize: '12px', lineHeight: 1.55,
        color: C.text, whiteSpace: 'pre-wrap', wordBreak: 'break-word',
      },
      empty: { padding: '8px 10px', color: C.textDim, fontSize: '11.5px', fontFamily: MONO },
      badge: {
        marginLeft: 'auto', flex: 'none', padding: '0 6px', borderRadius: '999px',
        border: `0.5px solid ${C.border}`, fontSize: '10.5px', color: C.textDim,
      },
      dot: { width: '7px', height: '7px', borderRadius: '50%', flex: 'none', background: C.textDim },
      dotOk: { width: '7px', height: '7px', borderRadius: '50%', flex: 'none', background: C.ok },
      dotRunning: { width: '7px', height: '7px', borderRadius: '50%', flex: 'none', background: C.info },
      dotError: { width: '7px', height: '7px', borderRadius: '50%', flex: 'none', background: C.bad },
    }

    /**
     * 对话里的虚拟机操作卡片：标题是动作，下面是一个可滚动的文本区。
     * @param props - toolview 运行时注入的阶段数据。
     * @returns 卡片视图。
     */
    function VmToolRow(props) {
      const t = useT()
      const call = callOf(props?.block)
      if (call === null) return null
      const running = !call.settled
      const failed = call.isError
      const headline = headlineOf(call, t)
      return h('div', { style: T.card },
        h('div', { style: T.head },
          h('span', { style: failed ? T.dotError : running ? T.dotRunning : T.dot, 'aria-hidden': true }),
          h('span', { style: T.headText, title: headline }, headline),
          failed ? h('span', { style: T.badge }, t('failed')) : null),
        call.text.length > 0
          ? h('pre', { style: T.pre }, call.text)
          : h('div', { style: T.empty }, running ? t('running') : t('noOutput')))
    }

    /**
     * `/vm` 命令自己的行：让它的输出也呈终端样式，而不是通用的折叠 <pre>。
     * @param props - 命令行注入的节点。
     * @returns 卡片视图。
     */
    function VmCommandRow(props) {
      const t = useT()
      const node = props?.node
      const outcome = node?.outcome
      const running = outcome === null || outcome === undefined
      const text = typeof outcome?.text === 'string' ? outcome.text : ''
      const failed = outcome?.kind === 'error'
      const name = typeof node?.name === 'string' && node.name.length > 0 ? node.name : 'vm'
      return h('div', { style: T.card },
        h('div', { style: T.head },
          h('span', { style: failed ? T.dotError : running ? T.dotRunning : T.dotOk, 'aria-hidden': true }),
          h('span', { style: T.headText }, `/${name}`),
          failed ? h('span', { style: T.badge }, t('failed')) : null),
        text.length > 0
          ? h('pre', { style: T.pre }, text)
          : h('div', { style: T.empty }, running ? t('running') : t('noOutput')))
    }

    /**
     * 从 Chat 目标快照里取出 `/vm` 的命令节点。
     *
     * DSH 的 Chat 视图只在「至少有一个非命令节点」时才被当作活跃视图，所以新会话里单独跑
     * `/vm` 的结果默认不可见。下面把这些节点找出来，交给 dock 在首条消息之前代为显示。
     *
     * @param snapshot - Chat 目标快照。
     * @returns 命令数据数组；快照不可读时为 null。
     */
    function vmCommandNodesOf(snapshot) {
      if (snapshot === undefined || snapshot === null || !Array.isArray(snapshot.order)) return null
      const nodes = snapshot.nodes
      if (nodes === undefined || typeof nodes.get !== 'function') return null
      const commands = []
      for (const key of snapshot.order) {
        const node = nodes.get(key)
        if (node?.kind === 'command' && node.data?.name === 'vm') commands.push(node.data)
      }
      return commands
    }

    /**
     * Chat 视图是否已经有非命令内容。
     * @param snapshot - Chat 目标快照。
     * @returns 有普通消息时为 true。
     */
    function chatHasTranscript(snapshot) {
      if (snapshot === undefined || snapshot === null || !Array.isArray(snapshot.order)) return false
      const nodes = snapshot.nodes
      if (nodes === undefined || typeof nodes.get !== 'function') return false
      return snapshot.order.some((key) => nodes.get(key)?.kind !== 'command')
    }

    /**
     * 首条消息之前的 `/vm` 结果面板。
     * @param props - 注入的两个 hook 与 locale 的 t。
     * @returns dock 卡片，或 null。
     */
    function VmResultDock(props) {
      const t = useT()
      const session = props.useVmSession((snapshot) => snapshot)
      const chat = props.useVmChat((snapshot) => snapshot)
      const commands = vmCommandNodesOf(chat)
      if (session?.blank !== true || chatHasTranscript(chat) || commands === null || commands.length === 0) return null
      return h('div', {
        style: { display: 'flex', flexDirection: 'column', gap: '8px', maxHeight: '38vh', overflowY: 'auto' },
        'data-vm-control-dock': '',
      },
      h('div', { style: { color: C.textDim, fontSize: '11px' } }, t('dockHint')),
      ...commands.map((command, index) => h(VmCommandRow, {
        key: `vm-${command.commandId ?? command.seq ?? index}`,
        node: command,
      })))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const locale = ctx.get('locale')
        if (locale !== undefined) {
          ctx.effect(() => locale.register(NS, { zh: DICT.zh, en: DICT.en }), 'vm-control: dictionaries')
        }
        const loc = locale === undefined ? {} : { locale: NS }
        const label = () => (locale === undefined ? fallbackT('sectionTitle') : locale.bind(NS)('sectionTitle'))
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'vm-control',
          order: 30,
          label,
          ...loc,
        }, withLocale(VmControlSettings)))

        // 四个工具的对话内卡片：只占我们自己的名字，不覆盖任何内置 UI。
        ctx.slots.inject('tool.call.toolview', function* () {
          for (const key of ['vm_list', 'vm_power', 'vm_snapshot', 'vm_config']) {
            yield ctx.slots.register({ name: 'tool.call.toolview', key, ...loc }, withLocale(VmToolRow))
          }
        })

        ctx.slots.inject('conversation.chat.commandview', () => ctx.slots.register({
          name: 'conversation.chat.commandview',
          key: 'vm',
          ...loc,
        }, withLocale(VmCommandRow)))

        // 新会话里「只有命令、还没有任何消息」时宿主不把 Chat 视图当活跃视图，
        // `/vm` 结果因此不可见；把它渲染到输入框上方的 dock 里补上这个空档。
        const EMPTY_SOURCE = { getSnapshot: () => undefined, subscribe: () => () => {} }
        ctx.inject(['sessions', 'uiConversation'], (dockCtx) => {
          const sessions = dockCtx.sessions
          const uiConversation = dockCtx.uiConversation
          dockCtx.slots.inject('conversation.input.dock', () => dockCtx.slots.register({
            name: 'conversation.input.dock',
            id: 'vm-control-result',
            order: 6,
            ...loc,
            inject: (sessionId) => {
              let sessionSource = EMPTY_SOURCE
              let chatSource = EMPTY_SOURCE
              try {
                const binding = sessions.binding(sessionId)
                if (binding !== undefined) {
                  sessionSource = binding.session
                  chatSource = uiConversation.binding(binding).target('chat') ?? EMPTY_SOURCE
                }
              } catch {
                // 会话正在销毁等边界情况：让面板安静地不显示。
              }
              return {
                hooks: {
                  vmSession: sessionSource,
                  vmChat: chatSource,
                },
              }
            },
          }, withLocale(VmResultDock)))
        })
      },
    }
  },
})
