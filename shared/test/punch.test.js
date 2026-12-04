import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { isPublicV4 } = createRequire(import.meta.url)('../../plugin/public/punch.cjs');

// 打洞测试的地址由对方提供：只接受规范写法的公网单播 IPv4，防止被拿来往内网、组播或任意写法的地址发包
test('punch: only canonical public unicast IPv4 targets', () => {
    for (const ok of ['114.112.1.2', '120.229.3.4', '8.8.8.8']) assert.equal(isPublicV4(ok), true, ok);
    for (const bad of ['192.168.1.1', '10.0.0.1', '172.16.5.5', '127.0.0.1', '100.64.1.1', '169.254.1.1', '224.0.0.1', '239.1.1.1', '255.255.255.255', '240.0.0.1', '0300.168.1.1', '010.1.1.1', '999.1.1.1', '1.2.3', 'example.com', ['1.2.3.4'], null, '198.18.0.1', '192.0.0.8']) assert.equal(isPublicV4(bad), false, String(bad));
});
