const types = {fetch: "Fetch", xhr: "XHR", document: "HTML", script: "JS", stylesheet: "CSS",
    image: "Img", media: "Media", font: "Font", websocket: "WS", manifest: "Manifest", other: "Other"};
const elements = {};
for (const id of ["connection", "total", "count", "updated", "keyword", "tab", "method", "status-filter",
    "types", "all-types", "api-only", "web-api", "reset", "refresh", "interval", "delete-selected",
    "delete-filtered", "delete-all", "message", "select-all", "rows", "empty", "detail-state",
    "detail-placeholder", "detail", "detail-url", "detail-meta", "request-headers", "request-body",
    "response-headers", "response-body", "body-encoding", "debugger-controls", "breakpoint-url",
    "source-line", "set-breakpoint", "clear-breakpoint", "open-source", "debugger-status"]) elements[id] = document.getElementById(id);
let records = [];
let visible = [];
let checked = new Set();
let active_id = null;
let detail_version = 0;
let busy = false;
let connected = false;
let timer;
let debug_item = null;
let debug_pending = false;

// 调用同源接口；path 和 options 为请求参数；返回 JSON，非成功状态抛出错误。
async function api(path, options = {}) {
    const response = await fetch(path, {...options, signal: AbortSignal.timeout(10000)});
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    return data;
}

// 显示操作反馈；text 为消息，error 为错误标记；无返回值。
function message(text, error = false) {
    elements.message.textContent = text;
    elements.message.classList.toggle("error", error);
}

// 同步勾选和操作按钮；无参数；无返回值。
function update_actions() {
    elements["select-all"].checked = visible.length > 0 && checked.size === visible.length;
    elements["select-all"].indeterminate = checked.size > 0 && checked.size < visible.length;
    elements["select-all"].disabled = visible.length === 0;
    elements["delete-selected"].textContent = `清除勾选项（${checked.size}）`;
    elements["delete-filtered"].textContent = `清除筛选结果（${visible.length}）`;
    elements["delete-selected"].disabled = busy || !connected || checked.size === 0;
    elements["delete-filtered"].disabled = busy || !connected || visible.length === 0;
    elements["delete-all"].disabled = busy || !connected || records.length === 0;
    elements.refresh.disabled = busy;
}

// 根据筛选重建列表；无参数；无返回值，勾选只保留在可见记录中。
function render() {
    const selected = new Set(Array.from(elements.types.querySelectorAll("input:checked"), input => input.value));
    const keyword = elements.keyword.value;
    visible = records.filter(item => item.url.includes(keyword)
        && (!elements.tab.value || String(item.tab_id) === elements.tab.value)
        && (!elements.method.value || item.method === elements.method.value)
        && (!elements["status-filter"].value || Math.floor(item.status / 100) === Number(elements["status-filter"].value))
        && selected.has(item.resource_type));
    checked = new Set(visible.filter(item => checked.has(item.id)).map(item => item.id));
    elements.rows.replaceChildren();
    const fragment = document.createDocumentFragment();
    for (const item of visible) {
        const row = document.createElement("tr");
        row.classList.toggle("active", item.id === active_id);
        const cell = document.createElement("td");
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.checked = checked.has(item.id);
        checkbox.setAttribute("aria-label", `勾选 ${item.method} ${item.url}`);
        checkbox.addEventListener("change", () => {
            if (checkbox.checked) checked.add(item.id);
            else checked.delete(item.id);
            update_actions();
        });
        cell.append(checkbox);
        row.append(cell);
        for (const text of [item.method, item.status, types[item.resource_type] || item.resource_type, item.url, item.tab_id]) {
            const td = document.createElement("td");
            td.textContent = String(text);
            row.append(td);
        }
        row.children[2].className = item.status >= 400 ? "status-error" : item.status >= 200 && item.status < 300 ? "status-success" : "";
        const link = document.createElement("button");
        link.type = "button";
        link.className = "url-button";
        link.textContent = item.url;
        link.title = item.url;
        link.addEventListener("click", () => void show_detail(item.id));
        row.children[4].replaceChildren(link);
        fragment.append(row);
    }
    elements.rows.append(fragment);
    elements.empty.hidden = visible.length > 0;
    elements.count.textContent = String(visible.length);
    update_actions();
}

// 更新下拉选项并保留当前筛选；id 为元素名，values 为选项列表；无返回值。
function update_options(id, values) {
    const select = elements[id];
    const current = select.value;
    const unique = [...new Set(values.map(String))];
    if (current && !unique.includes(current)) unique.push(current);
    select.replaceChildren(new Option(id === "tab" ? "全部标签页" : "全部方法", ""));
    for (const value of unique.sort()) select.append(new Option(id === "tab" ? `标签页 ${value}` : value, value));
    select.value = current;
}

// 刷新摘要，正文按需读取；无参数；返回刷新完成的 Promise，失败时保留旧列表。
async function refresh() {
    if (busy) return;
    busy = true;
    update_actions();
    try {
        const data = await api("/requests?summary=1");
        records = data.items;
        connected = true;
        elements.connection.textContent = "本地服务已连接";
        elements.connection.className = "connection online";
        elements.total.textContent = String(records.length);
        elements.updated.textContent = `更新于 ${new Date().toLocaleTimeString()}`;
        update_options("tab", records.map(item => item.tab_id));
        update_options("method", records.map(item => item.method));
        if (active_id !== null && !records.some(item => item.id === active_id)) clear_detail();
        render();
        message(records.length ? "记录已更新。筛选即时生效，点击 URL 查看完整详情。" : "服务已连接，暂无记录。请保持目标页面的 DevTools 打开。");
    } catch (error) {
        connected = false;
        elements.connection.textContent = "连接失败";
        elements.connection.className = "connection offline";
        message(`读取失败：${error.message}。请确认 server.py 正在运行；当前列表可能已过期。`, true);
    } finally {
        busy = false;
        update_actions();
    }
}

// 清空详情及尚未完成的详情请求；无参数；无返回值。
function clear_detail() {
    debug_item = null;
    elements["debugger-controls"].disabled = true;
    active_id = null;
    detail_version++;
    elements.detail.hidden = true;
    elements["detail-placeholder"].hidden = false;
    elements["detail-placeholder"].textContent = "从列表中选择一条请求，查看请求与响应详情。";
    elements["detail-state"].textContent = "未选择";
    for (const id of ["detail-url", "detail-meta", "request-headers", "request-body", "response-headers", "response-body", "body-encoding"]) elements[id].textContent = "";
}

// 格式化头部或请求正文；value 为任意 JSON 值；返回可直接显示的文本。
function format(value) {
    if (value === undefined || value === null) return "未记录";
    return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

// 按 ID 加载详情；id 为摘要中的记录 ID；返回完成的 Promise，只显示最后一次选择。
async function show_detail(id) {
    clear_detail();
    active_id = id;
    const version = detail_version;
    elements["detail-state"].textContent = "正在读取…";
    elements["detail-placeholder"].textContent = "正在读取请求与响应…";
    render();
    try {
        const item = await api(`/requests/${encodeURIComponent(id)}`);
        if (version !== detail_version) return;
        elements["detail-url"].textContent = item.entry.request.url;
        elements["detail-meta"].textContent = `${item.entry.request.method || ""} · 状态 ${item.entry.response.status ?? "未知"} · ${types[item.resource_type] || item.resource_type} · 标签页 ${item.tab_id}`;
        if (item.source === "page-resource") elements["detail-meta"].textContent += " · 页面资源补读（无 HTTP 头部和状态）";
        elements["request-headers"].textContent = format(item.entry.request.headers);
        elements["request-body"].textContent = format(item.entry.request.postData);
        elements["response-headers"].textContent = format(item.entry.response.headers);
        elements["body-encoding"].textContent = item.body.encoding ? `（${item.body.encoding} 原文）` : "";
        elements["response-body"].textContent = item.body.content === null
            ? `正文不可用：${item.body.error || "DevTools 未提供正文"}` : format(item.body.content);
        elements["detail-placeholder"].hidden = true;
        elements.detail.hidden = false;
        elements["detail-state"].textContent = "完整详情";
        debug_item = item;
        elements["breakpoint-url"].value = item.entry.request.url;
        elements["source-line"].value = "1";
        elements["open-source"].disabled = item.resource_type !== "script";
        void refresh_debugger();
    } catch (error) {
        if (version !== detail_version) return;
        elements["detail-state"].textContent = "读取失败";
        elements["detail-placeholder"].textContent = `读取失败：${error.message}。记录可能已清理或过期，请刷新列表。`;
    }
}

// 状态独立于请求列表刷新；仅在选中详情时轮询。
async function refresh_debugger() {
    const item = debug_item;
    if (!item || debug_pending) return;
    try {
        const state = await api(`/debugger?session_id=${encodeURIComponent(item.session_id)}`);
        if (debug_item !== item || debug_pending) return;
        const pending = state.command && state.result === null;
        elements["debugger-controls"].disabled = Boolean(pending);
        const active = state.breakpoint_url ? `请求断点：${state.breakpoint_url}。` : "未设置请求断点。";
        elements["debugger-status"].textContent = pending ? "等待目标页 DevTools 执行（通常约 2 秒）；请保持 DevTools 打开。"
            : state.result?.error ? `调试操作失败：${state.result.error}。${active}`
            : `${state.command ? "操作已完成。" : ""}${active}`;
    } catch (error) {
        if (debug_item !== item) return;
        elements["debugger-controls"].disabled = true;
        elements["debugger-status"].textContent = `调试不可用：${error.message}`;
    }
}

async function send_debugger(action) {
    const item = debug_item;
    if (!item || debug_pending) return;
    const line = Number(elements["source-line"].value);
    const url = action === "set-breakpoint" ? elements["breakpoint-url"].value
        : action === "open-source" ? item.entry.request.url : "";
    if (action === "set-breakpoint" && !url.trim()) {
        elements["debugger-status"].textContent = "请输入 URL 关键字。";
        return;
    }
    if (action === "open-source" && (!Number.isInteger(line) || line < 1 || line > 10000000)) {
        elements["debugger-status"].textContent = "请输入 1 至 10000000 的整数行号。";
        return;
    }
    debug_pending = true;
    elements["debugger-controls"].disabled = true;
    try {
        await api("/debugger", {method: "POST", headers: {"Content-Type": "application/json"},
            body: JSON.stringify({session_id: item.session_id, action, url, line: action === "open-source" ? line : 1})});
        if (debug_item === item) elements["debugger-status"].textContent = "命令已发送，等待目标页 DevTools 确认…";
    } catch (error) {
        if (debug_item === item) elements["debugger-status"].textContent = `调试操作失败：${error.message}`;
    } finally {
        debug_pending = false;
        // 错误消息保留到下一次状态轮询，按钮立即恢复。
        if (debug_item === item) elements["debugger-controls"].disabled = false;
    }
}

// 删除明确选定的 ID 或全部缓存；ids 为 ID 快照，null 表示全部；返回完成的 Promise。
async function remove_records(ids) {
    if (busy || (ids !== null && ids.length === 0)) return;
    const prompt = ids === null ? "清空全部标签页的缓存？" : `清除这 ${ids.length} 条记录？`;
    if (!window.confirm(prompt + "此操作不可撤销，后续请求仍会继续抓取。")) return;
    busy = true;
    update_actions();
    try {
        const result = ids === null ? await api("/requests", {method: "DELETE"})
            : await api("/requests/delete", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({ids})});
        checked.clear();
        clear_detail();
        busy = false;
        await refresh();
        if (connected) message(`已清除 ${result.deleted} 条记录。后续请求仍会继续抓取。`);
    } catch (error) {
        message(`清理失败：${error.message}。请刷新记录确认当前缓存。`, true);
    } finally {
        busy = false;
        update_actions();
    }
}

// 设置显示类型；selected 为类型列表；无返回值，不修改扩展的保留设置。
function set_types(selected) {
    for (const input of elements.types.querySelectorAll("input")) input.checked = selected.includes(input.value);
    render();
}

for (const [value, name] of Object.entries(types)) {
    const label = document.createElement("label");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.value = value;
    input.checked = true;
    label.append(input, document.createTextNode(name));
    elements.types.append(label);
}
elements.types.addEventListener("change", render);
elements.keyword.addEventListener("input", render);
for (const id of ["tab", "method", "status-filter"]) elements[id].addEventListener("change", render);
elements["all-types"].addEventListener("click", () => set_types(Object.keys(types)));
elements["api-only"].addEventListener("click", () => set_types(["fetch", "xhr"]));
elements["web-api"].addEventListener("click", () => set_types(["script", "document", "fetch", "xhr"]));
elements.reset.addEventListener("click", () => {
    for (const id of ["keyword", "tab", "method", "status-filter"]) elements[id].value = "";
    set_types(Object.keys(types));
});
elements["select-all"].addEventListener("change", () => {
    checked = elements["select-all"].checked ? new Set(visible.map(item => item.id)) : new Set();
    render();
});
elements.refresh.addEventListener("click", () => void refresh());
elements["delete-selected"].addEventListener("click", () => void remove_records([...checked]));
elements["delete-filtered"].addEventListener("click", () => void remove_records(visible.map(item => item.id)));
elements["delete-all"].addEventListener("click", () => void remove_records(null));
elements.interval.addEventListener("change", () => {
    clearInterval(timer);
    const seconds = Number(elements.interval.value);
    if (seconds) timer = setInterval(() => { if (!document.hidden) void refresh(); }, seconds * 1000);
});
void refresh();
for (const action of ["set-breakpoint", "clear-breakpoint", "open-source"]) {
    elements[action].addEventListener("click", () => void send_debugger(action));
}
setInterval(() => { if (!document.hidden) void refresh_debugger(); }, 2000);
