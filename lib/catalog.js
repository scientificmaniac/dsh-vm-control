import { getLocale } from './i18n.js'
import { GUEST_TEMPLATES } from './provision.js'
import { NIC_MODELS } from './hardware.js'
import { STAGES } from './readiness.js'
import { isTaskAction } from './tasks.js'

// One allowlist for model schema, settings forms and execution. Fields marked ? are optional.
const fields = {
  taskId: ['后台任务编号'],
  retry: ['重试保存任务记录', 'boolean'],
  environmentId: ['环境编号'],
  environmentRevision: ['最近读取的环境修订号'],
  members: ['按启动顺序排列的 VMX 绝对路径', 'array'],
  scheduleKind: ['任务类型', ['snapshot', 'backup']],
  scheduleAction: ['操作', ['save', 'pause', 'resume', 'run', 'remove', 'reset']],
  intervalMinutes: ['执行间隔（分钟，保存时必填）', 'integer'],
  keep: ['保留份数（留空不清理）', 'integer'],
  missedPolicy: ['错过时处理', ['once', 'skip']],
  stage: ['就绪阶段（guest 接受 Tools 或静态 IP 端口）', STAGES, 'ip'],
  ipMode: ['地址来源（auto 优先探测静态地址）', ['auto', 'tools', 'static'], 'auto'],
  port: ['TCP 端口', 'integer', 22],
  intervalMs: ['轮询间隔 (ms)', 'integer', 2500],
  timeoutMs: ['超时 (ms)', 'integer'],
  network: ['虚拟网络', 'string', 'VMnet8'],
  networkType: ['网络类型', ['nat', 'hostOnly']],
  natBackend: ['端口转发接口', ['vmrun', 'vmrest'], 'vmrun'],
  subnet: ['子网地址'],
  mask: ['子网掩码'],
  gateway: ['NAT 网关'],
  hostIp: ['宿主虚拟网卡 IPv4'],
  dhcpStart: ['DHCP 起始地址'],
  dhcpEnd: ['DHCP 结束地址'],
  adapterId: ['宿主物理网卡 GUID'],
  enabled: ['启用 VMware 桥接协议', 'boolean'],
  mac: ['MAC 地址，如 00:50:56:00:00:01'],
  protocol: ['协议', ['tcp', 'udp'], 'tcp'],
  hostPort: ['宿主端口', 'integer'],
  guestIp: ['客户机 IPv4'],
  guestPort: ['客户机端口', 'integer'],
  description: ['说明'],
  trashId: ['回收站编号'],
  backupId: ['定时备份编号，留空使用最近一次编辑前的备份'],
  logFile: ['日志文件名，默认 vmware.log'],
  guestOS: ['客户机系统（x64）', Object.keys(GUEST_TEMPLATES)],
  isoPath: ['安装 ISO 绝对路径（留空稍后挂载）'],
  packagePath: ['本地 OVF 或 OVA 绝对路径'],
  packageFormat: ['导出格式', ['ova', 'ovf'], 'ova'],
  cpus: ['虚拟 CPU 总数', 'integer'],
  coresPerSocket: ['每插槽核心数', 'integer'],
  sockets: ['CPU 插槽数', 'integer'],
  memoryMB: ['内存 MB', 'integer'],
  nicModel: ['网卡型号', NIC_MODELS],
  secureBoot: ['UEFI 安全启动', 'boolean'],
  destination: ['新目录绝对路径，须尚不存在'],
  name: ['名称'],
  cloneType: ['克隆类型', ['full', 'linked'], 'full'],
  snapshot: ['源快照'],
  register: ['自动登记', 'boolean', true],
  hostPath: ['宿主绝对路径'],
  guestPath: ['客户机绝对路径'],
  newPath: ['客户机新路径'],
  program: ['客户机程序绝对路径'],
  argv: ['程序参数（每行一个）', 'array'],
  interpreter: ['解释器绝对路径'],
  script: ['脚本', 'text'],
  keys: ['按键文本'],
  pid: ['进程 ID', 'integer'],
  runtime: ['仅当前运行期', 'boolean', false],
  access: ['共享权限', ['readonly', 'writable'], 'readonly'],
  device: ['设备名或槽位，例如 sata0:1'],
  kind: ['变量类型', ['guestVar', 'guestEnv', 'runtimeConfig'], 'guestVar'],
  value: ['变量值'],
  media: ['操作', ['mount', 'eject', 'attach', 'detach']],
  controller: ['控制器，例如 scsi1'],
  present: ['启用', 'boolean'],
  nicIndex: ['网卡序号 (0–9)', 'integer', 0],
  nicPresent: ['启用网卡', 'boolean'],
  nicMode: ['网络模式', ['nat', 'bridged', 'hostonly', 'custom']],
  nicName: ['自定义网络名'],
  firmware: ['固件', ['bios', 'efi']],
  bootOrder: ['启动顺序，例如 hdd,cdrom,ethernet0'],
  usb: ['USB', 'boolean'],
  serial: ['串口 0', 'boolean'],
  sound: ['声卡', 'boolean'],
  vramMB: ['显存 MB', 'integer'],
  accelerate3d: ['3D 加速', 'boolean'],
  nestedVirtualization: ['嵌套虚拟化', 'boolean'],
  operation: ['磁盘操作', ['expand', 'compact', 'defrag']],
  capacityGB: ['总容量 GB', 'integer'],
  diskName: ['盘文件名（含 .vmdk）'],
  diskAdapter: ['磁盘适配器', ['lsilogic', 'buslogic', 'ide'], 'lsilogic'],
}

export const extraProperties = Object.fromEntries(Object.entries(fields).map(([key, [label, type = 'string', initial]]) => {
  const schema = Array.isArray(type) ? { type: 'string', enum: type }
    : type === 'array' ? { type: 'array', items: { type: 'string' } } : { type: type === 'text' ? 'string' : type }
  return [key, { ...schema, description: label, ...(initial === undefined ? {} : { default: initial }) }]
}))

export const catalog = Object.create(null)
function define(group, key, title, scope, params = '', command, confirm = !!scope) {
  const inputs = params.split(' ').filter(Boolean).map(field => ({ key: field.replace('?', ''), optional: field.endsWith('?') }))
  catalog[key] = { group, key, title, scope, inputs, confirm, command, background: isTaskAction(key) }
}

define('host', 'createVm', '从零创建虚拟机', 'provision', 'name guestOS destination isoPath? cpus memoryMB coresPerSocket? capacityGB nicMode nicName? nicModel? timeoutMs?')
define('host', 'importOvf', '导入 OVF / OVA', 'ovf', 'packagePath name destination timeoutMs?')
define('overview', 'exportOvf', '导出 OVF / OVA', 'ovf', 'packageFormat name destination timeoutMs?')
define('host', 'portforwards', '查看端口转发', null, 'network natBackend?', 'listPortForwardings')
define('host', 'setPortForwarding', '添加或更新端口转发', 'network', 'network protocol hostPort guestIp guestPort description? natBackend?', 'setPortForwarding')
define('host', 'deletePortForwarding', '删除端口转发', 'network', 'network protocol hostPort natBackend?', 'deletePortForwarding')
define('host', 'networkEditor', '打开 VMware 虚拟网络编辑器', 'hostNetwork')
define('host', 'networkSettings', '查看 Windows 虚拟网络配置', 'networkConfig', 'network', undefined, false)
define('host', 'configureNetwork', '配置 Windows 子网、NAT 网关与 DHCP 地址池', 'networkConfig', 'network subnet? mask? hostIp? gateway? dhcpStart? dhcpEnd?')
define('host', 'bridgeAdapters', '查看 Windows 物理网卡桥接协议', 'networkConfig', '', undefined, false)
define('host', 'setBridgeBinding', '切换 Windows 物理网卡的 VMware 桥接协议', 'networkConfig', 'adapterId enabled')
define('host', 'createNetwork', '创建 NAT 或仅主机网络', 'networkAdmin', 'network networkType')
define('host', 'dhcpBindings', '查看 DHCP 地址保留', 'networkAdmin', 'network', undefined, false)
define('host', 'setDhcpBinding', '设置 DHCP 地址保留', 'networkAdmin', 'network mac guestIp')
define('host', 'deleteDhcpBinding', '删除 DHCP 地址保留', 'networkAdmin', 'network mac')
define('host', 'downloadPhotonVM', '下载 Photon 虚拟机', 'download', 'destination timeoutMs?', 'downloadPhotonVM')
define('host', 'trash', '查看回收站')
define('host', 'restore', '恢复回收站项目', 'restore', 'trashId destination? name?')
define('host', 'audit', '查看操作记录')
define('host', 'tasks', '任务中心', null, 'taskId? retry?')
define('host', 'environments', '环境分组')
define('host', 'saveEnvironment', '保存环境', 'config', 'name members environmentId? environmentRevision?')
define('host', 'removeEnvironment', '解散环境', 'config', 'environmentId environmentRevision')
define('host', 'startEnvironment', '批量启动', 'power', 'environmentId environmentRevision members')
define('host', 'stopEnvironment', '批量软关机', 'power', 'environmentId environmentRevision members')
define('host', 'snapshotEnvironment', '批量拍快照', 'snapshot', 'environmentId environmentRevision members name')
define('overview', 'wait-ready', '等待就绪', null, 'stage? port? ipMode? timeoutMs? intervalMs?', 'list')
define('overview', 'storage', '磁盘与快照占用')
define('overview', 'history', '资源趋势与峰值')
define('overview', 'schedules', '定时任务和保留记录')
define('overview', 'manageSchedule', '管理定时任务', 'schedule', 'scheduleKind scheduleAction intervalMinutes? keep? missedPolicy?')
define('overview', 'backup', '查看 VMX 备份差异', null, 'backupId?')
define('overview', 'inspectBackups', '检查本机默认及定时备份的缺盘情况')
define('overview', 'migrateBackups', '归档此虚拟机所有缺盘备份', 'restore')
define('overview', 'restoreBackup', '还原 VMX 备份', 'restore', 'backupId?')
define('overview', 'clone', '克隆虚拟机', 'clone', 'name destination cloneType? snapshot? register? timeoutMs?', 'clone')
define('overview', 'vmLogs', '查看与导出 VMware 日志', 'logs', 'logFile?', undefined, false)
define('overview', 'toolsHealth', 'VMware Tools 健康诊断')
define('overview', 'installTools', '启动 Tools 安装', 'maintenance', 'timeoutMs?', 'installTools')
define('overview', 'upgradevm', '升级虚拟硬件', 'maintenance', 'timeoutMs?', 'upgradevm')
define('hardware', 'adapter', '配置网卡', 'devices', 'nicIndex nicPresent? nicMode? nicName? nicModel?')
define('hardware', 'media', '挂载或弹出 ISO，连接或移除已有磁盘', 'devices', 'device media hostPath?')
define('hardware', 'controller', '配置磁盘控制器', 'devices', 'controller present')
define('hardware', 'hardware', '固件、启动顺序与外设', 'devices', 'firmware? secureBoot? bootOrder? usb? sound? serial? vramMB? accelerate3d? nestedVirtualization?')
define('hardware', 'diskMaintenance', '离线磁盘维护', 'disk', 'device operation capacityGB? timeoutMs?')
define('hardware', 'createDisk', '新建并挂载单文件稀疏磁盘', 'disk', 'device diskName capacityGB diskAdapter? timeoutMs?')
define('hardware', 'deleteDisk', '卸载并永久删除插件创建的磁盘', 'diskDelete', 'device diskName')
define('hardware', 'connectNamedDevice', '连接命名设备', 'devices', 'device', 'connectNamedDevice')
define('hardware', 'disconnectNamedDevice', '断开命名设备', 'devices', 'device', 'disconnectNamedDevice')
define('hardware', 'captureScreen', '保存客户机截图', 'capture', 'timeoutMs?', 'captureScreen')
define('sharing', 'shares', '查看共享文件夹')
define('sharing', 'addSharedFolder', '添加共享文件夹', 'shares', 'name hostPath', 'addSharedFolder')
define('sharing', 'removeSharedFolder', '移除共享文件夹', 'shares', 'name', 'removeSharedFolder')
define('sharing', 'enableSharedFolders', '启用共享文件夹', 'shares', 'runtime?', 'enableSharedFolders')
define('sharing', 'disableSharedFolders', '停用共享文件夹', 'shares', 'runtime?', 'disableSharedFolders')
define('sharing', 'setSharedFolderState', '修改共享权限', 'shares', 'name hostPath access', 'setSharedFolderState')
define('sharing', 'readVariable', '读取变量', 'variables', 'kind name', 'readVariable', false)
define('sharing', 'writeVariable', '写入变量', 'variables', 'kind name value', 'writeVariable')
define('guest', 'uploadDirectory', '上传到客户机新目录', 'transfer', 'hostPath guestPath timeoutMs?', 'CopyFileFromHostToGuest')
define('guest', 'downloadDirectory', '下载到宿主新目录', 'transfer', 'guestPath hostPath timeoutMs?', 'CopyFileFromGuestToHost')
define('guest', 'guestMetrics', '采集客户机 CPU、内存和系统盘', 'guestExec', 'timeoutMs?', 'CopyFileFromGuestToHost')

for (const [key, label, inputs, scope = 'guest', confirm = false] of [
  ['listDirectoryInGuest', '列出目录', 'guestPath'],
  ['fileExistsInGuest', '检查文件', 'guestPath'],
  ['directoryExistsInGuest', '检查目录', 'guestPath'],
  ['listProcessesInGuest', '列出进程', ''],
  ['CreateTempfileInGuest', '创建客户机临时文件', '', 'guestWrite', true],
  ['runProgramInGuest', '执行程序', 'program argv?', 'guestExec', true],
  ['runScriptInGuest', '运行脚本', 'interpreter script', 'guestExec', true],
  ['CopyFileFromHostToGuest', '上传文件', 'hostPath guestPath', 'transfer', true],
  ['CopyFileFromGuestToHost', '下载到新文件', 'guestPath hostPath', 'transfer', true],
  ['renameFileInGuest', '重命名文件', 'guestPath newPath', 'guestWrite', true],
  ['createDirectoryInGuest', '创建目录', 'guestPath', 'guestWrite', true],
  ['deleteFileInGuest', '删除文件', 'guestPath', 'guestWrite', true],
  ['deleteDirectoryInGuest', '删除目录', 'guestPath', 'guestWrite', true],
  ['killProcessInGuest', '终止进程', 'pid', 'guestControl', true],
  ['typeKeystrokesInGuest', '输入按键', 'keys', 'guestControl', true],
]) define('guest', key, label, scope, (inputs + ' timeoutMs?').trim(), key, confirm)

export const scopes = [...new Set(Object.values(catalog).map(spec => spec.scope).filter(Boolean))]
export const actionHelp = Object.values(catalog).map(s => s.key + '(' + s.inputs.map(i => i.key + (i.optional ? '?' : '')).join(',') + ')').join(' · ')

const taskTitles = {
  startEnvironment: 'Start environment', stopEnvironment: 'Soft shutdown', snapshotEnvironment: 'Create snapshots',
  tasks: 'Task center', createVm: 'Create VM', clone: 'Clone VM', importOvf: 'Import OVF / OVA',
  exportOvf: 'Export OVF / OVA', downloadPhotonVM: 'Download Photon VM', createDisk: 'Create disk',
  diskMaintenance: 'Disk maintenance', upgradevm: 'Upgrade virtual hardware', installTools: 'Start Tools installer',
  uploadDirectory: 'Upload directory', downloadDirectory: 'Download directory',
  CopyFileFromHostToGuest: 'Upload file', CopyFileFromGuestToHost: 'Download file',
}

export function formCatalog() {
  const zh = getLocale() === 'zh'
  return Object.values(catalog).map(({ inputs, title, ...spec }) => ({
    ...spec, title: zh ? title : taskTitles[spec.key] ?? spec.key.replace(/([a-z])([A-Z])/g, '$1 $2'),
    inputs: inputs.map(({ key, optional }) => ({
      key, optional, ...extraProperties[key],
      ...(key === 'guestOS' ? { labels: GUEST_TEMPLATES } : {}), multiline: fields[key][1] === 'text',
      label: zh ? fields[key][0] : key.replace(/([a-z])([A-Z])/g, '$1 $2'),
    })),
  }))
}

// Pick only declared fields. Other options (including credentials and signal) cannot come from HTTP.
export function parameters(spec, body) {
  const args = {}
  for (const { key, optional } of spec.inputs) {
    const { type, enum: choices, default: initial } = extraProperties[key]
    const value = body[key] === undefined ? initial : body[key]
    if (value === undefined && optional) continue
    const validString = s => typeof s === 'string' && !s.includes('\0') && s.length <= 32768
    const valid = type === 'integer' ? Number.isSafeInteger(value)
      : type === 'array' ? Array.isArray(value) && value.every(validString)
        : type === 'boolean' ? typeof value === 'boolean' : validString(value) && value.trim() !== ''
    if (!valid || (choices && !choices.includes(value))) throw new Error('Invalid or missing argument: ' + key)
    args[key] = value
  }
  return args
}
