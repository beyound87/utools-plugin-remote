<script setup>
import { t as tr } from '@uremote/shared/i18n';
// 三套首页共用的浮层：邀请二维码、被控期间的文件收发面板
import { computed } from 'vue';
import { formatBytes } from '@uremote/shared/files';
import Icon from '@uremote/shared/ui/Icon.vue';

const props = defineProps({ h: { type: Object, required: true } });

const transfers = computed(() => [...props.h.controlled.transfers].reverse());
const active = computed(() => props.h.controlled.transfers.filter((t) => ['queued', 'waiting', 'sending', 'receiving'].includes(t.state)));
const STAGE_TEXT = { finding: '寻找中', connecting: '连接中', verifying: '验证中', consent: '等待确认', connected: '已连接', reconnecting: '恢复中', failed: '已断开', ended: '已结束' };
const STATE_TEXT = { queued: '排队中', waiting: '等待对方接收', sending: '发送中', receiving: '接收中', done: '完成', failed: '失败', canceled: '已取消' };
const showPanel = computed(() => props.h.controlled.sessions.length > 0 || props.h.controlled.transfers.length > 0);

function percent(t) {
    return t.size ? Math.min(100, Math.round((t.done / t.size) * 100)) : t.state === 'done' ? 100 : 0;
}
function line(t) {
    if ((t.state === 'sending' || t.state === 'receiving') && (t.held || t.peerHeld)) return tr(t.held ? '已暂停 · {a} / {b}，点“继续”接着传' : '对方暂停了 · {a} / {b}', { a: formatBytes(t.done), b: formatBytes(t.size) });
    if (t.state === 'failed' || t.state === 'canceled') return tr(t.error || STATE_TEXT[t.state]);
    if (t.state === 'done') return `${tr(t.dir === 'out' ? '已发给对方' : '已收到')} · ${formatBytes(t.size)}${t.resumed ? tr('（断点续传）') : ''}`;
    return `${tr(STATE_TEXT[t.state] || '')} · ${formatBytes(t.done)} / ${formatBytes(t.size)}`;
}
</script>

<template>
    <div v-if="h.platformTip.value" class="ptip">{{ tr(h.platformTip.value) }}</div>

    <div v-if="h.myDevices.helpRequests.length" class="help">
        <div v-for="r in h.myDevices.helpRequests" :key="r.code" class="help-item">
            <span class="grow"><b>{{ tr(r.name) }}</b> {{ tr('请求你远程协助') }}</span>
            <button class="btn primary sm" @click="h.connectMine({ code: r.code, name: r.name, trust: false })">{{ tr('去协助') }}</button>
            <button class="btn soft sm" @click="h.dismissHelp(r.code)">{{ tr('忽略') }}</button>
        </div>
    </div>

    <!-- 一对多演示 -->
    <div v-if="h.controlled.broadcast" class="bcast">
        <span class="live"></span>
        <span class="grow">{{ tr('演示中 ·') }} {{ h.controlled.sessions.filter((s) => s.broadcast).length }} {{ tr('人观看 · 演示密码') }} <b class="mono">{{ h.controlled.broadcast.password }}</b></span>
        <button class="btn sm" @click="h.copyBroadcast">{{ tr('复制观看方式') }}</button>
        <button class="btn sm danger" @click="h.stopBroadcast">{{ tr('结束演示') }}</button>
    </div>

    <!-- 会话管理：本机正在远程的电脑 -->
    <div v-if="h.liveSessions.length" class="sessions" :class="{ open: h.ui.sessionsOpen }">
        <button class="files-head" @click="h.ui.sessionsOpen = !h.ui.sessionsOpen">
            <span class="grow">{{ tr('正在远程') }} {{ h.liveSessions.length }} {{ tr('台电脑') }}</span>
            <Icon :name="h.ui.sessionsOpen ? 'chevron-down' : 'chevron-right'" size="14" />
        </button>
        <div v-if="h.ui.sessionsOpen" class="files-body">
            <div v-for="s in h.liveSessions" :key="s.id" class="row sess">
                <span class="dot" :class="s.stage"></span>
                <span class="grow ellipsis" :title="s.name">{{ s.name || h.formatDeviceCode(s.code) }}<small class="hint"> {{ STAGE_TEXT[s.stage] ? tr(STAGE_TEXT[s.stage]) : '' }}</small></span>
                <button class="btn soft sm" @click="h.focusSession(s.id)">{{ tr('切换') }}</button>
                <button class="btn soft warn-text sm" @click="h.closeSession(s.id)">{{ tr('结束') }}</button>
            </div>
        </div>
    </div>

    <!-- 会话备注 -->
    <div v-if="h.ui.note" class="mask" @click.self="h.ui.note = null">
        <div class="note-card">
            <b>{{ tr('远程已结束：') }}{{ h.ui.note.name }}</b>
            <p class="hint">{{ tr('可以写个备注，方便以后查看（例如处理了什么问题）。只保存在你的最近连接里。') }}</p>
            <textarea v-model="h.ui.note.text" class="input" rows="3" maxlength="200" :placeholder="tr('备注（可不填）')"></textarea>
            <div class="row"><span class="grow"></span><button class="btn sm" @click="h.ui.note = null">{{ tr('跳过') }}</button><button class="btn primary sm" @click="h.saveNote">{{ tr('保存') }}</button></div>
        </div>
    </div>

    <div v-if="h.ui.qrOpen" class="mask" @click.self="h.ui.qrOpen = false">
        <div class="qr-card">
            <b>{{ tr('用手机扫码连接这台电脑') }}</b>
            <div class="qr" v-html="h.qrSvg.value"></div>
            <div v-if="!h.qrSvg.value" class="qr-wait">{{ tr('正在生成…') }}</div>
            <div class="mono code">{{ h.codeText.value }}</div>
            <p class="hint">{{ tr('手机扫码即可连接，不用再输密码。二维码 10 分钟内有效、只能用一次，关掉这个窗口就作废；对方连接时仍需你在本机点“允许”。') }}</p>
            <button class="btn sm" @click="h.ui.qrOpen = false">{{ tr('关闭') }}</button>
        </div>
    </div>

    <div v-if="showPanel" class="files" :class="{ open: h.ui.filesOpen }">
        <button class="files-head" @click="h.ui.filesOpen = !h.ui.filesOpen">
            <span class="grow">{{ active.length ? tr('文件传输中（{n}）', { n: active.length }) : h.controlled.sessions.length ? tr('给对方发文件') : tr('文件记录') }}</span>
            <Icon :name="h.ui.filesOpen ? 'chevron-down' : 'chevron-right'" size="14" />
        </button>
        <div v-if="h.ui.filesOpen" class="files-body">
            <div v-if="h.controlled.sessions.length" class="row">
                <button class="btn primary sm grow" @click="h.pickFilesForController">{{ tr('发送文件') }}</button>
                <button class="btn sm grow" @click="h.pickFolderForController">{{ tr('发送文件夹') }}</button>
            </div>
            <p class="hint">{{ tr('对方发来的文件保存在：') }}{{ h.receiveDirText.value }}</p>
            <div v-for="t in transfers" :key="`${t.sid}-${t.id}`" class="xfer">
                <div class="row">
                    <span class="dir">{{ t.dir === 'out' ? '↑' : '↓' }}</span>
                    <span class="grow ellipsis" :title="t.rel ? `${t.rel}/${t.name}` : t.name">{{ t.rel ? `${t.rel}/` : '' }}{{ tr(t.name) }}</span>
                    <button v-if="t.state === 'sending' || t.state === 'receiving'" class="btn soft sm" @click="h.holdTransfer(t.sid, t.id, !t.held)">{{ t.held ? tr('继续') : tr('暂停') }}</button>
                    <button v-if="['queued', 'waiting', 'sending', 'receiving'].includes(t.state)" class="btn soft sm" @click="h.cancelTransfer(t.sid, t.id)">{{ tr('取消') }}</button>
                    <button v-else-if="t.state === 'done' && t.result?.path" class="btn soft sm" @click="h.revealFile(t.result.path)">{{ tr('打开位置') }}</button>
                </div>
                <div class="track"><i :class="t.state" :style="{ width: percent(t) + '%' }"></i></div>
                <div class="hint" :class="{ err: t.state === 'failed' }">{{ line(t) }}</div>
            </div>
            <button v-if="transfers.length > active.length" class="btn soft sm" @click="h.clearTransfers">{{ tr('清除已结束的记录') }}</button>
        </div>
    </div>
</template>

<style scoped>
.ptip { position: fixed; left: calc(var(--extras-left, 0px) + 12px); right: 12px; bottom: 12px; z-index: 29; padding: 10px 12px; border-radius: var(--radius); background: var(--surface); border: 1px solid var(--warn, #f59e0b); color: var(--text-2); font-size: 12px; line-height: 1.6; box-shadow: var(--shadow); }
.help { position: fixed; left: 50%; top: 56px; transform: translateX(-50%); width: min(440px, 92vw); display: flex; flex-direction: column; gap: 6px; z-index: 35; }
.help-item { display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-radius: var(--radius-lg); background: var(--surface); border: 1px solid var(--accent); box-shadow: var(--shadow-lg); font-size: 13px; }
.mask { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.45); display: flex; align-items: center; justify-content: center; z-index: 40; }
.qr-card { width: 300px; background: var(--surface); border-radius: var(--radius-lg); padding: 20px; display: flex; flex-direction: column; align-items: center; gap: 10px; box-shadow: var(--shadow-lg); text-align: center; }
.qr { width: 200px; height: 200px; background: #fff; border-radius: var(--radius); padding: 6px; }
.qr :deep(svg) { width: 100%; height: 100%; display: block; }
.code { font-size: 20px; font-weight: 700; letter-spacing: 2px; }
.qr-card .hint { margin: 0; line-height: 1.6; }
.bcast { position: fixed; left: 50%; top: 12px; transform: translateX(-50%); z-index: 34; display: flex; align-items: center; gap: 8px; width: min(560px, 94vw); padding: 8px 12px; border-radius: var(--radius-lg); background: var(--surface); border: 1px solid var(--accent); box-shadow: var(--shadow-lg); font-size: 13px; }
.bcast .live { width: 8px; height: 8px; border-radius: 50%; background: #ef4444; flex: none; box-shadow: 0 0 0 3px rgba(239, 68, 68, 0.25); }
.bcast b { letter-spacing: 1px; user-select: all; }
.sessions { position: fixed; left: calc(var(--extras-left, 0px) + 12px); bottom: 12px; width: 300px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-lg); box-shadow: var(--shadow); z-index: 30; overflow: hidden; }
.sess { padding: 4px 0; font-size: 13px; }
.sess .end { color: var(--danger); }
.dot { width: 8px; height: 8px; border-radius: 50%; background: var(--text-3); flex: none; }
.dot.connected { background: var(--ok); }
.dot.reconnecting, .dot.consent, .dot.verifying, .dot.connecting, .dot.finding { background: var(--warn, #f59e0b); }
.note-card { width: 360px; background: var(--surface); border-radius: var(--radius-lg); padding: 20px; display: flex; flex-direction: column; gap: 10px; box-shadow: var(--shadow-lg); }
.note-card .hint { margin: 0; line-height: 1.6; }
.note-card textarea { height: auto; padding: 8px 10px; resize: none; }
.files { position: fixed; right: 12px; bottom: 12px; width: 300px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-lg); box-shadow: var(--shadow); z-index: 30; overflow: hidden; }
.files-head { width: 100%; display: flex; align-items: center; gap: 8px; padding: 10px 12px; border: 0; background: transparent; cursor: pointer; font-weight: 600; color: var(--text); }
.files-body { max-height: 300px; overflow: auto; padding: 0 10px 10px; display: flex; flex-direction: column; gap: 6px; }
.files-body .hint { margin: 0; word-break: break-all; }
.xfer { padding-top: 6px; border-top: 1px solid var(--border); font-size: 13px; }
.dir { color: var(--accent); font-weight: 700; }
.track { height: 4px; border-radius: 2px; background: var(--surface-3); overflow: hidden; margin: 5px 0 3px; }
.track i { display: block; height: 100%; background: var(--accent); }
.track i.done { background: var(--ok); }
.track i.failed, .track i.canceled { background: var(--text-3); }
.err { color: var(--danger); }
</style>
