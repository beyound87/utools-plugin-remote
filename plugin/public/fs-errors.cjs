'use strict';

// 文件操作报错 → 用户看得懂的中文（不含 \ / : 等路径字符：发给对方时原样转达，不暴露本机路径）
const MESSAGES = {
    EACCES: '没有权限（文件或文件夹是只读的，或需要管理员权限）',
    EPERM: '没有权限（文件或文件夹是只读的、被占用，或需要管理员权限）',
    EBUSY: '文件正被其他程序占用，请关闭后重试',
    ENOENT: '文件或文件夹不存在（可能已被移动或删除）',
    ENOTDIR: '路径不是文件夹',
    EISDIR: '目标是文件夹，不是文件',
    EEXIST: '已有同名的文件或文件夹',
    ENOTEMPTY: '文件夹不是空的',
    ENOSPC: '磁盘空间不足',
    EFBIG: '目标磁盘不支持这么大的文件（如 FAT32 格式的 U 盘单个文件不能超过 4GB）',
    ENAMETOOLONG: '文件名或路径太长',
    EIO: '读写磁盘出错（磁盘可能已拔出或损坏）',
    EINVAL: '文件名或路径不被系统接受',
    EROFS: '目标磁盘是只读的',
    EMFILE: '同时打开的文件太多，请稍后重试',
    ENFILE: '同时打开的文件太多，请稍后重试',
    EXDEV: '不能跨磁盘移动，请改用复制',
    UNKNOWN: '磁盘不可用（可能是空光驱、读卡器或已断开的网络盘）'
};

/** 有系统错误码的转成中文；其他（已经是中文的业务报错）原样返回 */
function friendlyFsError(error) {
    if (!error || typeof error !== 'object') return new Error(String(error || '操作失败'));
    const text = error.code && MESSAGES[error.code];
    if (!text) return error;
    const out = new Error(text);
    out.code = error.code;
    return out;
}

/** 包装一组函数：抛出的系统错误转成中文（同步、异步都可以） */
function wrapFriendly(api) {
    const out = {};
    for (const [key, fn] of Object.entries(api)) {
        out[key] =
            typeof fn !== 'function'
                ? fn
                : function (...args) {
                      try {
                          const r = fn.apply(this, args);
                          return r && typeof r.then === 'function' ? r.catch((e) => Promise.reject(friendlyFsError(e))) : r;
                      } catch (e) {
                          throw friendlyFsError(e);
                      }
                  };
    }
    return out;
}

module.exports = { friendlyFsError, wrapFriendly, MESSAGES };
