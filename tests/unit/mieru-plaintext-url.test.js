import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';
import yaml from 'js-yaml';
import { parseMierusUrl } from '../../functions/utils/mieru-url.js';
import { urlToClashProxy } from '../../functions/utils/url-to-clash.js';
import { NODE_PROTOCOL_REGEX as BACKEND_PROTOCOL_REGEX } from '../../functions/utils/node-utils.js';
import { parseNodeList } from '../../functions/modules/utils/node-parser.js';
import { parseNodeInfo } from '../../functions/modules/utils/geo-utils.js';
import {
    generateCombinedNodeList,
    isRealProxyNode,
} from '../../functions/services/subscription-service.js';
import { generateBuiltinClashConfig } from '../../functions/modules/subscription/builtin-clash-generator.js';
import { NODE_PROTOCOL_REGEX } from '../../src/constants/nodeProtocols.js';
import { isManualNodeEntry } from '../../src/composables/manual-nodes/filters.js';
import { useManualNodes } from '../../src/composables/useManualNodes.js';
import { useNodeForms } from '../../src/composables/useNodeForms.js';
import { useBulkImportLogic } from '../../src/composables/useBulkImportLogic.js';
import { useDataStore } from '../../src/stores/useDataStore.js';
import { extractHostAndPort, extractNodeName } from '../../src/lib/utils.js';

// Same layout as the reported URI, using only synthetic credentials and a reserved example host.
const LINK =
    'mieru://demo:example-password@mieru.example.com:25557?profile=default&protocol=TCP&mtu=1400&multiplexing=MULTIPLEXING_LOW#demo-node';
const EXPECTED_PROXY = {
    name: 'demo-node',
    type: 'mieru',
    server: 'mieru.example.com',
    port: 25557,
    username: 'demo',
    password: 'example-password',
    transport: 'TCP',
    mtu: 1400,
    profile: 'default',
    multiplexing: 'MULTIPLEXING_LOW',
};

describe('明文 mieru:// 兼容', () => {
    it.each(['mieru', 'mierus', 'MIERU'])('%s:// 明文格式保留凭据、端口和枚举值', (scheme) => {
        const link = LINK.replace('mieru://', `${scheme}://`);
        expect(parseMierusUrl(link)).toEqual(EXPECTED_PROXY);
        expect(urlToClashProxy(link)).toEqual(EXPECTED_PROXY);
        expect(BACKEND_PROTOCOL_REGEX.test(link)).toBe(true);
        expect(parseNodeList(link)).toHaveLength(1);
        expect(isRealProxyNode(link)).toBe(true);
    });

    it('后端元数据能读取明文链接的服务器和端口', () => {
        expect(parseNodeInfo(LINK)).toMatchObject({
            name: 'demo-node',
            server: 'mieru.example.com',
            port: '25557',
        });
    });

    it('无名称、IPv6 和转义凭据仍正确解析', () => {
        const link = 'mieru://user%40a:p%3Aw%2B%2F%3F%23@[2001:db8::1]:443?profile=d&protocol=UDP';
        expect(urlToClashProxy(link)).toMatchObject({
            name: 'Mieru-2001:db8::1',
            server: '2001:db8::1',
            port: 443,
            username: 'user@a',
            password: 'p:w+/?#',
            transport: 'UDP',
        });
        expect(extractNodeName(link)).toBe('Mieru-2001:db8::1');
        expect(extractHostAndPort(link)).toEqual({ host: '2001:db8::1', port: '443' });
    });

    it('不把官方 Base64/Protobuf mieru:// 配置误当作明文地址', () => {
        const protobufLink = 'mieru://CgdkZWZhdWx0';
        expect(parseMierusUrl(protobufLink)).toBeNull();
        expect(urlToClashProxy(protobufLink)).toBeNull();
    });

    it.each([
        'mieru://demo@mieru.example.com:25557?protocol=TCP',
        'mieru://demo:example-password@mieru.example.com:70000?protocol=TCP',
    ])('非法明文链接不会生成损坏的代理：%s', (link) => {
        expect(urlToClashProxy(link)).toBeNull();
    });

    it('手动节点完整输出链路保留 mieru 节点且不访问远端', async () => {
        const fetchSpy = vi.fn(() => {
            throw new Error('Manual node conversion must not access the network');
        });
        vi.stubGlobal('fetch', fetchSpy);
        try {
            const combined = await generateCombinedNodeList(
                {},
                { enableAccessLog: false },
                'ClashMeta',
                [{ id: 'mieru-demo', name: 'demo-node', url: LINK, enabled: true }],
                '',
                { enableManualNodes: true, enableSubscriptions: false },
                false
            );
            const output = yaml.load(generateBuiltinClashConfig(combined));
            expect(output.proxies).toHaveLength(1);
            expect(output.proxies[0]).toMatchObject({
                ...EXPECTED_PROXY,
                name: expect.stringContaining('demo-node'),
            });
            expect(fetchSpy).not.toHaveBeenCalled();
        } finally {
            vi.unstubAllGlobals();
        }
    });
});

describe('明文 mieru:// 手动添加与批量导入', () => {
    beforeEach(() => {
        localStorage.clear();
        setActivePinia(createPinia());
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it.each(['mieru', 'mierus', 'MIERU'])('前端识别 %s:// 为手动节点', (scheme) => {
        const link = LINK.replace('mieru://', `${scheme}://`);
        expect(NODE_PROTOCOL_REGEX.test(link)).toBe(true);
        expect(isManualNodeEntry({ url: link })).toBe(true);
        expect(extractHostAndPort(link)).toEqual({ host: 'mieru.example.com', port: '25557' });
        expect(extractNodeName(link.replace(/#.*$/, ''))).toBe('Mieru-mieru.example.com');
    });

    it('单条添加确认后立即可见，从持久化数据重新载入后仍可见', async () => {
        const markDirty = vi.fn();
        const nodes = useManualNodes(markDirty);
        const forms = useNodeForms({ addNode: nodes.addNode, updateNode: nodes.updateNode });
        forms.openAdd();
        Object.assign(forms.editingNode.value, { name: 'demo-node', url: LINK });
        forms.handleSave();
        await nextTick();

        expect(forms.showModal.value).toBe(false);
        expect(nodes.manualNodes.value).toHaveLength(1);
        expect(nodes.manualNodes.value[0].url).toBe(LINK);
        expect(markDirty).toHaveBeenCalled();

        const saved = JSON.parse(JSON.stringify(useDataStore().subscriptions));
        setActivePinia(createPinia());
        useDataStore().subscriptions = saved;
        expect(useManualNodes(vi.fn()).manualNodes.value).toHaveLength(1);
    });

    it('批量导入两种明文协议不会丢失节点', async () => {
        const nodes = useManualNodes(vi.fn());
        const addSubscriptions = vi.fn();
        const bulk = useBulkImportLogic({
            addNodesFromBulk: nodes.addNodesFromBulk,
            addSubscriptionsFromBulk: addSubscriptions,
        });
        const second = LINK.replace('mieru://', 'mierus://').replace('#demo-node', '#second');
        await bulk.handleBulkImport(`${LINK}\n${second}`, 'test-group');
        await nextTick();

        expect(nodes.manualNodes.value).toHaveLength(2);
        expect(nodes.manualNodes.value.every((node) => node.group === 'test-group')).toBe(true);
        expect(addSubscriptions).not.toHaveBeenCalled();
    });
});
