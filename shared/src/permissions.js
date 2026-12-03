// 每次远程的权限：被控端在确认窗口（或默认配置）中授予，控制端据此禁用对应功能，被控端执行前再校验一次
export const PERMISSIONS = [
    { key: 'input', name: '控制鼠标和键盘' },
    { key: 'clipboard', name: '同步剪贴板' },
    { key: 'files', name: '传输文件' },
    { key: 'browse', name: '浏览我的文件' },
    { key: 'audio', name: '听到电脑的声音' },
    { key: 'power', name: '重启、关机、注销' },
    { key: 'record', name: '允许对方录制画面' }, // 录像保存在对方本地：官方客户端遵守此设置，无法从本机强制
    // 高风险：默认不勾选，必须明确授予
    { key: 'shell', name: '命令行与任务管理器', off: true },
    { key: 'tunnel', name: '端口映射（访问我的网络）', off: true }
];

export const DEFAULT_PERMS = Object.fromEntries(PERMISSIONS.map((p) => [p.key, !p.off]));

/** 规整权限对象：只保留已知项；普通项缺省按允许（兼容旧版本），高风险项缺省按不允许 */
export function sanitizePerms(value) {
    const out = {};
    const v = value && typeof value === 'object' ? value : {};
    for (const { key, off } of PERMISSIONS) out[key] = off ? v[key] === true : v[key] !== false;
    return out;
}
