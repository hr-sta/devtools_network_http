// shortcut: 钩子仅覆盖主框架和安装后的调用；启动阶段、iframe、Worker 调试需使用原生 Sources 断点。
// 此函数会序列化后在目标页主框架运行；不要引用扩展上下文变量。
function configure_breakpoint(keyword) {
    "use strict";
    const key = Symbol.for("devtools-network-http.breakpoint");
    const existing = window[key];
    if (existing) {
        existing.keyword = keyword;
        if (!keyword) existing.restore();
        return;
    }
    if (!keyword) return;
    const xhr = XMLHttpRequest.prototype;
    const original = {fetch: window.fetch, open: xhr.open, send: xhr.send};
    const urls = new WeakMap();
    const state = {keyword, restore() {
        state.keyword = "";
        if (window.fetch === fetch_hook) window.fetch = original.fetch;
        if (xhr.open === open_hook) xhr.open = original.open;
        if (xhr.send === send_hook) xhr.send = original.send;
        delete window[key];
    }};
    function request_url(input) {
        // 不重复调用自定义对象的 toString，以免改变请求行为。
        if (input instanceof Request) return input.url;
        if (input instanceof URL) return input.href;
        if (typeof input !== "string") return "";
        try { return new URL(input, document.baseURI).href; }
        catch { return ""; }
    }
    const fetch_hook = new Proxy(original.fetch, {apply(target, receiver, args) {
        const url = request_url(args[0]);
        if (state.keyword && url.includes(state.keyword)) { debugger; }
        return Reflect.apply(target, receiver, args);
    }});
    const open_hook = new Proxy(original.open, {apply(target, receiver, args) {
        const result = Reflect.apply(target, receiver, args);
        urls.set(receiver, request_url(args[1]));
        return result;
    }});
    const send_hook = new Proxy(original.send, {apply(target, receiver, args) {
        const url = urls.get(receiver) || "";
        if (state.keyword && url.includes(state.keyword)) { debugger; }
        return Reflect.apply(target, receiver, args);
    }});
    try {
        window.fetch = fetch_hook;
        xhr.open = open_hook;
        xhr.send = send_hook;
        window[key] = state;
    } catch (error) {
        state.restore();
        throw error;
    }
}

let debugger_result = null;
let debugger_busy = false;
let breakpoint_url = "";

function evaluate_breakpoint(keyword, callback = () => {}) {
    chrome.devtools.inspectedWindow.eval(
        `(${configure_breakpoint.toString()})(${JSON.stringify(keyword)})`,
        (_result, exception) => {
            const runtime_error = chrome.runtime.lastError;
            callback(runtime_error?.message || (exception ? exception.description || exception.value || "无法在目标页设置断点" : null));
        });
}

// 只执行固定的三种操作；上报确认前不会重复执行同一条命令。
function run_debugger_command(command) {
    if (!command || debugger_busy || debugger_result?.id === command.id) return;
    debugger_busy = true;
    const complete = error => {
        debugger_result = {id: command.id, error: error === null ? null : String(error).slice(0, 4096)};
        debugger_busy = false;
    };
    try {
        if (command.action === "open-source") {
            chrome.devtools.panels.openResource(command.url, command.line - 1, () => {
                complete(chrome.runtime.lastError?.message || null);
            });
        } else if (["set-breakpoint", "clear-breakpoint"].includes(command.action)) {
            const keyword = command.action === "set-breakpoint" ? command.url : "";
            evaluate_breakpoint(keyword, error => {
                if (error === null) breakpoint_url = keyword;
                complete(error);
            });
        } else complete("未知调试操作");
    } catch (error) { complete(error.message); }
}
