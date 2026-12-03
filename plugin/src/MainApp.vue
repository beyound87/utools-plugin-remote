<script setup>
import { t as tr } from '@uremote/shared/i18n';
// 插件主窗口：应用外观设置、启动被控引擎、按界面风格切换首页
import { ref, computed, watch, onMounted } from 'vue';
import { ut, svc, inUtools, systemDark } from '@/platform';
import { settings } from '@/stores/settings';
import { device, loadDevice } from '@/stores/device';
import { startControlled, restartControlled } from '@/engine/controlled';
import { refreshEntitlement } from '@/stores/entitlement';
import { startLanDiscovery } from '@/stores/lan';
import { applyAppearance } from '@uremote/shared/theme';
import { toast, refreshPlatformState, homeUi, useHome } from '@/useHome';
import { startQuickFeatures, codeFromFeature } from '@/stores/quickfeatures';
import { myDevices } from '@/stores/mydevices';
import { book, savedPassword } from '@/stores/addressbook';
import { formatDeviceCode } from '@uremote/shared/identity';
import HomeClean from '@/views/HomeClean.vue';
import HomeConsole from '@/views/HomeConsole.vue';
import HomeHub from '@/views/HomeHub.vue';
import HomeExtras from '@/views/HomeExtras.vue';
import HomeFocus from '@/views/HomeFocus.vue';
import SettingsView from '@/views/SettingsView.vue';
import AddressBook from '@/views/AddressBook.vue';
import CastView from '@/views/CastView.vue';

// 当前页面：首页 / 设置（会话窗口里点了会员功能会切到设置的会员页）
const view = computed({ get: () => homeUi.view, set: (v) => (homeUi.view = v) });
const applied = ref(applyAppearance(settings.appearance, systemDark()));

watch(() => ({ ...settings.appearance }), (value) => (applied.value = applyAppearance(value, systemDark())), { deep: true });
// 跟随 uTools 深浅色变化
window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', () => (applied.value = applyAppearance(settings.appearance, systemDark())));

let started = false;
let ready = false;
let pendingCode = '';
let pendingAction = '';
onMounted(async () => {
    // 尽早注册：首次打开插件的进入事件也要收到（设备未就绪时先记下快捷指令，加载完再连接）
    ut?.onPluginEnter?.((action) => {
        view.value = 'home';
        refreshPlatformState();
        applied.value = applyAppearance(settings.appearance, systemDark());
        if (ENTRY_ACTIONS[action?.code]) {
            if (ready) ENTRY_ACTIONS[action.code]();
            else pendingAction = action.code;
            return;
        }
        // 在 uTools 搜索框直接输入 9 位设备码：一键连接（我的设备在线 / 记住了密码时直接连，否则填好设备码等输密码）
        const typed = action?.code === 'connect-code' ? String(action.payload || '').replace(/\D/g, '') : '';
        const code = /^\d{9}$/.test(typed) ? typed : codeFromFeature(action?.code);
        if (ready) quickConnect(code);
        else pendingCode = code;
    });
    try {
        await loadDevice();
        refreshEntitlement();
        if (inUtools && !started) {
            started = true;
            startControlled();
            refreshPlatformState();
            startLanDiscovery();
            startQuickFeatures();
        }
    } catch (error) {
        device.error = error.message;
    }
    ready = true;
    if (pendingAction) setTimeout(() => ENTRY_ACTIONS[pendingAction]?.(), 800); // 等设备上线
    if (pendingCode) {
        // 等信令上线、“我的设备”在线状态刷新（最多 6 秒），再判断能否一键连接
        const code = pendingCode;
        const start = Date.now();
        const tick = () => {
            const mine = myDevices.list.find((d) => d.code === code);
            if ((device.online && mine?.online) || Date.now() - start > 6000 || !mine) quickConnect(code);
            else setTimeout(tick, 300);
        };
        setTimeout(tick, 500);
    }
});

/** 从 uTools 快捷指令“远程 设备名”进入：我的设备一键连接；地址簿记住了密码的直接连接，否则填好设备码 */
const home = useHome();
// uTools 指令直达：远程演示 / 屏幕墙 / 扫码远程
const ENTRY_ACTIONS = {
    demo: () => (home.controlled.broadcast ? home.copyBroadcast?.() : home.beginBroadcast()),
    wall: () => home.openWall(),
    scan: () => (home.ui.qrOpen = true)
};
function quickConnect(code) {
    if (!code) return;
    const mine = myDevices.list.find((d) => d.code === code);
    if (mine?.online) return home.connectMine(mine);
    const item = book.items.find((i) => i.code === code);
    const password = savedPassword(code);
    if (password) return home.connect(code, password, item?.name || '');
    home.form.code = formatDeviceCode(code);
    home.form.password = '';
}

// 信令地址修改后重新连接
watch(() => settings.customSignalUrl, () => started && restartControlled());

const homes = { hub: HomeHub, clean: HomeClean, console: HomeConsole, focus: HomeFocus };
// 协助请求、被控期间的文件面板、会话列表等浮层常驻（在设置页、地址簿里也能看到）；左边距避开首页侧栏
const extrasHome = useHome();
const winWidth = ref(window.innerWidth);
window.addEventListener('resize', () => (winWidth.value = window.innerWidth));
const extrasLeft = computed(() => (view.value !== 'home' ? '0px' : (applied.value?.style || 'hub') === 'hub' ? (winWidth.value <= 760 ? '188px' : '232px') : applied.value?.style === 'console' ? '60px' : '0px'));
// 未进入 uTools 模式时提示原因（preload 未加载或在浏览器中预览）
const devTip = window.utools ? '插件未完整加载，请在 uTools 中结束本插件运行后重新打开' : '开发预览：请在 uTools 中加载插件以使用远程功能';
</script>

<template>
    <div class="app">
        <SettingsView v-if="view === 'settings'" :initial-tab="homeUi.settingsTab" :highlight="homeUi.highlight" @back="(view = 'home'), (homeUi.settingsTab = ''), (homeUi.highlight = '')" />
        <AddressBook v-else-if="view === 'book'" @back="view = 'home'" />
        <component :is="homes[applied.style] || HomeHub" v-else @settings="view = 'settings'" @book="view = 'book'" />
        <div class="extras-host" :style="{ '--extras-left': extrasLeft }"><HomeExtras :h="extrasHome" /></div>
        <CastView />
        <div v-if="!inUtools" class="dev-tip">{{ devTip }}</div>
        <transition name="fade">
            <div v-if="toast.text" class="toast" :class="toast.type">{{ tr(toast.text) }}</div>
        </transition>
    </div>
</template>

<style>
html, body, #app { height: 100%; }
.app { height: 100%; display: flex; flex-direction: column; }
.dev-tip { position: fixed; left: 8px; bottom: 8px; font-size: 11px; color: var(--text-3); }
.toast { position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%); background: var(--text); color: var(--bg); padding: 9px 16px; border-radius: var(--radius); font-size: 13px; box-shadow: var(--shadow); z-index: 50; }
.toast.error { background: var(--danger); color: #fff; }
.fade-enter-active, .fade-leave-active { transition: opacity 0.2s; }
.fade-enter-from, .fade-leave-to { opacity: 0; }
</style>
