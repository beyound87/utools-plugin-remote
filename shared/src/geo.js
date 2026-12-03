// 把 Cloudflare 给出的英文位置（"Shenzhen, Guangdong, CN"）转成中文显示：国家与中国省级行政区翻译，城市保留原文
import { locale } from './i18n.js';

const COUNTRIES = {
    CN: '中国', HK: '中国香港', MO: '中国澳门', TW: '中国台湾', US: '美国', JP: '日本', KR: '韩国', SG: '新加坡', MY: '马来西亚',
    TH: '泰国', VN: '越南', PH: '菲律宾', ID: '印度尼西亚', IN: '印度', GB: '英国', DE: '德国', FR: '法国', NL: '荷兰',
    IT: '意大利', ES: '西班牙', RU: '俄罗斯', CA: '加拿大', AU: '澳大利亚', NZ: '新西兰', AE: '阿联酋', SA: '沙特阿拉伯',
    BR: '巴西', MX: '墨西哥', TR: '土耳其', SE: '瑞典', CH: '瑞士', IE: '爱尔兰', PL: '波兰', KH: '柬埔寨', MM: '缅甸', LA: '老挝'
};
const PROVINCES = {
    Beijing: '北京', Tianjin: '天津', Shanghai: '上海', Chongqing: '重庆', Hebei: '河北', Shanxi: '山西', Liaoning: '辽宁', Jilin: '吉林',
    Heilongjiang: '黑龙江', Jiangsu: '江苏', Zhejiang: '浙江', Anhui: '安徽', Fujian: '福建', Jiangxi: '江西', Shandong: '山东', Henan: '河南',
    Hubei: '湖北', Hunan: '湖南', Guangdong: '广东', Hainan: '海南', Sichuan: '四川', Guizhou: '贵州', Yunnan: '云南', Shaanxi: '陕西',
    Gansu: '甘肃', Qinghai: '青海', 'Inner Mongolia': '内蒙古', Guangxi: '广西', Tibet: '西藏', Ningxia: '宁夏', Xinjiang: '新疆'
};
const CITIES = {
    Beijing: '北京', Shanghai: '上海', Guangzhou: '广州', Shenzhen: '深圳', Hangzhou: '杭州', Chengdu: '成都', Wuhan: '武汉', Nanjing: '南京',
    Chongqing: '重庆', Tianjin: '天津', "Xi'an": '西安', Suzhou: '苏州', Changsha: '长沙', Zhengzhou: '郑州', Dongguan: '东莞', Qingdao: '青岛',
    Shenyang: '沈阳', Ningbo: '宁波', Kunming: '昆明', Hefei: '合肥', Foshan: '佛山', Fuzhou: '福州', Xiamen: '厦门', Jinan: '济南'
};

export function localizeLocation(text) {
    if (locale.value === 'en') return String(text || '').replace(/\s*,\s*/g, ', ').trim(); // 英文界面：原样显示（服务端给的就是英文）
    const parts = String(text || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!parts.length) return '';
    const country = parts.length >= 2 ? parts[parts.length - 1] : '';
    const countryName = COUNTRIES[country] || country;
    const rest = parts.slice(0, country ? -1 : undefined).map((p, i, arr) => (i === arr.length - 1 ? PROVINCES[p] || CITIES[p] || p : CITIES[p] || PROVINCES[p] || p));
    // 直辖市城市与省同名时只显示一次
    const unique = rest.filter((p, i) => rest.indexOf(p) === i).reverse();
    return [countryName === '中国' && unique.length ? '' : countryName, ...unique].filter(Boolean).join(' ');
}
