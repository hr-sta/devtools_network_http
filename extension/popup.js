const fieldset = document.getElementById("types");
const status = document.getElementById("status");
const api_only = document.getElementById("api-only");
const web_api = document.getElementById("web-api");
const all = document.getElementById("all");

// 更新勾选；types 为类型列表；无返回值。
function set_types(types) {
    for (const input of fieldset.querySelectorAll("input")) input.checked = types.includes(input.value);
}

// 保存当前勾选；无参数；返回存储完成的 Promise，失败时显示错误。
async function save_types() {
    const resource_types = Array.from(fieldset.querySelectorAll("input:checked"), input => input.value);
    try {
        await chrome.storage.local.set({resource_types});
        status.textContent = "已保存；本地接口将在下次心跳（约 2 秒）更新。";
    } catch (error) {
        status.textContent = `保存失败：${error.message}`;
    }
}

// 初始化类型选择器；无参数；返回配置读取完成的 Promise。
async function initialize() {
    for (const [type, name] of Object.entries(resource_types)) {
        const label = document.createElement("label");
        const input = document.createElement("input");
        input.type = "checkbox";
        input.value = type;
        label.append(input, document.createTextNode(name));
        fieldset.append(label);
    }
    const settings = await chrome.storage.local.get("resource_types");
    set_types(normalize_types(settings.resource_types));
    fieldset.disabled = false;
    api_only.disabled = false;
    web_api.disabled = false;
    all.disabled = false;
    status.textContent = "默认排除 Img 和 CSS；取消全部勾选会停止保留请求。";
    fieldset.addEventListener("change", save_types);
    api_only.addEventListener("click", () => { set_types(["fetch", "xhr"]); void save_types(); });
    web_api.addEventListener("click", () => { set_types(["script", "document", "fetch", "xhr"]); void save_types(); });
    all.addEventListener("click", () => { set_types(Object.keys(resource_types)); void save_types(); });
}

void initialize().catch(error => { status.textContent = `读取配置失败：${error.message}`; });
