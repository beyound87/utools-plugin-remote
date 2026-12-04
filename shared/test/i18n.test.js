import test from 'node:test';
import assert from 'node:assert/strict';
import { t, setLocale } from '../src/i18n.js';

test('英文界面：精确词条、带占位符的动态文案、嵌套片段', () => {
    setLocale('en');
    assert.equal(t('局域网直连'), 'LAN direct');
    assert.equal(t('网络连接中断，5 秒后自动重新连接（第 1 次）'), 'Connection lost; reconnecting in 5 s (attempt 1)');
    assert.equal(t('12 帧/秒（上限 30）'), '12 fps (cap 30)'); // 片段“（上限 30）”本身也是动态文案
    assert.equal(t('已连接 {n} 台', { n: 3 }), '已连接 3 台'); // 没收录的带变量文案：原样填变量
    assert.equal(t('这句没有收录'), '这句没有收录'); // 没收录：保持中文，不出现空白
    assert.equal(t('Device ABC'), 'Device ABC'); // 非中文（设备名等）原样返回
});

test('中文界面不查表', () => {
    setLocale('zh');
    assert.equal(t('局域网直连'), '局域网直连');
    assert.equal(t('网络连接中断，5 秒后自动重新连接（第 1 次）'), '网络连接中断，5 秒后自动重新连接（第 1 次）');
});

test('固定文字太少的条目不参与模式匹配（不误伤其他句子）', () => {
    setLocale('en');
    assert.equal(t('{n}帧', { n: 30 }), '30 fps');
    assert.equal(t('卡顿掉帧'), '卡顿掉帧'); // 不会被“{n}帧”匹配成“卡顿掉 fps”
    assert.equal(t('本机地址 ↔ 公网地址（UDP）'), 'Local address ↔ Public address (UDP)');
    setLocale('zh');
});

test('箭头分隔的线路逐段翻译，提示条人数', () => {
    setLocale('en');
    assert.equal(t('局域网 → 中继'), 'LAN → Relay');
    assert.equal(t('局域网 → 直连 → 中继'), 'LAN → Direct → Relay');
    assert.equal(t('本机地址 ↔ 公网地址（UDP）'), 'Local address ↔ Public address (UDP)');
    assert.equal(t(`${t('{a} 人', { a: 3 })}正在远程控制你的电脑`), '3 people · controlling your computer'); // 名字或人数都通顺
    assert.equal(t('对方正在帮你操作'), 'The other side · helping you');
    setLocale('zh');
});
