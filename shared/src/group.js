// “我的设备”分组（不依赖 uTools 会员的数据同步）：每台电脑有自己的分组密钥，
// 连接成功后可把对方加入（对方收到密钥后也登记到这个分组）。信令服务只看到由密钥派生的两个摘要：
//   group：分组编号（用于查询成员）；token：加入凭证（服务端只保存它的摘要，拿不到密钥就无法加入）
const encoder = new TextEncoder();

export function isGroupKey(key) {
    return typeof key === 'string' && /^[0-9a-f]{64}$/.test(key);
}

export function newGroupKey() {
    return [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(text) {
    const digest = await crypto.subtle.digest('SHA-256', encoder.encode(text));
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** 由分组密钥派生分组编号与加入凭证 */
export async function groupIds(key) {
    if (!isGroupKey(key)) throw new Error('分组密钥无效');
    const [group, token] = await Promise.all([sha256Hex(`uremote-group:${key}`), sha256Hex(`uremote-group-join:${key}`)]);
    return { group, token };
}

/** 同一 uTools 账号的判断依据（不含账号原文）：头像地址的摘要 */
export async function accountHash(user) {
    const avatar = user && typeof user.avatar === 'string' ? user.avatar : '';
    return avatar ? (await sha256Hex(`uremote-acct:${avatar}`)).slice(0, 32) : '';
}

export { sha256Hex };
