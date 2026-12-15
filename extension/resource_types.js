const resource_types = {
    fetch: "Fetch", xhr: "XHR", document: "HTML (Doc)", stylesheet: "CSS", script: "JS",
    image: "Img", media: "Media", font: "Font", websocket: "WS", manifest: "Manifest", other: "Other"
};
const default_types = Object.keys(resource_types).filter(type => type !== "image" && type !== "stylesheet");

// 规范化勾选配置；value 为存储值；返回合法类型数组，空数组表示全部不保留。
function normalize_types(value) {
    return Array.isArray(value) ? value.filter(type => Object.hasOwn(resource_types, type)) : default_types;
}

// 判断资源类型；entry 为 HAR 记录；返回类型名称，缺少 _resourceType 时按 MIME 兜底。
function get_resource_type(entry) {
    const type = String(entry._resourceType || "").toLowerCase();
    if (/^wss?:/i.test(entry.request?.url || "")) return "websocket";
    if (Object.hasOwn(resource_types, type)) return type;
    const mime = String(entry.response?.content?.mimeType || "").toLowerCase().split(";")[0].trim();
    if (mime.startsWith("image/")) return "image";
    if (mime === "text/css") return "stylesheet";
    if (mime.includes("javascript") || mime.includes("ecmascript")) return "script";
    if (mime.startsWith("audio/") || mime.startsWith("video/")) return "media";
    if (mime.startsWith("font/") || mime.includes("font") || mime.includes("woff")) return "font";
    if (mime === "text/html" || mime === "application/xhtml+xml") return "document";
    return "other";
}
