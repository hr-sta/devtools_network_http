const base_url = "http://127.0.0.1:8765";
const session_id = crypto.randomUUID();
const pending = new Map();
const seen = new Map();
const har_urls = new Set();
const resource_ids = new Map();
const resources = new Map();
const unread_resources = new Map();
const page_resource_types = new Map();
const controller = new AbortController();
const body_queue = [];
let reading_bodies = 0;
let capture_generation = 0;
let resource_scan_timer = null;
let resource_scanning = false;
let resource_refresh = false;
let session_ready = false;
let last_heartbeat = -Infinity;
let selected_types = new Set(default_types);
let clear_on_close = true;
let sequence = 0;
let sending = false;
let closed = false;
let network;

// 正文读取最多并行 4 个，避免大量 getContent 同时阻塞 DevTools。
function read_body(entry, generation = null) {
    return new Promise(resolve => {
        body_queue.push({entry, resolve, generation});
        drain_bodies();
    });
}

function drain_bodies() {
    while (body_queue.length) {
        const job = body_queue[0];
        if (closed || (job.generation !== null && job.generation !== capture_generation)) {
            body_queue.shift();
            job.resolve({content: null, encoding: "", error: "采集页面已切换或关闭"});
            continue;
        }
        if (reading_bodies >= 4) return;
        body_queue.shift();
        reading_bodies++;
        let finished = false;
        const done = body => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            reading_bodies--;
            job.resolve(body);
            if (body_queue.length) setTimeout(drain_bodies, 0);
        };
        const timer = setTimeout(() => {
            done({content: null, encoding: "", error: "读取正文超时（10 秒）"});
        }, 10000);
        try {
            job.entry.getContent((content, encoding) => {
                const error = chrome.runtime.lastError;
                done({
                    content: typeof content === "string" ? content : null,
                    encoding: encoding || "",
                    error: error ? error.message : (typeof content === "string" ? null : "正文不可用")
                });
            });
        } catch (error) {
            done({content: null, encoding: "", error: error.message});
        }
    }
}

// 页面资源 API 补读已加载的 JS/HTML；不重新请求远端，也不伪造请求头和响应状态。
async function collect_resource(resource, refresh = false) {
    if (resource.url === base_url || resource.url.startsWith(`${base_url}/`)) return;
    // Resource 的公开字段只有 URL；用页面元素及文件后缀补充类型，不依赖不存在的 type 字段。
    const pathname = resource.url.split(/[?#]/)[0];
    const resource_type = unread_resources.get(resource.url)?.resource_type || page_resource_types.get(resource.url)
        || (/\.(?:m?js|cjs)$/i.test(pathname) ? "script" : /\.css$/i.test(pathname)
            ? "stylesheet" : /\.html?$/i.test(pathname) ? "document" : null);
    if (closed || !resource_type) return;
    if (!resources.has(resource.url)) resources.set(resource.url, resource);
    const request = unread_resources.get(resource.url);
    if (!selected_types.has(resource_type) || (har_urls.has(resource.url) && !request)
        || (resource_ids.has(resource.url) && !refresh && !request)) return;
    const id = request?.id || resource_ids.get(resource.url) || `${session_id}-${++sequence}`;
    if (!request) resource_ids.set(resource.url, id);
    resources.set(resource.url, resource);
    const body = await read_body(resource, capture_generation);
    if (closed || resources.get(resource.url) !== resource
        || !selected_types.has(resource_type)) return;
    if (request) {
        if (unread_resources.get(resource.url) !== request || body.content === null) return;
        unread_resources.delete(resource.url);
        pending.set(id, {...request, body});
        void flush();
        return;
    }
    if (har_urls.has(resource.url)) return;
    pending.set(id, {id, session_id, tab_id: chrome.devtools.inspectedWindow.tabId,
        resource_type, source: "page-resource",
        entry: {_resourceType: resource_type, request: {url: resource.url}, response: {}}, body});
    void flush();
}

// 只有无法分类的新资源才合并补扫；已知类型直接读取事件中的 Resource。
function schedule_resource_sync(refresh = false) {
    if (closed) return;
    resource_refresh ||= refresh;
    if (resource_scan_timer !== null) return;
    resource_scan_timer = setTimeout(() => {
        resource_scan_timer = null;
        const refresh = resource_refresh;
        resource_refresh = false;
        sync_resources(refresh);
    }, 250);
}

function sync_resources(refresh = false) {
    if (closed || !chrome.devtools.inspectedWindow.getResources) return;
    if (resource_scanning) {
        schedule_resource_sync(refresh);
        return;
    }
    resource_scanning = true;
    const generation = capture_generation;
    chrome.devtools.inspectedWindow.eval(`(() => {
        const entries = [[location.href.split("#")[0], "document"]];
        for (const element of document.querySelectorAll("script[src],link[rel=stylesheet],iframe[src]")) {
            entries.push([element.src || element.href, element.tagName === "SCRIPT" ? "script"
                : element.tagName === "LINK" ? "stylesheet" : "document"]);
        }
        return entries;
    })()`, (entries, exception) => {
        const error = chrome.runtime.lastError;
        if (closed || generation !== capture_generation) {
            resource_scanning = false;
            return;
        }
        if (!error && !exception && Array.isArray(entries)) {
            for (const entry of entries) {
                if (Array.isArray(entry) && typeof entry[0] === "string"
                    && ["script", "document", "stylesheet"].includes(entry[1])) page_resource_types.set(entry[0], entry[1]);
            }
        }
        chrome.devtools.inspectedWindow.getResources(items => {
            resource_scanning = false;
            if (closed || generation !== capture_generation) return;
            if (chrome.runtime.lastError) {
                console.warn("读取页面资源失败", chrome.runtime.lastError.message);
                return;
            }
            for (const item of items) void collect_resource(item, refresh);
        });
    });
}

// 补读当前面板的记录；refresh 为是否重新上报已有记录；无返回值。
function sync_har(refresh = false, websockets_only = false) {
    network.getHAR((har) => {
        if (chrome.runtime.lastError) {
            console.error("读取 Network 失败", chrome.runtime.lastError.message);
            return;
        }
        for (const entry of har.entries) {
            if (!websockets_only || get_resource_type(entry) === "websocket") void collect(entry, refresh);
        }
    });
}

// 维持会话并上报队列；无参数；返回发送完成的 Promise，失败后定时重试。
async function flush() {
    if (sending || closed) return;
    sending = true;
    let retry = false;
    try {
        if (!session_ready || Date.now() - last_heartbeat >= 2000) {
            const response = await fetch(`${base_url}/sessions`, {
                method: "POST",
                headers: {"Content-Type": "application/json"},
                body: JSON.stringify({session_id, tab_id: chrome.devtools.inspectedWindow.tabId,
                    types: Array.from(selected_types), debugger_result, clear_on_close}),
                signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
            });
            if (!response.ok) throw new Error(`会话更新失败：HTTP ${response.status}`);
            const session = await response.json();
            if (closed) return;
            last_heartbeat = Date.now();
            // 首次扫描已在初始化启动，只有已建立会话的服务重置才需要补报。
            if (session.reset) {
                breakpoint_url = "";
                debugger_result = null;
                evaluate_breakpoint("");
                if (session_ready) {
                    sync_har(true);
                    sync_resources(true);
                }
            }
            session_ready = true;
            run_debugger_command(session.debugger_command);
        }
        // 每批让出事件循环，并重新检查心跳，避免持续上传拖过会话有效期。
        const started = Date.now();
        let count = 0;
        for (const [id, item] of pending) {
            if (closed) return;
            if (count++ >= 25 || Date.now() - started >= 100) break;
            if (!selected_types.has(item.resource_type)) {
                pending.delete(id);
                continue;
            }
            const result = await fetch(`${base_url}/requests`, {
                method: "POST",
                headers: {"Content-Type": "application/json"},
                body: JSON.stringify(item),
                signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
            });
            if (!result.ok) {
                if ([400, 409, 413, 415].includes(result.status)) {
                    console.error("记录上报失败", id, result.status, await result.text());
                    if (pending.get(id) === item) pending.delete(id);
                    continue;
                }
                throw new Error(`本地服务返回 ${result.status}`);
            }
            await result.text();
            if (pending.get(id) === item) pending.delete(id);
        }
    } catch (error) {
        retry = true;
        if (!closed) console.warn("同步失败，2 秒后重试", error.message);
    } finally {
        sending = false;
        if (!closed && !retry && pending.size) setTimeout(flush, 0);
    }
}

// 收集已选类型；entry 为 HAR，refresh 控制重新上报；返回正文收集完成的 Promise。
async function collect(entry, refresh = false) {
    const generation = capture_generation;
    const url = entry.request.url;
    if (url === base_url || url.startsWith(`${base_url}/`)) return;
    const resource_type = get_resource_type(entry);
    if (closed || !selected_types.has(resource_type)) return;
    const key = resource_type === "websocket"
        ? JSON.stringify([resource_type, entry.request.url, entry.startedDateTime, entry.connection])
        : JSON.stringify(entry);
    if (seen.has(key) && !refresh) return;
    const id = seen.get(key) || resource_ids.get(url) || `${session_id}-${++sequence}`;
    resource_ids.delete(url);
    har_urls.add(url);
    seen.set(key, id);
    let body = resource_type === "websocket"
        ? {content: null, encoding: "", error: "WebSocket 握手记录；当前接口不提供消息帧正文"}
        : await read_body(entry);
    if (closed || !selected_types.has(resource_type)) return;
    if (body.content === null && generation === capture_generation && resources.has(url)) {
        body = await read_body(resources.get(url), generation);
    }
    if (closed || !selected_types.has(resource_type)) return;
    const item = {id, session_id, resource_type,
        tab_id: chrome.devtools.inspectedWindow.tabId, entry: JSON.parse(JSON.stringify(entry)), body};
    if (generation === capture_generation) {
        if (body.content === null && ["script", "document", "stylesheet"].includes(resource_type)) unread_resources.set(url, item);
        else unread_resources.delete(url);
    }
    pending.set(id, item);
    void flush();
}

// 初始化上下文和筛选配置；无参数；返回初始化完成的 Promise。
async function start_capture() {
    network = globalThis.chrome?.devtools?.network;
    const status = globalThis.document?.getElementById("status");
    if (!network?.onRequestFinished || typeof network.getHAR !== "function"
        || !globalThis.chrome?.devtools?.inspectedWindow) {
        const message = "当前页面没有 chrome.devtools.network。请在 chrome://extensions 加载 extension 目录，"
            + "然后关闭并重新打开目标网页的 DevTools。devtools.js 必须由 manifest 的 devtools_page 加载。";
        if (status) status.textContent = message;
        console.error(message);
        return;
    }
    const settings = await chrome.storage.local.get(["resource_types", "clear_on_close"]);
    selected_types = new Set(normalize_types(settings.resource_types));
    clear_on_close = settings.clear_on_close !== false;
    chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== "local" || closed) return;
        last_heartbeat = -Infinity;
        if (changes.clear_on_close) {
            clear_on_close = changes.clear_on_close.newValue !== false;
            void flush();
        }
        if (!changes.resource_types) return;
        selected_types = new Set(normalize_types(changes.resource_types.newValue));
        for (const [id, item] of pending) {
            if (!selected_types.has(item.resource_type)) pending.delete(id);
        }
        void flush();
        sync_har(true);
        sync_resources(true);
    });
    network.onRequestFinished.addListener(entry => void collect(entry));
    chrome.devtools.inspectedWindow.onResourceAdded?.addListener(resource => {
        void collect_resource(resource);
        if (!resources.has(resource.url) && resource.url !== base_url
            && !resource.url.startsWith(`${base_url}/`)) schedule_resource_sync();
    });
    network.onNavigated.addListener(() => {
        capture_generation++;
        drain_bodies();
        har_urls.clear();
        resource_ids.clear();
        resources.clear();
        unread_resources.clear();
        page_resource_types.clear();
        sync_resources();
        if (breakpoint_url) evaluate_breakpoint(breakpoint_url, error => {
            if (error && debugger_result) debugger_result = {...debugger_result, error};
        });
    });
    sync_har();
    sync_resources();
    void flush();
    const timer = setInterval(flush, 2000);
    // shortcut: 活跃 WS 仅在 getHAR 返回握手时补读；消息帧需要独立的浏览器调试协议接入。
    const har_timer = setInterval(() => {
        if (selected_types.has("websocket")) sync_har(false, true);
    }, 10000);
    window.addEventListener("pagehide", () => {
        closed = true;
        drain_bodies();
        clearTimeout(resource_scan_timer);
        clearInterval(timer);
        clearInterval(har_timer);
        pending.clear();
        controller.abort();
        evaluate_breakpoint("");
        fetch(`${base_url}/sessions/${session_id}`, {method: "DELETE", keepalive: true}).catch(() => {});
    });
    if (status) status.textContent = "正在同步；点击扩展图标选择保留的资源类型。";
}

void start_capture().catch(error => console.error("初始化失败", error.message));
