export const zakoWebsiteUrl = "https://zakoapi.ai";
export const zakoBaseUrl = "https://st.zakoapi.ai";
export const modelChannelProtocols = [
    { value: "zako", label: "ZaKoAPI", baseUrl: zakoBaseUrl },
    { value: "runninghub", label: "RunningHub", baseUrl: "https://www.runninghub.cn" },
    { value: "comfyui", label: "ComfyUI", baseUrl: "" },
] as const;

// 非图片/视频模块仍使用这些内部适配器类型，不作为可选的生成渠道。
export type DirectAIProvider = "apimart" | "tokendance" | "autodl" | "ark" | "kie";
export type ModelChannelProtocol = (typeof modelChannelProtocols)[number]["value"] | DirectAIProvider
    | "openai" | "gemini" | "grok2api" | "minimax" | "ucloud" | "88api" | "mimo";
export const modelChannelProtocolOptions = modelChannelProtocols.map(({ value, label }) => ({ label, value }));
export const modelChannelDefaultBaseUrls = Object.fromEntries(modelChannelProtocols.map(({ value, baseUrl }) => [value, baseUrl]));
export const modelChannelApiKeyUrls: Partial<Record<ModelChannelProtocol, string>> = { zako: zakoWebsiteUrl };

export const miniMaxImageModels: readonly string[] = ["MiniMax-H3-Image", "MiniMax-H3-Image-Highspeed"];

export function isMiniMaxOfficialBaseUrl(baseUrl = "") {
    try {
        const url = new URL(baseUrl);
        return url.protocol === "https:" && (url.hostname === "api.minimax.cn" || url.hostname === "api.minimax.io");
    } catch {
        return false;
    }
}

export const tokenDanceAppUrl = "https://infinite-canvas";

export function modelChannelAttributionHeaders(protocol: string) {
    return protocol === "tokendance" ? { "X-App-URL": tokenDanceAppUrl } : {};
}

const directRequestProviders = new Set<string>(["apimart", "tokendance", "autodl", "ark", "kie"]);

export function directAIProviderForProtocol(protocol: string): DirectAIProvider | null {
    return directRequestProviders.has(protocol) ? protocol as DirectAIProvider : null;
}

export function isWorkflowProtocol(protocol: string): protocol is "runninghub" | "comfyui" {
    return protocol === "runninghub" || protocol === "comfyui";
}

export type ProtocolFilterKey = "all" | "general" | "workflow";

export type PresetChannelCard = {
    id: string;
    name: string;
    protocol: ModelChannelProtocol;
    baseUrl: string;
    apiKeyUrl?: string;
    icon?: string;
    invertInDark?: boolean;
    description?: string;
    category: Exclude<ProtocolFilterKey, "all">;
};

export const presetChannelCards: PresetChannelCard[] = [
    { id: "zako", name: "ZaKoAPI", protocol: "zako", baseUrl: zakoBaseUrl, apiKeyUrl: zakoWebsiteUrl, category: "general" },
    { id: "runninghub", name: "RunningHub", protocol: "runninghub", baseUrl: "https://www.runninghub.cn", category: "workflow" },
    { id: "comfyui", name: "ComfyUI", protocol: "comfyui", baseUrl: "", category: "workflow" },
];

export const protocolFilterOptions: Array<{ key: ProtocolFilterKey; label: string }> = [
    { key: "all", label: "全部" },
    { key: "general", label: "生成接口" },
    { key: "workflow", label: "工作流" },
];

export function protocolHostLabel(baseUrl: string, workflow: boolean) {
    if (!baseUrl) return workflow ? "本地 / 自定义工作流服务" : "自定义服务地址";
    try {
        return new URL(baseUrl).host;
    } catch {
        return baseUrl;
    }
}
