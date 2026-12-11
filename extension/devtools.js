const base_url = "http://127.0.0.1:8765";
const session_id = crypto.randomUUID();
const pending = new Map();
const seen = new Map();
const controller = new AbortController();
let selected_types = new Set(default_types);
let sequence = 0;
let sending = false;
let closed = false;
let network;

// 读取响应正文；entry 为 HAR 记录；返回正文、编码和无法读取的原因。
function read_body(entry) {
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            resolve({content: null, encoding: "", error: "读取正文超时（10 秒）"});
        }, 10000);
        try {
            entry.getContent((content, encoding) => {
                const error = chrome.runtime.lastError;
                clearTimeout(timer);
                resolve({
                    content: typeof content === "string" ? content : null,
                    encoding: encoding || "",
                    error: error ? error.message : (typeof content === "string" ? null : "正文不可用")
                });
            });
        } catch (error) {
            clearTimeout(timer);
            resolve({content: null, encoding: "", error: error.message});
        }
    });
}

// 补读当前面板的记录；refresh 为是否重新上报已有记录；无返回值。
function sync_har(refresh = false) {
    network.getHAR((har) => {
        if (chrome.runtime.lastError) {
            console.error("读取 Network 失败", chrome.runtime.lastError.message);
            return;
        }
        for (const entry of har.entries) void collect(entry, refresh);
    });
}

// 维持会话并上报队列；无参数；返回发送完成的 Promise，失败后定时重试。
async function flush() {
    if (sending || closed) return;
    sending = true;
    try {
        const response = await fetch(`${base_url}/sessions`, {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({session_id, tab_id: chrome.devtools.inspectedWindow.tabId,
                types: Array.from(selected_types), debugger_result}),
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
        });
        if (!response.ok) throw new Error(`会话更新失败：HTTP ${response.status}`);
        const session = await response.json();
        if (closed) return;
        if (session.reset) {
            breakpoint_url = "";
            debugger_result = null;
            evaluate_breakpoint("");
            sync_har(true);
        }
        run_debugger_command(session.debugger_command);
        for (const [id, item] of pending) {
            if (closed) return;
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
                    pending.delete(id);
                    continue;
                }
                throw new Error(`本地服务返回 ${result.status}`);
            }
            pending.delete(id);
        }
    } catch (error) {
        if (!closed) console.warn("同步失败，2 秒后重试", error.message);
    } finally {
        sending = false;
    }
}

// 收集已选类型；entry 为 HAR，refresh 控制重新上报；返回正文收集完成的 Promise。
async function collect(entry, refresh = false) {
    const resource_type = get_resource_type(entry);
    if (closed || !selected_types.has(resource_type)) return;
    const key = JSON.stringify(entry);
    if (seen.has(key) && !refresh) return;
    const id = seen.get(key) || `${session_id}-${++sequence}`;
    seen.set(key, id);
    const body = await read_body(entry);
    if (closed || !selected_types.has(resource_type)) return;
    pending.set(id, {id, session_id, resource_type,
        tab_id: chrome.devtools.inspectedWindow.tabId, entry: JSON.parse(key), body});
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
    const settings = await chrome.storage.local.get("resource_types");
    selected_types = new Set(normalize_types(settings.resource_types));
    chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== "local" || !changes.resource_types || closed) return;
        selected_types = new Set(normalize_types(changes.resource_types.newValue));
        for (const [id, item] of pending) {
            if (!selected_types.has(item.resource_type)) pending.delete(id);
        }
        void flush();
        sync_har(true);
    });
    network.onRequestFinished.addListener(entry => void collect(entry));
    network.onNavigated.addListener(() => {
        if (breakpoint_url) evaluate_breakpoint(breakpoint_url, error => {
            if (error && debugger_result) debugger_result = {...debugger_result, error};
        });
    });
    sync_har();
    void flush();
    const timer = setInterval(flush, 2000);
    window.addEventListener("pagehide", () => {
        closed = true;
        clearInterval(timer);
        pending.clear();
        controller.abort();
        evaluate_breakpoint("");
        fetch(`${base_url}/sessions/${session_id}`, {method: "DELETE", keepalive: true}).catch(() => {});
    });
    if (status) status.textContent = "正在同步；点击扩展图标选择保留的资源类型。";
}

void start_capture().catch(error => console.error("初始化失败", error.message));
