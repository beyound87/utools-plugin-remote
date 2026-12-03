// uTools 与 preload 能力的统一入口；浏览器开发预览（vite dev）时提供替身，便于调界面
export const ut = window.utools || null;
export const svc = window.services || null;
export const inUtools = Boolean(ut && svc);

/** 信令服务地址：构建时注入（部署 Cloudflare 后改为正式地址），设置中也可修改 */
export const DEFAULT_SIGNAL_URL = import.meta.env.VITE_SIGNAL_URL || 'ws://127.0.0.1:8787';
/** 网页控制端地址（邀请链接用） */
export const WEB_URL = import.meta.env.VITE_WEB_URL || 'http://127.0.0.1:5184';

export function systemDark() {
    if (ut && typeof ut.isDarkColors === 'function') return ut.isDarkColors();
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches || false;
}

const memoryDb = new Map();
/** 随 uTools 账号同步的存储（外观等偏好）；开发预览时用内存 */
export const db = {
    get(key) {
        if (ut?.dbStorage) return ut.dbStorage.getItem(key);
        return memoryDb.get(key) ?? null;
    },
    set(key, value) {
        // 存成纯数据：响应式对象（Proxy）经 uTools 跨进程序列化会抛错，改动就存不住（地址簿、最近连接）
        const plainValue = value === undefined ? null : JSON.parse(JSON.stringify(value));
        if (ut?.dbStorage) ut.dbStorage.setItem(key, plainValue);
        else memoryDb.set(key, plainValue);
    }
};

/** 其他电脑的数据同步过来（uTools onDbPull 只能注册一个回调：这里统一分发给各个数据模块） */
const pullListeners = new Set();
export function onDbPull(fn) {
    if (!pullListeners.size)
        ut?.onDbPull?.((docs) => {
            for (const listener of pullListeners) {
                try {
                    listener(docs);
                } catch {
                    /* 单个模块刷新失败不影响其他模块 */
                }
            }
        });
    pullListeners.add(fn);
}

const memoryLocal = new Map();
/** 仅本机的存储（私钥等），不同步 */
export const local = {
    read(name) {
        return svc ? svc.local.read(name) : memoryLocal.get(name) ?? null;
    },
    write(name, value) {
        if (svc) svc.local.write(name, value);
        else memoryLocal.set(name, value);
    }
};

export function copyText(text) {
    if (ut?.copyText) return ut.copyText(text);
    return navigator.clipboard?.writeText(text);
}

export function deviceName() {
    try {
        const os = ut?.isMacOS?.() ? 'Mac' : ut?.isLinux?.() ? 'Linux' : 'Windows';
        return `${os} 电脑`;
    } catch {
        return '我的电脑';
    }
}
