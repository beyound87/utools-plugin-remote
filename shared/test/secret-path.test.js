import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { isSecretPath } = createRequire(import.meta.url)('../../plugin/public/file-io.cjs');

// 远程读取（浏览、下载）不能碰到登录状态、保存的密码与密钥
test('remote read denylist covers credentials of common apps', () => {
    const blocked = [
        'C:/Users/a/AppData/Roaming/discord/Local Storage/leveldb/x.log',
        'C:/Users/a/AppData/Roaming/DingTalk/cfg.json',
        'C:/Users/a/AppData/Roaming/FileZilla/sitemanager.xml',
        'C:/Users/a/AppData/Roaming/Microsoft/Windows/PowerShell/PSReadLine/ConsoleHost_history.txt',
        'C:/Users/a/.m2/settings.xml',
        'C:/Users/a/project/.env',
        'C:/Users/a/.ssh/id_rsa',
        'C:/Users/a/AppData/Local/Google/Chrome/User Data/Default/Login Data'
    ];
    for (const p of blocked) assert.equal(isSecretPath(p), true, p);
    for (const p of ['C:/Users/a/Desktop/报价单.xlsx', 'D:/work/environment.md', 'C:/Users/a/Documents/notes.txt']) assert.equal(isSecretPath(p), false, p);
});
