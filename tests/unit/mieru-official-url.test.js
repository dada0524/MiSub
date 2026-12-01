import { describe, expect, it } from 'vitest';
import yaml from 'js-yaml';
import { parseMierusUrl, buildMierusUrl } from '../../functions/utils/mieru-url.js';
import { urlToClashProxy } from '../../functions/utils/url-to-clash.js';
import { convertClashProxyToUrl } from '../../functions/utils/clash-to-url.js';
import { generateBuiltinClashConfig } from '../../functions/modules/subscription/builtin-clash-generator.js';
import { parseNodeInfo } from '../../functions/modules/utils/geo-utils.js';
import { parseNodeList } from '../../functions/modules/utils/node-parser.js';
import { NODE_PROTOCOL_REGEX } from '../../src/constants/nodeProtocols.js';
import { isManualNodeEntry } from '../../src/composables/manual-nodes/filters.js';
import { extractHostAndPort, extractNodeName } from '../../src/lib/utils.js';

// enfein/mieru docs/client-install.md 中的官方示例链接（traffic-pattern 原样保留）
const OFFICIAL_LINK =
    'mierus://baozi:manlianpenfen@1.2.3.4?handshake-mode=HANDSHAKE_NO_WAIT&mtu=1400&multiplexing=MULTIPLEXING_HIGH&port=6666&port=9998-9999&port=6489&port=4896&profile=default&protocol=TCP&protocol=TCP&protocol=UDP&protocol=UDP&traffic-pattern=CCoQARoECAEQCiIYCAMQASoIMDAwMTAyMDMqCDA0MDUwNjA3';

// MiSub 旧版本生成并保存在用户数据里的格式
const LEGACY_LINK =
    'mierus://mieru.example.com:443?username=alice&password=s3cret&transport=TCP&udp=true&multiplexing=false&handshake-mode=standard&mtu=1400&profile=default#Legacy';

// 按 Mihomo adapter/outbound/mieru.go 的 validateMieruOption 校验节点；
// 任何一个节点不合法，Mihomo 都会拒绝加载整份配置。
function expectValidForMihomo(proxy) {
    expect(proxy.type).toBe('mieru');
    expect(typeof proxy.server).toBe('string');
    expect(proxy.server).not.toBe('');
    const hasPort = proxy.port !== undefined;
    const hasRange = proxy['port-range'] !== undefined;
    expect(hasPort !== hasRange).toBe(true);
    if (hasPort) expect(Number.isInteger(proxy.port)).toBe(true);
    if (hasRange) expect(proxy['port-range']).toMatch(/^\d+-\d+$/);
    expect(['TCP', 'UDP']).toContain(proxy.transport);
    expect(proxy.username).toBeTruthy();
    expect(proxy.password).toBeTruthy();
    // multiplexing / handshake-mode 在 Mihomo 里是字符串枚举，布尔值会导致解码失败
    if (proxy.multiplexing !== undefined) {
        expect(proxy.multiplexing).toMatch(/^MULTIPLEXING_(DEFAULT|OFF|LOW|MIDDLE|HIGH)$/);
    }
    if (proxy['handshake-mode'] !== undefined) {
        expect(proxy['handshake-mode']).toMatch(/^HANDSHAKE_(DEFAULT|STANDARD|NO_WAIT)$/);
    }
}

describe('mieru 官方 mierus:// 链接解析', () => {
    it('解析官方示例链接，取第一组端口', () => {
        const proxy = parseMierusUrl(OFFICIAL_LINK);
        expect(proxy).toMatchObject({
            type: 'mieru',
            name: 'Mieru-1.2.3.4',
            server: '1.2.3.4',
            port: 6666,
            transport: 'TCP',
            username: 'baozi',
            password: 'manlianpenfen',
            multiplexing: 'MULTIPLEXING_HIGH',
            'handshake-mode': 'HANDSHAKE_NO_WAIT',
            'traffic-pattern': 'CCoQARoECAEQCiIYCAMQASoIMDAwMTAyMDMqCDA0MDUwNjA3',
            mtu: 1400,
            profile: 'default',
        });
        expect(proxy['port-range']).toBeUndefined();
        expectValidForMihomo(proxy);
    });

    it('第一组是端口范围时输出 port-range，并与对应 protocol 配对', () => {
        const proxy = parseMierusUrl(
            'mierus://u:p@mieru.example.com?profile=p&port=2090-2099&protocol=UDP&port=443&protocol=TCP#Range'
        );
        expect(proxy).toMatchObject({
            name: 'Range',
            'port-range': '2090-2099',
            transport: 'UDP',
        });
        expect(proxy.port).toBeUndefined();
        expectValidForMihomo(proxy);
    });

    it('解析 IPv6 地址和含保留字符的密码', () => {
        const proxy = parseMierusUrl(
            'mierus://user%40a:p%3Aw%2F%3F%23d@[2001:db8::1]?profile=x&port=443&protocol=TCP'
        );
        expect(proxy).toMatchObject({
            server: '2001:db8::1',
            port: 443,
            username: 'user@a',
            password: 'p:w/?#d',
        });
    });

    it('兼容 MiSub 旧版格式，并丢弃 mihomo 不接受的布尔 multiplexing', () => {
        const proxy = parseMierusUrl(LEGACY_LINK);
        expect(proxy).toMatchObject({
            name: 'Legacy',
            server: 'mieru.example.com',
            port: 443,
            transport: 'TCP',
            username: 'alice',
            password: 's3cret',
            udp: true,
            'handshake-mode': 'HANDSHAKE_STANDARD',
        });
        expect(proxy.multiplexing).toBeUndefined();
        expectValidForMihomo(proxy);
    });

    it.each([
        ['缺少密码', 'mierus://alice@1.2.3.4?profile=d&port=443&protocol=TCP'],
        ['缺少用户信息', 'mierus://1.2.3.4?profile=d&port=443&protocol=TCP'],
        ['缺少端口', 'mierus://a:b@1.2.3.4?profile=d&protocol=TCP'],
        ['端口越界', 'mierus://a:b@1.2.3.4?profile=d&port=70000&protocol=TCP'],
        ['端口范围倒序', 'mierus://a:b@1.2.3.4?profile=d&port=2000-1000&protocol=TCP'],
        ['未知传输协议', 'mierus://a:b@1.2.3.4?profile=d&port=443&protocol=QUIC'],
    ])('%s时丢弃节点，避免整份配置加载失败', (_label, link) => {
        expect(parseMierusUrl(link)).toBeNull();
        expect(urlToClashProxy(link)).toBeNull();
    });

    it('非法的 multiplexing / handshake-mode 被省略，合法的小写写法被规范化', () => {
        const proxy = parseMierusUrl(
            'mierus://a:b@1.2.3.4?profile=d&port=443&protocol=tcp&multiplexing=true&handshake-mode=no_wait'
        );
        expect(proxy.transport).toBe('TCP');
        expect(proxy.multiplexing).toBeUndefined();
        expect(proxy['handshake-mode']).toBe('HANDSHAKE_NO_WAIT');
    });
});

describe('Mihomo 节点转回 mierus:// 链接', () => {
    it('生成官方格式，并能被 mieru 的解析规则读回', () => {
        const url = convertClashProxyToUrl({
            name: 'Mieru 节点 #1',
            type: 'mieru',
            server: 'mieru.example.com',
            port: 443,
            transport: 'TCP',
            username: 'alice',
            password: 'p&+/#:@',
            multiplexing: 'MULTIPLEXING_LOW',
        });
        // 用 WHATWG URL 模拟 Go url.Parse 的读法：userinfo + 重复的 port/protocol
        const parsed = new URL(url);
        expect(parsed.protocol).toBe('mierus:');
        expect(decodeURIComponent(parsed.username)).toBe('alice');
        expect(decodeURIComponent(parsed.password)).toBe('p&+/#:@');
        expect(parsed.hostname).toBe('mieru.example.com');
        expect(parsed.port).toBe('');
        expect(parsed.searchParams.get('profile')).toBe('default');
        expect(parsed.searchParams.getAll('port')).toEqual(['443']);
        expect(parsed.searchParams.getAll('protocol')).toEqual(['TCP']);
        expect(decodeURIComponent(parsed.hash.slice(1))).toBe('Mieru 节点 #1');
    });

    it('只有 port-range 的节点也能转换（之前会被丢弃）', () => {
        const proxy = {
            name: 'R',
            type: 'mieru',
            server: '1.2.3.4',
            'port-range': '2090-2099',
            transport: 'UDP',
            username: 'u',
            password: 'p',
        };
        const url = buildMierusUrl(proxy);
        expect(url).not.toBeNull();
        expect(urlToClashProxy(url)).toMatchObject(proxy);
    });

    it('官方链接 → Clash 配置 → 链接，关键字段不丢失', () => {
        const proxy = urlToClashProxy(OFFICIAL_LINK);
        const back = urlToClashProxy(convertClashProxyToUrl(proxy));
        expect(back).toEqual(proxy);
    });
});

describe('mierus:// 链接进入订阅输出', () => {
    it('内置 Clash 生成器输出的节点能通过 mihomo 的校验', () => {
        const output = yaml.load(generateBuiltinClashConfig(`${OFFICIAL_LINK}\n${LEGACY_LINK}`));
        const mieru = output.proxies.filter((p) => p.type === 'mieru');
        expect(mieru).toHaveLength(2);
        mieru.forEach(expectValidForMihomo);
    });

    it('parseNodeInfo 能取到官方格式的服务器和端口，默认名不再是用户名', () => {
        expect(parseNodeInfo(OFFICIAL_LINK)).toMatchObject({
            protocol: 'mierus',
            name: 'Mieru-1.2.3.4',
            server: '1.2.3.4',
            port: '6666',
        });
    });

    it('订阅源里的官方链接会被识别为节点', () => {
        expect(parseNodeList(OFFICIAL_LINK)).toHaveLength(1);
    });
});

describe('前端识别 mierus:// 链接', () => {
    it('协议白名单包含 mierus，手动节点列表会显示它', () => {
        expect(NODE_PROTOCOL_REGEX.test(OFFICIAL_LINK)).toBe(true);
        expect(isManualNodeEntry({ url: OFFICIAL_LINK })).toBe(true);
    });

    it('测延迟用的主机和端口取自查询参数', () => {
        expect(extractHostAndPort(OFFICIAL_LINK)).toEqual({ host: '1.2.3.4', port: '6666' });
        expect(
            extractHostAndPort('mierus://u:p@h.example.com?profile=d&port=2090-2099&protocol=UDP')
        ).toEqual({ host: 'h.example.com', port: '2090' });
    });

    it('没有 #名称 时默认名与后端一致', () => {
        expect(extractNodeName(OFFICIAL_LINK)).toBe('Mieru-1.2.3.4');
        expect(extractNodeName(`${OFFICIAL_LINK}#我的节点`)).toBe('我的节点');
    });
});
