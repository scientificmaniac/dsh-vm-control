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
 * - **危险动作分三级**：「只移除记录」「移到回收站」「彻底删除」各自独立，
 *   都受 permissions.delete 限制，彻底删除还需确认。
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
        taskPending: '待执行',
        taskSkipped: '未执行',
        taskPhaseMembers: '按顺序处理成员',
        taskMemberResults: '成员执行情况',
        envBatchHint: '仅在后台处理下列成员。失败或结果未知时停止，剩余成员不自动执行。',
        envEligible: '启动只选已关机或挂起的成员，软关机只选运行或暂停的成员。',
        environments: '环境分组',
        envShort: '环境',
        envNew: '新建环境',
        envFromSelection: '保存为环境',
        envRename: '编辑环境',
        envSave: '保存环境',
        envName: '环境名称',
        envHint: '把经常一起使用的虚拟机放进同一个环境。一台虚拟机可以加入多个环境。',
        envOrder: '批量启动按成员顺序执行，软关机按相反顺序执行。',
        envDelete: '解散环境',
        envConfirm: '解散“{name}”？所有虚拟机、标签和登记信息都会保留。',
        envMembers: '已选成员 · {count}',
        envAvailable: '可添加的虚拟机',
        envAdd: '添加 {name}',
        envRemove: '移出 {name}',
        envUp: '上移 {name}',
        envDown: '下移 {name}',
        envView: '查看成员',
        envCount: '{count} 台虚拟机',
        envFilter: '切换环境',
        envAll: '全部虚拟机',
        envNone: '未分组',
        envMissing: '有 {count} 台成员当前不在列表中。',
        envUnavailable: '当前环境已更改或不可用，请重新选择。',
        envNoMember: '请从下方选择虚拟机，可调整成员顺序。',
        envLost: '未确认保存结果，请刷新并核对环境列表。',
        taskCenter: '任务中心',
        taskAll: '全部',
        taskRunning: '运行中',
        taskCancel: '请求取消',
        taskCancelPrompt: '停止等待并尝试中断此任务？已执行的步骤不会回滚。请核对 VMware 和目标文件。',
        taskCancelling: '正在取消，等待任务结束',
        taskUnavailableNow: '暂时无法核实任务结果，请在任务中心核对。不要重复提交。',
        callDenied: '审查未通过，未执行',
        callCancelled: '调用已取消',
        taskFailed: '失败',
        taskUnknown: '结果未知',
        taskSucceeded: '已完成',
        taskActive: '{count} 项运行中',
        taskNeedsReview: '{count} 项结果未知',
        taskSearch: '搜索虚拟机、操作、路径或编号',
        taskEmpty: '还没有任务',
        taskHelp: '创建、克隆、导入导出以及磁盘和文件传输等操作会显示在这里。',
        taskSubmit: '后台执行',
        taskBackground: '提交后可离开设置页。在任务中心查看进度和结果。',
        taskReview: '请先核对 VMware 状态和目标文件。插件不会自动重试。',
        taskReceiptLost: '未收到提交回执，请先到任务中心核对，避免重复操作。',
        taskWarning: '部分记录无法读取或保存。请检查插件数据目录和可用空间。',
        taskNotSaved: '结果未保存到磁盘',
        taskPersistFailed: '任务已结束，但结果未能写入磁盘；操作不会重新执行。',
        taskRetrySave: '重试保存',
        taskRetrying: '正在重试保存…',
        taskRetryOk: '任务记录已保存到磁盘。',
        taskRetryFail: '仍未能保存任务记录，请检查插件数据目录和可用空间。',
        taskStale: '刷新失败，当前显示的是上次读取的状态。',
        taskMore: '显示更多任务',
        taskId: '任务编号',
        taskStarted: '开始时间',
        taskFinished: '结束时间',
        taskObserved: '最后记录',
        taskStage: '最后阶段',
        taskVm: '虚拟机',
        taskTarget: '目标虚拟机',
        taskFile: '输出文件',
        taskBackup: '配置备份',
        taskFolder: '目标目录',
        taskSource: '来源',
        taskUi: '设置页',
        taskTool: '智能体工具',
        taskCommand: '/vm 命令',
        taskApi: '插件接口',
        taskNoRegister: '未自动登记',
        taskInstallRequired: '空白磁盘已创建，操作系统待安装。',
        taskInstaller: '已请求启动安装程序，请在客户机中确认安装结果。',
        taskPhaseCheck: '正在检查参数和虚拟机状态',
        taskPhaseDisk: '创建虚拟磁盘',
        taskPhaseClone: '克隆虚拟机',
        taskPhaseImport: '导入虚拟机包',
        taskPhaseExport: '导出虚拟机包',
        taskPhaseVerify: '校验输出',
        taskPhaseRegister: '登记虚拟机',
        taskPhaseAttach: '挂载磁盘',
        taskPhaseMaintain: '维护虚拟磁盘',
        taskPhaseUpgrade: '升级虚拟硬件',
        taskPhaseInstall: '请求安装 VMware Tools',
        taskPhaseDownload: '下载虚拟机',
        taskPhaseTransfer: '传输文件',
        taskPhaseCleanup: '清理临时文件',
        taskInterrupted: '插件停止时没有收到最终结果。',
        taskAborted: '等待已中止，操作可能已经生效。',
        taskTimeout: '操作超时，未能确认最终结果。',
        taskUnconfirmed: '无法确认操作是否完成。',
        taskBusy: '虚拟机正在使用或仍有锁文件。',
        taskState: '请核对虚拟机电源状态及 vmrun 连接。',
        taskDestination: '请检查目标目录、文件或磁盘槽位是否可用。',
        taskName: '已有同名虚拟机，请换一个名称。',
        taskInvalid: '参数或源文件无效，请检查操作配置。',
        taskPermission: '请检查宿主文件和 VMware 操作权限。',
        taskSpace: '宿主磁盘剩余空间不足。',
        taskUnavailable: '请检查 VMware 工具路径和插件配置。',
        taskCredentials: '请检查客户机凭据绑定。',
        taskTools: '请检查 VMware Tools 是否在运行。',
        taskSnapshots: '请核对快照树和磁盘引用。',
        taskProtected: '此操作不支持加密或带 TPM 的虚拟机。',
        taskVerify: '输出校验未通过，请检查保留的文件。',
        taskToolFailed: 'VMware 工具执行失败，请检查目标文件和 VMware 日志。',
        taskError: '操作未完成，请检查配置和目标文件。',
        sliderFor: '{label}滑块',
        setResource: '设置{label}为 {value}',
        backList: '返回虚拟机列表',
        backActions: '返回操作列表',
        general: '常规',
        hostTools: '宿主工具',
        hostNetwork: '虚拟网络',
        hostRecords: '回收站与审计',
        hostProvision: '新建与迁移',
        createVm: '从零创建',
        importOvf: '导入 OVF / OVA',
        registerVm: '登记已有 VMX',
        newVmHint: '创建 x64 虚拟机（硬件版本 20）和按需增长的 SATA 磁盘，自动登记。安装系统需另行启动安装程序。',
        windows11Check: '请在 VMware 核实 EFI、安全启动、加密和 TPM 2.0，并检查处理器兼容性。无法读取的项目需手动确认。',
        windows11Hint: 'Windows 11 至少需要 2 个 vCPU、4096 MB 内存和 64 GB 磁盘。模板启用 EFI 和安全启动，安装前仍须在 VMware 中启用加密、添加 TPM 2.0 并核对处理器。',
        importHint: '仅导入可信的本地单机包。OVF 的配套文件请放在同一目录，转换后自动登记。',
        exportHint: '导出当前关机状态，排除安装镜像。OVF 的配套文件须一起迁移。包内磁盘可能包含个人数据。',
        createdVm: '已登记虚拟机',
        exportedVm: '已导出虚拟机包',
        topology: 'CPU 拓扑',
        cpuSockets: 'CPU 插槽',
        socketCores: '每插槽核心数',
        topologyHint: '插槽数 × 每插槽核心数须等于 vCPU 总数',
        bootSecurity: '固件与安全',
        unknownState: '未知',
        vmSecurityHint: '显示 VMX 配置值。vTPM 和加密由 VMware 管理，变更固件前请备好恢复密钥。',
        hostCheck: '宿主资源预检',
        checkLow: '⚠ 可用资源低于估算需求',
        checkEnough: '当前可用量覆盖估算需求',
        checkUnknown: '⚠ 无法完整估算，请手动核实',
        checkSpace: '可用 {free}  ·  预计需要 {need}',
        hostRam: '宿主内存',
        checkHint: '按配置内存和磁盘逻辑容量估算，扩容按新增容量，稀疏盘和链接克隆实际占用可能更小。',
        startCheckHint: '按待启动虚拟机的配置内存估算，同时预留等量磁盘空间用于内存文件。',
        skippedCheck: '未计入 {count} 台已开机或暂停的虚拟机。',
        checkFail: '预检未完成',
        snapshotProtect: '回滚前创建并验证保护快照（推荐）',
        snapshotWarning: '将恢复所选快照的状态。未保护的后续改动会丢失。',
        snapshotBranch: '同时删除所有子快照',
        snapshotRetain: '保留 {count} 个子快照，VMware 可能需要合并磁盘。',
        snapshotImpact: '将删除 {count} 个快照',
        snapshotAmbiguous: '快照重名，无法安全定位。请先在 VMware 中改名。',
        snapshotExpand: '展开子快照',
        snapshotCollapse: '收起子快照',
        guestAccess: '客户机登录（VMware Tools）',
        guestAccount: '客户机用户名',
        guestRef: '客户机密码的 DSH 凭据名',
        guestMode: '登录凭据来源',
        guestBound: '为此虚拟机指定凭据',
        guestInherit: '沿用 guestCredentials 配置',
        guestOff: '停用客户机凭据',
        guestProfileHint: '仅填写 DSH 凭据名称。请勿填写密码。虚拟机加密口令和 SSH 凭据单独管理。',
        guestInvalid: '请填写客户机用户名和 DSH 凭据名。',
        healthOffline: '请先启动或恢复虚拟机。',
        healthUnknown: '无法确认 Tools 状态，请检查 vmrun 和虚拟机状态。',
        healthNotInstalled: '未检测到 Tools。请安装 VMware Tools 或 open-vm-tools。',
        healthStopped: 'Tools 没有运行，请检查客户机内的 Tools 服务。',
        healthNoIp: 'Tools 正在运行，尚未取得 IP。请检查网卡和客户机网络。',
        healthUnverified: 'Tools 已安装，运行状态尚未确认。请检查服务和 IP。',
        healthOk: 'Tools 正常响应，已取得客户机 IP。',
        guestNoRef: '尚未绑定。请在虚拟机配置中指定凭据引用。',
        healthNoLogin: '诊断未尝试登录客户机。SSH 登录不改变插件权限。',
        healthOutdated: 'vmrun 报告 VMware Tools 版本过旧。',
        healthPermissions: '当前虚拟机的有效插件权限',
        applySnapshot: '确认执行',
        dirHelp: '需要 transfer、guestExec 和 exchangeRoot。使用固定脚本处理目录清单，支持 Linux 和 Windows，目标目录须不存在。最多 2048 项、4 GiB，不复制链接。',
        dirDone: '传输完成',
        dirPartial: '传输中断，请检查并保留或清理已复制的内容。',
        dirCount: '已复制 {files} 个文件、{dirs} 个子目录',
        dirCleanup: '未确认客户机临时目录已清理',
        logHelp: '仅显示脱敏后的最新 512 KiB，最多 1500 行。导出前请复核内容，自动脱敏可能有遗漏。',
        logFailure: '最近失败',
        logNoFailure: '没有可关联的失败记录，或审计未开启。',
        logAround: '失败前后 1 分钟',
        logProblems: '仅警告和错误',
        logAll: '全部行',
        logSearch: '搜索日志',
        logEmpty: '没有可用的 VMware 日志。',
        logExport: '导出当前脱敏结果',
        logLines: '{count} 行',
        logLabel: '日志文件',
        logRead: '读取日志',
        logClipped: '只显示文件末尾',
        config: '参数',
        hostOther: '其他工具',
        rootRemoveAsk: '从搜索范围移除“{path}”？磁盘文件会保留。',
        clearLogsAsk: '确认清空已有的错误日志？',
        discard: '放弃尚未保存的更改？',
        about: '版本与权限',
        searchActions: '搜索操作',
        switchAction: '更换操作',
        needsRunning: '需要先启动虚拟机。',
        needsStopped: '请先关闭虚拟机再执行此操作。',
        targetGone: '列表中已找不到这台虚拟机，请返回列表刷新。',
        selectOne: '请选择',
        unchanged: '保持不变',
        enabledOpt: '启用',
        disabledOpt: '停用',
        waitFor: '等待目标',
        waitRunning: '虚拟机运行',
        waitTools: 'VMware Tools 就绪',
        waitIp: '获取 IP 地址',
        waitPort: 'TCP 端口可连接',
        waitGuest: '客户机就绪',
        waitHint: '此操作只检查状态，不会启动或恢复虚拟机。',
        waitGuestHint: 'VMware Tools 就绪或已配置的静态 IP 端口可连接时完成。',
        addressSource: '地址来源',
        autoSource: '自动选择',
        staticSource: '仅静态 IP',
        toolsSource: '仅 VMware Tools',
        timing: '超时与轮询',
        timeoutLabel: '超时（毫秒）',
        intervalLabel: '轮询间隔（毫秒）',
        readyDone: '已就绪',
        waitTimeout: '等待超时',
        waitCancelled: '已停止等待',
        stopWaiting: '停止等待',
        vmIdentity: '名称与标记',
        vmSpecs: '虚拟硬件',
        vmExtras: '其他设置',
        editOff: '关机后可修改名称、硬件和时间同步。备注、标签和凭据引用可单独保存。',
        memoryHint: '请输入 4 至 {max} MB 之间的数值，且须为 4 的倍数。',
        cpuHint: '请输入 1 至 {max} 之间的整数。',
        customHint: '请填写自定义网络名，例如 VMnet2。',
        nameHint: '请输入虚拟机名称。',
        saveChanges: '保存更改',
        moreOptions: '更多选项',
        quickHelp: '说明与限制',
        applyFailed: '操作未完成，请检查当前配置。',
        manageStats: '状态与资源',
        manageBackup: '定时任务与备份',
        manageSystem: '克隆与维护',
        hardwareBase: '虚拟设备',
        hardwareDisks: '磁盘管理',
        shareFolder: '共享文件夹',
        shareVars: '变量',
        guestTasks: '系统与进程',
        guestFiles: '文件与目录',
        senderBusy: '操作进行中，请等待完成或先取消。',
        expandDisk: '扩容',
        compactDisk: '压缩',
        defragDisk: '碎片整理',
        mountIso: '挂载 ISO',
        ejectIso: '弹出 ISO',
        attachDisk: '连接已有磁盘',
        detachDisk: '移除磁盘连接',
        fullClone: '完整克隆',
        linkedClone: '链接克隆',
        accessRead: '只读',
        accessWrite: '可读写',
        networkInput: '网卡 0',
        advanced: '更多操作',
        overview: '管理与恢复',
        hardware: '硬件与磁盘',
        sharing: '共享与变量',
        guest: '客户机操作',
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
        toolsDelayed: '已观察到虚拟机运行，Tools 尚未确认就绪。勿重复开机，可单独验证已授权的 SSH 连接。',
        ipDelayed: 'Tools 已运行，尚未获取 IP。可单独验证已授权的 SSH 连接。',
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
        backupFileMissing: '备份文件缺失',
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
        manage: '管理设置',
        totalVms: '共 {count} 台',
        runningVms: '{count} 台运行中',
        quickSearch: '搜索虚拟机',
        filters: '筛选',
        multiSelect: '多选',
        done: '完成',
        selectAll: '全选',
        cores: '{count} 核',
        osLabel: '系统',
        unknownOs: '未知系统',
        lastGuestOs: 'VMware Tools 上次报告的系统为 {name}，虚拟机配置为 {id}',
        hardwareLabel: '配置',
        details: '详细信息',
        powerOptions: '电源选项',
        confirmPower: '确认对「{name}」执行{action}？',
        confirmHard: '将强制执行，可能丢失未保存的数据。',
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
        empty: '还没有发现虚拟机。点右上角齿轮添加搜索目录，或直接添加 .vmx 文件。',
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
        stateStopped: '已关机',
        stateMissing: '文件缺失',
        stateUnknown: '未知',
        stateUnverified: '未验证',
        stateObserved: '可能{state}',
        stateVerifyLabel: '状态验证',
        stateVerifiedOk: '已由 vmrun 确认',
        stateUnverifiedPower: '状态未验证，无法确认是否满足此操作的电源状态要求。',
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
        configTitle: '虚拟机参数',
        configHint: '更改虚拟硬件或名称需要关机，修改前会备份 VMX 文件。',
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
        guestUnavailable: '未获取有效 IP。请检查电源状态和 VMware Tools 健康诊断。',
        busy: '处理中…',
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
        sshManage: 'SSH 连接',
        sshImport: '新建并关联',
        sshLink: '关联主机',
        sshChange: '更改关联',
        sshUnlink: '解除关联',
        sshChoose: '选择已有的 SSH 主机',
        sshEmpty: '还没有可关联的主机。',
        sshLegacy: '曾从此 VM 导入',
        sshConfirmLink: '关联到所选主机？原主机的地址与凭据将保持不变。',
        sshConfirmUnlink: '解除关联？SSH 保险库中的主机将保留。',
        sshConfirmUpdate: '仅更新这台主机的地址，并为新地址保存已核验的主机密钥。原地址的信任记录会保留，旧的远端目录链接和同步基线将清除。继续吗？',
        sshConfirmTrust: '已通过虚拟机控制台等独立渠道核对下列指纹，并确认信任？',
        sshConfirmConnect: '核验主机密钥后，在运行 DSH 的 Windows 桌面打开 SSH 终端？锁定保险库不会关闭窗口。',
        sshUnlinked: '未关联',
        sshLinked: '已关联 {alias}',
        sshUnlinkedDone: '已解除关联，主机仍在保险库中。',
        sshChanged: '已更新地址并保存主机指纹。',
        sshStale: '虚拟机身份有变。请核对后重新关联。',
        sshRelink: '需重新关联',
        sshRuntime: '无法确认虚拟机正在运行。请检查 vmrun 后重试。',
        sshRotation: '请先在 SSH Vault 中完成密钥轮换。',
        sshReachable: 'SSH 服务可用',
        sshUpdated: '主机记录已变更，请刷新后重试。',
        sshCheck: '诊断连接',
        sshWait: '等待并检查 SSH',
        sshStartWait: '启动并检查 SSH',
        sshWaiting: '等待系统和 SSH 服务就绪，最长 2 分钟…',
        sshChecking: '正在检查…',
        sshCancelled: '已取消检查，虚拟机电源状态不受影响。',
        sshTimeout: '等待超时，请检查 VMware Tools 和 SSH 服务。',
        sshConnect: '连接 SSH',
        sshOpened: '已打开终端，请在终端中确认登录结果。',
        sshTerminalOff: '在 SSH Vault 中启用 localTerminal 后可打开交互终端。',
        sshUpdate: '确认更新地址',
        sshTrust: '已核对，信任此指纹',
        sshTrusted: '主机指纹已保存。',
        sshFromTools: 'VMware Tools 地址',
        sshStatic: '配置的静态地址',
        sshOld: '已保存地址',
        sshFingerprints: '主机指纹',
        sshKnown: '已保存',
        sshObserved: '本次读取',
        sshNoLogin: '诊断仅核验主机密钥，不登录客户机。',
        sshManual: '请通过虚拟机控制台等独立渠道核对指纹，再决定是否信任。',
        sshNoProof: '原地址没有可信指纹，不能安全更新。请先在 SSH Vault 中核实原主机身份。',
        sshMismatch: '主机身份不一致。已阻止连接和地址更新，请在虚拟机控制台核实。',
        sshCollision: '新地址和端口已被另一主机占用，未连接或更新。',
        sshNeedsCheck: '请重新诊断，再核对更改。',
        sshNoTools: 'Tools 未运行或不可用。请启动 VMware Tools，或为这台虚拟机配置 staticIps。',
        sshNoAddress: '尚未取得可用的客户机地址。',
        sshUnavailableTitle: '未检测到支持联动的 SSH Vault。',
        sshUnavailableHint: '安装或更新 dsh-ssh-vault 后重启 DSH。也可以复制 SSH 命令。',
        sshDenied: '宿主拒绝了 SSH 请求，请重新登录。',
        sshRetry: '重新读取',
        sshUnavailable: 'SSH 保险库不可用',
        sshPermissionOff: '只读或未开启配置权限，不能更改关联或写入保险库。',
        sshAlias: '别名',
        sshHost: '主机地址',
        sshPort: '端口',
        sshUsername: '登录账号',
        sshCopy: '复制 SSH 命令',
        sshCopied: '已复制',
        sshCopyFailed: '请手动复制上方命令。',
        sshCopyHint: '命令由本机 SSH 客户端验证主机身份。',
        sshLastCheck: '上次检查 {time}',
        sshIdle: '未检查',
        sshReady: '已核验',
        sshMoved: '地址已变',
        sshUnknown: '指纹待核实',
        sshWrongKey: '身份不符',
        sshUnreachable: 'SSH 无响应',
        sshOffline: '未就绪',
        sshConflict: '地址冲突',
        sshNoIp: '无有效地址',
        sshNotRunning: '未运行',
        sshNotInstalled: '未安装',
        sshInstalled: '已安装',
        sshToolsActive: '运行中',
        sshToolsOff: '不可用',
        dockHint: '虚拟机状态：发送第一条消息后并入对话记录',
        running: '执行中…',
        noOutput: '（无输出）',
        failed: '失败',
        toolList: '列出虚拟机',
      },
      en: {
        taskPending: 'Pending',
        taskSkipped: 'Skipped',
        taskPhaseMembers: 'Processing members in order',
        taskMemberResults: 'Member results',
        envBatchHint: 'Only the listed VMs will run in the background. A failure or an unknown result stops the batch and leaves the rest untouched.',
        envEligible: 'Start applies to stopped or suspended VMs. Soft shutdown applies to running or paused VMs.',
        environments: 'Environments',
        envShort: 'Groups',
        envNew: 'New environment',
        envFromSelection: 'Save as environment',
        envRename: 'Edit environment',
        envSave: 'Save environment',
        envName: 'Environment name',
        envHint: 'Group VMs you use together. A VM can belong to multiple environments.',
        envOrder: 'Batch startup follows member order. Soft shutdown runs in reverse.',
        envDelete: 'Remove group',
        envConfirm: 'Remove “{name}”? All VMs, tags and registrations will be kept.',
        envMembers: 'Selected members · {count}',
        envAvailable: 'Available VMs',
        envAdd: 'Add {name}',
        envRemove: 'Remove {name}',
        envUp: 'Move {name} up',
        envDown: 'Move {name} down',
        envView: 'View members',
        envCount: '{count} VMs',
        envFilter: 'Switch environment',
        envAll: 'All VMs',
        envNone: 'Ungrouped',
        envMissing: '{count} members are missing from the list.',
        envUnavailable: 'This environment changed or is unavailable. Choose again.',
        envNoMember: 'Choose VMs below and arrange them in order.',
        envLost: 'Save result unknown. Refresh and check the environment list.',
        taskCenter: 'Task center',
        taskAll: 'All',
        taskRunning: 'Running',
        taskCancel: 'Request cancellation',
        taskCancelPrompt: 'Stop waiting and try to interrupt this task? Completed steps will remain. Check VMware and the destination files.',
        taskCancelling: 'Cancellation requested, waiting for the worker',
        taskUnavailableNow: 'Outcome unavailable. Check the task center before resubmitting.',
        callDenied: 'Approval not granted, not run',
        callCancelled: 'Call cancelled',
        taskFailed: 'Failed',
        taskUnknown: 'Unknown outcome',
        taskSucceeded: 'Completed',
        taskActive: '{count} running',
        taskNeedsReview: '{count} unknown',
        taskSearch: 'Search VMs, actions, paths or IDs',
        taskEmpty: 'No tasks yet',
        taskHelp: 'Create, clone, import, export, disk and file transfer operations appear here.',
        taskSubmit: 'Run in background',
        taskBackground: 'You can leave settings after submission. Follow progress and results in the task center.',
        taskReview: 'Check VMware and the destination files first. The plugin will not retry automatically.',
        taskReceiptLost: 'No submission receipt. Check the task center before submitting again.',
        taskWarning: 'Some task records could not be read or saved. Check the data directory and free space.',
        taskNotSaved: 'Result not saved to disk',
        taskPersistFailed: 'The task finished, but its result could not be written to disk. The operation will not run again.',
        taskRetrySave: 'Retry save',
        taskRetrying: 'Retrying save…',
        taskRetryOk: 'The task record was saved to disk.',
        taskRetryFail: 'The task record still could not be saved. Check the plugin data directory and free space.',
        taskStale: 'Refresh failed. The last known states are shown.',
        taskMore: 'Show more tasks',
        taskId: 'Task ID',
        taskStarted: 'Started',
        taskFinished: 'Finished',
        taskObserved: 'Last recorded',
        taskStage: 'Last stage',
        taskVm: 'VM',
        taskTarget: 'Target VM',
        taskFile: 'Output file',
        taskBackup: 'VMX backup',
        taskFolder: 'Destination',
        taskSource: 'Origin',
        taskUi: 'Settings',
        taskTool: 'Agent tool',
        taskCommand: '/vm command',
        taskApi: 'Plugin API',
        taskNoRegister: 'Not auto-registered',
        taskInstallRequired: 'Blank disk created. OS installation is still needed.',
        taskInstaller: 'Installer requested. Check installation in the guest.',
        taskPhaseCheck: 'Checking inputs and VM state',
        taskPhaseDisk: 'Creating virtual disk',
        taskPhaseClone: 'Cloning VM',
        taskPhaseImport: 'Importing package',
        taskPhaseExport: 'Exporting package',
        taskPhaseVerify: 'Verifying output',
        taskPhaseRegister: 'Registering VM',
        taskPhaseAttach: 'Attaching disk',
        taskPhaseMaintain: 'Maintaining virtual disk',
        taskPhaseUpgrade: 'Upgrading virtual hardware',
        taskPhaseInstall: 'Requesting VMware Tools installation',
        taskPhaseDownload: 'Downloading VM',
        taskPhaseTransfer: 'Transferring files',
        taskPhaseCleanup: 'Cleaning up temporary files',
        taskInterrupted: 'The plugin stopped before recording the outcome.',
        taskAborted: 'Waiting stopped. Changes may have taken effect.',
        taskTimeout: 'Timed out before the result could be confirmed.',
        taskUnconfirmed: 'Could not confirm completion.',
        taskBusy: 'VM is busy or still locked.',
        taskState: 'Check the power state and vmrun connection.',
        taskDestination: 'Check the destination folder, file or disk slot.',
        taskName: 'A VM already has this name. Choose another name.',
        taskInvalid: 'Check the operation settings and source file.',
        taskPermission: 'Check host file and VMware permissions.',
        taskSpace: 'Not enough disk space on the host.',
        taskUnavailable: 'Check VMware tool paths and plugin settings.',
        taskCredentials: 'Check guest credential bindings.',
        taskTools: 'Check that VMware Tools is running.',
        taskSnapshots: 'Check the snapshot tree and disk references.',
        taskProtected: 'This operation does not support encrypted or TPM-equipped VMs.',
        taskVerify: 'Output verification failed. Inspect the retained files.',
        taskToolFailed: 'VMware command failed. Check output files and VMware logs.',
        taskError: 'Operation failed. Check settings and destination files.',
        sliderFor: '{label} slider',
        setResource: 'Set {label} to {value}',
        backList: 'Back to VM list',
        backActions: 'Back to actions',
        general: 'General',
        hostTools: 'Host tools',
        hostNetwork: 'Virtual networks',
        hostRecords: 'Trash and audit',
        hostProvision: 'Create and migrate',
        createVm: 'Create VM',
        importOvf: 'Import OVF / OVA',
        registerVm: 'Register VMX',
        newVmHint: 'Create and register an x64 VM with hardware version 20 and a growable SATA disk. Start the installer separately.',
        windows11Check: 'Verify EFI, Secure Boot, encryption, TPM 2.0 and CPU compatibility in VMware. Check unknown values manually.',
        windows11Hint: 'Windows 11 needs at least 2 vCPUs, 4096 MB RAM and 64 GB disk. EFI and Secure Boot are enabled. Configure encryption and TPM 2.0 in VMware and check processor compatibility before setup.',
        importHint: 'Only use trusted local single-VM packages. Keep OVF companion files together. The imported VM is registered automatically.',
        exportHint: 'Export the powered-off state without installation media. Move all OVF companion files together. Disks may contain private data.',
        createdVm: 'VM registered',
        exportedVm: 'VM package exported',
        topology: 'CPU topology',
        cpuSockets: 'CPU sockets',
        socketCores: 'Cores per socket',
        topologyHint: 'Sockets × cores per socket must equal vCPUs',
        bootSecurity: 'Firmware and security',
        unknownState: 'Unknown',
        vmSecurityHint: 'Values are from the VMX. Manage vTPM and encryption in VMware. Keep recovery keys available before changing firmware.',
        hostCheck: 'Host resource check',
        checkLow: '⚠ Available resources below estimate',
        checkEnough: 'Available resources cover estimate',
        checkUnknown: '⚠ Incomplete estimate. Verify available resources.',
        checkSpace: 'Free {free}  ·  Estimated need {need}',
        hostRam: 'Host memory',
        checkHint: 'Based on configured RAM and logical disk sizes. Expansion uses the increase. Sparse disks and linked clones can use less.',
        startCheckHint: 'Based on configured RAM of startable VMs, with the same amount estimated for memory files.',
        skippedCheck: 'Excluded {count} running or paused VMs.',
        checkFail: 'Resource check incomplete',
        snapshotProtect: 'Create and verify a protection snapshot first (recommended)',
        snapshotWarning: 'Restore this snapshot. Later unprotected changes will be lost.',
        snapshotBranch: 'Also delete all descendants',
        snapshotRetain: 'Keep {count} descendants. VMware may need to consolidate disks.',
        snapshotImpact: 'Delete {count} snapshots',
        snapshotAmbiguous: 'Duplicate snapshot name. Rename it in VMware first.',
        snapshotExpand: 'Expand descendants',
        snapshotCollapse: 'Collapse descendants',
        guestAccess: 'Guest login (VMware Tools)',
        guestAccount: 'Guest username',
        guestRef: 'DSH guest password reference',
        guestMode: 'Login credential source',
        guestBound: 'Bind to this VM',
        guestInherit: 'Use guestCredentials configuration',
        guestOff: 'Disable guest credentials',
        guestProfileHint: 'Use a DSH credential name only. Keep passwords out of this form. Encryption and SSH credentials are separate.',
        guestInvalid: 'Enter both a guest username and a DSH credential name.',
        healthOffline: 'Start or resume the VM first.',
        healthUnknown: 'Tools state is unknown. Check vmrun and VM power.',
        healthNotInstalled: 'Install VMware Tools or open-vm-tools.',
        healthStopped: 'Tools is stopped. Check its guest service.',
        healthNoIp: 'Tools is running without a reported address. Check the adapter and guest network.',
        healthUnverified: 'Tools is installed. Verify the service and guest IP.',
        healthOk: 'Tools is responding and reported an IP.',
        guestNoRef: 'No binding. Set the credential reference in VM settings.',
        healthNoLogin: 'No guest login was attempted. SSH access does not change plugin permissions.',
        healthOutdated: 'vmrun reported that VMware Tools is too old.',
        healthPermissions: 'Effective plugin permissions for this VM',
        applySnapshot: 'Confirm',
        dirHelp: 'Requires transfer, guestExec and exchangeRoot. Fixed helpers handle Windows and Linux directories. Choose a new destination. Limit 2048 entries, 4 GiB. Links are rejected.',
        dirDone: 'Transfer complete',
        dirPartial: 'Transfer interrupted. Inspect any files already copied.',
        dirCount: 'Copied {files} files and {dirs} subdirectories',
        dirCleanup: 'Could not verify guest scratch directory cleanup',
        logHelp: 'Shows up to 1500 redacted lines from the last 512 KiB. Review before sharing. Automatic redaction can miss sensitive details.',
        logFailure: 'Last failure',
        logNoFailure: 'No matching failed operation or audit disabled.',
        logAround: 'Within 1 min of failure',
        logProblems: 'Warnings and errors',
        logAll: 'All lines',
        logSearch: 'Search log',
        logEmpty: 'No VMware log found.',
        logExport: 'Export filtered redacted log',
        logLines: '{count} lines',
        logLabel: 'Log file',
        logRead: 'Read log',
        logClipped: 'Showing tail only',
        config: 'Config',
        hostOther: 'Other tools',
        rootRemoveAsk: 'Stop scanning “{path}”? Files on disk will be kept.',
        clearLogsAsk: 'Clear the existing error log?',
        discard: 'Discard unsaved changes?',
        about: 'Version and permissions',
        searchActions: 'Search actions',
        switchAction: 'Change action',
        needsRunning: 'Start the VM first.',
        needsStopped: 'Shut down the VM before running this action.',
        targetGone: 'This VM is no longer available. Go back and refresh the list.',
        selectOne: 'Select…',
        unchanged: 'No change',
        enabledOpt: 'Enabled',
        disabledOpt: 'Disabled',
        waitFor: 'Wait for',
        waitRunning: 'VM running',
        waitTools: 'VMware Tools ready',
        waitIp: 'IP address available',
        waitPort: 'TCP port reachable',
        waitGuest: 'Guest ready',
        waitHint: 'This only checks status. It will not power on or resume the VM.',
        waitGuestHint: 'Wait for VMware Tools or a reachable port at the configured static IP.',
        addressSource: 'Address source',
        autoSource: 'Automatic',
        staticSource: 'Static IP only',
        toolsSource: 'VMware Tools only',
        timing: 'Timeout and polling',
        timeoutLabel: 'Timeout (ms)',
        intervalLabel: 'Poll interval (ms)',
        readyDone: 'Ready',
        waitTimeout: 'Timed out',
        waitCancelled: 'Stopped waiting',
        stopWaiting: 'Stop waiting',
        vmIdentity: 'Name and labels',
        vmSpecs: 'Virtual hardware',
        vmExtras: 'Other settings',
        editOff: 'Shut down to edit the name, hardware or time sync. Notes, tags and credentials can be saved separately.',
        memoryHint: 'Enter a multiple of 4 from 4 to {max} MB.',
        cpuHint: 'Enter an integer from 1 to {max}.',
        customHint: 'Enter a custom network name such as VMnet2.',
        nameHint: 'Enter a VM name.',
        saveChanges: 'Save changes',
        moreOptions: 'More options',
        quickHelp: 'Notes and restrictions',
        applyFailed: 'Could not apply the changes. Check the current configuration.',
        manageStats: 'Status and resources',
        manageBackup: 'Schedules and backups',
        manageSystem: 'Cloning and maintenance',
        hardwareBase: 'Virtual devices',
        hardwareDisks: 'Disk management',
        shareFolder: 'Shared folders',
        shareVars: 'Variables',
        guestTasks: 'System and processes',
        guestFiles: 'Files and directories',
        senderBusy: 'Wait for this operation to finish or cancel it first.',
        expandDisk: 'Expand',
        compactDisk: 'Compact',
        defragDisk: 'Defragment',
        mountIso: 'Mount ISO',
        ejectIso: 'Eject ISO',
        attachDisk: 'Attach disk',
        detachDisk: 'Detach disk',
        fullClone: 'Full clone',
        linkedClone: 'Linked clone',
        accessRead: 'Read only',
        accessWrite: 'Read and write',
        networkInput: 'Network adapter 0',
        advanced: 'More actions',
        overview: 'Manage & restore',
        hardware: 'Hardware & disks',
        sharing: 'Shares & variables',
        guest: 'Guest operations',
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
        toolsDelayed: 'The VM was observed running. Tools readiness is unconfirmed. Do not repeat start. Check authorized SSH access separately.',
        ipDelayed: 'Tools is running but no IP is available. Check authorized SSH access separately.',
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
        backupFileMissing: 'Backup file missing',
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
        manage: 'Management settings',
        totalVms: '{count} total',
        runningVms: '{count} running',
        quickSearch: 'Search VMs',
        filters: 'Filters',
        multiSelect: 'Select',
        done: 'Done',
        selectAll: 'Select all',
        cores: '{count} vCPU',
        osLabel: 'OS',
        unknownOs: 'Unknown OS',
        lastGuestOs: 'VMware Tools last reported {name}. The VM is configured as {id}.',
        hardwareLabel: 'Hardware',
        details: 'Details',
        powerOptions: 'Power options',
        confirmPower: 'Confirm {action} for “{name}”?',
        confirmHard: 'Forcing this operation may lose unsaved data.',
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
        empty: 'No VMs found. Use the gear to add a search root, or add a .vmx file directly.',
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
        stateUnverified: 'unverified',
        stateObserved: 'possibly {state}',
        stateVerifyLabel: 'State verification',
        stateVerifiedOk: 'confirmed by vmrun',
        stateUnverifiedPower: 'The state is unverified; the power requirement of this action cannot be confirmed.',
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
        configTitle: 'VM parameters',
        configHint: 'Power off before changing the hardware or name. The VMX file is backed up first.',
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
        guestUnavailable: 'No valid IP was reported. Check VM power and VMware Tools health.',
        busy: 'Working…',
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
        sshManage: 'SSH connection',
        sshImport: 'Create and link',
        sshLink: 'Link host',
        sshChange: 'Change link',
        sshUnlink: 'Unlink',
        sshChoose: 'Choose a saved SSH host',
        sshEmpty: 'No available hosts to link.',
        sshLegacy: 'Previously imported from this VM',
        sshConfirmLink: 'Link to this host? Existing hosts and credentials will be preserved.',
        sshConfirmUnlink: 'Unlink this VM? The host stays in SSH Vault.',
        sshConfirmUpdate: 'Update this address and pin the verified host key at the new address? The old pin stays. Saved remote folder links and sync baselines for this endpoint will be cleared.',
        sshConfirmTrust: 'Have you verified this fingerprint independently, for example on the VM console, and want to trust it?',
        sshConfirmConnect: 'Verify the host key and open SSH on the Windows desktop running DSH? Locking the vault leaves the terminal open.',
        sshUnlinked: 'Unlinked',
        sshLinked: 'Linked to {alias}',
        sshUnlinkedDone: 'Unlinked. The saved host is unchanged.',
        sshChanged: 'Address updated and host key pinned.',
        sshStale: 'VM identity changed. Review and relink.',
        sshRelink: 'Relink needed',
        sshRuntime: 'Cannot confirm the VM is running. Check vmrun and try again.',
        sshRotation: 'Finish key rotation in SSH Vault first.',
        sshReachable: 'SSH service available',
        sshUpdated: 'Host record changed. Refresh and try again.',
        sshCheck: 'Check SSH',
        sshWait: 'Wait and check SSH',
        sshStartWait: 'Start and check SSH',
        sshWaiting: 'Waiting up to 2 minutes for the VM and SSH…',
        sshChecking: 'Checking…',
        sshCancelled: 'Check cancelled. VM power is unchanged.',
        sshTimeout: 'Timed out. Check VMware Tools and SSH.',
        sshConnect: 'Connect SSH',
        sshOpened: 'Terminal opened. Check the terminal for the login result.',
        sshTerminalOff: 'Enable localTerminal in SSH Vault to open an interactive terminal.',
        sshUpdate: 'Confirm address update',
        sshTrust: 'Verify and trust key',
        sshTrusted: 'Host key saved.',
        sshFromTools: 'VMware Tools address',
        sshStatic: 'Configured static address',
        sshOld: 'Saved address',
        sshFingerprints: 'Host keys',
        sshKnown: 'Saved',
        sshObserved: 'Observed',
        sshNoLogin: 'Diagnostics check the host key without signing in.',
        sshManual: 'Verify the fingerprint independently on the VM console before trusting it.',
        sshNoProof: 'No trusted key for the saved address. Verify the original host in SSH Vault before changing it.',
        sshMismatch: 'Host key mismatch. Connection and address update blocked. Check the VM console.',
        sshCollision: 'Another host uses this address and port. No connection or update was made.',
        sshNeedsCheck: 'Run the check again to review the change.',
        sshNoTools: 'Start VMware Tools or configure staticIps for this VM.',
        sshNoAddress: 'No usable guest address yet.',
        sshUnavailableTitle: 'A compatible SSH Vault was not detected.',
        sshUnavailableHint: 'Install or update dsh-ssh-vault and restart DSH. You can also copy an SSH command.',
        sshDenied: 'SSH request denied. Sign in again.',
        sshRetry: 'Reload',
        sshUnavailable: 'SSH Vault unavailable',
        sshPermissionOff: 'Read-only or configuration disabled. Vault changes are unavailable.',
        sshAlias: 'Alias',
        sshHost: 'Host',
        sshPort: 'Port',
        sshUsername: 'User',
        sshCopy: 'Copy SSH command',
        sshCopied: 'Copied',
        sshCopyFailed: 'Copy the command above manually.',
        sshCopyHint: 'Your local SSH client will verify the host key.',
        sshLastCheck: 'Last checked {time}',
        sshIdle: 'Unchecked',
        sshReady: 'Verified',
        sshMoved: 'Address changed',
        sshUnknown: 'Unverified',
        sshWrongKey: 'Key mismatch',
        sshUnreachable: 'SSH unavailable',
        sshOffline: 'Not ready',
        sshConflict: 'Address conflict',
        sshNoIp: 'No address',
        sshNotRunning: 'Not running',
        sshNotInstalled: 'Not installed',
        sshInstalled: 'Installed',
        sshToolsActive: 'Running',
        sshToolsOff: 'Unavailable',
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
      h: { margin: 0, fontSize: '18px', fontWeight: 600, color: C.text, lineHeight: 1.45 },
      meta: { color: C.textDim, fontSize: '12px', overflowWrap: 'anywhere' },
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
    const STATE_COLOR = {
      running: C.ok,
      paused: C.warn,
      suspended: C.warn,
      stopped: C.textDim,
      missing: C.bad,
      unknown: C.textDim,
    }

    const SCOPE = 'dsh-vm-control'
    const SECTION_ID = 'vm-control'
    const PROJECT_LINKS = [
      ['GitHub', 'https://github.com/scientificmaniac/dsh-vm-control'],
      ['npm', 'https://www.npmjs.com/package/dsh-vm-control'],
    ]
    // 容器宽度取决于设置侧栏，不能用整个桌面窗口的宽度决定布局。
    const LIST_CSS = `
      .${SCOPE} { container: vm-list / inline-size; min-width: 0; overflow-wrap: anywhere; }
      .${SCOPE} .vm-bar { display: flex; align-items: center; gap: 8px; min-width: 0; }
      .${SCOPE} .vm-grow { flex: 1; min-width: 0; }
      .${SCOPE} .vm-btn {
        display: inline-flex; align-items: center; justify-content: center; gap: 6px;
        flex: none; box-sizing: border-box; min-height: 34px; padding: 0 11px;
        appearance: none; background: transparent; border: 1px solid ${C.borderSubtle};
        border-radius: ${C.radiusMd}; cursor: pointer; color: ${C.text};
        font: inherit; font-weight: 500; line-height: 1.4; white-space: nowrap; text-decoration: none;
      }
      .${SCOPE} .vm-btn[aria-expanded=true], .${SCOPE} .vm-btn[aria-pressed=true],
      .${SCOPE} a.vm-btn:hover { background: ${C.surface}; border-color: ${C.border}; }
      .${SCOPE} .vm-icon { width: 32px; padding: 0; color: ${C.textDim}; border-color: transparent; }
      .${SCOPE} .vm-search { padding: 0 11px; border-radius: ${C.radiusMd}; color: ${C.textDim}; background: ${C.surface}; }
      .${SCOPE} .vm-search:focus-within { outline: 1px solid ${C.border}; }
      .${SCOPE} .vm-search input {
        min-width: 0; width: 100%; height: 35px; margin: 0; padding: 0;
        font: inherit; color: ${C.text}; background: transparent; border: none; box-shadow: none;
      }
      .${SCOPE} .vm-filters { display: grid; grid-template-columns: repeat(4,minmax(0,1fr)); gap: 8px; margin-top: 10px; }
      .${SCOPE} .vm-item { padding: 0; }
      .${SCOPE} .vm-item + .vm-item { border-top: 1px solid ${C.borderSubtle}; }
      .${SCOPE} .vm-line { min-height: 68px; }
      .${SCOPE} .vm-name {
        display: flex; align-items: center; gap: 14px; padding: 6px 3px;
        background: transparent; text-align: left; white-space: normal; border: 0;
        border-radius: ${C.radiusMd}; cursor: pointer; font: inherit; color: inherit;
      }
      .${SCOPE} .vm-name[aria-pressed=true] { background: ${C.surface}; }
      .${SCOPE} .vm-name strong { font-size: 14px; font-weight: 600; line-height: 1.45; }
      .${SCOPE} .vm-name .vm-chevron { visibility: hidden; }
      .${SCOPE} .vm-name:is(:hover,:focus-visible,[aria-expanded=true]) .vm-chevron { visibility: visible; }
      .${SCOPE} .vm-stat { display: block; color: ${C.textDim}; font-size: 12px; font-variant-numeric: tabular-nums; margin-top: 2px; }
      .${SCOPE} .vm-ssh { font-size: 11.5px; overflow-wrap: anywhere; }
      .${SCOPE} .vm-ssh-panel, .${SCOPE} .vm-ssh-report { display: grid; grid-template-columns: minmax(0,1fr); gap: 10px; min-width: 0; }
      .${SCOPE} .vm-ssh-panel { border-top: .5px solid ${C.borderSubtle}; padding-top: 12px; }
      .${SCOPE} .vm-ssh-panel code { font: 11.5px/1.55 ${MONO}; overflow-wrap: anywhere; }
      .${SCOPE} .vm-status { width: 82px; font-size: 12px; flex: none; gap: 7px; }
      .${SCOPE} .vm-power { min-height: 29px; min-width: 59px; font-size: 12.5px; }
      .${SCOPE} .vm-menu {
        position: absolute; right: 0; z-index: 10; width: min(178px, 84cqi); max-height: 75vh; overflow-y: auto;
        background: var(--dsw-alias-bg-layer-1, Canvas); border: 1px solid ${C.borderSubtle};
        border-radius: 11px; box-shadow: 0 5px 24px rgba(0,0,0,.14); padding: 5px;
      }
      .${SCOPE} .vm-menu button { width: 100%; min-height: 32px; white-space: normal; justify-content: flex-start; border: none; }
      .${SCOPE} .vm-menu hr { border: none; border-top: 1px solid ${C.borderSubtle}; margin: 4px 6px; }
      .${SCOPE} .vm-detail { display: grid; grid-template-columns: max-content minmax(0,1fr); gap: 6px 16px; font-size: 12px; }
      .${SCOPE} .vm-footer { border-top: 1px solid ${C.borderSubtle}; padding-top: 12px; flex-wrap: wrap; }
      .${SCOPE} .vm-footer .vm-btn { min-height: 29px; font-size: 12px; padding: 0 9px; }
      @container vm-list (max-width: 500px) {
        .${SCOPE} .vm-filters { grid-template-columns: repeat(2,minmax(0,1fr)); }
        .${SCOPE} .vm-bar { gap: 5px; }
        .${SCOPE} .vm-name { gap: 9px; }
        .${SCOPE} .vm-status { width: 66px; }
        .${SCOPE} .vm-power { min-width: 49px; padding: 0 8px; }
      }
      @container vm-list (max-width: 420px) {
        .${SCOPE} .vm-label, .${SCOPE} .vm-chevron { display: none; }
        .${SCOPE} .vm-toolbar .vm-btn, .${SCOPE} .vm-add { width: 34px; padding: 0; }
        .${SCOPE} .vm-toolbar .vm-btn.vm-filtered { width: auto; padding: 0 6px; }
        .${SCOPE} .vm-line { display: grid; grid-template-columns: minmax(0,1fr) auto auto; gap: 3px 6px; padding: 7px 0; }
        .${SCOPE} .vm-name { grid-area: 1/1/3/2; }
        .${SCOPE} .vm-name strong { font-size: 13px; }
        .${SCOPE} .vm-stat { font-size: 11.5px; }
        .${SCOPE} .vm-status { grid-area: 1/2; justify-content: center; width: auto; }
        .${SCOPE} .vm-line:not(:has(.vm-power)) .vm-status { grid-row: 1/3; }
        .${SCOPE} .vm-power { grid-area: 2/2; }
        .${SCOPE} .vm-end { grid-area: 1/3/3/4; }
        .${SCOPE} .vm-detail { column-gap: 9px; }
      }
      @container vm-list (max-width: 315px) {
        .${SCOPE} .vm-logo svg { width: 22px; height: 22px; }
        .${SCOPE} .vm-name { gap: 6px; }
      }
    `
    const EDITOR_CSS = `
      .${SCOPE} .vm-task-members { display: grid; gap: 4px; margin: 0; padding: 0; list-style: none; max-height: 220px; overflow: auto; }
      .${SCOPE} .vm-task-members li { padding: 6px 8px; background: ${C.surface}; border-radius: 6px; }
      .${SCOPE} .vm-task-members code { display: block; overflow-wrap: anywhere; color: ${C.textDim}; font-size: 11px; user-select: text; }
      .${SCOPE} .vm-env-list { max-height: 320px; overflow: auto; padding: 0 3px; }
      .${SCOPE} .vm-env-member { min-height: 50px; padding: 5px 0; }
      .${SCOPE} .vm-env-member + .vm-env-member { border-top: 1px solid ${C.borderSubtle}; }
      .${SCOPE} .vm-env-member .vm-logo svg { width: 21px; height: 21px; }
      .${SCOPE} .vm-task progress:indeterminate {
        background: linear-gradient(90deg, transparent 22%, ${C.info} 47%, transparent 72%) 0 0 / 220% 100%, ${C.surfaceStrong};
        animation: dsh-vm-progress 1.6s ease-in-out infinite alternate;
      }
      @keyframes dsh-vm-progress { from { background-position: 95% 0; } to { background-position: 5% 0; } }
      @media (prefers-reduced-motion: reduce) {
        .${SCOPE} .vm-task progress:indeterminate { animation: none; background-position: 50% 0; }
      }
      @container vm-list (max-width: 360px) {
        .${SCOPE} .vm-env-member .vm-logo { display: none; }
        .${SCOPE} .vm-env-member .vm-icon { width: 28px; }
      }
      .${SCOPE} .vm-task-button { position: relative; }
      .${SCOPE} .vm-task-badge {
        border-radius: 9px; min-width: 17px; padding: 1px 4px; box-sizing: border-box;
        font-size: 11px; font-weight: 600; line-height: 15px; background: ${C.surfaceStrong};
      }
      .${SCOPE} .vm-task-list { min-width: 0; }
      .${SCOPE} .vm-task { min-width: 0; border-bottom: 1px solid ${C.borderSubtle}; }
      .${SCOPE} .vm-task-row {
        display: block; text-align: left; font: inherit; width: 100%; color: inherit; cursor: pointer;
        border-radius: ${C.radiusMd}; padding: 12px 5px; background: transparent; border: 0; white-space: normal;
      }
      .${SCOPE} .vm-task-row .vm-bar { gap: 7px; }
      .${SCOPE} .vm-task-text { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
      .${SCOPE} .vm-task-meta { color: ${C.textDim}; font-size: 12px; flex-wrap: wrap; margin: 5px 0 0 23px; }
      .${SCOPE} .vm-task-result { padding: 0 5px 12px 28px; font-size: 12px; }
      .${SCOPE} .vm-task progress {
        display: block; height: 6px; border: none; border-radius: 5px; width: 100%; overflow: hidden;
        accent-color: ${C.info}; background: ${C.surfaceStrong};
      }
      .${SCOPE} .vm-task progress::-webkit-progress-bar { background: transparent; }
      .${SCOPE} .vm-task progress::-webkit-progress-value { background: ${C.info}; border-radius: 5px; }
      .${SCOPE} .vm-task-filters { gap: 4px; flex-wrap: wrap; }
      .${SCOPE} .vm-task-filters button { padding: 4px 9px; min-height: 29px; border-color: transparent; font-size: 12px; }
      .${SCOPE} .vm-task-filters button[aria-pressed=true] { font-weight: 600; }
      .${SCOPE} .vm-task .vm-detail { padding: 10px 12px; border-radius: ${C.radiusMd}; background: ${C.surface}; }
      .${SCOPE} .vm-task code { font: 11.5px/1.6 ${MONO}; overflow-wrap: anywhere; user-select: text; }
      @container vm-list (max-width: 420px) {
        .${SCOPE} .vm-task-button { width: 34px; padding: 0; }
        .${SCOPE} .vm-task-badge { position: absolute; right: -6px; top: -6px; background: ${C.inputBg}; border: 1px solid ${C.border}; }
        .${SCOPE} .vm-task-result { padding-left: 5px; }
        .${SCOPE} .vm-task-filters button { padding: 3px 6px; }
        .${SCOPE} .vm-task .vm-detail { grid-template-columns: 1fr; gap: 1px; }
        .${SCOPE} .vm-task .vm-detail > :nth-child(2n+3) { margin-top: 5px; }
      }
      .${SCOPE} .vm-stack { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
      .${SCOPE} .vm-subhead { padding: 2px 0 14px; border-bottom: 1px solid ${C.borderSubtle}; gap: 12px; }
      .${SCOPE} .vm-subhead .vm-icon { border: 1px solid ${C.borderSubtle}; }
      .${SCOPE} .vm-section { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
      .${SCOPE} .vm-section + .vm-section { border-top: 1px solid ${C.borderSubtle}; padding-top: 14px; }
      .${SCOPE} .vm-resource { display: grid; grid-template-columns: minmax(0, 1fr); gap: 0; }
      .${SCOPE} .vm-resources.vm-fields { column-gap: 26px; }
      .${SCOPE} .vm-resource > .vm-bar { flex-wrap: wrap; gap: 4px 6px; }
      .${SCOPE} .vm-conversion { white-space: nowrap; font-weight: 600; font-variant-numeric: tabular-nums; }
      .${SCOPE} .vm-number {
        border-radius: ${C.radiusMd}; border: 1px solid ${C.border}; background: ${C.inputBg};
        display: flex; align-items: center; gap: 4px; width: 105px; box-sizing: border-box;
        padding-right: 9px; color: ${C.textDim}; font-size: 11px;
      }
      .${SCOPE} .vm-number > span { flex: none; white-space: nowrap; }
      .${SCOPE} .vm-number:focus-within { border-color: ${C.textDim}; }
      .${SCOPE} .vm-editor .vm-number input[type=number] {
        background: transparent; border: none; min-height: 30px; padding: 4px 2px 4px 8px; flex: 1;
        text-align: right; font-variant-numeric: tabular-nums;
      }
      .${SCOPE} .vm-editor input.vm-slider[type=range] {
        appearance: none; display: block; width: 100%; height: 24px; min-height: 24px;
        margin: 0; padding: 0; border: none; background: transparent; cursor: pointer; color: ${C.text};
      }
      .${SCOPE} .vm-editor input.vm-slider:disabled { cursor: not-allowed; opacity: .4; }
      .${SCOPE} .vm-slider::-webkit-slider-runnable-track {
        height: 4px; border-radius: 4px;
        background: linear-gradient(to right, currentColor var(--vm-progress), ${C.surfaceStrong} var(--vm-progress));
      }
      .${SCOPE} .vm-slider::-webkit-slider-thumb {
        appearance: none; width: 14px; height: 14px; margin-top: -5px; border-radius: 50%; background: currentColor;
        box-shadow: 0 1px 3px rgba(0,0,0,.2);
      }
      .${SCOPE} .vm-slider::-moz-range-track { height: 4px; border-radius: 4px; background: ${C.surfaceStrong}; }
      .${SCOPE} .vm-slider::-moz-range-progress { height: 4px; background: currentColor; }
      .${SCOPE} .vm-slider::-moz-range-thumb { background: currentColor; border: none; }
      .${SCOPE} .vm-ticks { position: relative; height: 21px; margin: 0 7px; }
      .${SCOPE} .vm-ticks button {
        font: inherit; font-size: 11px; position: absolute; transform: translateX(-50%); white-space: nowrap;
        background: transparent; border: none; padding: 0 3px; min-width: 22px; height: 21px;
        color: ${C.textDim}; border-radius: 4px; cursor: pointer;
      }
      .${SCOPE} .vm-ticks button:first-child { transform: translateX(-8px); }
      .${SCOPE} .vm-ticks button:last-child { transform: translateX(calc(-100% + 8px)); }
      .${SCOPE} .vm-ticks button[aria-pressed=true] { font-weight: 600; color: ${C.text}; background: ${C.surface}; }
      .${SCOPE} .vm-section h4, .${SCOPE} .vm-heading { font: inherit; font-size: 14px; color: ${C.text}; margin: 0; font-weight: 600; }
      .${SCOPE} .vm-tabs { display: flex; gap: 4px; flex-wrap: wrap; border-bottom: 1px solid ${C.borderSubtle}; }
      .${SCOPE} .vm-tabs button {
        min-height: 37px; padding: 0 10px; cursor: pointer; font: inherit; color: ${C.textDim};
        background: transparent; border: none; border-bottom: 2px solid transparent; border-radius: 5px 5px 0 0;
      }
      .${SCOPE} .vm-tabs button[aria-pressed=true] { font-weight: 600; border-bottom-color: ${C.text}; color: ${C.text}; }
      .${SCOPE} .vm-actions { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 1px 15px; }
      .${SCOPE} .vm-action {
        display: flex; gap: 8px; align-items: center; text-align: left; justify-content: space-between;
        background: transparent; padding: 10px 6px; min-height: 42px; font: inherit; cursor: pointer; color: inherit;
        border: none; border-bottom: 1px solid ${C.borderSubtle}; white-space: normal; min-width: 0;
      }
      .${SCOPE} .vm-action svg { color: ${C.textDim}; }
      .${SCOPE} .vm-kicker { font-size: 12px; color: ${C.textDim}; font-weight: 500; }
      .${SCOPE} .vm-fields { display: grid; gap: 13px 16px; grid-template-columns: repeat(2,minmax(0,1fr)); }
      .${SCOPE} .vm-fields > :only-child, .${SCOPE} .vm-wide { grid-column: 1 / -1; }
      .${SCOPE} .vm-editor label { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
      .${SCOPE} .vm-editor :is(input:not([type=checkbox]),select,textarea) {
        font: inherit; font-size: 13px; background: ${C.inputBg}; color: ${C.text}; min-width: 0;
        border: 1px solid ${C.border}; border-radius: ${C.radiusMd}; box-sizing: border-box;
        min-height: 34px; width: 100%; padding: 6px 9px;
      }
      .${SCOPE} .vm-editor textarea { resize: vertical; }
      .${SCOPE} .vm-editor :disabled { opacity: .6; }
      .${SCOPE} .vm-branches { list-style: none; padding: 0; margin: 0; overflow-wrap: anywhere; }
      .${SCOPE} .vm-branches .vm-branches { border-left: 1px solid ${C.border}; padding-left: 12px; margin-left: 8px; }
      .${SCOPE} .vm-leaf { text-align: center; width: 32px; color: ${C.textDim}; }
      .${SCOPE} .vm-snap .vm-grow > span { margin-left: 6px; }
      .${SCOPE} .vm-branches .vm-branches .vm-branches .vm-branches { padding-left: 6px; margin-left: 3px; }
      .${SCOPE} .vm-snap { padding: 7px 0; flex-wrap: wrap; }
      .${SCOPE} .vm-snap .vm-grow { min-width: 75px; }
      .${SCOPE} .vm-tip { padding: 10px 12px; border-radius: ${C.radiusMd}; background: ${C.surface}; font-size: 12px; }
      .${SCOPE} .vm-submit { justify-content: flex-end; border-top: 1px solid ${C.borderSubtle}; padding-top: 14px; flex-wrap: wrap; }
      .${SCOPE} .vm-stack summary { cursor: pointer; color: ${C.textDim}; font-size: 12.5px; }
      .${SCOPE} .vm-stack details[open] > summary { margin-bottom: 10px; }
      .${SCOPE} .vm-stack .vm-subtle { border: none; min-height: 30px; color: ${C.textDim}; padding: 0 7px; }
      .${SCOPE} .vm-root { display: flex; align-items: center; gap: 8px; background: ${C.surface}; border-radius: ${C.radiusMd}; padding: 9px 12px; }
      @container vm-list (max-width: 450px) {
        .${SCOPE} .vm-actions, .${SCOPE} .vm-fields { grid-template-columns: minmax(0,1fr); }
        .${SCOPE} .vm-tabs button { font-size: 12px; padding: 0 6px; }
        .${SCOPE} .vm-subhead { gap: 7px; }
      }
    `
    const CSS = [
      LIST_CSS, EDITOR_CSS,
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
        return { ok: false, error: t('transportError'), transport: true }
      }
      // 404 与 401/403 的含义完全不同：前者是宿主根本没注册路由，后者只是这次请求没被信任。
      if (response.status === 404) return { ok: false, error: t('routeMissing') }
      if (response.status === 401 || response.status === 403) return { ok: false, error: t('notAuthorized') }
      if (!response.ok && response.status !== 500) return { ok: false, error: `${t('transportError')} (HTTP ${response.status})`, transport: true }
      try {
        const envelope = await response.json()
        if (envelope && envelope.ok === true) return { ok: true, value: envelope.value }
        const message = envelope && envelope.error && envelope.error.message ? envelope.error.message : t('transportError')
        return { ok: false, error: message, transport: !envelope?.error || response.status === 500 }
      } catch {
        return { ok: false, error: t('transportError'), transport: true }
      }
    }

    // Host credentials belong to the SSH Vault editor. Only public fields can
    // cross into that component. Never send this object to save or vmImport.
    const SSH_SEED_FIELDS = ['alias', 'host', 'port', 'username', 'shell', 'description', 'tags']
    async function vaultRequest(payload, t, signal, timeoutMs = 50000) {
      const handle = new AbortController()
      const cancel = () => handle.abort()
      signal?.addEventListener('abort', cancel, { once: true })
      const timer = setTimeout(cancel, timeoutMs)
      try {
        if (signal?.aborted) return { error: t('sshCancelled') }
        const response = await fetch('ssh-vault/vmLinks', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload), signal: handle.signal,
        })
        if (response.status === 401 || response.status === 403) return { error: t('sshDenied'), code: 'denied' }
        if (response.status === 404 || !response.headers.get('content-type')?.includes('application/json')) {
          return { error: t('sshUnavailableTitle'), missing: true }
        }
        const envelope = await response.json()
        if (envelope?.ok === true && envelope.value) return { value: envelope.value }
        return { error: envelope?.error?.message || t('sshUnavailable'), code: envelope?.error?.code }
      } catch {
        return { error: t(handle.signal.aborted ? 'sshTimeout' : 'sshUnavailable') }
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', cancel)
      }
    }

    const toolLabels = {
      running: 'sshToolsActive', installed: 'sshInstalled', notrunning: 'sshNotRunning',
      notinstalled: 'sshNotInstalled', unavailable: 'sshToolsOff',
    }
    const sshStates = {
      stopped: 'sshOffline', paused: 'sshOffline', unavailable: 'sshRuntime', tools: 'sshNoTools', 'no-address': 'sshNoAddress',
      unreachable: 'sshUnreachable', conflict: 'sshCollision', mismatch: 'sshMismatch',
      unknown: 'sshUnknown', changed: 'sshMoved', ready: 'sshReady',
    }
    const shortStates = { ...sshStates, mismatch: 'sshWrongKey', conflict: 'sshConflict',
      'no-address': 'sshNoIp', tools: 'sshOffline', unavailable: 'sshOffline' }
    const endpointText = (host, port) => (host?.includes(':') ? '[' + host + ']' : host) + ':' + port

    // The ordinary seven-second list refresh never initiates an SSH handshake.
    // These independent reads cannot hold up the VM controls.
    function useSshOverview(vms, tRef) {
      const [links, setLinks] = useState({})
      const [tools, setTools] = useState({})
      const [checks, setChecks] = useState({})
      const [unavailable, setUnavailable] = useState(false)
      const [revision, setRevision] = useState(0)
      const runningKeys = vms.filter(vm => vm.sshKey && vm.state === 'running').map(vm => vm.sshKey).sort().join(',')
      useEffect(() => {
        const keys = vms.map(vm => vm.sshKey).filter(Boolean)
        if (!keys.length) {
          setLinks({})
          setChecks({})
          return
        }
        const handle = new AbortController()
        const { signal } = handle
        const refresh = async () => {
          const result = {}
          for (let i = 0; i < keys.length; i += 1024) {
            const reply = await vaultRequest({ action: 'list', keys: keys.slice(i, i + 1024) }, tRef.current, signal, 4000)
            if (signal.aborted) return
            if (!Array.isArray(reply.value?.links)) {
              // A slow badge request must not unmount an in-progress Vault form.
              // Clear privileged data immediately on lock, auth failure or unload.
              if (reply.missing || ['locked', 'denied', 'compat-disabled', 'missing'].includes(reply.code)) {
                setLinks({})
                setUnavailable(true)
              }
              setChecks({})
              return
            }
            for (const link of reply.value.links) result[link.key] = link
          }
          setUnavailable(false)
          setLinks(result)
        }
        refresh()
        const running = new Set(runningKeys.split(','))
        setChecks(previous => Object.fromEntries(Object.entries(previous)
          .filter(([key, row]) => running.has(key) && Date.now() - row.at < 60000)))
        return () => handle.abort()
      }, [vms, revision])

      // A long Tools read should survive unrelated VM list refreshes. Update
      // progressively instead of waiting for the last VM in a large inventory.
      useEffect(() => {
        const handle = new AbortController()
        const { signal } = handle
        const running = runningKeys ? runningKeys.split(',') : []
        let timer
        setTools(old => Object.fromEntries(Object.entries(old).filter(([key]) => running.includes(key))))
        const readTools = async () => {
          if (document.visibilityState === 'hidden') {
            timer = setTimeout(readTools, 7000)
            return
          }
          for (let i = 0; i < running.length; i += 12) {
            const keys = running.slice(i, i + 12)
            const reply = await call('sshTools', { keys }, tRef.current, signal)
            if (signal.aborted) return
            const chunk = Object.fromEntries(keys.map(key => [key, 'unavailable']))
            if (Array.isArray(reply.value)) for (const row of reply.value) chunk[row.key] = row.tools
            setTools(old => ({ ...old, ...chunk }))
          }
          if (!signal.aborted) timer = setTimeout(readTools, 30000)
        }
        if (running.length) readTools()
        return () => { handle.abort(); clearTimeout(timer) }
      }, [runningKeys, revision])

      const remember = (key, link, report) => {
        if (!key) return
        setChecks(old => ({ ...old, [key]: { at: Date.now(), revision: link?.revision, state: report?.state } }))
        if (report?.tools) setTools(old => ({ ...old, [key]: report.tools }))
      }
      return { links, tools, checks, unavailable, remember, refresh: () => setRevision(n => n + 1) }
    }
    function SshStatus({ vm, overview }) {
      const t = useT()
      const key = vm.sshKey
      const link = overview.links[key]
      const running = vm.state === 'running'
      if (!key || (!link && !running)) return null
      const row = overview.checks[key]
      const checked = running && link && row?.revision === link.revision && row.state && Date.now() - row.at < 60000
      const state = link?.instance !== vm.sshInstance ? 'sshRelink' : !running ? 'sshOffline'
        : checked ? shortStates[row.state] : 'sshIdle'
      const color = state === 'sshReady' ? C.ok : state === 'sshWrongKey' ? C.bad
        : ['sshMoved', 'sshConflict', 'sshRelink'].includes(state) ? C.warn : undefined
      const tools = running ? t(toolLabels[overview.tools[key]] ?? 'sshIdle') : t('sshNotRunning')
      return h('span', { className: 'vm-stat vm-ssh', title: checked ? t('sshLastCheck', { time: formatClock(row.at) }) : undefined },
        link && h('span', { style: { color } }, 'SSH ', link.alias, ' · ', t(state ?? 'sshIdle'), ' · '),
        'Tools ', tools)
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

    /** 状态点颜色：未验证的状态用警示色，不冒充确定的运行/关机。 */
    function vmStateColor(vm) {
      return vm?.stateVerified === false ? C.warn : (STATE_COLOR[vm?.state] ?? STATE_COLOR.unknown)
    }

    /** 虚拟机状态文案：vmrun 查询失败时保留并显示验证结果，推断值只作为「可能」展示。 */
    function vmStateLabel(vm, t) {
      if (vm?.stateVerified === false) {
        const observed = vm.observed && vm.observed !== 'unknown' ? t('stateObserved', { state: stateLabel(vm.observed, t) }) : ''
        return [t('stateUnverified'), observed].filter(Boolean).join(' · ')
      }
      return stateLabel(vm?.state, t)
    }

    // 与设置页共用 SECTION_ID，由宿主在导航按钮内按当前字号和前景色绘制。
    function VmSettingsIcon({ size = 16 } = {}) {
      return h('svg', {
        viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
        style: { display: 'block', flex: 'none' },
      }, h('rect', { x: 2, y: 3.5, width: 20, height: 14.5, rx: 2.5 }),
      h('path', { d: 'M8 21h8M12 18v3' }),
      h('path', { d: 'M10 7.3v6.9l5.7-3.45Z', fill: 'currentColor', strokeWidth: 1 }))
    }

    const GLYPHS = {
      back: 'M20 12H4m7-7-7 7 7 7',
      next: 'M9 6l6 6-6 6',
      locked: 'M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3m-4 4v3',
      clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2',
      history: 'M3 19h18M4 15l5-6 5 4 6-9',
      drive: 'M3 14 6 4h12l3 10v6H3ZM3 14h18M7 17h1',
      network: 'M9 3h6v5H9zM3 16h6v5H3zM15 16h6v5h-6zM12 8v4m-6 4v-4h12v4',
      tools: 'M15 4a5 5 0 0 0-6 6l-6 6a3 3 0 0 0 5 4l6-6a5 5 0 0 0 6-6l-4 3-4-4z',
      refresh: 'M20 10A8 8 0 0 0 6.5 6L4 9m0-5v5h5m-5 5a8 8 0 0 0 13.5 4l2.5-3m0 5v-5h-5',
      settings: 'M10 2h4l.7 2.4 2.2 1.3 2.5-.5 2 3.6-1.7 1.9v2.6l1.7 1.9-2 3.6-2.5-.5-2.2 1.3L14 22h-4l-.7-2.4-2.2-1.3-2.5.5-2-3.6 1.7-1.9v-2.6L2.6 8.8l2-3.6 2.5.5 2.2-1.3L10 2Zm5.4 10a3.4 3.4 0 1 1-6.8 0 3.4 3.4 0 0 1 6.8 0Z',
      search: 'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0M16 16l5 5',
      plus: 'M5 12h14M12 5v14',
      filter: 'M3 6h3m5 0h10M3 17h10m5 0h3M11 6a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0M18 17a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0',
      select: 'M17 3H6Q3 3 3 6v12q0 3 3 3h12q3 0 3-3v-7M8 11l4 4 9-10',
      close: 'M6 6l12 12M18 6 6 18',
      up: 'M6 15l6-6 6 6',
      down: 'M6 9l6 6 6-6',
      more: 'M5 12h.02M12 12h.02M19 12h.02',
      external: 'M14 4h6v6M20 4 10 14M10 5H5v14h14v-5',
      snapshots: 'M3 7h4l1.5-3h7L17 7h4v13H3ZM16 13a4 4 0 1 1-8 0 4 4 0 1 1 8 0',
      power: 'M12 2v10m-5-7a9 9 0 1 0 10 0',
      ssh: 'M4 5l7 7-7 7m9 0h7',
      folder: 'M2 19V5h7l2 2h11v12Z',
      remove: 'M3 6h18M9 6V3h6v3m-9 0 1 15h10l1-15m-8 4v7m4-7v7',
      info: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 11v5M12 8h.01',
    }

    const glyph = (name, size = 16) => h('svg', {
      width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
      strokeWidth: name === 'more' ? 3.8 : 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
      'aria-hidden': true, style: { flex: 'none' },
    }, h('path', { d: GLYPHS[name] }))

    // guestOS 使用 VMX 短名（open-vm-tools 的 GUEST_OS_KEY_MAP）。
    // 这里只决定显示，不能用上次启动留下的 Tools 数据决定执行哪一种客户机命令。
    const LINUX_SYSTEMS = [
      [/^kali(?:(?:gnu)?linux|rolling|$)/, 'kali', 'Kali Linux'],
      [/^(?:linuxmint|mintlinux|mint$)/, 'mint', 'Linux Mint'],
      [/^ubuntu/, 'ubuntu', 'Ubuntu'],
      [/^debian/, 'debian', 'Debian'],
      [/^centos/, 'centos', 'CentOS'],
      [/^rocky/, 'rocky', 'Rocky Linux'],
      [/^alma(?:linux|$)/, 'alma', 'AlmaLinux'],
      [/^redhat(?:linux)?$/, 'redhat', 'Red Hat Linux'],
      [/^(?:rhel|redhatenterprise)/, 'redhat', 'Red Hat Enterprise Linux'],
      [/^fedora/, 'fedora', 'Fedora'],
      [/^oraclelinux/, 'oracle', 'Oracle Linux'],
      [/^amazonlinux/, 'amazon', 'Amazon Linux'],
      [/^opensuse/, 'opensuse', 'openSUSE'],
      [/^(?:sles|sled|suselinuxenterprise)/, 'suse', 'SUSE Linux Enterprise'],
      [/^suse/, 'suse', 'SUSE Linux'],
      [/^(?:vmware)?photon/, 'photon', 'Photon OS'],
      [/^flatcar/, 'flatcar', 'Flatcar'],
      [/^coreos/, 'coreos', 'CoreOS'],
      [/^arch(?:linux|$)/, 'arch', 'Arch Linux'],
      [/^alpine/, 'alpine', 'Alpine Linux'],
      [/^(?:open)?kylin/, 'kylin', 'Kylin Linux'],
      [/^asianux/, 'asianux', 'Asianux'],
      [/^miraclelinux/, 'miracle', 'MIRACLE LINUX'],
      [/^pardus/, 'pardus', 'Pardus'],
      [/^prolinux/, 'prolinux', 'ProLinux'],
      [/^fusionos/, 'fusionos', 'FusionOS'],
      [/^mandrake/, 'mandriva', 'Mandrake Linux'],
      [/^mandriva/, 'mandriva', 'Mandriva Linux'],
      [/^turbolinux/, 'turbo', 'Turbolinux'],
      [/^nld\d*$/, 'novell', 'Novell Linux Desktop'],
      [/^oes\d*$/, 'novell', 'Open Enterprise Server'],
      [/^sjds$/, 'java', 'Sun Java Desktop System'],
      [/^(?:linux|genericlinux|other(?:\d+x?)?linux|gnulinux)$/, 'linux', 'Linux'],
    ]
    const NON_LINUX_SYSTEMS = [
      [/^(?:winhyperv|hyperv)$/, 'hyperv', 'Microsoft Hyper-V'],
      [/^win2000.*serv/, 'server', 'Windows 2000 Server'],
      [/^winnet/, 'server', 'Windows Server 2003'],
      [/^(?:longhorn|winlonghorn|winserver2008)/, 'server', 'Windows Server 2008'],
      [/^windows7srv$/, 'server', 'Windows Server 2008 R2'],
      [/^windows8srv$/, 'server', 'Windows Server 2012'],
      [/^(?:windows9srv|windows2016srv)$/, 'server', 'Windows Server 2016'],
      [/^windows2019srv$/, 'server', 'Windows Server 2019'],
      [/^(?:windows2019srvnext|windows2022srv)$/, 'server', 'Windows Server 2022'],
      [/^(?:windows2022srvnext|windows2025srv)$/, 'server', 'Windows Server 2025'],
      [/^(?:win(?:dows)?server|windows\d+srv)/, 'server', 'Windows Server'],
      [/^(?:winxp|whistler)/, 'winClassic', 'Windows XP'],
      [/^winvista/, 'winClassic', 'Windows Vista'],
      [/^windows7$/, 'winClassic', 'Windows 7'],
      [/^windows8$/, 'winModern', 'Windows 8.x'],
      [/^windows(?:9|10)$/, 'winModern', 'Windows 10'],
      [/^windows11$/, 'windows', 'Windows 11'],
      [/^(?:win(?:\d|me|nt)|nt4)/, 'winClassic', 'Windows'],
      [/^windows/, 'windows', 'Windows'],
      [/^(?:darwin|macos|osx)/, 'macos', 'macOS'],
      [/^freebsd/, 'freebsd', 'FreeBSD'],
      [/^openbsd/, 'bsd', 'OpenBSD'],
      [/^netbsd/, 'bsd', 'NetBSD'],
      [/^bsd$/, 'bsd', 'BSD'],
      [/^(?:solaris|sunos|oraclesolaris)/, 'solaris', 'Solaris'],
      [/^(?:vmkernel|(?:vmware)?esx)/, 'esxi', 'VMware ESXi'],
      [/^crx(?:pod|sys)/, 'crx', 'VMware CRX'],
      [/^netware/, 'novell', 'Novell NetWare'],
      [/^(?:ms)?dos$/, 'dos', 'DOS'],
      [/^os2/, 'os2', 'OS/2'],
      [/^ecomstation/, 'ecs', 'eComStation'],
      [/^openserver/, 'sco', 'SCO OpenServer'],
      [/^unixware/, 'unixware', 'UnixWare'],
    ]

    function guestSystem(vm) {
      const raw = String(vm.guestOS || '').trim()
      const key = raw.toLowerCase().replace(/^(?:arm|arm64|aarch64|riscv)-/, '')
        .replace(/[-_](?:32|64)$/, '').replace(/[-_ ./]/g, '')
      // “other” 在老版本的 guestFamily 中会被归到 BSD，不能据此显示 BSD。
      const keyOrFamily = key || vm.guestFamily
      const fixed = NON_LINUX_SYSTEMS.find(([pattern]) => pattern.test(keyOrFamily))
      const configured = LINUX_SYSTEMS.find(([pattern]) => pattern.test(keyOrFamily))
      // Kali 等衍生版常复用 Debian 的配置类型。忽略过期的跨系统记录和笼统的 Linux 名称。
      const distro = String(vm.guestDistro || '').toLowerCase().replace(/[-_ ./]/g, '')
      const detected = !fixed && key !== 'vmwareencrypted' && distro &&
        LINUX_SYSTEMS.find(([pattern, icon]) => icon !== 'linux' && pattern.test(distro))
      const match = fixed || detected || configured
      const icon = match?.[1] ?? (vm.guestFamily === 'linux' ? 'linux' : 'other')
      const label = match?.[2] ?? (icon === 'linux' ? 'Linux' : '')
      const title = label && raw && label.toLowerCase() !== raw.toLowerCase() ? label + ' · ' + raw : label || raw
      return { icon, title, reported: detected && raw && detected !== configured ? label : '' }
    }

    // 所有图案只创建一次，按 32 × 32 绘制。不从客户机字段生成 URL、SVG 或 HTML。
    function guestArtwork() {
      const path = (fill, d) => h('path', { fill, d })
      const disk = (fill, r = 15) => h('circle', { fill, cx: 16, cy: 16, r })
      const group = (...shapes) => h('g', null, ...shapes)
      const badge = (fill, code) => group(
        h('rect', { x: 1.5, y: 2, rx: 6, width: 29, height: 28, fill }),
        h('text', { x: 16, y: 16.8, fill: '#fff', fontFamily: 'Arial, sans-serif', fontWeight: 700,
          fontSize: code.length > 2 ? 11 : 15, textAnchor: 'middle', dominantBaseline: 'central' }, code))
      // 24 × 24 路径来自 Simple Icons 16.0.0（https://github.com/simple-icons/simple-icons/tree/16.0.0/icons）。
      const mark = (fill, d) => h('path', { fill, d, transform: 'translate(1 1) scale(1.25)' })
      const gecko = 'M10.724 0a12 12 0 0 0-9.448 4.623c1.464.391 2.5.727 2.81.832.005-.19.037-1.893.037-1.893s.004-.04.025-.06c.026-.026.065-.018.065-.018.385.056 8.602 1.274 12.066 3.292.427.25.638.517.902.786.958.99 2.223 5.108 2.359 5.957.005.033-.036.07-.054.083a5.177 5.177 0 0 1-.313.228c-.82.55-2.708 1.872-5.13 1.656-2.176-.193-5.018-1.44-8.445-3.699.336.79.668 1.58 1 2.371.497.258 5.287 2.7 7.651 2.651 1.904-.04 3.941-.968 4.756-1.458 0 0 .179-.108.257-.048.085.066.061.167.041.27-.05.234-.164.66-.242.863l-.065.165c-.093.25-.183.482-.356.625-.48.436-1.246.784-2.446 1.305-1.855.812-4.865 1.328-7.66 1.31-1.001-.022-1.968-.133-2.817-.232-1.743-.197-3.161-.357-4.026.269A12 12 0 0 0 10.724 24a12 12 0 0 0 12-12 12 12 0 0 0-12-12zM13.4 6.963a3.503 3.503 0 0 0-2.521.942 3.498 3.498 0 0 0-1.114 2.449 3.528 3.528 0 0 0 3.39 3.64 3.48 3.48 0 0 0 2.524-.946 3.504 3.504 0 0 0 1.114-2.446 3.527 3.527 0 0 0-3.393-3.64zm-.03 1.035a2.458 2.458 0 0 1 2.368 2.539 2.43 2.43 0 0 1-.774 1.706 2.456 2.456 0 0 1-1.762.659 2.461 2.461 0 0 1-2.364-2.542c.02-.655.3-1.26.777-1.707a2.419 2.419 0 0 1 1.756-.655zm.402 1.23c-.602 0-1.087.325-1.087.727 0 .4.485.725 1.087.725.6 0 1.088-.326 1.088-.725 0-.402-.487-.726-1.088-.726Z'
      return {
        kali: group(disk('#3475bd'), h('g', { transform: 'translate(3 3.8) scale(.78)', stroke: '#fff',
          strokeWidth: .62, strokeLinejoin: 'round' }, mark('#fff', 'M12.778 5.943s-1.97-.13-5.327.92c-3.42 1.07-5.36 2.587-5.36 2.587s5.098-2.847 10.852-3.008zm7.351 3.095l.257-.017s-1.468-1.78-4.278-2.648c1.58.642 2.954 1.493 4.021 2.665zm.42.74c.039-.068.166.217.263.337.004.024.01.039-.045.027-.005-.025-.013-.032-.013-.032s-.135-.08-.177-.137c-.041-.057-.049-.157-.028-.195zm3.448 8.479s.312-3.578-5.31-4.403a18.277 18.277 0 0 0-2.524-.187c-4.506.06-4.67-5.197-1.275-5.462 1.407-.116 3.087.643 4.73 1.408-.007.204.002.385.136.552.134.168.648.35.813.445.164.094.691.43 1.014.85.07-.131.654-.512.654-.512s-.14.003-.465-.119c-.326-.122-.713-.49-.722-.511-.01-.022-.015-.055.06-.07.059-.049-.072-.207-.13-.265-.058-.058-.445-.716-.454-.73-.009-.016-.012-.031-.04-.05-.085-.027-.46.04-.46.04s-.575-.283-.774-.893c.003.107-.099.224 0 .469-.3-.127-.558-.344-.762-.88-.12.305 0 .499 0 .499s-.707-.198-.82-.85c-.124.293 0 .469 0 .469s-1.153-.602-3.069-.61c-1.283-.118-1.55-2.374-1.43-2.754 0 0-1.85-.975-5.493-1.406-3.642-.43-6.628-.065-6.628-.065s6.45-.31 11.617 1.783c.176.785.704 2.094.989 2.723-.815.563-1.733 1.092-1.876 2.97-.143 1.878 1.472 3.53 3.474 3.58 1.9.102 3.214.116 4.806.942 1.52.84 2.766 3.4 2.89 5.703.132-1.709-.509-5.383-3.5-6.498 4.181.732 4.549 3.832 4.549 3.832zM12.68 5.663l-.15-.485s-2.484-.441-5.822-.204C3.37 5.211 0 6.38 0 6.38s6.896-1.735 12.68-.717Z'))),
        mint: mark('#64a531', 'M5.438 5.906v8.438c0 2.06 1.69 3.75 3.75 3.75h5.625c2.06 0 3.75-1.69 3.75-3.75V9.656a2.827 2.827 0 0 0-2.813-2.812 2.8 2.8 0 0 0-1.875.737A2.8 2.8 0 0 0 12 6.844a2.827 2.827 0 0 0-2.812 2.812v4.688h1.875V9.656c0-.529.408-.937.937-.937s.938.408.938.937v4.688h1.875V9.656c0-.529.408-.937.937-.937s.938.408.938.937v4.688a1.86 1.86 0 0 1-1.875 1.875H9.188a1.86 1.86 0 0 1-1.875-1.875V5.906ZM12 0C5.384 0 0 5.384 0 12s5.384 12 12 12 12-5.384 12-12S18.616 0 12 0m0 1.875A10.11 10.11 0 0 1 22.125 12 10.11 10.11 0 0 1 12 22.125 10.11 10.11 0 0 1 1.875 12 10.11 10.11 0 0 1 12 1.875'),
        arch: mark('#1793d1', 'M11.39.605C10.376 3.092 9.764 4.72 8.635 7.132c.693.734 1.543 1.589 2.923 2.554-1.484-.61-2.496-1.224-3.252-1.86C6.86 10.842 4.596 15.138 0 23.395c3.612-2.085 6.412-3.37 9.021-3.862a6.61 6.61 0 01-.171-1.547l.003-.115c.058-2.315 1.261-4.095 2.687-3.973 1.426.12 2.534 2.096 2.478 4.409a6.52 6.52 0 01-.146 1.243c2.58.505 5.352 1.787 8.914 3.844-.702-1.293-1.33-2.459-1.929-3.57-.943-.73-1.926-1.682-3.933-2.713 1.38.359 2.367.772 3.137 1.234-6.09-11.334-6.582-12.84-8.67-17.74zM22.898 21.36v-.623h-.234v-.084h.562v.084h-.234v.623h.331v-.707h.142l.167.5.034.107a2.26 2.26 0 01.038-.114l.17-.493H24v.707h-.091v-.593l-.206.593h-.084l-.205-.602v.602h-.091'),
        redhat: mark('#e4292b', 'M16.009 13.386c1.577 0 3.86-.326 3.86-2.202a1.765 1.765 0 0 0-.04-.431l-.94-4.08c-.216-.898-.406-1.305-1.982-2.093-1.223-.625-3.888-1.658-4.676-1.658-.733 0-.947.946-1.822.946-.842 0-1.467-.706-2.255-.706-.757 0-1.25.515-1.63 1.576 0 0-1.06 2.99-1.197 3.424a.81.81 0 0 0-.028.245c0 1.162 4.577 4.974 10.71 4.974m4.101-1.435c.218 1.032.218 1.14.218 1.277 0 1.765-1.984 2.745-4.593 2.745-5.895.004-11.06-3.451-11.06-5.734a2.326 2.326 0 0 1 .19-.925C2.746 9.415 0 9.794 0 12.217c0 3.969 9.405 8.861 16.851 8.861 5.71 0 7.149-2.582 7.149-4.62 0-1.605-1.387-3.425-3.887-4.512'),
        freebsd: mark('#d54135', 'M23.682 2.406c-.001-.149-.097-.187-.24-.189h-.25v.659h.108v-.282h.102l.17.282h.122l-.184-.29c.102-.012.175-.065.172-.18zm-.382.096v-.193h.13c.06-.002.145.011.143.089.005.09-.08.107-.153.103h-.12zM21.851 1.49c1.172 1.171-2.077 6.319-2.626 6.869-.549.548-1.944.044-3.115-1.128-1.172-1.171-1.676-2.566-1.127-3.115.549-.55 5.697-3.798 6.868-2.626zM1.652 6.61C.626 4.818-.544 2.215.276 1.395c.81-.81 3.355.319 5.144 1.334A11.003 11.003 0 0 0 1.652 6.61zm18.95.418a10.584 10.584 0 0 1 1.368 5.218c0 5.874-4.762 10.636-10.637 10.636C5.459 22.882.697 18.12.697 12.246.697 6.371 5.459 1.61 11.333 1.61c1.771 0 3.441.433 4.909 1.199-.361.201-.69.398-.969.574-.428-.077-.778-.017-.998.202-.402.402-.269 1.245.263 2.2.273.539.701 1.124 1.25 1.674.103.104.208.202.315.297 1.519 1.446 3.205 2.111 3.829 1.486.267-.267.297-.728.132-1.287.167-.27.35-.584.538-.927zm2.814-5.088c-.322 0-.584.266-.584.595s.261.595.584.595c.323 0 .584-.266.584-.595s-.261-.595-.584-.595zm0 1.087c-.252 0-.457-.22-.457-.492s.204-.492.457-.492c.252 0 .457.22.457.492s-.204.492-.457.492z'),
        opensuse: mark('#6ba827', gecko),
        suse: mark('#17a67b', gecko),

        windows: path('#1684df', 'M3 3h12v12H3zm14 0h12v12H17zM3 17h12v12H3zm14 0h12v12H17z'),
        winModern: path('#118ee4', 'M1 6l12-1.7V15H1zm13.5-2L31 1.6V15H14.5zM1 16.5h12v10.9L1 25.7Zm13.5 0H31V30l-16.5-2.4Z'),
        winClassic: group(path('#e85426', 'M7 5q5-3 11 0L15.5 15q-6-3-11 0Z'),
          path('#7dbd28', 'M19.5 5.7q6 3 11 0L28 15.7q-5 3-11 0Z'),
          path('#188dd5', 'M4 16.8q5-3 11 0L12.5 27q-6-3-11 0Z'),
          path('#ffbc18', 'M16.5 17.5q6 3 11 0L25 27.7q-5 3-11 0Z')),
        server: group(path('#1483d3', 'M2 3h28v17H2zM2 22h28v7H2z'),
          path('#fff', 'M10 6h5v5h-5zm7 0h5v5h-5zm-7 7h5v4h-5zm7 0h5v4h-5zM5 25h12v1.5H5zm19-.5h2.5V27H24z')),
        macos: path('currentColor', 'M22.7 1c.3 3-2.4 7.4-6.5 7.4C16 5 19.1 1.2 22.7 1ZM27.8 11c-5.6 3.7-4.7 10.2 1.1 12.6-1.4 3.4-4.1 7.7-7.2 7.3-2-.2-3.1-1.3-5.4-1.3-2.1 0-3.7 1.4-5.6 1.3C6.2 30.6.5 19 4.1 12.4 6.4 8.2 10.6 7.1 15 9.2c2.9 1.4 7.1-4.5 12.8 1.8Z'),
        centos: ['#a12d94', '#e9a814', '#2874a6', '#78a834'].map((fill, i) =>
          h('path', { key: i, fill, transform: `rotate(${i * 90} 16 16)`,
            d: 'M16 0l3.6 3.6h-7.2zm-5 4.8h4.4V14l-7-7Zm5.6 0H21l2.6 2.6-7 6.6ZM4.8 4.8h4.5L6.7 7.4l7.1 7.9h-9Z' })),
        ubuntu: h('g', { transform: 'rotate(-30 16 16)' },
          h('circle', { fill: '#e85420', cx: 16, cy: 16, r: 15 }),
          h('circle', { fill: 'none', stroke: '#fff', strokeWidth: 3, cx: 16, cy: 16, r: 7.9 }),
          ...[0, 120, 240].map(a => h('g', { key: a, transform: `rotate(${a} 16 16)`, stroke: '#e85420', strokeWidth: 1.2 },
            h('circle', { cx: 16, cy: 6.5, r: 2.9, fill: '#fff' }), h('path', { d: 'M16 20v7' })))),
        debian: path('#d61955', 'M21 31C8 29 2 19 5 10 7 3 14 0 21 3c8 3 9 11 4 16-4 4-11 3-13-2-2-5 2-9 6-8-3 0-6 4-4 7 2 4 7 4 9 0 3-5 0-11-6-11C11 5 7 10 8 17c0 6 6 12 13 14ZM17 14c1 2 3 1 4-1 0 3-3 5-4 1Z'),
        rocky: h('g', null, h('circle', { cx: 16, cy: 16, r: 14.5, fill: '#19ad8c' }),
          path('#fff', 'M3.2 22.9 16 10l9.5 9.5-4.2 4.2-5.3-5.3-9.3 9.3Z')),
        alma: ['#18b699', '#508acf', '#9b5bb5', '#e3415a', '#f68639', '#f5c343'].map((fill, i) =>
          h('path', { key: i, fill, transform: `rotate(${i * 60} 16 16)`,
            d: 'M15 7a3.35 3.35 0 1 1 6.1-3.1l2.8 5.4-3.4 5.9Z' })),
        fedora: group(path('#3977bc', 'M1 16a15 15 0 1 1 15 15H6a5 5 0 0 1-5-5Z'),
          h('path', { d: 'M15.7 20.4a4.5 4.5 0 1 1-4.5-4.5h9.7m-5.2 4.5v-9.6a4.5 4.5 0 0 1 7.8-3',
            fill: 'none', stroke: '#fff', strokeWidth: 3.1, strokeLinecap: 'round' })),
        oracle: h('rect', { x: 3.2, y: 7.9, width: 25.6, height: 16.2, rx: 8.1, fill: 'none', stroke: '#e83f31', strokeWidth: 4.4 }),
        amazon: group(disk('#233b56'),
          path('#fff', 'M10 10C10 4 22 3 22 10v7l1.3 2-3 2-1.7-1.7C14 23 9 21 9 16c0-4 4-5 9-5v-1c0-2.7-4-2.7-4.4.4Zm8 3.6c-3 0-5 .6-5 2.7 0 3.2 5 2.5 5-1.2Z'),
          path('#ffaf24', 'M6 21q10 6 19 1-8 9-19-1m16 0q3-1.6 5-.2l-1.9 4V22Z')),
        alpine: group(path('#1385ac', 'M8 2h16l8 14-8 14H8L0 16Z'),
          path('#fff', 'M3 21 13 9l3 3 3-4 10 13-10-9-2 2 4 6-8-7Z')),
        linux: group(
          h('path', { fill: '#202934', stroke: '#a5aeba', strokeWidth: .7,
            d: 'M16 1c5 0 6.4 3.5 6.5 9.6.1 4.7 5.5 7.1 5.5 13.5C28 29 21 30 16 30S4 29 4 24.1c0-6.4 5.4-8.8 5.5-13.5C9.6 4.5 11 1 16 1Z' }),
          path('#fff', 'M16 12c-6 0-11.8 16 0 16s6-16 0-16ZM11 9a2.2 3 0 1 0 4.4 0 2.2 3 0 1 0-4.4 0m5.6 0A2.2 3 0 1 0 21 9a2.2 3 0 1 0-4.4 0'),
          path('#202934', 'M13 9.5a1 1.6 0 1 0 2 0 1 1.6 0 1 0-2 0m4 0a1 1.6 0 1 0 2 0 1 1.6 0 1 0-2 0'),
          path('#ffb620', 'M11.4 13Q16 8 20.6 13L16 16ZM3 24l4-1.5 5 7-2 1.7-8-2Zm26 0-4-1.5-5 7 2 1.7 8-2Z')),
        esxi: h('g', { fill: 'none', strokeWidth: 3.6 },
          h('rect', { x: 3, y: 3, width: 17, height: 17, rx: 4.3, stroke: '#229cca' }),
          h('rect', { x: 12, y: 12, width: 17, height: 17, rx: 4.3, stroke: '#8fbd36' })),
        photon: group(disk('#2687bd'), path('#fff', 'M20 3 7 18h8l-3 11 13-16h-8Z')),
        solaris: group(disk('#f28d23', 7),
          ...Array.from({ length: 12 }, (_, i) => h('path', { key: i, fill: '#f28d23', d: 'M14 7 16 .5 18 7Z',
            transform: `rotate(${i * 30} 16 16)` }))),
        flatcar: group(disk('#317da9'), path('#fff', 'M9 8h15l-2 4H9Zm0 6h11l-2 4h-5v6H9Z')),
        dos: group(h('rect', { x: 1, y: 4, width: 30, height: 24, rx: 4, fill: '#30455f' }),
          path('#fff', 'M6 12l2-2 6 6-6 6-2-2 4-4zm9 8h10v2h-10Z')),
        kylin: badge('#d84931', 'K'),
        coreos: badge('#4283b6', 'Co'),
        asianux: badge('#b84e33', 'Ax'),
        miracle: badge('#1672ba', 'ML'),
        pardus: badge('#aa680e', 'P'),
        prolinux: badge('#465da4', 'PL'),
        fusionos: badge('#167e91', 'Fo'),
        mandriva: badge('#4077b5', 'M'),
        turbo: badge('#cf4133', 'TL'),
        novell: badge('#cf3632', 'N'),
        java: badge('#4e6c9c', 'JS'),
        hyperv: badge('#217cd3', 'HV'),
        crx: badge('#247995', 'CRX'),
        bsd: badge('#a45432', 'BSD'),
        os2: badge('#2b5da8', 'OS/2'),
        ecs: badge('#396c97', 'eC'),
        sco: badge('#106c94', 'SCO'),
        unixware: badge('#3d7498', 'UW'),
      }
    }

    const GUEST_ART = guestArtwork()
    function GuestIcon({ vm }) {
      const t = useT()
      const { icon, title, reported } = vm.system
      const label = title || t('unknownOs')
      const tooltip = reported ? t('lastGuestOs', { name: reported, id: vm.guestOS }) : label
      const shape = GUEST_ART[icon]
      return h('span', { className: 'vm-logo', role: 'img', 'aria-label': label, title: tooltip, 'data-os': icon,
        style: { flex: 'none', color: C.text } },
        shape ? h('svg', { width: 30, height: 30, viewBox: '0 0 32 32', 'aria-hidden': true, style: { display: 'block' } }, shape)
          : h(VmSettingsIcon, { size: 30 }))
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
    function DiagnosticsCard({ guard }) {
      const t = useT()
      const tRef = useRef(t)
      tRef.current = t
      const [state, setState] = useState({ status: 'loading', enabled: false, path: '', bytes: 0, entries: [], error: '' })
      const [busy, setBusy] = useState(false)
      const [cleared, setCleared] = useState(false)
      useLeaveGuard(guard, busy, false)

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

      return h('div', { className: 'vm-section' },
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
            disabled: busy || (!state.bytes && !state.entries.length),
            onClick: async () => { if (window.confirm(t('clearLogsAsk')) && await run('clearDiagnostics', {})) setCleared(true) },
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
      const [preview, setPreview] = useState(null)
      const [collapsed, setCollapsed] = useState([])
      const [busy, setBusy] = useState(false)
      useLeaveGuard(props.guard, busy, !!(name || note))

      const load = useCallback(async () => {
        const result = await call('snapshots', { id: entry.id }, t)
        setPreview(null)
        setCollapsed([])
        if (result.ok) setState({ status: 'ready', items: result.value.snapshots ?? [], revision: result.value.revision, error: '' })
        else setState({ status: 'ready', items: [], error: result.error })
      }, [entry.id])

      useEffect(() => { load() }, [load])

      const run = async (action, payload) => {
        setBusy(true)
        const result = await call(action, payload, t)
        await load()
        setBusy(false)
        if (!result.ok) {
          setState((s) => ({ ...s, error: result.error }))
          return false
        }
        props.onChanged(result.value?.message ?? '')
        return true
      }

      const tree = [], stack = [], counts = new Map()
      state.items.forEach((snapshot, i) => {
        const node = { ...snapshot, i, children: [] }
        counts.set(node.name, (counts.get(node.name) || 0) + 1)
        while (stack.length && stack.at(-1).depth >= (snapshot.depth || 0)) stack.pop()
        ;(stack.at(-1)?.children ?? tree).push(node)
        stack.push(node)
      })
      const branch = nodes => h('ul', { className: 'vm-branches' }, ...nodes.map(node => {
        const { i, name, children } = node
        const open = !collapsed.includes(i)
        const ambiguous = counts.get(name) > 1
        const locked = ambiguous || busy || props.readOnly
        const pick = action => setPreview({ action, i, protect: true, children: false })
        return h('li', { key: i },
          h('div', { className: 'vm-bar vm-snap' },
            children.length === 0 && h('span', { className: 'vm-leaf', 'aria-hidden': true }, '•'),
            children.length > 0 && h('button', { type: 'button', className: 'vm-btn vm-icon',
              'aria-expanded': open, 'aria-label': t(open ? 'snapshotCollapse' : 'snapshotExpand') + ' ' + name,
              onClick: () => setCollapsed(open ? [...collapsed, i] : collapsed.filter(n => n !== i)) }, open ? '▾' : '▸'),
            h('div', { className: 'vm-grow' },
              h('strong', null, name),
              node.current && h('span', { style: S.badge }, t('snapshotCurrent')),
              (node.note || node.createdAt) && h('div', { style: S.hint }, [node.note, node.createdAt && formatClock(node.createdAt)].filter(Boolean).join(' · ')),
              ambiguous && h('div', { style: S.error }, t('snapshotAmbiguous'))),
            h('button', { type: 'button', style: S.miniButton, disabled: locked, onClick: () => pick('snapshotRevert') }, t('snapshotRevert')),
            h('button', { type: 'button', style: { ...S.miniButton, ...S.danger }, disabled: locked, onClick: () => pick('snapshotDelete') }, t('snapshotDelete'))),
          preview?.i === i && impact,
          open && children.length > 0 && branch(children))
      }))
      let impact
      if (preview) {
        const { action, i, protect, children } = preview
        const target = state.items[i]
        const revert = action === 'snapshotRevert'
        let end = i + 1
        while (state.items[end]?.depth > target.depth) end++
        const count = end - i - 1
        const affected = state.items.slice(i, children ? end : i + 1)
        impact = h('div', { className: 'vm-tip vm-stack', role: 'group', 'aria-label': t(action) },
          h('strong', null, t(action) + ' · ' + target.name),
          revert && h('div', null, t('snapshotWarning')),
          (revert || count > 0) && h('label', { style: S.row },
            h('input', { type: 'checkbox', checked: revert ? protect : children, disabled: busy,
              onChange: e => setPreview({ ...preview, [revert ? 'protect' : 'children']: e.target.checked }) }),
            t(revert ? 'snapshotProtect' : 'snapshotBranch')),
          !revert && h('div', { style: S.error }, t('snapshotImpact', { count: affected.length }),
            h('div', { style: { maxHeight: 160, overflow: 'auto' } }, ...affected.map((s, n) =>
              h('div', { key: n }, '› '.repeat(Math.min(12, (s.depth || 0) - (target.depth || 0))), s.name, s.current && ' · ' + t('snapshotCurrent'))))),
          !revert && !children && count > 0 && h('span', null, t('snapshotRetain', { count })),
          h('div', { style: S.row },
            h('button', { type: 'button', className: 'vm-btn', disabled: busy, onClick: () => setPreview(null) }, t('cancel')),
            h('button', { type: 'button', className: 'vm-btn', disabled: busy || props.readOnly,
              style: !revert || !protect ? S.danger : S.primary, onClick: () => run(action, {
                id: entry.id, name: target.name, revision: state.revision, confirm: true, ...(revert ? { protect } : { children }),
              }) }, t('applySnapshot'))))
      }
      return h('div', { className: 'vm-stack' },
        h('div', { style: S.cardHead }, h('span', { style: S.name }, t('snapshots')),
          h('button', { type: 'button', style: S.miniButton, disabled: busy, onClick: async () => { setBusy(true); await load(); setBusy(false) } }, t('refresh'))),
        state.items.length ? branch(tree) : !state.error && h('div', { style: S.hint }, state.status === 'loading' ? t('loading') : t('snapshotEmpty')),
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

    // 与 lib/hardware.js 的单台虚拟机规格一致。内存滑块常用区间密，输入框按 VMX 的 MB 精确编辑。
    const MAX_VCPUS = 32
    const MAX_MEMORY_MB = 128 * 1024
    const MEMORY_STOPS = [
      4, 256, 512, 1024, 2048, 3072, 4096, 5120, 6144, 7168, 8192, 10240, 12288, 14336, 16384,
      20480, 24576, 28672, 32768, 40960, 49152, 57344, 65536, 81920, 98304, 114688, MAX_MEMORY_MB,
    ]
    const validCpu = n => Number.isInteger(n) && n >= 1 && n <= MAX_VCPUS
    const validMemory = n => Number.isInteger(n) && n >= 4 && n <= MAX_MEMORY_MB && n % 4 === 0

    function ResourceControl({ field, value, disabled, change }) {
      const t = useT()
      const memory = field === 'memoryMB'
      const label = t(memory ? 'memory' : 'cpus')
      const n = Number(value)
      const valid = memory ? validMemory(n) : validCpu(n)
      // 输入非预设内存时保留精确值，打开页面或单独改 CPU 不会把内存取整。
      const stops = memory && valid && !MEMORY_STOPS.includes(n)
        ? [...MEMORY_STOPS, n].sort((a, b) => a - b) : MEMORY_STOPS
      const ticks = memory ? [4, 4096, 8192, 16384, 32768, MAX_MEMORY_MB] : [1, 8, 16, 24, MAX_VCPUS]
      const min = memory ? 0 : 1
      const max = memory ? stops.length - 1 : MAX_VCPUS
      const position = v => memory ? stops.indexOf(v) : v
      const index = valid ? position(n) : n > (memory ? MAX_MEMORY_MB : MAX_VCPUS) ? max : min
      const percent = v => ((v - min) * 100 / (max - min)) + '%'
      const text = v => memory ? v + ' MB' : t('cores', { count: v })
      const tick = v => !memory ? v : v === 4 ? '4M' : v / 1024 + 'G'
      return h('div', { className: 'vm-resource' },
        h('div', { className: 'vm-bar' },
          h('span', { style: S.label }, t(memory ? 'memLabel' : 'cpus')),
          memory && valid && h('span', { className: 'vm-conversion' }, Number((n / 1024).toFixed(3)) + ' GiB'),
          h('span', { className: 'vm-grow' }),
          h('div', { className: 'vm-number' },
            h('input', { type: 'number', value, min: memory ? 4 : 1, max: memory ? MAX_MEMORY_MB : MAX_VCPUS,
              step: memory ? 4 : 1, disabled, 'aria-label': label, 'aria-invalid': !valid,
              onChange: e => change(e.target.value) }),
            h('span', { 'aria-hidden': true }, memory ? 'MB' : 'vCPU'))),
        h('input', { type: 'range', className: 'vm-slider', min, max, step: 1, value: index, disabled,
          'aria-label': t('sliderFor', { label }), 'aria-valuetext': text(memory ? stops[index] : index),
          style: { '--vm-progress': percent(index) },
          onChange: e => change(memory ? String(stops[Number(e.target.value)]) : e.target.value) }),
        h('div', { className: 'vm-ticks' }, ...ticks.map(v => h('button', {
          key: v, type: 'button', title: text(v), 'aria-label': t('setResource', { label, value: text(v) }),
          disabled, 'aria-pressed': n === v, onClick: () => change(String(v)),
          style: { left: percent(position(v)) },
        }, tick(v)))))
    }

    // 配置面板仅提交变化项，并区分需关机的 VMX 设置与可在线修改的登记信息。
    function ConfigPanel({ entry, readOnly, onChanged, onClose, guard }) {
      const t = useT()
      // 列表每 7 秒更新一次，编辑基线只在进入当前虚拟机时建立。
      const [initial] = useState(() => {
        const nic = entry.nics?.find(n => n.index === 0)
        return {
          guestMode: entry.guestProfile?.mode ?? 'inherit',
          guestAccount: entry.guestProfile?.username ?? '', guestRef: entry.guestProfile?.credentialRef ?? '',
          coresPerSocket: String(entry.coresPerSocket || 1),
          displayName: entry.name, cpus: String(entry.cpus || 1), memoryMB: String(entry.memoryMB || 1024),
          nicMode: nic?.connectionType ?? '', nicName: nic?.networkName ?? '', toolsSyncTime: entry.toolsSyncTime === true,
          notes: entry.notes ?? '', tags: (entry.tags ?? []).join(', '), credentialRef: entry.credentialRef ?? '',
        }
      })
      const [form, setForm] = useState(initial)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [networks, setNetworks] = useState([])
      const stopped = entry.state === 'stopped'
      const hardwareLocked = busy || readOnly || !stopped
      const custom = form.nicMode === 'custom'
      const patch = {}
      const tagsOf = value => value.split(',').map(tag => tag.trim()).filter(Boolean)
      const initialTags = tagsOf(initial.tags)
      for (const key of Object.keys(initial)) {
        if (key.startsWith('guest')) continue
        if (form[key] === initial[key] || (key === 'nicName' && !custom)) continue
        if (key === 'tags') {
          // 标签只比较解析后的值，避免只改逗号后的空格也提交一次变更。
          const nextTags = tagsOf(form.tags)
          if (nextTags.length !== initialTags.length || nextTags.some((tag, index) => tag !== initialTags[index])) {
            patch.tags = nextTags
          }
        } else if (['cpus', 'memoryMB', 'coresPerSocket'].includes(key)) patch[key] = Number(form[key])
        else patch[key] = form[key]
      }
      // 宿主只在 nicMode 存在时写入网络名。单改网络名也需要带上 custom。
      if (custom && ('nicMode' in patch || 'nicName' in patch)) {
        patch.nicMode = 'custom'
        patch.nicName = form.nicName.trim()
      }
      const bound = form.guestMode === 'bound'
      if (form.guestMode !== initial.guestMode || (bound && (form.guestAccount !== initial.guestAccount || form.guestRef !== initial.guestRef))) {
        patch.guestProfile = bound ? { mode: 'bound', username: form.guestAccount.trim(), credentialRef: form.guestRef.trim() } : { mode: form.guestMode }
      }
      const total = Number(form.cpus)
      const choices = validCpu(total) ? Array.from({ length: total }, (_, i) => i + 1).filter(n => !(total % n)) : []
      const cores = choices.filter(n => n <= Number(form.coresPerSocket)).at(-1) || 1
      if ('coresPerSocket' in patch) patch.coresPerSocket = cores
      const changed = Object.keys(patch)
      const editsVmx = changed.some(key => !['notes', 'tags', 'credentialRef', 'guestProfile'].includes(key))
      const invalid = bound && (!form.guestAccount.trim() || !form.guestRef.trim()) ? t('guestInvalid')
        : !stopped && editsVmx ? (entry.stateVerified === false ? t('stateUnverifiedPower') : t('configNeedsOff', { state: stateLabel(entry.state, t) }))
        : 'displayName' in patch && !form.displayName.trim() ? t('nameHint')
          : 'cpus' in patch && !validCpu(patch.cpus) ? t('cpuHint', { max: MAX_VCPUS })
            : 'memoryMB' in patch && !validMemory(patch.memoryMB) ? t('memoryHint', { max: MAX_MEMORY_MB })
              : 'nicName' in patch && !patch.nicName ? t('customHint') : ''
      const canSave = !readOnly && !busy && !invalid && changed.length > 0
      useLeaveGuard(guard, busy, changed.length > 0)
      useEffect(() => {
        if (!custom || hardwareLocked) return
        const controller = new AbortController()
        call('networks', {}, t, controller.signal).then(result => {
          if (result.ok && !controller.signal.aborted) setNetworks(result.value.networks ?? [])
        })
        return () => controller.abort()
      }, [custom, stopped, readOnly])
      const change = (key, value) => {
        setForm(current => ({ ...current, [key]: value }))
        setError('')
      }
      const update = key => event => change(key, event.target.type === 'checkbox' ? event.target.checked : event.target.value)
      const submit = async event => {
        event.preventDefault()
        if (!canSave) return
        setBusy(true)
        setError('')
        const result = await call('saveConfig', { id: entry.id, ...patch }, t)
        setBusy(false)
        if (!result.ok || result.value?.ok === false) {
          setError(result.error || result.value?.message || t('applyFailed'))
          return
        }
        onChanged(result.value?.message || t('saved'))
      }
      const field = (key, label, attrs = {}) => h(Field, { label: t(label) },
        h('input', { value: form[key], disabled: busy || readOnly, onChange: update(key), ...attrs }))
      return h('form', { className: 'vm-stack vm-editor', 'aria-label': t('configTitle'), onSubmit: submit },
        !stopped && h('div', { className: 'vm-tip' }, t('editOff')),
        h('section', { className: 'vm-section' },
          h('h4', null, t('vmIdentity')),
          h('div', { className: 'vm-fields' },
            field('displayName', 'displayName', { disabled: hardwareLocked }),
            field('tags', 'tagsLabel')),
          field('notes', 'notesLabel')),
        h('section', { className: 'vm-section' },
          h('h4', null, t('vmSpecs')),
          h('div', { className: 'vm-fields vm-resources' },
            ...['cpus', 'memoryMB'].map(key => h(ResourceControl, {
              key, field: key, value: form[key], disabled: hardwareLocked, change: value => change(key, value),
            }))),
          h('div', { className: 'vm-fields', role: 'group', 'aria-label': t('topology') },
            ...['cpuSockets', 'socketCores'].map((label, i) => h(Field, { key: label, label: t(label) },
              h('select', { value: String(i ? cores : total / cores), disabled: hardwareLocked || !choices.length,
                'aria-label': t(label), onChange: e => change('coresPerSocket', i ? e.target.value : String(total / Number(e.target.value))) },
              ...choices.map(n => h('option', { key: n, value: String(n) }, n)))))),
          h('div', { className: 'vm-fields' },
            h(Field, { label: t('networkInput') + ' · ' + t('nicMode') },
              h('select', { value: form.nicMode, disabled: hardwareLocked, onChange: update('nicMode') },
                !initial.nicMode && h('option', { value: '' }, t('unchanged')),
                h('option', { value: 'nat' }, t('nicNat')),
                h('option', { value: 'bridged' }, t('nicBridged')),
                h('option', { value: 'hostonly' }, t('nicHostonly')),
                h('option', { value: 'custom' }, t('nicCustom')))),
            custom && field('nicName', 'nicName', { list: 'dsh-vm-control-networks', disabled: hardwareLocked })),
          custom && h('datalist', { id: 'dsh-vm-control-networks' },
            ...networks.map(network => h('option', { key: network.name, value: network.name }))),
          h('label', { style: { ...S.row, flexDirection: 'row' } },
            h('input', { type: 'checkbox', checked: form.toolsSyncTime, disabled: hardwareLocked, onChange: update('toolsSyncTime') }),
            t('toolsSync'))),
        h('section', { className: 'vm-section' },
          h('h4', null, t('guestAccess')),
          h(Field, { label: t('guestMode') },
            h('select', { value: form.guestMode, disabled: busy || readOnly, onChange: update('guestMode') },
              h('option', { value: 'inherit' }, t('guestInherit')),
              h('option', { value: 'bound' }, t('guestBound')),
              h('option', { value: 'disabled' }, t('guestOff')))),
          bound && h('div', { className: 'vm-fields' },
            field('guestAccount', 'guestAccount', { autoComplete: 'off', maxLength: 256 }),
            field('guestRef', 'guestRef', { autoComplete: 'off', maxLength: 256 })),
          bound && h('span', { style: S.hint }, t('guestProfileHint'))),
        h('details', null,
          h('summary', null, t('vmExtras')),
          h(Field, { label: t('credentialRef'), hint: t('credentialRefHint') },
            h('input', { value: form.credentialRef, disabled: busy || readOnly, onChange: update('credentialRef'), autoComplete: 'off' }))),
        (invalid || error) && h('div', { role: 'alert', style: S.error }, invalid || error),
        editsVmx && stopped && h('div', { style: S.meta }, t('configHint')),
        h('div', { className: 'vm-bar vm-submit' },
          h('button', { type: 'button', className: 'vm-btn', disabled: busy, onClick: onClose }, t('cancel')),
          h('button', { type: 'submit', 'data-variant': 'primary', className: 'vm-btn', style: S.primary, disabled: !canSave },
            busy ? t('busy') : t('saveChanges'))))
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

      useLeaveGuard(props.guard, busy, false)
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

    // Without Vault only a copyable command is available. For new records the
    // vault's own editor receives a white-listed seed, then submits directly.
    function SshImportPanel({ entry, knownHost = '', editor, candidates, guard, onClose, onDone }) {
      const t = useT()
      const planKey = [entry.id, entry.sshInstance, knownHost].join('\n')
      const [plan, setPlan] = useState(null)
      const [error, setError] = useState('')
      const [copied, setCopied] = useState(false)
      const tRef = useRef(t)
      tRef.current = t
      useEffect(() => {
        const handle = new AbortController()
        setPlan(null)
        setError('')
        setCopied(false)
        call('sshPlan', { id: entry.id, host: knownHost }, tRef.current, handle.signal).then(result => {
          if (handle.signal.aborted) return
          if (!result.ok) return setError(result.error)
          const next = result.value.plan
          const seed = Object.fromEntries(SSH_SEED_FIELDS.map(field => [field, next[field]]))
          setPlan({ key: planKey, seed, allowed: next.importAllowed === true })
        })
        return () => handle.abort()
      }, [planKey])
      if (plan?.key !== planKey) return h('span', { style: error ? S.error : S.meta }, error || t('sshChecking'))
      const { seed } = plan
      if (editor && plan.allowed) return h(editor, {
        key: planKey, vm: { key: entry.sshKey, instance: entry.sshInstance, name: entry.name, seed, guard },
        entries: candidates, onCancel: onClose, onDone,
      })
      const host = seed.host.trim()
      const user = seed.username.trim()
      const port = Number(seed.port)
      const valid = /^[a-zA-Z0-9_:][a-zA-Z0-9_.:-]*$/.test(host) && (!user || /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(user))
        && Number.isInteger(port) && port > 0 && port <= 65535
      const command = valid ? 'ssh' + (port === 22 ? '' : ' -p ' + port) + ' ' + (user ? user + '@' : '') + host : ''
      const copy = async () => {
        try { await navigator.clipboard.writeText(command); setCopied(true) }
        catch { setError(t('sshCopyFailed')) }
      }
      return h('div', { style: S.form },
        h('div', { style: S.fields },
          ...[['alias', 'sshAlias'], ['host', 'sshHost'], ['port', 'sshPort'], ['username', 'sshUsername']].map(([key, label]) =>
            h(Field, { key, label: t(label) }, h('input', {
              style: S.input, value: seed[key], onChange: event => {
                setPlan({ ...plan, seed: { ...seed, [key]: event.target.value } })
                setCopied(false)
              },
            })))),
        h('code', { style: { overflowWrap: 'anywhere' } }, command || '—'),
        h('div', { style: S.row },
          h('button', { type: 'button', style: S.button, disabled: !command, onClick: copy }, t(copied ? 'sshCopied' : 'sshCopy')),
          h('span', { style: S.hint }, error || t('sshCopyHint'))))
    }

    function SshReport({ report, run, writable, busy }) {
      const t = useT()
      const { state, changed, identity, source, port, oldHost, address, review } = report
      const color = state === 'ready' ? C.ok : ['mismatch', 'conflict'].includes(state) ? C.bad : C.warn
      const rows = [
        changed && [t('sshOld'), endpointText(oldHost, port)],
        address && [t(source === 'static' ? 'sshStatic' : 'sshFromTools'), endpointText(address, port)],
        report.tools && [t('toolsState'), t(toolLabels[report.tools] ?? 'sshToolsOff')],
        identity && [t('sshFingerprints'), t(identity === 'verified' ? 'sshReady' : identity === 'mismatch' ? 'sshWrongKey' : 'sshUnknown')],
      ].filter(Boolean)
      const prompt = state === 'unknown' ? t(changed ? 'sshNoProof' : 'sshManual')
        : state === 'changed' && !review && writable ? t(report.rotation ? 'sshRotation' : 'sshNeedsCheck') : ''
      const label = report.opened ? 'sshOpened' : state === 'ready' ? 'sshReachable' : sshStates[state] ?? 'sshUnavailable'
      return h('div', { className: 'vm-tip vm-ssh-report', role: 'status' },
        h('strong', { style: { color } }, t(label)),
        rows.length > 0 && h('div', { className: 'vm-detail' }, ...rows.flatMap(([name, value]) => [
          h('span', { key: name, style: S.label }, name), h('span', { key: name + '-v' }, value),
        ])),
        report.fingerprint && h('code', null, report.fingerprint),
        (state === 'mismatch' || (state === 'unknown' && !report.fingerprint)) && ['known', 'scanned'].flatMap(group =>
          (report[group] ?? []).map(row => h('code', { key: group + row.fingerprint },
            t(group === 'known' ? 'sshKnown' : 'sshObserved'), ' · ', row.type, ' ', row.fingerprint))),
        prompt && h('div', { style: S.hint }, prompt),
        writable && review && ['changed', 'unknown'].includes(state) && h('div', { style: S.row },
          h('button', { type: 'button', style: { ...S.button, ...S.primary }, disabled: !!busy,
            onClick: () => run(changed ? 'update' : 'trust') }, t(changed ? 'sshUpdate' : 'sshTrust'))))
    }

    function SshPanel({ entry, overview, guard, getEditor, start, compact = false }) {
      const t = useT()
      const key = entry.sshKey
      const instance = entry.sshInstance
      const running = entry.state === 'running'
      const [view, setView] = useState(null)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [report, setReport] = useState(null)
      const [choice, setChoice] = useState('')
      const [mode, setMode] = useState('')
      const [busy, setBusy] = useState('load')
      const [epoch, reload] = useState(0)
      const [missing, setMissing] = useState(false)
      const active = useRef(null)
      const tRef = useRef(t)
      tRef.current = t
      const revision = overview.links[key]?.revision
      const observed = useRef(revision)
      const current = view?.key === key && view?.instance === instance ? view : null
      const link = current?.link
      const writable = current?.writable && !entry.readOnly
      const changing = ['link', 'unlink', 'trust', 'update', 'connect'].includes(busy)
      useLeaveGuard(mode === 'create' || compact ? null : guard, changing, false)
      useEffect(() => {
        const handle = new AbortController()
        setView(null)
        setBusy('load')
        setError('')
        setChoice('')
        setReport(null)
        setMode('')
        setMissing(false)
        vaultRequest({ action: 'view', key }, tRef.current, handle.signal, 6000).then(result => {
          if (handle.signal.aborted) return
          setBusy('')
          if (result.error) {
            setMissing(!!result.missing)
            return setError(result.error)
          }
          if (result.value.key !== key || result.value.instance !== instance) return setError(tRef.current('sshUpdated'))
          setView(result.value)
        })
        return () => {
          handle.abort()
          active.current?.abort()
          active.current = null
        }
      }, [key, instance, epoch])
      useEffect(() => {
        if (!running) setReport(null)
      }, [running])
      useEffect(() => {
        if (overview.unavailable && current) {
          active.current?.abort()
          setView(null)
          setReport(null)
          setMode('')
          setError(tRef.current('sshUnavailable'))
        } else if (!busy && mode !== 'create' && observed.current !== revision) {
          observed.current = revision
          if (current && revision !== link?.revision) reload(n => n + 1)
        }
      }, [revision, overview.unavailable, busy, mode])

      const changed = (message) => {
        setNotice(message)
        setReport(null)
        setMode('')
        setView(null)
        overview.remember(key, null, null)
        overview.refresh()
        reload(value => value + 1)
      }
      if (mode === 'create' && current && writable && !link) {
        return h(SshImportPanel, {
          key, entry, candidates: current.candidates, editor: getEditor?.(), guard,
          onClose: () => setMode(''), onDone: host => changed(t('sshLinked', { alias: host.alias })),
        })
      }
      const target = current?.candidates.find(row => row.target === choice)
      const cancel = () => {
        active.current?.abort()
        active.current = null
        setBusy('')
        setNotice(t('sshCancelled'))
      }
      const run = async action => {
        if (busy || !current || active.current) return
        const prompts = { link: 'sshConfirmLink', unlink: 'sshConfirmUnlink', update: 'sshConfirmUpdate',
          trust: 'sshConfirmTrust', connect: 'sshConfirmConnect' }
        const confirm = !!prompts[action]
        if (confirm) {
          const lines = [t(prompts[action]), entry.name, link && link.alias + ' · ' + endpointText(link.host, link.port),
            action === 'link' && target && '→ ' + target.alias + ' · ' + endpointText(target.host, target.port),
            action === 'update' && '→ ' + endpointText(report.address, report.port),
            ['update', 'trust'].includes(action) && report.fingerprint]
          if (!window.confirm(lines.filter(Boolean).join('\n'))) return
        }
        const controller = new AbortController()
        const { signal } = controller
        active.current = controller
        setBusy(action)
        setError('')
        setNotice('')
        setReport(null)
        try {
          if (action === 'start') {
            if (!await start() || signal.aborted) return
            setBusy('wait')
          }
          const wait = action === 'start' || action === 'wait'
          const result = await vaultRequest({
            action: wait ? 'check' : action, key, instance, revision: link?.revision ?? '',
            ...(confirm ? { confirm } : {}), ...(wait ? { wait } : {}),
            ...(action === 'link' ? { target: choice } : {}),
            ...(['update', 'trust'].includes(action) ? { review: report.review } : {}),
          }, t, signal, wait ? 125000 : 50000)
          if (signal.aborted) return
          if (result.error) {
            overview.remember(key, null, null)
            if (result.missing || ['locked', 'denied', 'missing', 'compat-disabled'].includes(result.code)) setView(null)
            if (result.code === 'stale') overview.refresh()
            setError(result.error)
            return
          }
          const value = result.value
          if (['check', 'connect', 'start', 'wait'].includes(action)) {
            setReport(value)
            overview.remember(key, link, value)
          } else {
            changed(action === 'trust' ? t('sshTrusted') : action === 'update' ? t('sshChanged')
              : action === 'unlink' ? t('sshUnlinkedDone') : t('sshLinked', { alias: value.link.alias }))
          }
        } finally {
          if (active.current === controller) {
            active.current = null
            setBusy('')
          }
        }
      }
      const button = (label, click, disabled, primary) => h('button', {
        type: 'button', disabled: !!busy || disabled, style: primary ? { ...S.button, ...S.primary } : S.button, onClick: click,
      }, t(label))
      const manage = () => setMode(mode === 'change' ? '' : 'change')
      const retry = () => { setNotice(''); overview.refresh(); reload(n => n + 1) }
      const showEditor = current && ((!compact && !link) || mode === 'change')
      const editor = getEditor?.()
      const checking = ['check', 'wait', 'start'].includes(busy)
      const blocked = report && report.state !== 'ready'
      return h('section', { className: 'vm-ssh-panel', 'aria-label': t('sshManage') },
        h('div', { style: S.row },
          h('strong', null, 'SSH'),
          link ? h('span', { style: { overflowWrap: 'anywhere' } }, link.alias, ' · ', endpointText(link.host, link.port))
            : current && h('span', { style: S.meta }, t('sshUnlinked')),
          !busy && (!compact || error) && button('sshRetry', retry)),
        busy && h('div', { style: S.row, role: 'status' },
          h('span', { style: S.meta }, t(busy === 'wait' ? 'sshWaiting' : busy === 'start' ? 'busy' : 'sshChecking')),
          ['check', 'wait'].includes(busy) && h('button', { style: S.button, type: 'button', onClick: cancel }, t('cancel'))),
        error && h('div', { style: S.error, role: 'alert' }, error),
        notice && h('div', { style: S.okText, role: 'status' }, notice),
        current && !writable && h('div', { style: S.hint }, t('sshPermissionOff')),
        link?.stale && h('div', { style: S.error }, t('sshStale')),
        link && !checking && h('div', { style: S.row },
          !link.stale && running && current.terminal && button('sshConnect', () => run('connect'), !!blocked, !blocked),
          !link.stale && running && button('sshCheck', () => run('check'), false, !current.terminal && !report?.review),
          !link.stale && running && button('sshWait', () => run('wait')),
          !link.stale && start && button('sshStartWait', () => run('start'), false, true),
          writable && !entry.missing && button(mode === 'change' ? 'cancel' : 'sshChange', manage),
          writable && (!compact || mode === 'change' || entry.missing) && button('sshUnlink', () => run('unlink'))),
        link && !link.stale && !entry.missing && !checking && h('div', { style: S.hint },
          t('sshNoLogin'), !current.terminal && ' ' + t('sshTerminalOff')),
        link && running && report && h(SshReport, { report, run, writable, busy }),
        showEditor && writable && !entry.missing && !checking && h('div', { style: S.row },
          current.candidates.length > 0
            ? h('select', { style: { ...S.input, minWidth: 0, maxWidth: '100%', flex: '1 1 160px' },
              value: choice, 'aria-label': t('sshChoose'), onChange: e => setChoice(e.target.value), disabled: !!busy },
            h('option', { value: '' }, t('sshChoose')),
            ...current.candidates.map(row => h('option', { key: row.target, value: row.target },
              row.alias, ' · ', endpointText(row.host, row.port), row.legacy && ' · ' + t('sshLegacy'))))
            : h('span', { style: S.meta }, t('sshEmpty')),
          current.candidates.length > 0 && button('sshLink', () => run('link'), !target || (!link?.stale && choice === link?.revision), true),
          !link && editor && button('sshImport', () => setMode('create'))),
        !compact && !busy && !entry.missing && !link && (error || current) && (!current || !writable || !editor) &&
          h('div', { style: S.form },
            (missing || (current && !editor)) && h('span', { style: S.hint }, t('sshUnavailableHint')),
            h(SshImportPanel, { entry })))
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
      if (value.waitingFor === 'port') return t('portDelayed') + (value.toolsError === 'tools-outdated' ? ' ' + t('healthOutdated') : '')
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

    function VmLogView({ value }) {
      const t = useT()
      const [mode, setMode] = useState('logAll')
      const [search, setSearch] = useState('')
      const failure = value.failure
      const failed = failure && [t('logFailure'), new Date(failure.at).toLocaleString(), failure.channel,
        failure.action, failure.elapsedMs + ' ms'].join(' · ')
      const rows = value.lines.filter(line => (mode === 'logAll' || (mode === 'logAround' ? line.near : line.problem))
        && line.text.toLowerCase().includes(search.toLowerCase()))
      const save = () => {
        const content = [value.name, failed, ...rows.map(row => row.text)].filter(Boolean).join('\n')
        const url = URL.createObjectURL(new Blob([content], { type: 'text/plain;charset=utf-8' }))
        const link = document.createElement('a')
        link.href = url
        link.download = 'vmware-redacted-' + Date.now() + '.txt'
        link.click()
        window.setTimeout(() => URL.revokeObjectURL(url), 1000)
      }
      return h('div', { className: 'vm-stack' },
        h('div', { className: 'vm-tip', style: { overflowWrap: 'anywhere' } }, failed || t('logNoFailure')),
        !value.files?.length ? h('div', { style: S.hint }, t('logEmpty')) : h('div', { className: 'vm-stack' },
          h('div', { className: 'vm-fields' },
            h('input', { type: 'search', value: search, 'aria-label': t('logSearch'), placeholder: t('logSearch'), onChange: e => setSearch(e.target.value) }),
            h('select', { value: mode, 'aria-label': t('logAll'), onChange: e => setMode(e.target.value) },
              ...['logAll', 'logProblems', 'logAround'].map(key => h('option', { key, value: key, disabled: key === 'logAround' && !failed }, t(key))))),
          h('div', { className: 'vm-bar', style: { flexWrap: 'wrap' } },
            h('span', { className: 'vm-grow', style: S.meta }, value.name, ' · ', t('logLines', { count: rows.length }),
              value.truncated && ' · ' + t('logClipped')),
            h('button', { type: 'button', className: 'vm-btn', disabled: !rows.length, onClick: save }, t('logExport'))),
          h('pre', { tabIndex: 0, style: { ...S.card, display: 'block', font: '12px/1.6 ' + MONO, margin: 0,
            whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', overflow: 'auto', maxHeight: 400, userSelect: 'text' } },
          ...rows.map((line, i) => h('span', { key: i, style: { color: line.problem ? C.warn : C.text } }, line.text, '\n')))))
    }

    function OperationResult({ action, value, choose }) {
      const t = useT()
      const lines = (items, render) => h('div', { style: { ...S.card, maxHeight: 320, overflow: 'auto', overflowWrap: 'anywhere' } },
        items.length ? items.map((row, i) => h('div', { key: i, style: S.row }, render(row))) : t('noItems'))
      if (['createVm', 'importOvf', 'exportOvf'].includes(action) && value.ok) return h('div', { className: 'vm-tip vm-stack' },
        h('strong', { style: S.okText }, t(action === 'exportOvf' ? 'exportedVm' : 'createdVm')),
        h('code', { style: { overflowWrap: 'anywhere' } }, value.vmx || value.file),
        value.warning && h('span', { style: { color: C.warn } }, value.warning))
      if (action === 'vmLogs') return h(VmLogView, { key: value.name, value })
      if (['uploadDirectory', 'downloadDirectory'].includes(action)) return h('div', { className: 'vm-tip vm-stack' },
        h('strong', { style: value.ok ? S.okText : S.error }, t(value.ok ? 'dirDone' : value.reason === 'unconfirmed' ? 'uncertain' : 'dirPartial')),
        h('div', null, t('dirCount', { files: value.files, dirs: value.directories }), ' · ', value.bytes ? formatBytes(value.bytes) : '0 B'),
        h('code', { style: { overflowWrap: 'anywhere' } }, value.destination),
        value.message && h('span', { style: S.error }, value.message),
        value.cleaned === false && h('span', { style: S.error }, t('dirCleanup')))
      if (action === 'toolsHealth') {
        const labels = { healthy: 'healthOk', notRunning: 'healthStopped', notInstalled: 'healthNotInstalled', noIp: 'healthNoIp',
          offline: 'healthOffline', unverified: 'healthUnverified', unsupported: 'unavailable', outdated: 'healthOutdated' }
        const access = { bound: 'guestBound', configured: 'guestInherit', disabled: 'guestOff' }
        return h('div', { className: 'vm-tip vm-stack' },
          h('strong', { style: { color: value.health === 'healthy' ? C.ok : C.warn } }, t(labels[value.health] || 'healthUnknown')),
          value.ip && h('code', null, value.ip),
          h('div', null, t('guestMode'), ' · ', t(access[value.credentials] || 'guestNoRef')),
          value.permissions && h('div', null, t('healthPermissions'), value.readOnly && ' · ' + t('readonlyVm'),
            h('div', null, Object.entries(value.permissions).map(([key, enabled]) => key + ' = ' + enabled).join(' · '))),
          h('span', { style: S.hint }, t('healthNoLogin')))
      }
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
            h('span', null, new Date(item.at).toLocaleString(), ' · ', item.id,
              item.missing ? ' · ' + t('backupFileMissing') : item.invalidated && ' · ' + t('invalidated')),
            kind === 'backup' && !item.missing && h('button', { type: 'button', style: S.miniButton, onClick: () => choose('backup', { backupId: item.id }) }, t('previewBackup')))))))
      if (value.bindings) return lines(value.bindings, row => h('div', { style: S.row },
        h('span', null, row.mac + ' → ' + row.ip),
        h('button', { type: 'button', style: S.miniButton, onClick: () => choose('deleteDhcpBinding', { network: value.network, mac: row.mac }) }, t('remove'))))
      if (action === 'wait-ready') return h('div', { className: 'vm-tip' },
        h('div', { style: value.ok ? S.okText : S.error },
          value.ok ? t('readyDone') : t(value.reason === 'tools-outdated' ? 'healthOutdated' : value.reason === 'cancelled' ? 'waitCancelled' : 'waitTimeout'),
          ' · ', t(readyStages[value.stage] ?? 'waitFor'), ' · ', value.elapsedMs, ' ms'),
        h('div', null, [value.tools, value.ip, value.port && 'TCP ' + value.port, readinessHint(value, t)].filter(Boolean).join(' · ')))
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

    // 切换到别的页面前先让当前编辑器处理尚未提交的数据。
    function useLeaveGuard(guard, busy, dirty) {
      const t = useT()
      useEffect(() => {
        if (!guard) return
        guard.current = () => {
          if (busy) { window.alert(t('senderBusy')); return false }
          return !dirty || window.confirm(t('discard'))
        }
        return () => { guard.current = null }
      }, [guard, busy, dirty, t])
    }

    function SectionTabs({ tabs, current, select, label }) {
      const t = useT()
      return h('div', { className: 'vm-tabs', role: 'group', 'aria-label': label },
        ...tabs.map(tab => h('button', { type: 'button', key: tab,
          'aria-pressed': current === tab, onClick: () => select(tab) }, t(tab))))
    }

    // 这里只决定导航和表单呈现。可用操作、权限以及字段始终由宿主的 catalog 提供。
    const TASK_SECTIONS = {
      overview: [
        ['manageStats', 'history', ['history', 'storage', 'wait-ready', 'toolsHealth', 'vmLogs']],
        ['manageBackup', 'clock', ['schedules', 'manageSchedule', 'backup', 'inspectBackups', 'migrateBackups', 'restoreBackup']],
        ['manageSystem', 'tools'],
      ],
      hardware: [
        ['hardwareDisks', 'drive', ['diskMaintenance', 'createDisk', 'deleteDisk']],
        ['hardwareBase', 'settings'],
      ],
      sharing: [
        ['shareVars', 'ssh', ['readVariable', 'writeVariable']],
        ['shareFolder', 'folder'],
      ],
      guest: [
        ['guestTasks', 'ssh', ['guestMetrics', 'listProcessesInGuest', 'runProgramInGuest', 'runScriptInGuest', 'killProcessInGuest', 'typeKeystrokesInGuest']],
        ['guestFiles', 'folder'],
      ],
      host: [
        ['hostProvision', 'drive', ['createVm', 'importOvf']],
        ['hostRecords', 'clock', ['tasks', 'trash', 'restore', 'audit']],
        ['hostOther', 'tools', ['downloadPhotonVM', 'networkEditor']],
        ['hostNetwork', 'network'],
      ],
    }
    const offlineTasks = new Set(['adapter', 'hardware', 'exportOvf', 'media', 'controller', 'clone', 'upgradevm',
      'migrateBackups', 'restoreBackup', 'diskMaintenance', 'createDisk', 'deleteDisk'])
    function powerRequirement(spec, vm) {
      if (!vm?.state) return null
      const live = spec.group === 'guest' || (spec.group === 'sharing' && spec.key !== 'shares')
        || ['connectNamedDevice', 'disconnectNamedDevice', 'captureScreen', 'installTools'].includes(spec.key)
      // 状态未验证时不能断言「需要关机/需要运行」，直接说明无法确认电源要求。
      if (vm.stateVerified === false) return offlineTasks.has(spec.key) || live ? 'stateUnverifiedPower' : null
      if (offlineTasks.has(spec.key) && vm.state !== 'stopped') return 'needsStopped'
      return live && vm.state !== 'running' ? 'needsRunning' : null
    }

    function ActionDirectory({ actions, vm, permissions, group, setGroup, query, setQuery, choose }) {
      const t = useT()
      const groups = vm ? ['overview', 'hardware', 'sharing', 'guest'] : ['host']
      const search = query.trim().toLowerCase()
      const sections = (search ? groups : [group]).flatMap(g => {
        const definitions = TASK_SECTIONS[g]
        const items = actions.filter(spec => spec.group === g)
        return definitions.map(([label, icon, keys]) => {
          const entries = items.filter(spec => (keys ? keys.includes(spec.key) : !definitions.some(([, , list]) => list?.includes(spec.key)))
            && [spec.title, spec.key, t(label), g !== 'host' && t(g)].filter(Boolean).join(' ').toLowerCase().includes(search))
          if (!entries.length) return null
          return h('section', { key: label },
            h('div', { className: 'vm-bar vm-kicker' }, glyph(icon, 15), t(label)),
            h('div', { className: 'vm-actions' }, ...entries.map(spec => {
              const locked = spec.scope && (!permissions[spec.scope] || vm?.readOnly)
              const reason = powerRequirement(spec, vm)
              const hint = locked ? vm?.readOnly ? t('readonlyVm') : t('permDenied', { scope: spec.scope }) : reason ? t(reason) : ''
              return h('button', {
                key: spec.key, type: 'button', className: 'vm-action', title: hint || spec.title,
                'data-action': spec.key, onClick: () => choose(spec.key),
              }, h('span', null, spec.title), glyph(locked ? 'locked' : reason ? 'power' : 'next', 14))
            })))
        })
      }).filter(Boolean)
      return h('div', { className: 'vm-stack' },
        h('label', { className: 'vm-bar vm-search' }, glyph('search'),
          h('input', { type: 'search', value: query, placeholder: t('searchActions'), 'aria-label': t('searchActions'),
            onChange: e => setQuery(e.target.value) })),
        vm && !search && h(SectionTabs, { tabs: groups, current: group, select: setGroup, label: t('advanced') }),
        ...sections, !sections.length && h('div', { role: 'status', style: S.meta }, t('noItems')))
    }

    const readyStages = { running: 'waitRunning', tools: 'waitTools', ip: 'waitIp', port: 'waitPort', guest: 'waitGuest' }
    const optionKeys = {
      ...readyStages, auto: 'autoSource', static: 'staticSource', true: 'enabledOpt', false: 'disabledOpt',
      backup: 'vmxBackup', snapshot: 'snapshots', save: 'scheduleSave', pause: 'schedulePause', resume: 'scheduleResume',
      run: 'scheduleRun', remove: 'scheduleRemove', reset: 'scheduleReset', once: 'scheduleOnce', skip: 'scheduleSkip',
      mount: 'mountIso', eject: 'ejectIso', attach: 'attachDisk', detach: 'detachDisk',
      expand: 'expandDisk', compact: 'compactDisk', defrag: 'defragDisk', full: 'fullClone', linked: 'linkedClone',
      readonly: 'accessRead', writable: 'accessWrite', nat: 'nicNat', bridged: 'nicBridged', hostonly: 'nicHostonly',
      hostOnly: 'nicHostonly', custom: 'nicCustom',
    }
    const limits = {
      port: [1, 65535], hostPort: [1, 65535], guestPort: [1, 65535], timeoutMs: [1, 1800000],
      intervalMs: [10, 60000], nicIndex: [0, 9], vramMB: [1, 1024], intervalMinutes: [1, 525600], keep: [1, 10000],
    }
    const optionLabel = (field, value, t) => {
      if (field.labels?.[value]) return field.labels[value]
      if (!field.enum && field.type !== 'boolean') return value
      if (field.key === 'ipMode' && value === 'tools') return t('toolsSource')
      return optionKeys[value] ? t(optionKeys[value]) : value
    }

    // 同一份字段清单用于绘制、校验和提交，切换选项后不再发送已隐藏的值。
    function operationFields(spec, values, vm, permissions, t) {
      const fields = spec.inputs
      const required = new Set()
      const labels = { stage: 'waitFor', timeoutMs: 'timeoutLabel', intervalMs: 'intervalLabel', ipMode: 'addressSource' }
      const stage = values.stage || 'ip'
      const address = ['port', 'ip', 'guest'].includes(stage)
      const useStatic = address && values.ipMode !== 'tools' && !!vm?.staticIp
      const accept = field => {
        const k = field.key
        if (spec.key === 'wait-ready') {
          if (k === 'ipMode') return address && !!vm?.staticIp
          if (k === 'port') return stage === 'port' || useStatic
        }
        if (spec.key === 'manageSchedule' && !['scheduleKind', 'scheduleAction'].includes(k)) {
          required.add('intervalMinutes')
          return values.scheduleAction === 'save' && (k !== 'keep' || permissions.retention)
        }
        if (['createVm', 'adapter'].includes(spec.key) && k === 'nicName') {
          required.add(k)
          return values.nicMode === 'custom'
        }
        if (spec.key === 'media' && k === 'hostPath') {
          required.add(k)
          return ['attach', 'mount'].includes(values.media)
        }
        if (spec.key === 'diskMaintenance' && k === 'capacityGB') {
          required.add(k)
          return values.operation === 'expand'
        }
        return true
      }
      return fields.filter(accept).map(field => ({
        ...field, label: labels[field.key] ? t(labels[field.key]) : field.label,
        required: !field.optional || required.has(field.key),
      }))
    }

    function resourceReport(response, t) {
      if (!response.ok || !response.value?.memory) return '⚠ ' + t('checkFail') + ' · ' + (response.error || t('checkUnknown'))
      const { status, task, memory, disks, skipped } = response.value
      const bytes = value => value == null ? t('unknownState') : value === 0 ? '0 B' : formatBytes(value)
      const line = (title, row) => (row.status === 'low' ? '⚠ ' : '') + title + ' · ' +
        t('checkSpace', { free: bytes(row.freeBytes), need: bytes(row.requiredBytes) })
      return [t('hostCheck') + ' · ' + t(status === 'low' ? 'checkLow' : status === 'enough' ? 'checkEnough' : 'checkUnknown'),
        line(t('hostRam'), memory), ...disks.map(d => line(d.path, d)),
        skipped && t('skippedCheck', { count: skipped }), t(task === 'start' ? 'startCheckHint' : 'checkHint')].filter(Boolean).join('\n')
    }

    const createDefaults = { cpus: '2', memoryMB: '4096', capacityGB: '64', nicMode: 'nat', nicModel: 'e1000e' }
    function OperationPanel({ state, vm, load, guard, onTasks, initialAction = '' }) {
      const [query, setQuery] = useState('')
      const [edited, setEdited] = useState(false)
      const t = useT()
      const [group, setGroup] = useState(vm ? 'overview' : 'host')
      const [key, setKey] = useState(initialAction)
      const [values, setValues] = useState(initialAction === 'createVm' ? createDefaults : {})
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
      const all = (state.actions ?? []).filter(a => vm ? a.group !== 'host'
        : a.group === 'host' && !['environments', 'saveEnvironment', 'removeEnvironment',
          'startEnvironment', 'stopEnvironment', 'snapshotEnvironment'].includes(a.key))
      const spec = all.find(a => a.key === key)
      const dirty = !!spec?.confirm && edited && (!result?.ok || result.value?.ok === false)
      useLeaveGuard(guard, busy, dirty)
      const choose = (next, fields = {}) => {
        if (next === 'tasks' && onTasks) return onTasks()
        setKey(next)
        setValues(next === 'createVm' ? createDefaults : next === 'exportOvf' ? { name: vm.name } : fields)
        setResult(null)
        setEdited(false)
      }
      if (!spec) return h(ActionDirectory, { actions: all, vm, permissions: state.permissions, group, setGroup, query, setQuery, choose })

      const viaRest = values.natBackend === 'vmrest'
      const managing = spec.key === 'manageSchedule'
      const waiting = spec.key === 'wait-ready'
      const background = !!(spec.background && onTasks)
      const visibleInputs = operationFields(spec, values, vm, state.permissions, t)
      const directory = ['uploadDirectory', 'downloadDirectory'].includes(key)
      const denied = directory && !state.permissions.guestExec ? 'guestExec' : viaRest && !state.permissions.networkAdmin ? 'networkAdmin'
        : managing && values.scheduleKind === 'snapshot' && !['pause', 'remove'].includes(values.scheduleAction)
          && !state.permissions.snapshot ? 'snapshot'
        : spec.scope && (!state.permissions[spec.scope] || vm?.readOnly) ? spec.scope : null
      const commands = viaRest ? [] : [spec.command]
      const stage = values.stage || 'ip'
      const staticReady = waiting && ['port', 'ip', 'guest'].includes(stage) && values.ipMode !== 'tools' && vm?.staticIp
      if (waiting && stage !== 'running' && !staticReady) {
        commands.push('checkToolsState')
        if (stage === 'ip' || stage === 'port') commands.push('getGuestIPAddress')
      }
      const missing = commands.find(c => c && (!state.vmrun.found || (state.vmrun.capabilitiesKnown && !state.vmrun.capabilities.includes(c))))
        || (['networkEditor', 'diskMaintenance'].includes(spec.key) && !state.platformTools.includes(spec.key) && spec.key)
        || (['createDisk', 'createVm'].includes(spec.key) && !state.platformTools?.includes('diskMaintenance') && 'vmware-vdiskmanager')
        || (['importOvf', 'exportOvf'].includes(spec.key) && !state.platformTools?.includes('ovftool') && 'OVF Tool')
      const reason = powerRequirement(spec, vm)
      const blocked = denied ? vm?.readOnly ? t('readonlyVm') : t('permDenied', { scope: denied })
        : missing ? t('unavailable') + ' · ' + missing : reason ? t(reason) : ''
      const val = field => values[field.key] ?? field.default ?? ''
      const invalidTopology = key === 'createVm' && values.coresPerSocket && (Number(values.coresPerSocket) <= 0 || Number(values.cpus) % Number(values.coresPerSocket) !== 0)
      const invalidTemplate = key === 'createVm' && (!validCpu(Number(values.cpus)) || !validMemory(Number(values.memoryMB))
        || (values.guestOS === 'windows11-64' && (Number(values.cpus) < 2 || Number(values.memoryMB) < 4096 || Number(values.capacityGB) < 64)))
      const incomplete = !!invalidTopology || invalidTemplate || visibleInputs.some(f => f.required && String(val(f)).trim() === '')
      const input = field => {
        const k = field.key
        if (k === 'logFile') {
          const available = result?.value?.files
          return available?.length ? h(Field, { key: k, label: t('logLabel') },
            h('select', { value: values.logFile ?? result.value.name, disabled: busy,
              onChange: e => setValues({ logFile: e.target.value }) },
            ...available.map(name => h('option', { key: name, value: name }, name)))) : null
        }
        const props = { value: String(val(field)), disabled: busy, required: field.required,
          onChange: e => {
            const next = e.target.value
            const reset = (spec.key === 'configureNetwork' && k === 'network') || (managing && k === 'scheduleKind')
            const draft = reset ? { [k]: next } : { ...values, [k]: next }
            if (k === 'nicIndex') { delete draft.nicMode; delete draft.nicName; delete draft.nicPresent; delete draft.nicModel }
            setValues(draft)
            setEdited(true)
            setResult(null)
          } }
        if (key === 'createVm' && ['cpus', 'memoryMB'].includes(k)) return h(ResourceControl, {
          key: k, field: k, value: props.value, disabled: busy, change: value => props.onChange({ target: { value } }),
        })
        const choices = field.type === 'boolean' ? ['true', 'false'] : field.enum
        const wide = (key === 'importOvf' && k === 'name') || field.multiline || field.type === 'array' || ['destination', 'hostPath', 'guestPath', 'description', 'script', 'isoPath', 'packagePath'].includes(k)
        const [min, max] = k === 'coresPerSocket' ? [1, Number(values.cpus) || MAX_VCPUS]
          : k === 'capacityGB' && key === 'createVm' ? [values.guestOS === 'windows11-64' ? 64 : 1, 8192] : limits[k] ?? []
        return h('label', { key: k, className: wide ? 'vm-wide' : undefined },
          h('span', { style: S.label }, field.label + (field.required ? ' *' : '')),
          choices ? h('select', props,
            field.default === undefined && h('option', { value: '' }, t(field.required ? 'selectOne' : 'unchanged')),
            ...choices.map(v => h('option', { key: v, value: v }, optionLabel(field, v, t))))
            : field.multiline || field.type === 'array' ? h('textarea', { ...props, rows: 4 })
              : h('input', { ...props, type: field.type === 'integer' ? 'number' : 'text', min, max,
                placeholder: waiting && k === 'timeoutMs' ? '240000'
                  : k === 'coresPerSocket' && key === 'createVm' ? String(values.cpus) : undefined, autoComplete: 'off' }))
      }
      const submit = async event => {
        event.preventDefault()
        if (busy || blocked || incomplete || result?.receiptLost) return
        const body = { id: vm?.id, confirm: spec.confirm }
        for (const field of visibleInputs) {
          const v = val(field)
          if (v === '') continue
          body[field.key] = field.type === 'integer' ? Number(v) : field.type === 'boolean' ? String(v) === 'true'
            : field.type === 'array' ? v.split(/\r?\n/) : v
        }
        const details = visibleInputs.filter(f => body[f.key] !== undefined && !['script', 'keys', 'value', 'argv'].includes(f.key))
          .map(f => f.label + ' · ' + optionLabel(f, body[f.key], t))
        const task = spec.key === 'diskMaintenance' && body.operation === 'expand' ? 'expand'
          : ['clone', 'createDisk', 'createVm'].includes(spec.key) ? spec.key : null
        const handle = new AbortController()
        controller.current = handle
        let resources
        if (task) {
          setBusy(true)
          const preview = await call('preflight', { ...body, task }, t, handle.signal)
          setBusy(false)
          if (handle.signal.aborted) return
          resources = resourceReport(preview, t)
        }
        if (spec.confirm && !window.confirm([spec.title, vm?.name, vm?.vmx, ...details, managing && t('scheduleHelp'),
          spec.key === 'deleteDisk' && t('diskDeleteRisk'), spec.key === 'migrateBackups' && t('migrateHint'),
          key === 'createVm' && values.guestOS === 'windows11-64' && t('windows11Hint'), resources,
          background && t('taskBackground'), t('confirmAction')].filter(Boolean).join('\n'))) return
        if (background) {
          body.background = true
          body.requestId = globalThis.crypto?.randomUUID?.()
        }
        setBusy(true)
        setResult(null)
        const response = await call(spec.key, body, t, handle.signal)
        if (background && response.ok && response.value?.accepted && response.value.task?.id) {
          setBusy(false)
          setEdited(false)
          onTasks(response.value.task.id)
          void load()
          return
        }
        if (background && (response.transport || response.ok)) {
          setResult({ error: t('taskReceiptLost'), receiptLost: true, requestId: body.requestId })
        } else if (handle.signal.aborted) setResult({ error: waiting ? t('waitCancelled') : t('uncertain') })
        else {
          if (managing && response.ok && response.value?.ok !== false) choose('schedules')
          setResult(response)
        }
        setBusy(false)
        if (spec.confirm) await load({ refresh: true })
      }
      const notes = [
        key === 'createVm' && t('newVmHint'),
        invalidTopology && t('topologyHint'),
        key === 'createVm' && values.guestOS === 'windows11-64' && t('windows11Hint'),
        key === 'importOvf' && t('importHint'),
        key === 'exportOvf' && t('exportHint'),
        key === 'hardware' && t('vmSecurityHint'),
        key === 'vmLogs' && t('logHelp'),
        directory && t('dirHelp'),
        spec.group === 'guest' && t('guestRisk'),
        spec.key === 'diskMaintenance' && t('diskRisk'),
        spec.key === 'deleteDisk' && t('diskDeleteRisk'),
        spec.scope === 'network' && t('natWarning'),
        spec.scope === 'networkConfig' && spec.confirm && t('netConfigRisk'),
        spec.key === 'migrateBackups' && t('migrateHint'),
        waiting && vm?.state !== 'running' && t('waitHint'),
        waiting && stage === 'guest' && t('waitGuestHint'),
        staticReady && t('staticReady') + ' · ' + staticReady,
      ].filter(Boolean)
      const help = [
        (['network', 'networkAdmin', 'networkConfig'].includes(spec.scope) || spec.key === 'portforwards') && t('ipv4Scope'),
        ['schedules', 'backup', 'restoreBackup', 'inspectBackups', 'migrateBackups'].includes(spec.key) && t('backupScope'),
        (spec.key === 'schedules' || managing) && t('scheduleScope'),
        managing && t('scheduleHelp'),
      ].filter(Boolean)
      const timing = visibleInputs.filter(f => ['timeoutMs', 'intervalMs'].includes(f.key) && f.optional)
      const main = visibleInputs.filter(f => !timing.includes(f))
      return h('form', { key: spec.key, className: 'vm-stack vm-editor', onSubmit: submit },
        !initialAction && h('div', { className: 'vm-bar' },
          h('h4', { className: 'vm-heading vm-grow' }, spec.title),
          h('button', { type: 'button', className: 'vm-btn vm-subtle', disabled: busy, 'aria-label': t('backActions'),
            onClick: () => { if (!dirty || window.confirm(t('discard'))) choose('') },
          }, glyph('back', 14), t('switchAction'))),
        ...notes.map(note => h('div', { className: 'vm-tip', key: note }, note)),
        key === 'hardware' && h('div', { style: S.meta }, securitySummary(vm, t)),
        key === 'adapter' && h('div', { style: S.meta }, t('nicLabel'), ' ', values.nicIndex ?? 0, ' · ',
          vm.nics?.find(n => n.index === Number(values.nicIndex ?? 0))?.virtualDev || t('unknownState')),
        main.length > 0 && h('div', { className: 'vm-fields' + (key === 'createVm' ? ' vm-resources' : '') }, ...main.map(input)),
        timing.length > 0 && h('details', null,
          h('summary', null, t(waiting ? 'timing' : 'moreOptions')),
          h('div', { className: 'vm-fields' }, ...timing.map(input))),
        help.length > 0 && h('details', null, h('summary', null, t('quickHelp')),
          ...help.map(text => h('div', { key: text, style: S.meta }, text))),
        blocked && h('div', { className: 'vm-bar vm-tip', role: 'status' }, glyph(denied ? 'locked' : 'info'), blocked),
        h('div', { className: 'vm-bar vm-submit' },
          background && h('span', { className: 'vm-grow', style: S.meta }, t('taskBackground')),
          busy && !background && h('button', { type: 'button', className: 'vm-btn', onClick: () => controller.current.abort() }, t(waiting ? 'stopWaiting' : 'cancel')),
          h('button', { type: 'submit', className: 'vm-btn', 'data-variant': 'primary', style: { ...S.primary, whiteSpace: 'normal', flexShrink: 1 },
            disabled: busy || !!blocked || incomplete || !!result?.receiptLost }, busy ? t('busy') : background ? t('taskSubmit') : key === 'vmLogs' ? t('logRead') : spec.title)),
        result?.receiptLost && h('button', { type: 'button', className: 'vm-btn', onClick: () => onTasks(result.requestId) }, glyph('clock'), t('taskCenter')),
        result && h('div', { role: 'status' }, result.ok ? h(OperationResult, { action: spec.key, value: result.value, choose })
          : h('div', { style: S.error }, result.error)))
    }

    function VmMenu({ vm, children }) {
      const t = useT()
      const [open, setOpen] = useState(false)
      const wrapper = useRef(null)
      const button = useRef(null)
      const popup = useRef(null)
      useEffect(() => {
        if (!open || !popup.current) return
        const menu = popup.current
        // 设置内容在可滚动面板内，尽量向有空间的一侧打开。
        const box = wrapper.current.getBoundingClientRect()
        const height = menu.offsetHeight
        if (box.bottom + height > window.innerHeight && box.top >= height) menu.style.bottom = '100%'
        menu.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        const dismiss = event => { if (!wrapper.current?.contains(event.target)) setOpen(false) }
        document.addEventListener('pointerdown', dismiss)
        return () => document.removeEventListener('pointerdown', dismiss)
      }, [open])

      return h('div', {
        ref: wrapper, className: 'vm-end', style: { position: 'relative' },
        onBlur: e => { if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setOpen(false) },
        onKeyDown: e => {
          if (open && e.key === 'Escape') {
            e.stopPropagation()
            setOpen(false)
            button.current?.focus()
          }
        },
      },
      h('button', {
        ref: button, type: 'button', className: 'vm-btn vm-icon', title: t('advanced'),
        'aria-label': vm.name + ' · ' + t('advanced'), 'aria-expanded': open, onClick: () => setOpen(!open),
      }, glyph('more', 19)),
      open && h('div', {
        className: 'vm-menu', ref: popup, role: 'group', 'aria-label': t('advanced'),
        onClick: e => {
          if (e.target.closest('button')) { setOpen(false); button.current?.focus() }
        },
      }, children))
    }

    const hardwareSummary = (vm, t) => [
      vm.cpus > 0 && t('cores', { count: vm.cpus }),
      vm.memoryMB > 0 && (vm.memoryMB % 1024 === 0 ? vm.memoryMB / 1024 + ' GB ' : vm.memoryMB + ' MB ') + t('memLabel'),
    ].filter(Boolean).join('  ·  ')

    const resourceSummary = (vm, t) => vm.resources
      ? `${t('cpuLabel')} ${Number(vm.resources.cpuPercent ?? 0).toFixed(1)}%  ·  ${t('memLabel')} ${formatBytes(vm.resources.workingSetBytes)}`
      : hardwareSummary(vm, t)

    function securitySummary(vm, t) {
      const enabled = value => t(value === true ? 'enabledOpt' : value === false ? 'disabledOpt' : 'unknownState')
      return [vm.firmware?.toUpperCase() || '—', 'Secure Boot ' + enabled(vm.secureBoot), 'vTPM ' + enabled(vm.vtpm)].join(' · ')
    }

    function VmDetails({ vm, guest }) {
      const t = useT()
      const rows = [
        [t('stateVerifyLabel'), vm.stateVerified === false
          ? [t('stateUnverified'), vm.observed && t('stateObserved', { state: stateLabel(vm.observed, t) }),
            vm.stateError && (vm.stateError.message || String(vm.stateError))].filter(Boolean).join(' · ')
          : t('stateVerifiedOk')],
        [t('osLabel'), [vm.system.title, vm.registered ? t('registeredBadge') : t('externalBadge'),
          vm.encrypted && t('encryptedBadge'), ...(vm.tags ?? [])].filter(Boolean).join(' · ')],
        [t('hardwareLabel'), [hardwareSummary(vm, t), vm.hwVersion && t('hwLabel') + ' ' + vm.hwVersion, vm.resources?.threads > 0 && t('threadsLabel') + ' ' + vm.resources.threads].filter(Boolean).join(' · ')],
        [t('topology'), vm.sockets && vm.coresPerSocket && (t('cpuSockets') + ' ' + vm.sockets + ' × ' + t('socketCores') + ' ' + vm.coresPerSocket)],
        [t('bootSecurity'), securitySummary(vm, t)],
        vm.guestOS === 'windows11-64' && ['Windows 11', t('windows11Check')],
        ...(vm.nics ?? []).map(nic => [t('nicLabel') + ' ' + nic.index,
          [nic.connectionType, nic.networkName, nic.virtualDev, nic.mac, !nic.startConnected && 'off'].filter(Boolean).join(' · ')]),
        !vm.nics?.length && [t('nicLabel'), t('noNic')],
        guest && [t('toolsState'), guest.tools || '—'],
        guest && [t('guestIp'), guest.ip || '—'],
        vm.notes && [t('notesLabel'), vm.notes],
        [t('pathLabel'), vm.vmx],
      ]
      return h('div', { className: 'vm-detail' },
        ...rows.filter(row => row && row[1]).flatMap(([label, value], i) => [
          h('span', { style: S.label, key: i + '-k' }, label),
          h('span', { key: i + '-v', style: value === vm.vmx ? { fontFamily: MONO } : undefined }, value),
        ]))
    }

    function noticeKind(result) {
      const value = result.value
      if (!result.ok) return 'error'
      if (value?.accepted || value?.status === 'running' || value?.cancelRequested) return 'executed'
      if (value?.status === 'executed') return 'executed'
      if (value?.reason === 'unconfirmed' || value?.status === 'unknown' || value?.aborted || value?.timedOut) return 'warning'
      return value?.ok === false || value?.ready?.ok === false || value?.status === 'failed' ? 'error' : 'ok'
    }
    const noticeStyle = kind => kind === 'warning' || kind === 'executed'
      ? { fontSize: '12px', fontWeight: 600, overflowWrap: 'anywhere', color: kind === 'warning' ? C.warn : C.info }
      : kind === 'error' ? S.error : S.okText

    const taskStates = {
      running: ['taskRunning', 'clock', C.info], unknown: ['taskUnknown', 'info', C.warn],
      failed: ['taskFailed', 'close', C.bad], succeeded: ['taskSucceeded', 'select', C.ok],
    }
    const memberStates = { ...taskStates, pending: ['taskPending', 'clock', C.textDim], skipped: ['taskSkipped', 'minus', C.textDim] }
    const taskPhases = {
      checking: 'taskPhaseCheck', disk: 'taskPhaseDisk', clone: 'taskPhaseClone', import: 'taskPhaseImport',
      export: 'taskPhaseExport', verify: 'taskPhaseVerify', register: 'taskPhaseRegister', attach: 'taskPhaseAttach',
      maintenance: 'taskPhaseMaintain', upgrade: 'taskPhaseUpgrade', install: 'taskPhaseInstall', download: 'taskPhaseDownload',
      transfer: 'taskPhaseTransfer', cleanup: 'taskPhaseCleanup', members: 'taskPhaseMembers',
    }
    const taskReasons = {
      interrupted: 'taskInterrupted', aborted: 'taskAborted', timeout: 'taskTimeout', unconfirmed: 'taskUnconfirmed',
      partial: 'dirPartial', busy: 'taskBusy', 'vm-state': 'taskState', destination: 'taskDestination',
      name: 'taskName', invalid: 'taskInvalid', permission: 'taskPermission', space: 'taskSpace', unavailable: 'taskUnavailable',
      credentials: 'taskCredentials', tools: 'taskTools', snapshot: 'taskSnapshots', protected: 'taskProtected',
      verify: 'taskVerify', tool: 'taskToolFailed', failed: 'taskError', storage: 'taskWarning',
    }
    const taskChannels = { settings: 'taskUi', tool: 'taskTool', command: 'taskCommand', api: 'taskApi' }
    const fileLabel = file => file?.split(/[\\/]/).pop()?.replace(/\.vmx$/i, '')
    const duration = milliseconds => {
      const seconds = Math.max(0, Math.floor(milliseconds / 1000))
      const digits = value => String(value).padStart(2, '0')
      return (seconds >= 3600 ? digits(Math.floor(seconds / 3600)) + ':' : '') + digits(Math.floor(seconds / 60) % 60) + ':' + digits(seconds % 60)
    }

    function TaskRow({ row, title, subject, open, toggle, now, byVm, retry, retrying, retryNotice, cancel, cancelling }) {
      const t = useT()
      const [label, icon, color] = taskStates[row.status]
      const running = row.status === 'running'
      // 终态写盘失败：操作结果保留，但记录未落盘，单独提示并可手动有限重试。
      const unsaved = !running && row.persisted === false
      const stage = t(taskPhases[row.phase])
      const result = row.result ?? {}
      const counts = row.progress
      const measured = Number.isFinite(row.percent) ? row.percent
        : counts?.total && Number.isFinite(counts.completed) ? Math.floor(counts.completed / counts.total * 100) : undefined
      const percent = running && measured !== undefined ? Math.min(99, measured) : measured
      const progress = [
        counts?.total != null && counts.completed + ' / ' + counts.total,
        (result.bytes ?? counts?.bytes) > 0 && formatBytes(result.bytes ?? counts.bytes),
        running && percent !== undefined && percent + '%',
      ].filter(Boolean).join(' · ')
      const at = date => new Date(date).toLocaleString()
      const elapsed = duration((running ? now : row.finishedAt ?? row.updatedAt) - row.startedAt)
      const summary = [
        result.registered === true && t('createdVm'), result.registered === false && t('taskNoRegister'),
        result.packageFormat?.toUpperCase(), result.cloneType && t(optionKeys[result.cloneType]),
        result.operation && t(optionKeys[result.operation]), result.capacityGB && result.capacityGB + ' GB',
        result.files !== undefined && t('dirCount', { files: result.files, dirs: result.directories }),
      ].filter(Boolean).join(' · ')
      const reason = row.reason && t(taskReasons[row.reason] || 'taskError')
      const metadata = [
        ['taskVm', row.vmx], ['taskTarget', row.targetVmx], ['taskFolder', !row.targetVmx && !result.file && row.destination],
        ['taskFile', result.file], ['taskBackup', result.backupPath],
        ['taskStage', stage], ['taskSource', t(taskChannels[row.channel])], ['taskStarted', at(row.startedAt)],
        row.finishedAt ? ['taskFinished', at(row.finishedAt)] : ['taskObserved', at(row.updatedAt)],
        ['taskId', row.id],
      ]
      return h('article', { className: 'vm-task', 'data-task': row.id, 'data-state': row.status },
        h('button', { type: 'button', className: 'vm-task-row', onClick: toggle, 'aria-expanded': open },
          h('span', { className: 'vm-bar' },
            h('span', { className: 'vm-bar', style: { color } }, glyph(icon)),
            h('strong', { className: 'vm-task-text vm-grow', title: title + ' · ' + subject }, title, ' · ', subject),
            h('span', { style: { color, flex: 'none', fontWeight: 600, fontSize: 12 } }, t(label)),
            glyph(open ? 'up' : 'down', 14)),
          h('span', { className: 'vm-bar vm-task-meta' },
            h('span', null, running ? stage : at(row.startedAt)),
            h('span', { style: { fontVariantNumeric: 'tabular-nums' } }, '· ', elapsed),
            progress && h('span', null, '· ', progress)),
          !running && h('span', { className: 'vm-bar vm-task-meta', style: { color: reason ? color : C.textDim } },
            reason || summary || fileLabel(result.file) || '')),
        (unsaved || retryNotice) && h('div', { className: 'vm-task-meta vm-bar', style: { padding: '0 12px 8px', flexWrap: 'wrap' } },
          unsaved && h('span', { role: 'status', style: { color: C.warn, fontWeight: 600 } },
            t('taskNotSaved'), ' · ', t('taskPersistFailed')),
          unsaved && retry && h('button', { type: 'button', className: 'vm-btn', disabled: retrying || row.canRetryPersist !== true,
            onClick: event => { event.stopPropagation(); retry(row) } }, retrying ? t('taskRetrying') : t('taskRetrySave')),
          retryNotice && h('span', { role: 'status', style: retryNotice.ok ? S.okText : S.error }, retryNotice.text)),
        (running || open || row.status === 'unknown') && h('div', { className: 'vm-task-result vm-section' },
          running && h('progress', { max: 100, value: percent, 'aria-label': title + ' · ' + stage }),
          running && (row.cancelRequested || cancelling
            ? h('span', { role: 'status', style: S.meta }, t('taskCancelling'))
            : row.canCancel && h('button', { type: 'button', className: 'vm-btn', onClick: () => cancel(row) }, t('taskCancel'))),
          row.status === 'unknown' && h('div', { style: S.meta }, t('taskReview')),
          open && row.members && h('ol', { className: 'vm-task-members', 'aria-label': t('taskMemberResults') },
            ...row.members.map(({ vmx, status }, index) => {
              const [label, , color] = memberStates[status]
              return h('li', { key: vmx, 'data-member-state': status },
                h('div', { className: 'vm-bar' },
                  h('strong', { className: 'vm-grow vm-task-text' }, (index + 1) + '. ', byVm.get(vmx) || fileLabel(vmx)),
                  h('span', { style: { color } }, t(label))),
                h('code', null, vmx))
            })),
          open && h('div', { className: 'vm-detail' },
            ...metadata.filter(([, value]) => value).flatMap(([key, value]) => [
              h('span', { key, style: S.label }, t(key)),
              h(['taskVm', 'taskTarget', 'taskFile', 'taskFolder', 'taskId', 'taskBackup'].includes(key) ? 'code' : 'span',
                { key: key + '-value', style: { userSelect: 'text' } }, value),
            ])),
          open && result.installationRequired && h('div', { style: S.meta }, t('taskInstallRequired')),
          open && result.windows11 && h('div', { style: { color: C.warn } }, t('windows11Check')),
          open && result.status === 'installer-requested' && h('div', { style: S.meta }, t('taskInstaller')),
          open && result.cleaned === false && h('div', { style: S.error }, t('dirCleanup'))))
    }

    function TaskCenter({ state, focusId, load, filterVm }) {
      const t = useT()
      const [view, setView] = useState(null)
      const [error, setError] = useState('')
      const [query, setQuery] = useState(filterVm || '')
      const [filter, setFilter] = useState('')
      const [expanded, setExpanded] = useState(focusId || '')
      const [revision, setRevision] = useState(0)
      const [count, setCount] = useState(25)
      const [retrying, setRetrying] = useState('')
      const [retryNotice, setRetryNotice] = useState(null)
      const [cancelling, setCancelling] = useState('')
      const [cancelError, setCancelError] = useState('')
      const generation = useRef(0)
      const active = useRef(new Set(focusId ? [focusId] : []))
      const cancel = async row => {
        if (cancelling || !window.confirm(t('taskCancelPrompt'))) return
        setCancelling(row.id)
        setCancelError('')
        const response = await call('cancelTask', { taskId: row.id, confirm: true }, t)
        if (!response.ok || !response.value?.cancelRequested) {
          setCancelError(response.error || t('taskUnavailableNow'))
          setCancelling('')
        }
        setRevision(n => n + 1)
      }
      const retryPersist = async row => {
        if (retrying) return
        setRetrying(row.id)
        setRetryNotice(null)
        const response = await call('tasks', { taskId: row.id, retry: true }, t)
        setRetrying('')
        const persisted = response.ok && response.value?.retried?.persisted === true
        if (response.ok && Array.isArray(response.value?.tasks)) {
          generation.current++
          // 重试响应携带全量列表与新的 unpersisted/warning，直接刷新视图避免等待下一轮轮询。
          setView({ ...response.value, at: Date.now() })
          setError('')
        }
        setRetryNotice({ id: row.id, ok: persisted, text: persisted ? t('taskRetryOk') : (response.error || t('taskRetryFail')) })
      }
      useEffect(() => {
        const controller = new AbortController()
        let timer, busy
        const poll = async () => {
          if (busy || controller.signal.aborted) return
          window.clearTimeout(timer)
          if (document.visibilityState === 'hidden') return
          busy = true
          const current = generation.current
          const response = await call('tasks', {}, t, controller.signal)
          if (controller.signal.aborted) return
          busy = false
          if (generation.current !== current) {
            timer = window.setTimeout(poll, 1200)
            return
          }
          if (response.ok && Array.isArray(response.value?.tasks)) {
            const { tasks } = response.value
            const completed = tasks.some(task => active.current.has(task.id) && task.status !== 'running')
            active.current = new Set(tasks.filter(task => task.status === 'running').map(task => task.id))
            setCancelling(id => active.current.has(id) ? id : '')
            setView({ ...response.value, at: Date.now() })
            setError('')
            if (completed) void load({ refresh: true })
          } else setError(response.error || t('transportError'))
          timer = window.setTimeout(poll, response.ok && active.current.size ? 1200 : 7000)
        }
        void poll()
        document.addEventListener?.('visibilitychange', poll)
        return () => {
          controller.abort()
          window.clearTimeout(timer)
          document.removeEventListener?.('visibilitychange', poll)
        }
      }, [t, revision, load])
      const byVm = new Map(state.vms.map(vm => [vm.vmx, vm.name]))
      const titles = new Map((state.actions ?? []).map(spec => [spec.key, spec.title]))
      const rows = (view?.tasks ?? []).map(row => {
        const title = titles.get(row.action) ?? row.action
        const file = row.targetVmx || row.vmx || row.destination
        const subject = row.environmentName || byVm.get(file) || fileLabel(file) || '—'
        return { row, title, subject }
      })
      const search = query.trim().toLowerCase()
      const matches = search ? rows.filter(({ row, title, subject }) =>
        [row.id, title, subject, row.action, row.vmx, byVm.get(row.vmx), row.targetVmx, row.destination, row.result?.file]
          .filter(Boolean).join(' ').toLowerCase().includes(search)
        || row.members?.some(({ vmx }) => [vmx, byVm.get(vmx)].join(' ').toLowerCase().includes(search))) : rows
      const visible = matches.filter(({ row }) => !filter || row.status === filter)
      return h('div', { className: 'vm-section' },
        h('div', { className: 'vm-bar' },
          h('label', { className: 'vm-bar vm-grow vm-search' }, glyph('search'),
            h('input', { type: 'search', value: query, 'aria-label': t('taskSearch'), placeholder: t('taskSearch'),
              onChange: event => { setQuery(event.target.value); setCount(25) } })),
          h('button', { type: 'button', className: 'vm-btn vm-icon', title: t('refresh'), 'aria-label': t('refresh'),
            onClick: () => setRevision(n => n + 1) }, glyph('refresh'))),
        h('div', { className: 'vm-bar vm-task-filters', role: 'group', 'aria-label': t('filters') },
          ...['', ...Object.keys(taskStates)].map(key => h('button', {
            type: 'button', className: 'vm-btn', key, 'aria-pressed': key === filter, 'data-task-filter': key,
            onClick: () => { setFilter(key); setCount(25) },
          }, t(key ? taskStates[key][0] : 'taskAll'), ' ', key ? matches.filter(({ row }) => row.status === key).length : matches.length))),
        error && h('div', { role: 'alert', style: S.error }, view && t('taskStale') + ' ', error),
        cancelError && h('div', { role: 'alert', style: S.error }, cancelError),
        view?.warning && h('div', { role: 'alert', style: { color: C.warn } }, t('taskWarning')),
        !view && !error && h('div', { role: 'status', style: S.meta }, t('loading')),
        view && !rows.length && !error && h('div', { className: 'vm-tip' },
          h('strong', null, t('taskEmpty')), h('div', { style: S.meta }, t('taskHelp'))),
        rows.length > 0 && !visible.length && h('div', { role: 'status', style: S.meta }, t('noItems')),
        h('div', { className: 'vm-task-list' }, ...visible.slice(0, count).map(item =>
          h(TaskRow, { key: item.row.id, ...item, now: view.at, byVm, open: expanded === item.row.id,
            toggle: () => setExpanded(expanded === item.row.id ? '' : item.row.id),
            retry: retryPersist, retrying: retrying === item.row.id,
            cancel, cancelling: cancelling === item.row.id,
            retryNotice: retryNotice?.id === item.row.id ? retryNotice : null }))),
        visible.length > count && h('button', { className: 'vm-btn', type: 'button',
          onClick: () => setCount(n => n + 25) }, t('taskMore')),
        view && h('span', { style: S.meta }, t('lastUpdated'), ' ', formatClock(view.at)))
    }

    function Environments({ state, load, guard, members, selectedId, useGroup, onSaved }) {
      const t = useT()
      const [draft, setDraft] = useState(members ? { name: '', members } : null)
      const [edited, setEdited] = useState(false)
      const [query, setQuery] = useState('')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      useLeaveGuard(guard, busy, edited)
      const groups = state.environments ?? []
      const machines = new Map(state.vms.map(vm => [vm.vmx, vm]))
      const writable = state.permissions.config && !state.environmentError
      const stale = draft?.id && !groups.some(row => row.id === draft.id && row.revision === draft.revision)
      const edit = row => {
        setDraft(row)
        setEdited(false)
        setQuery('')
        setError('')
      }
      const change = patch => {
        setDraft({ ...draft, ...patch })
        setEdited(true)
        setError('')
      }
      const commit = async (row, remove = false) => {
        if (busy || !writable || stale) return
        if (remove && !window.confirm(t('envConfirm', { name: row.name }))) return
        setBusy(true)
        setError('')
        const response = await call(remove ? 'removeEnvironment' : 'saveEnvironment', {
          environmentId: row.id, environmentRevision: row.revision, confirm: true,
          ...(!remove ? { name: row.name.trim(), members: row.members } : {}),
        }, t)
        setBusy(false)
        const verified = remove ? response.value?.removed === row.id
          : response.value?.environment?.id && Array.isArray(response.value.environment.members)
        if (!response.ok || !verified) {
          setError(response.transport || response.ok ? t('envLost') : response.error)
          void load()
          return
        }
        onSaved(response.value)
        if (remove) {
          if (row.id === selectedId) useGroup('')
        } else {
          setEdited(false)
          useGroup(response.value.environment.id)
        }
      }
      const errorText = state.environmentError || (stale && t('envUnavailable')) || error
      const message = errorText && h('div', { role: 'alert', style: S.error }, errorText)
      const startNew = () => edit({ name: '', members: [] })
      if (!draft) return h('div', { className: 'vm-stack' },
        h('div', { className: 'vm-bar', style: { flexWrap: 'wrap' } },
          h('div', { className: 'vm-grow', style: { ...S.meta, flexBasis: 190 } }, t('envHint')),
          writable && h('button', { type: 'button', className: 'vm-btn', style: S.primary, disabled: busy,
            onClick: startNew }, glyph('plus'), t('envNew'))),
        message,
        ...groups.map(row => {
          const missing = row.members.filter(file => !machines.has(file)).length
          return h('section', { className: 'vm-section', key: row.id },
            h('div', { className: 'vm-bar' }, glyph('network'), h('h4', { className: 'vm-grow' }, row.name),
              h('span', { style: S.meta }, t('envCount', { count: row.members.length }))),
            h('div', { style: S.chips }, ...row.members.map((file, i) => h('span', {
              key: file, style: S.chip, title: file,
            }, h('span', { style: S.chipLabel }, i + 1), machines.get(file)?.name ?? fileLabel(file)))),
            missing > 0 && h('span', { style: { color: C.warn } }, t('envMissing', { count: missing })),
            h('div', { style: S.row },
              h('button', { type: 'button', className: 'vm-btn', disabled: busy, onClick: () => useGroup(row.id) }, t('envView')),
              writable && h('button', { type: 'button', className: 'vm-btn', disabled: busy, onClick: () => edit(row) }, t('envRename')),
              writable && h('button', { type: 'button', className: 'vm-btn vm-subtle', disabled: busy, onClick: () => commit(row, true) }, t('envDelete'))))
        }))

      const move = (index, delta) => {
        const order = [...draft.members]
        const [file] = order.splice(index, 1)
        order.splice(index + delta, 0, file)
        change({ members: order })
      }
      const selected = new Set(draft.members)
      const search = query.trim().toLowerCase()
      const candidates = state.vms.filter(vm => !selected.has(vm.vmx) && !vm.missing &&
        [vm.name, vm.vmx, ...vm.tags].join(' ').toLowerCase().includes(search))
      const line = (file, index) => {
        const vm = machines.get(file)
        const name = vm?.name ?? fileLabel(file)
        const button = (label, icon, click, disabled) => h('button', {
          type: 'button', className: 'vm-btn vm-icon', title: t(label, { name }), 'aria-label': t(label, { name }),
          disabled: busy || disabled, onClick: click,
        }, glyph(icon))
        return h('div', { key: file, className: 'vm-bar vm-env-member' },
          index !== undefined && h('span', { style: S.meta }, index + 1),
          vm ? h(GuestIcon, { vm }) : glyph('info'),
          h('div', { className: 'vm-grow' }, h('strong', null, name),
            (!vm || vm.missing) && h('span', { style: S.error }, ' · ', t('missingBadge')),
            vm?.readOnly && h('span', { style: S.meta }, ' · ', t('readonlyVm')),
            h('div', { className: 'vm-task-text', style: S.meta, title: file }, file)),
          index === undefined
            ? button('envAdd', 'plus', () => change({ members: [...draft.members, file] }), selected.size >= 1000)
            : h('div', { className: 'vm-bar', style: { gap: 1 } },
              button('envUp', 'up', () => move(index, -1), index === 0),
              button('envDown', 'down', () => move(index, 1), index === draft.members.length - 1),
              button('envRemove', 'close', () => change({ members: draft.members.filter(value => value !== file) }))))
      }
      return h('form', { className: 'vm-stack vm-editor', onSubmit: event => { event.preventDefault(); void commit(draft) } },
        h('section', { className: 'vm-section' },
          h('h4', null, t(draft.id ? 'envRename' : 'envNew')),
          h(Field, { label: t('envName') }, h('input', { required: true, value: draft.name, maxLength: 64, disabled: busy,
            onChange: e => change({ name: e.target.value }) }))),
        h('section', { className: 'vm-section' },
          h('h4', null, t('envMembers', { count: draft.members.length })),
          h('div', { style: S.meta }, t(selected.size ? 'envOrder' : 'envNoMember')),
          selected.size > 0 && h('div', { className: 'vm-env-list' }, ...draft.members.map(line))),
        h('section', { className: 'vm-section' },
          h('h4', null, t('envAvailable')),
          h('input', { type: 'search', value: query, placeholder: t('quickSearch'), 'aria-label': t('searchVm'),
            onChange: e => setQuery(e.target.value) }),
          h('div', { className: 'vm-env-list' }, ...candidates.map(vm => line(vm.vmx)),
            !candidates.length && h('span', { style: S.meta }, t('noItems')))),
        message,
        h('div', { className: 'vm-bar vm-submit' },
          h('button', { type: 'button', className: 'vm-btn', disabled: busy,
            onClick: () => { if (!edited || window.confirm(t('discard'))) edit(null) } }, t('cancel')),
          h('button', { type: 'submit', className: 'vm-btn', style: S.primary,
            disabled: busy || !writable || !!stale || !draft.name.trim() || !selected.size }, t('envSave'))))
    }

    function Fleet({ state, renderVm, load, hidden, environmentId, selectEnvironment, manageEnvironments, onTasks }) {
      const t = useT()
      const [filters, setFilters] = useState({ query: '', state: '', tag: '', os: '', order: '' })
      const [selected, setSelected] = useState([])
      const [multi, setMulti] = useState(false)
      const [showFilters, setShowFilters] = useState(false)
      const filterCount = ['state', 'tag', 'os', 'order'].filter(k => filters[k]).length
      const [busy, setBusy] = useState(false)
      const [report, setReport] = useState([])
      const [batchError, setBatchError] = useState(null)
      const groups = state.environments ?? []
      const environment = groups.find(row => row.id === environmentId)
      useEffect(() => {
        setSelected([])
        setMulti(false)
        setReport([])
        setBatchError(null)
        setFilters({ query: '', state: '', tag: '', os: '', order: '' })
      }, [environmentId, environment?.revision])
      if (hidden) return null
      const update = key => e => {
        setFilters({ ...filters, [key]: e.target.value })
        setSelected([])
      }
      const ungrouped = environmentId === 'ungrouped'
      const grouped = new Set(groups.flatMap(row => row.members))
      const byFile = new Map(state.vms.map(vm => [vm.vmx, vm]))
      const members = !environmentId ? state.vms : ungrouped ? state.vms.filter(vm => !grouped.has(vm.vmx))
        : (environment?.members ?? []).map(file => byFile.get(file)).filter(Boolean)
      const visible = members.filter(vm =>
        (!filters.state || filters.state === vm.state) && (!filters.os || vm.system.title === filters.os)
        && (!filters.tag || vm.tags.includes(filters.tag))
        && [vm.name, vm.vmx, vm.notes, vm.system.title, ...vm.tags].join(' ').toLowerCase().includes(filters.query.trim().toLowerCase()))
      const groupOf = vm => filters.order === 'byTag' ? vm.tags[0] || '—' : filters.order === 'byOs' ? vm.system.title || '—' : ''
      if (filters.order) visible.sort((a, b) => groupOf(a).localeCompare(groupOf(b)) || a.name.localeCompare(b.name))
      const eligible = visible.filter(vm => !vm.readOnly && !vm.missing)
      const selectedIds = new Set(eligible.filter(vm => selected.includes(vm.id)).map(vm => vm.id))
      const chosen = (environment ? members : eligible).filter(vm => selectedIds.has(vm.id))
      const targetsFor = action => {
        if (!environment) return chosen
        if (action === 'stop') return chosen.filter(vm => ['running', 'paused'].includes(vm.state)).reverse()
        if (action === 'start') return chosen.filter(vm => ['stopped', 'suspended'].includes(vm.state))
        return chosen
      }
      const run = async action => {
        const targets = targetsFor(action)
        if (busy || !targets.length) return
        const snapshot = action === 'snapshotCreate'
        const name = snapshot ? window.prompt(t('snapshotName'))?.trim() : ''
        if (snapshot && !name) return
        let resources
        if (action === 'start') {
          setBusy(true)
          resources = resourceReport(await call('preflight', { task: 'start', ids: targets.map(vm => vm.id) }, t), t)
          setBusy(false)
        }
        if (!window.confirm([t(action), environment?.name, name, ...targets.map(vm => vm.name + ' · ' + vm.vmx),
          resources, environment && t('envBatchHint'), t('confirmAction')].filter(Boolean).join('\n'))) return
        setBusy(true)
        setReport([])
        setBatchError(null)
        if (environment) {
          const job = snapshot ? 'snapshotEnvironment' : action === 'stop' ? 'stopEnvironment' : 'startEnvironment'
          const requestId = globalThis.crypto?.randomUUID?.()
          const response = await call(job, {
            environmentId: environment.id, environmentRevision: environment.revision, members: targets.map(vm => vm.vmx),
            ...(snapshot ? { name } : {}), confirm: true, background: true, requestId,
          }, t)
          setBusy(false)
          if (response.ok && response.value?.accepted && response.value.task?.id) {
            setSelected([])
            onTasks(response.value.task.id)
            void load()
          } else if (response.transport || response.ok) {
            setSelected([])
            setBatchError({ message: t('taskReceiptLost'), receiptLost: true, requestId })
          } else setBatchError({ message: response.error })
          return
        }
        for (const vm of targets) {
          const res = await call(snapshot ? action : 'power', snapshot ? { id: vm.id, name } : { id: vm.id, action, mode: 'soft' }, t)
          setReport(rows => [...rows, { vm, kind: noticeKind(res), text: res.error ?? res.value?.message }])
        }
        setSelected([])
        await load({ refresh: true })
        setBusy(false)
      }
      const menu = (key, label, values, name = v => v) => h('select', {
        value: filters[key], onChange: update(key), style: { ...S.input, flex: '1 1 125px', minWidth: 0 }, 'aria-label': label,
      }, h('option', { value: '' }, label), ...[...new Set(values.filter(Boolean))].map(v => h('option', { key: v, value: v }, name(v))))
      const rows = visible.flatMap((vm, i) => {
        const group = groupOf(vm)
        const checked = selected.includes(vm.id)
        const choice = multi ? {
          checked,
          disabled: busy || vm.readOnly || vm.missing,
          onChange: () => setSelected(checked ? selected.filter(id => id !== vm.id) : [...selected, vm.id]),
        } : null
        return [group && (!i || groupOf(visible[i - 1]) !== group)
          ? h('strong', { key: 'group-' + group, style: { display: 'block', marginTop: 12 } }, group)
          : null, renderVm(vm, choice)]
      })

      return h('div', null,
        (!!groups.length || !!environmentId) && h('div', { className: 'vm-bar', style: { marginBottom: 9 } },
          glyph('network'),
          h('select', { className: 'vm-grow', style: { ...S.input, height: 32 }, value: environmentId, disabled: busy,
            'aria-label': t('envFilter'), onChange: event => selectEnvironment(event.target.value) },
          h('option', { value: '' }, t('envAll') + ' · ' + state.vms.length),
          ...groups.map(group => h('option', { key: group.id, value: group.id }, group.name + ' · ' + group.members.length)),
          h('option', { value: 'ungrouped' }, t('envNone')),
          environmentId && !ungrouped && !environment && h('option', { value: environmentId }, t('envUnavailable'))),
          h('button', { type: 'button', className: 'vm-btn vm-env-manage', disabled: busy, onClick: () => manageEnvironments() }, t('environments'))),
        environment && members.length < environment.members.length && h('div', { style: S.meta },
          t('envMissing', { count: environment.members.length - members.length })),
        state.environmentError && h('div', { style: S.error }, state.environmentError),
        h('div', { className: 'vm-bar vm-toolbar', style: { marginBottom: 8 } },
          h('label', { className: 'vm-bar vm-grow vm-search' }, glyph('search'),
            h('input', { value: filters.query, type: 'search', placeholder: t('quickSearch'), title: t('searchVm'),
              'aria-label': t('searchVm'), onChange: update('query') })),
          !groups.length && !environmentId && state.environments && state.permissions.config && h('button', {
            type: 'button', className: 'vm-btn vm-env-manage', title: t('environments'), 'aria-label': t('environments'),
            disabled: busy || !!state.environmentError, onClick: () => manageEnvironments(),
          }, glyph('network'), h('span', { className: 'vm-label' }, t('envShort'))),
          h('button', {
            type: 'button', className: 'vm-btn' + (filterCount ? ' vm-filtered' : ''),
            title: t('filters'), 'aria-label': t('filters'), 'aria-expanded': showFilters, onClick: () => setShowFilters(!showFilters),
          }, glyph('filter'), h('span', { className: 'vm-label' }, t('filters')), filterCount || null),
          h('button', {
            type: 'button', className: 'vm-btn', disabled: busy, 'aria-pressed': multi,
            title: multi ? t('done') : t('multiSelect'), 'aria-label': multi ? t('done') : t('multiSelect'),
            onClick: () => { setSelected(!multi && environment ? eligible.map(vm => vm.id) : []); setMulti(!multi) },
          }, glyph(multi ? 'close' : 'select'), h('span', { className: 'vm-label' }, multi ? t('done') : t('multiSelect')))),
        showFilters && h('div', { className: 'vm-filters' },
          menu('state', t('allStates'), state.vms.map(v => v.state), v => stateLabel(v, t)),
          menu('tag', t('allTags'), state.vms.flatMap(v => v.tags)),
          menu('os', t('allSystems'), state.vms.map(v => v.system.title)),
          menu('order', t('byState'), ['byName', 'byTag', 'byOs'], v => t(v))),
        multi && h('div', { style: { ...S.row, padding: '10px 0' } },
          h('label', { className: 'vm-bar', title: t('selectVisible') },
            h('input', { type: 'checkbox', disabled: busy || !eligible.length,
              checked: eligible.length > 0 && chosen.length === eligible.length,
              onChange: e => setSelected(e.target.checked ? eligible.map(v => v.id) : []),
            }), t('selectAll')),
          h('span', { style: S.hint, 'aria-live': 'polite' }, t('batchCount', { count: chosen.length, total: visible.length })),
          state.environments && state.permissions.config && h('button', { type: 'button', style: S.button,
            disabled: busy || !chosen.length || !!state.environmentError, onClick: () => manageEnvironments(chosen.map(vm => vm.vmx)) }, t('envFromSelection')),
          ...['start', 'stop', 'snapshotCreate'].map(action => h('button', {
            key: action, style: S.button, disabled: busy || !targetsFor(action).length || !state.permissions[action === 'snapshotCreate' ? 'snapshot' : 'power'],
            onClick: () => run(action),
          }, t(action))), busy && h('span', null, t('busy')),
          environment && h('span', { style: S.meta }, t('envOrder'), ' ', t('envEligible'))),
        batchError && h('div', { className: 'vm-bar', role: 'alert', style: S.error }, batchError.message,
          batchError.receiptLost && h('button', { type: 'button', className: 'vm-btn',
            onClick: () => onTasks(batchError.requestId) }, glyph('clock'), t('taskCenter'))),
        ...report.map(row => h('div', { key: row.vm.id, role: 'status', style: noticeStyle(row.kind) }, row.vm.name + ' · ' + row.text)),
        h('div', null, ...rows, !visible.length && h('div', { style: S.hint }, t('noItems'))))
    }

    /** 设置页主体。 */
    function VmControlSettings({ getEditor } = {}) {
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
      const [environmentId, selectEnvironment] = useState('')
      const [busy, setBusy] = useState('')
      const [notice, setNotice] = useState(null)
      const [modes, setModes] = useState({})
      const [rootsOpen, setRootsOpen] = useState(false)
      const [rootsDraft, setRootsDraft] = useState('')
      const [addDraft, setAddDraft] = useState({ vmx: '', name: '' })
      const [guests, setGuests] = useState({})
      const overview = useSshOverview(state.vms, tRef)
      const loadId = useRef(0)
      const loading = useRef(false)
      const savedEnvironment = ({ environment, removed }) => {
        // An in-flight inventory response may still contain the previous
        // group revision. Publish the server receipt immediately.
        loadId.current++
        loading.current = false
        setState(previous => {
          const groups = previous.environments ?? []
          const environments = removed ? groups.filter(row => row.id !== removed)
            : groups.some(row => row.id === environment.id)
              ? groups.map(row => row.id === environment.id ? environment : row) : [...groups, environment]
          return { ...previous, environments }
        })
      }
      const guard = useRef(null)
      const container = useRef(null)
      const origin = useRef(null)
      const screen = panel && panel.kind !== 'details' ? panel.kind : ''
      const manageOpen = screen === 'manage'
      const addOpen = screen === 'add'
      const tasksOpen = screen === 'tasks'
      const envOpen = screen === 'environments'
      const current = screen && panel.id ? state.vms.find(vm => vm.id === panel.id) : null
      const open = next => {
        if (next.kind !== 'details') {
          const root = container.current
          let scroller = root?.parentElement
          while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement
          const parent = scroller ?? document.scrollingElement
          if (!screen) origin.current = { parent, top: parent?.scrollTop, id: next.id, kind: next.kind }
          setNotice(null)
        }
        setPanel(next)
      }
      const onTasks = (focusId, filterVm) => open({ kind: 'tasks', focusId, filterVm })
      const manageEnvironments = members => open({ kind: 'environments', members })
      const leave = () => {
        if (busy === 'roots' || busy === 'add' || guard.current?.() === false) return
        if (addOpen && (addDraft.name || addDraft.vmx) && !window.confirm(t('discard'))) return
        if (manageOpen && rootsDraft && !window.confirm(t('discard'))) return
        setAddDraft({ vmx: '', name: '' })
        setRootsDraft('')
        setRootsOpen(false)
        setPanel(null)
      }
      const switchTab = tab => {
        if (tab === panel.tab || busy === 'roots' || guard.current?.() === false) return
        setNotice(null)
        setPanel({ kind: 'manage', tab })
      }
      useEffect(() => {
        const root = container.current
        if (!root) return
        if (screen) {
          root.querySelector('.vm-subhead button')?.focus({ preventScroll: true })
          root.scrollIntoView({ block: 'start', inline: 'nearest' })
        } else if (origin.current) {
          const { parent, top, id, kind } = origin.current
          const target = id ? [...root.querySelectorAll('.vm-item')].find(item => item.dataset.vm === id)?.querySelector('.vm-name')
            : root.querySelector(kind === 'manage' ? '.vm-manage' : kind === 'tasks' ? '.vm-task-button'
              : kind === 'environments' ? '.vm-env-manage' : '.vm-add')
          target?.focus({ preventScroll: true })
          if (parent) parent.scrollTop = top
          origin.current = null
        }
      }, [screen])

      const load = useCallback(async (options = {}) => {
        if (options.poll && loading.current) return
        const id = ++loadId.current
        loading.current = true
        const result = await call('list', { refresh: options.refresh === true }, tRef.current)
        if (id !== loadId.current) return
        loading.current = false
        if (!result.ok) {
          setState((s) => ({ ...s, status: 'ready', error: result.error }))
          return
        }
        const value = result.value
        setState({
          status: 'ready',
          vms: (value.vms ?? []).map(vm => ({ ...vm, system: guestSystem(vm) })),
          actions: value.actions ?? [],
          taskSummary: value.taskSummary,
          environments: value.environments,
          environmentError: value.environmentError,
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
          load({ poll: true })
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
        if (action === 'power') {
          setGuests(old => ({ ...old, [id]: undefined }))
          overview.remember(state.vms.find(vm => vm.id === id)?.sshKey, null, null)
        }
        const result = await call(action, payload, tRef.current)
        setBusy('')
        if (!result.ok) {
          setNotice({ id, kind: 'error', text: result.error })
          return false
        }
        const kind = noticeKind(result)
        setNotice({ id, kind, text: result.value?.message ?? (kind === 'ok' ? optimisticMessage ?? '' : t('uncertain')) })
        await load({ refresh: true })
        return kind === 'ok'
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
          setNotice({ id: vm.id, kind: 'error', text: tRef.current(result.value.guest.reason === 'tools-outdated' ? 'healthOutdated' : 'guestUnavailable') })
        }
      }

      const taskCount = (state.taskSummary?.running ?? 0) + (state.taskSummary?.unknown ?? 0)
      const taskHint = [t('taskCenter'), state.taskSummary?.running && t('taskActive', { count: state.taskSummary.running }),
        state.taskSummary?.unknown && t('taskNeedsReview', { count: state.taskSummary.unknown })].filter(Boolean).join(' · ')
      const header = h('div', { className: 'vm-bar' },
        h('div', { className: 'vm-grow' },
          h('h3', { style: S.h, title: t('intro') }, t('heading')),
          state.status === 'ready' && !state.error && h('div', { style: { ...S.row, ...S.meta, marginTop: 3 } },
            t('totalVms', { count: state.vms.length }),
            h('span', { className: 'vm-bar', style: { color: C.ok } },
              h('span', { style: { ...S.dot, background: C.ok } }),
              t('runningVms', { count: state.vms.filter(vm => vm.state === 'running').length })))),
        (state.taskSummary || state.error) && h('button', {
          type: 'button', className: 'vm-btn vm-task-button', title: taskHint, 'aria-label': t('taskCenter'),
          onClick: () => onTasks(),
        }, glyph('clock'), h('span', { className: 'vm-label' }, t('taskCenter')),
        taskCount > 0 && h('span', { className: 'vm-task-badge', style: { color: state.taskSummary.running ? C.info : C.warn } }, taskCount)),
        h('button', {
          className: 'vm-btn vm-icon', disabled: busy === 'refresh', onClick: refresh,
          'aria-label': busy === 'refresh' ? t('refreshing') : t('refresh'), title: t('refresh'),
        }, glyph('refresh')),
        h('button', {
          className: 'vm-btn vm-icon vm-manage', title: t('manage'), 'aria-label': t('manage'),
          onClick: () => open({ kind: 'manage', tab: 'general' }),
        }, glyph('settings')),
        h('button', {
          className: 'vm-btn vm-add', 'data-variant': 'primary', style: S.primary, disabled: !permissions.config && !permissions.ovf && !permissions.provision,
          title: t('add'), 'aria-label': t('add'), onClick: () => open({ kind: 'add' }),
        }, glyph('plus'), h('span', { className: 'vm-label' }, t('add'))))

      const footer = h('div', { className: 'vm-bar vm-footer' },
        h('span', { className: 'vm-grow', style: S.meta }, state.at > 0 ? `${t('lastUpdated')} ${formatClock(state.at)}` : t('never')),
        ...PROJECT_LINKS.map(([name, href]) => h('a', {
          key: name, href, target: '_blank', rel: 'noopener noreferrer', className: 'vm-btn', title: href,
        }, name, glyph('external', 13))))

      const saveRoots = async paths => {
        if (busy === 'roots' || !permissions.config) return
        setBusy('roots')
        setNotice(null)
        const result = await call('setRoots', { roots: paths }, tRef.current)
        if (result.ok) {
          setRootsDraft('')
          setRootsOpen(false)
          setNotice({ id: null, kind: 'ok', text: t('rootsSaved') })
          await load({ refresh: true })
        } else setNotice({ id: null, kind: 'error', text: result.error })
        setBusy('')
      }
      const rootsCard = h('section', { className: 'vm-section' },
        h('div', { className: 'vm-bar' },
          h('h4', { className: 'vm-grow' }, t('rootsTitle'), ' ', state.roots.length),
          !rootsOpen && h('button', { className: 'vm-btn', disabled: !permissions.config || busy === 'roots',
            onClick: () => { setNotice(null); setRootsOpen(true) } }, glyph('plus', 14), t('rootsAdd'))),
        h('div', { style: S.meta }, t('rootsHint')),
        ...state.roots.map(root => h('div', { key: root.path, className: 'vm-root' },
          glyph('folder'),
          h('span', { className: 'vm-grow', style: { fontFamily: MONO, fontSize: 12 } }, root.path,
            !root.exists && h('span', { style: S.error }, ' · ', t('rootsMissing'))),
          permissions.config && h('button', {
            type: 'button', className: 'vm-btn vm-subtle', disabled: busy === 'roots' || rootsOpen,
            onClick: () => {
              if (window.confirm(t('rootRemoveAsk', { path: root.path }))) saveRoots(state.roots.filter(r => r.path !== root.path).map(r => r.path))
            },
          }, t('rootsRemove')))),
        !state.roots.length && !rootsOpen && h('div', { style: S.meta }, t('rootsEmpty')),
        rootsOpen && h('form', { className: 'vm-editor vm-section', onSubmit: e => {
          e.preventDefault()
          const candidate = rootsDraft.trim()
          if (!/^[A-Za-z]:[\\/]/.test(candidate) && !candidate.startsWith('/')) {
            setNotice({ id: null, kind: 'error', text: t('rootsNeedAbsolute') })
            return
          }
          saveRoots([...state.roots.map(r => r.path), candidate])
        } },
        h('input', { value: rootsDraft, autoFocus: true, required: true, disabled: busy === 'roots',
          placeholder: t('rootsPlaceholder'), 'aria-label': t('rootsTitle'), onChange: e => { setRootsDraft(e.target.value); setNotice(null) } }),
        h('div', { style: S.row },
          h('button', { type: 'submit', className: 'vm-btn', style: S.primary, disabled: busy === 'roots' || !rootsDraft.trim() }, t('rootsAdd')),
          h('button', { type: 'button', className: 'vm-btn', disabled: busy === 'roots',
            onClick: () => { setRootsOpen(false); setRootsDraft(''); setNotice(null) } }, t('cancel')))))

      const selectAdd = tab => {
        if (panel.tab === tab || busy === 'add' || guard.current?.() === false) return
        if ((addDraft.name || addDraft.vmx) && !window.confirm(t('discard'))) return
        setAddDraft({ vmx: '', name: '' })
        setNotice(null)
        setPanel({ kind: 'add', tab })
      }
      const addCard = addOpen
        ? h('div', { className: 'vm-editor vm-stack' },
          h(SectionTabs, { label: t('add'), current: panel.tab || 'registerVm', select: selectAdd, tabs: ['registerVm', 'createVm', 'importOvf'] }),
          panel.tab && panel.tab !== 'registerVm'
            ? h(OperationPanel, { key: panel.tab, initialAction: panel.tab, state, load, guard, onTasks })
            : h('div', { className: 'vm-stack' },
          h('div', { className: 'vm-section' },
            h(Field, { label: 'vmx', hint: t('addHint') },
              h('input', {
                value: addDraft.vmx,
                placeholder: t('vmxPlaceholder'),
                onChange: (event) => setAddDraft((current) => ({ ...current, vmx: event.target.value })),
              })),
            h(Field, { label: t('displayName') },
              h('input', {
                value: addDraft.name,
                onChange: (event) => setAddDraft((current) => ({ ...current, name: event.target.value })),
              }))),
          h('div', { style: S.row },
            h('button', {
              'data-variant': 'primary',
              style: { ...S.button, ...S.primary },
              disabled: !permissions.config || busy === 'add' || addDraft.vmx.trim().length === 0,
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
                setPanel(null)
                setNotice({ id: null, kind: 'ok', text: result.value?.message ?? '' })
                await load({ refresh: true })
              },
            }, busy === 'add' ? t('busy') : t('addSubmit')),
            h('button', { style: S.button, disabled: busy === 'add', onClick: leave }, t('cancel')))))
        : null

      const renderVm = (vm, choice, standalone = false) => {
        const permissions = vm.readOnly ? {} : state.permissions
        const isPanel = panel?.id === vm.id
        const kind = isPanel ? panel.kind : null
        const show = next => open({ id: vm.id, kind: next })
        const vmBusy = busy.startsWith(`${vm.id}:`)
        const noticeHere = notice?.id === vm.id ? notice : null
        const running = vm.state === 'running'
        const paused = vm.state === 'paused'
        const startable = vm.state === 'stopped' || vm.state === 'suspended'
        const mode = modes[vm.id] ?? 'soft'
        const powerAllowed = !vm.missing && permissions.power === true
        const hasPowerOptions = powerAllowed && (startable || running || paused)
        const power = (key, action, extra = {}) => {
          if (!powerAllowed || vmBusy) return
          if (action === 'stop' || action === 'reset' || extra.mode === 'hard') {
            const prompt = t('confirmPower', { action: t(key), name: vm.name }) + '\n' + vm.vmx
            if (!window.confirm(extra.mode === 'hard' ? prompt + '\n' + t('confirmHard') : prompt)) return
          }
          act(key, 'power', { id: vm.id, action, ...extra }, vm.id)
        }
        // 挂起的虚拟机用 start 恢复，只有暂停状态才使用 unpause。
        const primary = running ? ['stop', 'stop', { mode: 'soft' }]
          : paused && canCapability('unpause') ? ['resume', 'unpause']
            : startable ? [vm.state === 'suspended' ? 'resume' : 'start', 'start'] : null
        const powerButton = (key, action, extra, disabled = false) => h('button', {
          type: 'button', style: S.button, disabled: vmBusy || !powerAllowed || disabled,
          onClick: () => power(key, action, extra),
        }, t(key))
        const shortcut = (target, label, icon, disabled = vm.missing, title) => h('button', {
          type: 'button', className: icon ? 'vm-btn' : undefined, style: icon ? undefined : S.button,
          disabled, title, onClick: () => show(target),
        }, icon && glyph(icon), t(label))
        const configHint = permissions.config ? t('configHint') : t('permDenied', { scope: 'config' })
        const statusColor = vmStateColor(vm)
        const statusTitle = vm.stateVerified === false && vm.stateError ? (vm.stateError.message || String(vm.stateError)) : undefined
        const linked = overview.links[vm.sshKey]
        const sshPanel = compact => h(SshPanel, {
          key: vm.sshKey + '/' + vm.sshInstance, entry: vm, getEditor, guard, overview,
          compact,
          start: startable && powerAllowed && !vmBusy
            ? () => act('start', 'power', { id: vm.id, action: 'start' }, vm.id) : null,
        })

        if (standalone) return h('div', { key: vm.id, className: 'vm-stack' },
          vmBusy && h('span', { role: 'status', style: S.meta }, t('busy')),
          noticeHere && h('div', { role: 'status', style: noticeStyle(noticeHere.kind) }, noticeHere.text),
          kind === 'power' && h('div', { className: 'vm-stack' },
            h('span', { style: S.name }, t('powerOptions')),
            h('div', { style: S.row },
              startable && powerButton('start', 'start'),
              startable && powerButton('startGui', 'start', { gui: true }),
              startable && powerButton('waitStart', 'start', { stage: 'ip' },
                !['start', 'list', 'checkToolsState', 'getGuestIPAddress'].every(canCapability)),
              (running || paused) && h(ModeSwitch, { value: mode, onChange: next => setModes(current => ({ ...current, [vm.id]: next })) }),
              (running || paused) && powerButton('stop', 'stop', { mode }),
              running && powerButton('suspend', 'suspend', { mode }),
              running && powerButton('pause', 'pause', {}, !canCapability('pause')),
              paused && powerButton('resume', 'unpause', {}, !canCapability('unpause')),
              (running || paused) && powerButton('reset', 'reset', { mode }),
              h('button', { style: S.button, onClick: leave }, t('cancel')))),
          kind === 'advanced' && h(OperationPanel, { state, vm, load, guard, onTasks }),
          kind === 'snapshots'
            ? h(SnapshotPanel, {
              entry: vm, readOnly: !permissions.snapshot,
              guard, onClose: leave,
              onChanged: (message) => {
                setNotice({ id: vm.id, kind: 'ok', text: message })
                load({ refresh: true })
              },
            })
            : null,
          kind === 'config'
            ? h(ConfigPanel, {
              entry: vm,
              readOnly: permissions.config !== true,
              guard, onClose: leave,
              onChanged: (message) => {
                setPanel(null)
                setNotice({ id: vm.id, kind: 'ok', text: message })
                load({ refresh: true })
              },
            })
            : null,
          kind === 'ssh' && sshPanel(false),
          kind === 'remove'
            ? h(RemovePanel, {
              entry: vm,
              canDelete: permissions.delete === true, canPurge: canCapability('deleteVM'),
              guard, onClose: leave,
              onChanged: (message) => {
                setPanel(null)
                setNotice(null)
                load({ refresh: true })
                if (typeof message === 'string' && message.length > 0) setNotice({ id: null, kind: 'ok', text: message })
              },
            })
            : null)

        return h('div', { key: vm.id, className: 'vm-item', 'data-vm': vm.id },
          h('div', { className: 'vm-bar vm-line' },
            h('button', {
              type: 'button', className: 'vm-name vm-grow', title: vm.vmx,
              'aria-expanded': choice ? undefined : isPanel, 'aria-pressed': choice?.checked, disabled: choice?.disabled,
              onClick: choice ? choice.onChange : () => isPanel ? setPanel(null) : show('details'),
            },
            h(GuestIcon, { vm }),
            h('span', { className: 'vm-grow' },
              h('span', { className: 'vm-bar' },
                h('strong', null, vm.name),
                !choice && h('span', { className: 'vm-chevron', style: { color: C.textDim } }, glyph(isPanel ? 'up' : 'down', 13))),
              h('span', { className: 'vm-stat' },
                [vm.readOnly && t('readonlyVm'), vm.encrypted && t('encryptedBadge'),
                  vm.missing ? t('missingBadge') : resourceSummary(vm, t) || vm.system.title].filter(Boolean).join(' · ')),
              h(SshStatus, { vm, overview }))),
            h('span', { className: 'vm-status vm-bar', style: { color: statusColor }, title: statusTitle },
              h('span', { style: { ...S.dot, background: statusColor } }), vmStateLabel(vm, t)),
            !choice && primary && powerAllowed && h('button', {
              className: 'vm-btn vm-power', disabled: vmBusy, onClick: () => power(...primary),
              'aria-label': t(primary[0]) + ' ' + vm.name,
            }, t(primary[0])),
            choice ? h('input', {
              type: 'checkbox', className: 'vm-end', 'aria-label': t('selectVm') + ' ' + vm.name, ...choice,
            }) : h(VmMenu, { vm },
              shortcut('details', 'details', 'info', false),
              state.taskSummary && h('button', { type: 'button', className: 'vm-btn', onClick: () => onTasks(undefined, vm.vmx) },
                glyph('clock'), t('taskCenter')),
              shortcut('snapshots', 'snapshots', 'snapshots'),
              shortcut('config', 'config', 'settings', vm.missing || !permissions.config, configHint),
              shortcut('ssh', 'sshManage', 'ssh', vm.missing && !linked),
              (running || paused) && h('button', {
                className: 'vm-btn', disabled: vm.missing || vmBusy, onClick: () => { show('details'); fetchGuest(vm) },
              }, glyph('info'), t('guestInfo')),
              h('button', {
                className: 'vm-btn', disabled: vm.missing || vmBusy, onClick: () => act('open', 'openFolder', { id: vm.id }, vm.id, t('opened')),
              }, glyph('folder'), t('openFolder')),
              h('hr'),
              hasPowerOptions && shortcut('power', 'powerOptions', 'power'),
              shortcut('advanced', 'advanced', 'filter'),
              h('hr'),
              h('button', {
                className: 'vm-btn', style: permissions.delete ? { color: C.bad } : undefined, disabled: !permissions.delete,
                title: !permissions.delete ? t('permDenied', { scope: 'delete' }) : undefined, onClick: () => show('remove'),
              }, glyph('remove'), t('remove')))),
          ...(vm.alerts ?? []).map(alert => h('div', { key: alert, style: S.error }, '⚠ ' + alert)),
          vm.metricsError && h('div', { style: S.hint }, vm.metricsError),
          vmBusy && h('div', { role: 'status', style: S.hint }, busy.endsWith(':guest') ? t('guestFetching') : t('busy')),
          noticeHere && h('div', { role: 'status', style: noticeStyle(noticeHere.kind) }, noticeHere.text),
          isPanel && h('div', { style: { paddingBottom: 12 } },
            kind === 'details' && h('div', { style: { ...S.card, border: 'none', gap: 12 } },
              h(VmDetails, { vm, guest: guests[vm.id] }),
              linked && sshPanel(true),
              !vm.missing && h('div', { style: S.row },
                shortcut('snapshots', 'snapshots'),
                shortcut('config', 'config', null, !permissions.config, configHint),
                !linked && shortcut('ssh', 'sshManage'),
                hasPowerOptions && shortcut('power', 'powerOptions'),
                shortcut('advanced', 'advanced')))))
      }

      const permissionSummary = h('div', { style: S.meta, title: t('permHint') },
        ['power', 'snapshot', 'config', 'delete'].map(scope => {
          const label = t(`perm${scope[0].toUpperCase()}${scope.slice(1)}`)
          return label + ' ' + (permissions[scope] === true ? t('permOn') : t('permOff'))
        }).join('  ·  '))

      const management = manageOpen && h('div', { className: 'vm-stack' },
        h(SectionTabs, { label: t('manage'), current: panel.tab, select: switchTab, tabs: ['general', 'hostTools', 'diagTitle'] }),
        panel.tab === 'general' && h('div', { className: 'vm-stack' },
          rootsCard,
          h('section', { className: 'vm-section' },
            h('h4', null, t('about')),
            h('div', { className: 'vm-detail' },
              h('span', { style: S.label }, 'dsh-vm-control'), h('span', null, 'v' + (state.version || '—')),
              h('span', { style: S.label }, 'vmrun'), h('span', { title: state.vmrun.path },
                state.vmrun.found ? [state.vmrun.hostType, state.vmrun.version].filter(Boolean).join(' · ') : t('unavailable')),
              h('span', { style: S.label }, t('permsTitle')), permissionSummary))),
        panel.tab === 'hostTools' && h(OperationPanel, { state, load, guard, onTasks }),
        panel.tab === 'diagTitle' && h(DiagnosticsCard, { guard }))

      const subhead = screen && h('div', { className: 'vm-bar vm-subhead' },
        h('button', { className: 'vm-btn vm-icon', title: t('backList'), 'aria-label': t('backList'), onClick: leave }, glyph('back', 18)),
        current && h(GuestIcon, { vm: current }),
        h('div', { className: 'vm-grow' },
          h('h3', { style: S.h }, current?.name ?? t(manageOpen ? 'manage' : addOpen ? 'add' : tasksOpen ? 'taskCenter' : envOpen ? 'environments' : 'heading')),
          current && h('div', { className: 'vm-stat' }, resourceSummary(current, t))),
        current && h('span', { className: 'vm-bar', style: S.meta },
          h('span', { style: { ...S.dot, background: vmStateColor(current) } }), vmStateLabel(current, t)))

      return h('div', { className: SCOPE, style: S.page, ref: container },
        h('style', { key: 'scope-style' }, CSS),
        screen ? subhead : header,
        state.status === 'ready' && !state.error && !state.vmrun.found && h('div', { style: S.error }, t('vmrunMissing')),
        state.error && h('div', { style: S.error }, state.error),
        !screen && state.notes.length > 0 && h('div', { style: S.hint }, state.notes.map(note =>
          note.kind === 'root-missing' ? t('rootsMissing') + ' · ' + note.path : note.path + ' (' + note.depth + ')').join(' · ')),
        management,
        tasksOpen && h(TaskCenter, { state, load, focusId: panel.focusId, filterVm: panel.filterVm }),
        envOpen && h(Environments, { state, load, guard, members: panel.members, selectedId: environmentId, onSaved: savedEnvironment,
          useGroup: id => { selectEnvironment(id); setPanel(null) } }),
        addCard,
        notice && !notice.id && h('div', { role: 'status', style: noticeStyle(notice.kind) }, notice.text),
        screen && panel.id && (current && (!current.missing || screen === 'remove' || screen === 'ssh')
          ? renderVm(current, null, true) : h('div', { role: 'alert', style: S.error }, t('targetGone'))),
        !screen && state.status === 'loading' && h('div', { style: S.meta }, t('loading')),
        !screen && state.status === 'ready' && !state.vms.length && h('div', { style: S.meta }, t('empty')),
        h(Fleet, { state, renderVm, load, hidden: !!screen || (!state.vms.length && !state.environments?.length && !state.environmentError),
          environmentId, selectEnvironment, manageEnvironments, onTasks }),
        (!screen || manageOpen) && footer)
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
      const call = settled ? block.call ?? block : block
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
        code: block.error?.code,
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
    }

    // Receipts are immutable transcript entries. Only poll their own task,
    // never resubmit the command or infer completion from a missing record.
    function VmResultCard({ headline, running, failed, code, text, background }) {
      const t = useT()
      let value
      if (!running && !failed && text.trimStart().startsWith('{')) {
        try { value = JSON.parse(text) } catch { /* partial or historical text */ }
      }
      const receipt = value?.accepted === true ? value.task : undefined
      const id = receipt?.id
      const started = receipt?.startedAt
      const [live, setLive] = useState(null)
      useEffect(() => {
        if (!id || typeof id !== 'string') return
        const controller = new AbortController()
        let timer, busy, finished
        const poll = async () => {
          if (busy || finished || controller.signal.aborted) return
          window.clearTimeout(timer)
          if (document.visibilityState === 'hidden') return
          busy = true
          const reply = await call('tasks', { taskId: id }, t, controller.signal)
          busy = false
          if (controller.signal.aborted) return
          const row = reply.ok && reply.value?.tasks?.find?.(task =>
            task.id === id && (started === undefined || task.startedAt === started))
          const task = row && Object.hasOwn(taskStates, row.status) ? row : null
          setLive({ id, started, task })
          finished = task ? task.status !== 'running' : !reply.transport
          if (!finished) timer = window.setTimeout(poll, task ? 1500 : 7000)
        }
        void poll()
        document.addEventListener?.('visibilitychange', poll)
        return () => {
          controller.abort()
          window.clearTimeout(timer)
          document.removeEventListener?.('visibilitychange', poll)
        }
      }, [id, started, t])
      const observed = id && live?.id === id && live.started === started
      const task = observed ? live.task : receipt
      const single = Array.isArray(value?.tasks) && value.tasks.length === 1 ? value.tasks[0] : null
      let state = running ? 'running' : failed ? 'failed' : 'neutral'
      let badge
      if (failed) {
        if (['APPROVAL_REJECTED', 'APPROVAL_UNAVAILABLE', 'AUTO_REVIEW_DENIED', 'AUTO_REVIEW_FAILED'].includes(code)) badge = 'callDenied'
        else if (['ABORTED', 'ABORTED_BEFORE_DISPATCH', 'APPROVAL_CANCELLED', 'AUTO_REVIEW_STOPPED', 'interrupted'].includes(code)) {
          state = 'unknown'
          badge = 'callCancelled'
        } else if (/^(Error: )?\[VM_UNCONFIRMED\]/.test(text)) state = 'unknown'
      } else if (receipt || background && !running) {
        state = id && task && Object.hasOwn(taskStates, task.status) ? task.status : 'unknown'
        if (task?.cancelRequested) badge = 'taskCancelling'
        if (observed && task) text = JSON.stringify(task, null, 2)
        else if (!id || observed && !task) text = t('taskUnavailableNow') + (id ? '\n' + id : '')
      } else if (value?.reason === 'unconfirmed' || value?.status === 'unknown' || value?.aborted || value?.timedOut) state = 'unknown'
      else if (value?.ok === false || value?.retried?.persisted === false) state = 'failed'
      else if (single && Object.hasOwn(taskStates, single.status)) state = single.status
      else if (value?.running > 0) state = 'running'
      else if (value?.unknown > 0) state = 'unknown'
      const [label, , color] = taskStates[state] ?? []
      return h('div', { style: T.card, 'data-vm-state': state },
        h('div', { style: T.head },
          h('span', { style: color ? { ...T.dot, background: color } : T.dot, 'aria-hidden': true }),
          h('span', { style: T.headText, title: headline }, headline),
          (badge || label) && h('span', { style: { ...T.badge, color }, role: 'status' }, t(badge || label))),
        text.length > 0
          ? h('pre', { style: T.pre }, text)
          : h('div', { style: T.empty }, running ? t('running') : t('noOutput')))
    }

    function VmToolRow(props) {
      const t = useT()
      const call = callOf(props?.block)
      if (call === null) return null
      return h(VmResultCard, { headline: headlineOf(call, t), running: !call.settled, failed: call.isError,
        code: call.code, text: call.text, background: call.args.background === true })
    }

    /**
     * `/vm` 命令自己的行：让它的输出也呈终端样式，而不是通用的折叠 <pre>。
     * @param props - 命令行注入的节点。
     * @returns 卡片视图。
     */
    function VmCommandRow(props) {
      const node = props?.node
      const outcome = node?.outcome
      const running = outcome === null || outcome === undefined
      const text = typeof outcome?.text === 'string' ? outcome.text : ''
      const failed = outcome?.kind === 'error'
      const name = typeof node?.name === 'string' && node.name.length > 0 ? node.name : 'vm'
      return h(VmResultCard, { headline: `/${name}`, running, failed, text })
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
        const getEditor = () => {
          try {
            const editor = ctx.get('sshVaultVmEditor')
            if (editor?.version === 1 && typeof editor.Create === 'function') return editor.Create
          } catch { /* copy-only fallback */ }
        }
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: SECTION_ID,
          order: 30,
          label,
          ...loc,
        }, withLocale(props => h(VmControlSettings, { ...props, getEditor }))))
        ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon',
          id: SECTION_ID,
        }, VmSettingsIcon))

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
