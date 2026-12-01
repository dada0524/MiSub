/**
 * Mieru 简单分享链接（mierus://）与 Mihomo mieru 节点之间的互转。
 *
 * 官方格式（enfein/mieru pkg/appctl/url.go）：
 *   mierus://user:pass@host?profile=default&mtu=1400&multiplexing=MULTIPLEXING_HIGH
 *       &handshake-mode=HANDSHAKE_NO_WAIT&traffic-pattern=<base64>
 *       &port=6666&protocol=TCP&port=9998-9999&protocol=UDP
 *   port 与 protocol 按出现顺序一一配对，可以重复多组。
 *
 * MiSub 早期版本生成过另一种格式，已保存的节点仍需能读取：
 *   mierus://host:port?username=..&password=..&transport=TCP&udp=true#name
 */

const MULTIPLEXING_LEVELS = new Set([
    'MULTIPLEXING_DEFAULT',
    'MULTIPLEXING_OFF',
    'MULTIPLEXING_LOW',
    'MULTIPLEXING_MIDDLE',
    'MULTIPLEXING_HIGH',
]);

const HANDSHAKE_MODES = new Set(['HANDSHAKE_DEFAULT', 'HANDSHAKE_STANDARD', 'HANDSHAKE_NO_WAIT']);

// Mihomo 遇到非法的 multiplexing / handshake-mode 会报错，导致整份配置加载失败，
// 所以只输出合法枚举值；允许省略前缀的写法（如 low、no_wait），其余一律丢弃。
function normalizeEnum(value, prefix, allowed) {
    if (value === undefined || value === null) return undefined;
    const upper = String(value).trim().toUpperCase().replace(/-/g, '_');
    if (!upper) return undefined;
    const candidate = upper.startsWith(prefix) ? upper : `${prefix}${upper}`;
    return allowed.has(candidate) ? candidate : undefined;
}

export function normalizeMieruMultiplexing(value) {
    return normalizeEnum(value, 'MULTIPLEXING_', MULTIPLEXING_LEVELS);
}

export function normalizeMieruHandshakeMode(value) {
    return normalizeEnum(value, 'HANDSHAKE_', HANDSHAKE_MODES);
}

function normalizeTransport(value) {
    const transport = String(value ?? '')
        .trim()
        .toUpperCase();
    return transport === 'TCP' || transport === 'UDP' ? transport : undefined;
}

/**
 * 解析单个端口或端口范围（"443" / "9998-9999"），非法时返回 null。
 */
function parsePortBinding(value) {
    const text = String(value ?? '').trim();
    if (/^\d+$/.test(text)) {
        const port = Number(text);
        return port >= 1 && port <= 65535 ? { port } : null;
    }
    const range = text.match(/^(\d+)-(\d+)$/);
    if (range) {
        const begin = Number(range[1]);
        const end = Number(range[2]);
        if (begin >= 1 && end <= 65535 && begin <= end) return { portRange: `${begin}-${end}` };
    }
    return null;
}

function safeDecode(value) {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

/**
 * mierus:// 或明文 mieru:// 链接 → Mihomo mieru 节点对象。
 * 明文 mieru:// 是兼容写法；官方 mieru:// Base64/Protobuf 配置不在此处解码。
 * 缺少服务器、端口、用户名或密码时返回 null：Mihomo 对这类节点会报错并拒绝整份配置，
 * 丢弃单个节点比让整个订阅不可用更好。
 */
export function parseMierusUrl(url) {
    if (typeof url !== 'string' || !/^mierus?:\/\//i.test(url)) return null;

    const body = url.slice(url.indexOf('//') + 2);
    const hashIndex = body.lastIndexOf('#');
    const beforeHash = hashIndex < 0 ? body : body.slice(0, hashIndex);
    const name = hashIndex < 0 ? '' : safeDecode(body.slice(hashIndex + 1)).trim();

    const queryIndex = beforeHash.indexOf('?');
    let authority = queryIndex < 0 ? beforeHash : beforeHash.slice(0, queryIndex);
    const query = new URLSearchParams(queryIndex < 0 ? '' : beforeHash.slice(queryIndex + 1));
    // 兼容 mierus://user:pass@host/?... 这种带空路径的写法
    const slashIndex = authority.indexOf('/');
    if (slashIndex >= 0) authority = authority.slice(0, slashIndex);

    // 官方格式：用户名和密码在 userinfo 里；旧格式：在查询参数里
    const atIndex = authority.lastIndexOf('@');
    // 仅兼容带 userinfo 的明文 mieru://，避免将 Protobuf 载荷误读成主机名。
    if (/^mieru:\/\//i.test(url) && atIndex < 0) return null;
    const userInfo = atIndex < 0 ? '' : authority.slice(0, atIndex);
    const hostPort = atIndex < 0 ? authority : authority.slice(atIndex + 1);
    let username = query.get('username') ?? '';
    let password = query.get('password') ?? '';
    if (userInfo) {
        const colonIndex = userInfo.indexOf(':');
        username = safeDecode(colonIndex < 0 ? userInfo : userInfo.slice(0, colonIndex));
        password = colonIndex < 0 ? '' : safeDecode(userInfo.slice(colonIndex + 1));
    }

    let server = hostPort;
    let authorityPort = '';
    if (hostPort.startsWith('[')) {
        const end = hostPort.indexOf(']');
        if (end < 0) return null;
        server = hostPort.slice(1, end);
        const rest = hostPort.slice(end + 1);
        if (rest.startsWith(':')) authorityPort = rest.slice(1);
        else if (rest) return null;
    } else {
        const colonIndex = hostPort.lastIndexOf(':');
        if (colonIndex >= 0) {
            server = hostPort.slice(0, colonIndex);
            authorityPort = hostPort.slice(colonIndex + 1);
        }
    }

    // 官方格式的端口在查询参数里；Mihomo 一个节点只支持一组端口，取第一组
    const ports = query.getAll('port');
    const protocols = query.getAll('protocol');
    const binding = ports.length > 0 ? parsePortBinding(ports[0]) : parsePortBinding(authorityPort);
    const transport = normalizeTransport(protocols[0] ?? query.get('transport') ?? 'TCP');

    if (!server || !binding || !transport || !username || !password) return null;

    const proxy = { name: name || `Mieru-${server}`, type: 'mieru', server };
    if (binding.port) proxy.port = binding.port;
    else proxy['port-range'] = binding.portRange;
    proxy.transport = transport;
    proxy.username = username;
    proxy.password = password;
    if (query.has('udp')) proxy.udp = query.get('udp') === 'true';

    const multiplexing = normalizeMieruMultiplexing(query.get('multiplexing'));
    if (multiplexing) proxy.multiplexing = multiplexing;
    const handshakeMode = normalizeMieruHandshakeMode(query.get('handshake-mode'));
    if (handshakeMode) proxy['handshake-mode'] = handshakeMode;
    const trafficPattern = query.get('traffic-pattern');
    // base64 里未转义的 '+' 会被 URLSearchParams 解码成空格，这里还原
    if (trafficPattern) proxy['traffic-pattern'] = trafficPattern.replace(/ /g, '+');

    // mtu 和 profile 是 mieru 客户端的配置项，Mihomo 不读取（未知字段会被忽略），
    // 保留它们是为了转回分享链接时不丢信息。
    const mtu = Number(query.get('mtu'));
    if (query.has('mtu') && Number.isInteger(mtu) && mtu > 0) proxy.mtu = mtu;
    const profile = query.get('profile');
    if (profile) proxy.profile = profile;

    return proxy;
}

/**
 * Mihomo mieru 节点对象 → 官方格式的 mierus:// 链接。
 * 缺少必填字段时返回 null。
 */
export function buildMierusUrl(proxy, name = proxy?.name) {
    if (!proxy || typeof proxy !== 'object') return null;

    const server = String(proxy.server ?? '').trim();
    const username = String(proxy.username ?? '');
    const password = String(proxy.password ?? '');
    const hasPort = proxy.port !== undefined && proxy.port !== null && proxy.port !== '';
    const binding = parsePortBinding(hasPort ? proxy.port : proxy['port-range']);
    const transport = normalizeTransport(proxy.transport ?? 'TCP');
    if (!server || !binding || !transport || !username || !password) return null;

    const params = new URLSearchParams();
    // 官方客户端导入链接时要求 profile 非空
    params.set('profile', String(proxy.profile || 'default'));
    const mtu = Number(proxy.mtu);
    if (Number.isInteger(mtu) && mtu > 0) params.set('mtu', String(mtu));
    const multiplexing = normalizeMieruMultiplexing(proxy.multiplexing);
    if (multiplexing) params.set('multiplexing', multiplexing);
    const handshakeMode = normalizeMieruHandshakeMode(proxy['handshake-mode']);
    if (handshakeMode) params.set('handshake-mode', handshakeMode);
    if (proxy['traffic-pattern']) params.set('traffic-pattern', String(proxy['traffic-pattern']));
    params.append('port', binding.port ? String(binding.port) : binding.portRange);
    params.append('protocol', transport);
    // udp 不是官方链接的字段（官方解析器会忽略它），保留它是为了 MiSub 内部往返转换不丢信息
    if (proxy.udp !== undefined && proxy.udp !== null) {
        params.set('udp', String(proxy.udp === true || proxy.udp === 'true'));
    }

    const host = server.includes(':') && !server.startsWith('[') ? `[${server}]` : server;
    const userInfo = `${encodeURIComponent(username)}:${encodeURIComponent(password)}`;
    const fragment = encodeURIComponent(String(name || `Mieru-${server}`));
    return `mierus://${userInfo}@${host}?${params.toString()}#${fragment}`;
}
