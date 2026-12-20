import axios from "axios";
import { detectedImageMime, imageMime } from "@/lib/image-utils";
import { aspectOptions } from "@/components/image-settings-panel";
import { autoSyncImage, imageToDataUrl, type UploadedImage } from "@/services/image-storage";
import { buildApiUrl, channelIdForActiveModel, channelProtocolForConfig, localChannelForActiveModel, type AiConfig } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";
import type { ReferenceImage } from "@/types/image";
import { nanoid } from "nanoid";

export type ChatCompletionMessage = {
    role: "system" | "user" | "assistant";
    content: string | Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }>;
};

type ImageApiResponse = {
    output_format?: string;
    data?: Array<Record<string, unknown>>;
    error?: { message?: string };
    code?: number;
    msg?: string;
};

type GeneratedImage = { id: string; dataUrl: string; seed?: number } & Partial<UploadedImage>;
export type CanvasImageTask = {
    id: string;
    parent_task_id?: string;
    object?: string;
    source?: string;
    source_id?: string;
    node_id?: string;
    channelId?: string;
    userChannelId?: string;
    channelName?: string;
    workflowRef?: string;
    model?: string;
    prompt?: string;
    status: "queued" | "processing" | "completed" | "failed" | string;
    progress?: number;
    url?: string;
    image_url?: string;
    image_urls?: string[];
    imageStorage?: Array<UploadedImage | null>;
    storageKey?: string;
    width?: number;
    height?: number;
    mimeType?: string;
    bytes?: number;
    started_at?: string;
    startedAt?: string;
    created_at?: string;
    createdAt?: string;
    completed_at?: string;
    error?: { message?: string };
    error_detail?: string;
};
export type CanvasImageTaskOptions = { nodeId?: string; source?: "canvas" | "image-workbench" | "workflow"; sourceId?: string; clientTaskId?: string; signal?: AbortSignal; onServerTask?: () => void };

export class ImageRequestError extends Error {
    detail?: string;

    constructor(message: string, detail?: unknown) {
        super(message);
        this.name = "ImageRequestError";
        this.detail = formatErrorDetail(detail);
    }
}

const QUALITY_BASE: Record<string, number> = {
    low: 1024,
    medium: 2048,
    high: 2880,
    standard: 1024,
    hd: 2048,
};
const QUALITY_ALIASES: Record<string, string> = {
    "1k": "low",
    "2k": "medium",
    "4k": "high",
};
const IMAGE_REQUEST_TIMEOUT_SECONDS = 600;
const PROMPT_REWRITE_GUARD_PREFIX = "Use the following text as the complete prompt. Do not rewrite it:";

function normalizeQuality(quality: string) {
    const value = quality.trim().toLowerCase();
    if (!value || value === "auto") return "auto";
    const normalized = QUALITY_ALIASES[value] || value;
    return QUALITY_BASE[normalized] ? normalized : "auto";
}

function normalizeBoundedInteger(value: string | number, fallback: number, min: number, max: number) {
    const number = Math.floor(Math.abs(Number(value)));
    if (!Number.isFinite(number) || number < min) return fallback;
    return Math.max(min, Math.min(max, number));
}

function greatestCommonDivisor(a: number, b: number) {
    a = Math.round(a);
    b = Math.round(b);
    while (b) {
        const remainder = a % b;
        a = b;
        b = remainder;
    }
    return a;
}

function resolveSize(quality: string, ratio: string, basePixels = QUALITY_BASE[quality]): string | undefined {
    if (!basePixels || ratio === "auto" || !ratio) return undefined;
    if (basePixels === QUALITY_BASE.low) {
        const preset = aspectOptions.find((item) => item.value === ratio && item.width > 0 && item.height > 0);
        if (preset) return `${preset.width}x${preset.height}`;
    }

    const parts = ratio.split(":");
    if (parts.length !== 2) return undefined;
    const w = Number(parts[0]);
    const h = Number(parts[1]);
    if (!w || !h) return undefined;

    const a = greatestCommonDivisor(w, h);

    const unit = Math.round(Math.sqrt((basePixels * basePixels) / ((w / a) * (h / a))) / 16) * 16;
    return `${(w / a) * unit}x${(h / a) * unit}`;
}

function resolveRequestSize(quality: string | undefined, size: string) {
    const value = size.trim();
    if (!value || value === "auto") return undefined;
    if (/^\d+x\d+$/.test(value)) return value;
    // 用户只选了宽高比时,即使 quality=auto 也要折算成具体像素尺寸,避免 "1:1" 这种非法值发到 API。
    return resolveSize(quality && QUALITY_BASE[quality] ? quality : "low", value);
}

function normalizeBase64Image(value: string, fallbackMime: string) {
    if (/^(?:data:|https?:\/\/)/i.test(value)) return value;
    let type = imageMime(fallbackMime);
    if (!type) {
        const base64 = value.replace(/\s/g, "");
        const head = atob(base64.slice(0, 64));
        const xml = /^\s*(?:<|$)/.test(head) || head.startsWith("\xEF\xBB\xBF");
        const bytes = Uint8Array.from(xml ? atob(base64) : head, (ch) => ch.charCodeAt(0));
        type = detectedImageMime(bytes);
    }
    return "data:" + (type || "application/octet-stream") + ";base64," + value;
}

function resolveImageDataUrl(item: Record<string, unknown>, mime: string) {
    if (typeof item.b64_json === "string" && item.b64_json) {
        return normalizeBase64Image(item.b64_json, mime);
    }
    if (typeof item.url === "string" && item.url) {
        return item.url;
    }
    return null;
}

function parseImagePayload(payload: ImageApiResponse, mime: string): GeneratedImage[] {
    if (payload.error?.message) throw new ImageRequestError(payload.error.message, payload);
    if (typeof payload.code === "number" && payload.code !== 0) {
        throw new ImageRequestError(payload.msg || "请求失败", payload);
    }
    const images =
        payload.data
            ?.flatMap((item) => {
                const mimeType = imageMime(item.mime_type) || imageMime(item.media_type) || imageMime(item.output_format) || imageMime(payload.output_format);
                const dataUrl = resolveImageDataUrl(item, mimeType || mime);
                return dataUrl ? [{ id: nanoid(), dataUrl, mimeType: mimeType || imageMime(dataUrl) }] : [];
            }) || [];

    if (images.length === 0) {
        throw new ImageRequestError("接口没有返回图片", payload);
    }

    return images;
}

function readAxiosError(error: unknown, fallback: string) {
    if (axios.isAxiosError<{ error?: { message?: string }; msg?: string; code?: number }>(error)) {
        const responseData = error.response?.data;
        return responseData?.msg || responseData?.error?.message || (error.response?.status ? `${fallback}：${error.response.status}` : fallback);
    }
    return error instanceof Error ? error.message : fallback;
}

async function fetchErrorDetail(response: Response, fallback: string) {
    try {
        const text = await response.text();
        if (!text.trim()) return { message: `${fallback}：${response.status}`, detail: `${response.status} ${response.statusText}` };
        try {
            const payload = JSON.parse(text) as { error?: { message?: string }; msg?: string; message?: string };
            return { message: payload.msg || payload.error?.message || payload.message || `${fallback}：${response.status}`, detail: payload };
        } catch {
            return { message: text.trim() || `${fallback}：${response.status}`, detail: text };
        }
    } catch {
        return { message: `${fallback}：${response.status}`, detail: `${response.status} ${response.statusText}` };
    }
}

function formatErrorDetail(detail: unknown) {
    if (detail == null) return "";
    if (typeof detail === "string") return detail;
    try {
        return JSON.stringify(detail, null, 2);
    } catch {
        return String(detail);
    }
}

function timeoutError(timeoutSeconds: number) {
    return `请求超时：超过 ${timeoutSeconds} 秒仍未完成，请稍后重试。`;
}

async function withTimeout<T>(timeoutSeconds: number, externalSignal: AbortSignal | undefined, run: (signal: AbortSignal) => Promise<T>) {
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), timeoutSeconds * 1000);
    try {
        return await run(externalSignal ? AbortSignal.any([controller.signal, externalSignal]) : controller.signal);
    } catch (error) {
        externalSignal?.throwIfAborted();
        if (controller.signal.aborted) throw new Error(timeoutError(timeoutSeconds));
        throw error;
    } finally {
        window.clearTimeout(timeoutId);
    }
}

function parseServerSentEventBlock(block: string) {
    const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n")
        .trim();
    if (!data || data === "[DONE]") return null;
    return JSON.parse(data) as Record<string, unknown>;
}

export async function readJsonServerSentEvents(response: Response, onEvent: (event: Record<string, unknown>) => void) {
    if (!response.body) throw new ImageRequestError("接口未返回可读取的流式响应", `${response.status} ${response.statusText}`);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const events: Record<string, unknown>[] = [];

    const processBlock = (block: string) => {
        let event: Record<string, unknown> | null = null;
        try {
            event = parseServerSentEventBlock(block);
        } catch (error) {
            throw new ImageRequestError(error instanceof Error ? error.message : "流式响应解析失败", block);
        }
        if (!event) return;
        events.push(event);
        const error = event.error;
        if (error && typeof error === "object" && !Array.isArray(error) && typeof (error as { message?: unknown }).message === "string") {
            throw new ImageRequestError((error as { message: string }).message, event);
        }
        onEvent(event);
    };

    while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let separatorIndex = buffer.search(/\r?\n\r?\n/);
        while (separatorIndex >= 0) {
            const separator = buffer.match(/\r?\n\r?\n/)?.[0] || "\n\n";
            processBlock(buffer.slice(0, separatorIndex));
            buffer = buffer.slice(separatorIndex + separator.length);
            separatorIndex = buffer.search(/\r?\n\r?\n/);
        }
    }
    buffer += decoder.decode();
    if (buffer.trim()) processBlock(buffer);
    return events;
}

export function isEventStreamResponse(response: Response) {
    return response.headers.get("Content-Type")?.toLowerCase().includes("text/event-stream") ?? false;
}

function withSystemPrompt(config: AiConfig, prompt: string) {
    const systemPrompt = (config.systemPrompts.image || config.systemPrompt).trim();
    return systemPrompt ? `${systemPrompt}\n\n${prompt}` : prompt;
}

function withPromptGuard(config: AiConfig, prompt: string) {
    return config.codexCli ? `${PROMPT_REWRITE_GUARD_PREFIX}\n${prompt}` : prompt;
}

function usesAccountProxy(config: AiConfig) {
    const token = useUserStore.getState().token;
    return config.channelMode === "remote" || (config.channelMode === "local" && Boolean(token));
}

export function aiApiUrl(config: AiConfig, path: string) {
    if (usesAccountProxy(config)) return `/api/v1${path}`;
    const channel = localChannelForActiveModel(config);
    return buildApiUrl(channel?.baseUrl || config.baseUrl, path);
}

export function aiHeaders(config: AiConfig, contentType?: string) {
    const token = useUserStore.getState().token;
    if (config.channelMode === "remote" && !token) throw new Error("请先登录后再使用云端渠道");
    if (config.channelMode === "remote") {
        return {
            Authorization: `Bearer ${token}`,
            ...(channelIdForActiveModel(config) ? { "X-Model-Channel-ID": channelIdForActiveModel(config) } : {}),
            ...(contentType ? { "Content-Type": contentType } : {}),
        };
    }
    if (token) {
        const userChannelId = channelIdForActiveModel(config);
        return {
            Authorization: `Bearer ${token}`,
            ...(userChannelId ? { "X-User-Model-Channel-ID": userChannelId } : {}),
            ...(contentType ? { "Content-Type": contentType } : {}),
        };
    }
    return {
        Authorization: `Bearer ${localChannelForActiveModel(config)?.apiKey || config.apiKey}`,
        ...(contentType ? { "Content-Type": contentType } : {}),
    };
}

export function refreshRemoteUser(config: AiConfig) {
    if (usesAccountProxy(config)) void useUserStore.getState().hydrateUser();
}

function withSystemMessage(config: AiConfig, messages: ChatCompletionMessage[]) {
    const systemPrompt = (config.systemPrompts.text || config.systemPrompt).trim();
    return systemPrompt ? [{ role: "system" as const, content: systemPrompt }, ...messages] : messages;
}

async function imageRequest(config: AiConfig, prompt: string, references: ReferenceImage[]) {
    if (channelProtocolForConfig(config) !== "zako") throw new ImageRequestError("请先选择 ZaKoAPI 图片渠道");
    if (!config.model.trim() || !prompt.trim()) throw new ImageRequestError("请选择图片模型并填写提示词");
    const quality = normalizeQuality(config.quality);
    const images = references.length ? await Promise.all(references.map(async (image) => ({ image_url: await imageToDataUrl(image) }))) : undefined;
    return {
        endpoint: images ? "/images/edits" : "/images/generations",
        request: {
            model: config.model,
            prompt: withPromptGuard(config, withSystemPrompt(config, prompt)),
            n: normalizeBoundedInteger(config.count, 1, 1, 10),
            size: resolveRequestSize(quality, config.size),
            quality: quality === "auto" || config.codexCli ? undefined : quality,
            output_format: config.imageOutputFormat || undefined,
            images,
        },
    };
}

type ImageTaskResponse = ImageApiResponse & { task_id?: string; id?: string; status?: string; result?: ImageApiResponse };

async function readImagesResponse(response: Response): Promise<ImageTaskResponse> {
    if (!response.ok) {
        const error = await fetchErrorDetail(response, "图片请求失败");
        throw new ImageRequestError(error.message, error.detail);
    }
    const payload = await response.json() as ImageTaskResponse;
    if (payload.error?.message || payload.code) throw new ImageRequestError(payload.error?.message || payload.msg || "图片请求失败", payload);
    return payload;
}

async function requestImages(config: AiConfig, prompt: string, references: ReferenceImage[], signal?: AbortSignal) {
    const { endpoint, request } = await imageRequest(config, prompt, references);
    const email = usesAccountProxy(config) ? "" : localChannelForActiveModel(config)?.imageTaskEmail?.trim();
    const headers = { ...aiHeaders(config, "application/json"), ...(email ? { "X-Sub2API-User-Email": email } : {}) };
    // The account proxy also polls upstream; it returns the final Images payload.
    return withTimeout(email || usesAccountProxy(config) ? 32 * 60 : IMAGE_REQUEST_TIMEOUT_SECONDS, signal, async (signal) => {
        let response = await fetch(aiApiUrl(config, endpoint + (email ? "/async" : "")), {
            method: "POST", headers, signal, body: JSON.stringify(request),
        });
        const created = await readImagesResponse(response);
        if (!email) return parseImagePayload(created, "");
        const id = created.task_id || created.id;
        if (!id) throw new ImageRequestError("异步生图未返回任务 ID", created);
        const url = aiApiUrl(config, `/images/tasks/${encodeURIComponent(id)}`);
        while (true) {
            const delay = Math.max(3, Number(response.headers.get("Retry-After")) || 0);
            await new Promise<void>((resolve, reject) => {
                const abort = () => { clearTimeout(timer); reject(signal.reason); };
                const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, delay * 1000);
                signal.addEventListener("abort", abort, { once: true });
                if (signal.aborted) abort();
            });
            try {
                response = await fetch(url, { headers, signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]) });
            } catch {
                signal.throwIfAborted();
                continue;
            }
            if (response.status === 429 || response.status >= 500) continue;
            const task = await readImagesResponse(response);
            if (task.status === "queued" || task.status === "processing") continue;
            if (task.status === "completed" && task.result) return parseImagePayload(task.result, "");
            throw new ImageRequestError(`图片任务 ${id} ${task.status === "failed" ? "生成失败" : "状态异常"}`, task);
        }
    });
}

async function syncGeneratedImages(images: GeneratedImage[]) {
    return Promise.all(images.map(async (image) => {
        const stored = await autoSyncImage(image.dataUrl, image.id, image.storageKey, image.mimeType);
        return stored ? { id: image.id, dataUrl: stored.url, seed: image.seed, storageKey: stored.storageKey, width: stored.width, height: stored.height, bytes: stored.bytes, mimeType: stored.mimeType } : image;
    }));
}

async function syncCanvasImageTask(task: CanvasImageTask, resultId = task.started_at): Promise<CanvasImageTask> {
    if (!["completed", "complete", "done", "succeeded", "success"].includes((task.status || "").toLowerCase())) return task;
    const urls = [...new Set([...(task.image_urls || []), task.image_url || task.url || ""].map((url) => url.trim()).filter(Boolean))];
    const imageStorage = await Promise.all(urls.map((url, index) => autoSyncImage(url, `${task.id}:${resultId}:${index}`, index === 0 ? task.storageKey : undefined, index === 0 ? task.mimeType : undefined)));
    if (!imageStorage.some(Boolean)) return task;
    const syncedUrls = urls.map((url, index) => imageStorage[index]?.url || url);
    const stored = imageStorage[0];
    return { ...task, ...(stored ? { storageKey: stored.storageKey, bytes: stored.bytes, mimeType: stored.mimeType } : {}), url: syncedUrls[0], image_url: syncedUrls[0], ...(task.image_urls?.length ? { image_urls: syncedUrls } : {}), imageStorage };
}

export async function requestGeneration(config: AiConfig & { seedIndex?: number; seedCount?: number }, prompt: string) {
    try {
        const images = await requestImages(config, prompt, []);
        refreshRemoteUser(config);
        return syncGeneratedImages(images);
    } catch (error) {
        if (error instanceof ImageRequestError) throw error;
        throw new Error(error instanceof Error ? error.message : "请求失败");
    }
}

export async function requestEdit(config: AiConfig & { seedIndex?: number; seedCount?: number }, prompt: string, references: ReferenceImage[]) {
    try {
        const images = await requestImages(config, prompt, references);
        refreshRemoteUser(config);
        return syncGeneratedImages(images);
    } catch (error) {
        if (error instanceof ImageRequestError) throw error;
        throw new Error(error instanceof Error ? error.message : "请求失败");
    }
}

export async function createCanvasImageTask(config: AiConfig & { seedIndex?: number; seedCount?: number }, prompt: string, references: ReferenceImage[], options: CanvasImageTaskOptions = {}): Promise<CanvasImageTask> {
    if (!usesAccountProxy(config)) {
        const images = await requestImages({ ...config, count: "1" }, prompt, references, options.signal);
        options.signal?.throwIfAborted();
        const [image] = images;
        if (!image) throw new Error("接口没有返回图片");
        return syncCanvasImageTask({
            id: options.clientTaskId || nanoid(),
            source: options.source || "canvas",
            source_id: options.sourceId || "",
            node_id: options.nodeId || "",
            model: config.model,
            prompt,
            status: "completed",
            progress: 100,
            image_url: image.dataUrl,
            mimeType: image.mimeType || imageMime(image.dataUrl),
            ...(images.length > 1 ? { image_urls: images.map((item) => item.dataUrl) } : {}),
        }, image.id);
    }
    const image = await imageRequest({ ...config, count: "1" }, prompt, references);
    const request: RequestInit = {
        method: "POST",
        headers: aiHeaders(config, "application/json"),
        body: JSON.stringify({ ...image, nodeId: options.nodeId, source: options.source || "canvas", sourceId: options.sourceId, clientTaskId: options.clientTaskId, prompt, channelId: channelIdForActiveModel(config) }),
    };
    options.signal?.throwIfAborted();
    options.onServerTask?.();
    const response = await fetch("/api/v1/canvas/image-tasks", request);
    if (!response.ok) {
        const error = await fetchErrorDetail(response, "图片任务创建失败");
        throw new ImageRequestError(error.message, error.detail);
    }
    const payload = (await response.json()) as { code?: number; msg?: string; data?: CanvasImageTask };
    if (payload.code !== 0 || !payload.data) throw new ImageRequestError(payload.msg || "图片任务创建失败", payload);
    refreshRemoteUser(config);
    return syncCanvasImageTask(payload.data);
}

export async function pollCanvasImageTaskStatus(taskId: string, signal?: AbortSignal): Promise<CanvasImageTask> {
    const token = useUserStore.getState().token;
    if (!token) throw new Error("请先登录后再使用云端渠道");
    const response = await fetch(`/api/v1/canvas/image-tasks/${encodeURIComponent(taskId)}`, {
        signal,
        headers: { Authorization: `Bearer ${token}` },
    });
    if (!response.ok) {
        const error = await fetchErrorDetail(response, "读取图片任务失败");
        throw new ImageRequestError(error.message, error.detail);
    }
    const payload = (await response.json()) as { code?: number; msg?: string; data?: CanvasImageTask };
    if (payload.code !== 0 || !payload.data) throw new ImageRequestError(payload.msg || "读取图片任务失败", payload);
    return syncCanvasImageTask(payload.data);
}

export async function requestImageQuestion(config: AiConfig, messages: ChatCompletionMessage[], onDelta: (text: string) => void, signal?: AbortSignal) {
    let answer = "";

    try {
        await withTimeout(IMAGE_REQUEST_TIMEOUT_SECONDS, signal, async (requestSignal) => {
            const response = await fetch(aiApiUrl(config, "/chat/completions"), {
                method: "POST",
                headers: { ...aiHeaders(config, "application/json"), ...(signal && usesAccountProxy(config) ? { "X-Canvas-Node-Request": "true" } : {}) },
                body: JSON.stringify({ model: config.model, messages: withSystemMessage(config, messages), stream: true }),
                signal: requestSignal,
            });
            if (!response.ok) {
                const error = await fetchErrorDetail(response, "请求失败");
                throw new ImageRequestError(
                    error.message,
                    error.detail,
                );
            }
            if (isEventStreamResponse(response)) {
                await readJsonServerSentEvents(response, (event) => {
                    const delta = (event.choices as Array<{ delta?: { content?: string } }> | undefined)?.[0]?.delta?.content || "";
                    if (!delta) return;
                    answer += delta;
                    onDelta(answer);
                });
                return;
            }
            const payload = (await response.json()) as {
                code?: number;
                msg?: string;
                error?: { message?: string };
                choices?: Array<{ message?: { content?: string | null } }>;
                data?: { choices?: Array<{ message?: { content?: string | null } }> };
            };
            if (typeof payload.code === "number" && payload.code !== 0) throw new Error(payload.msg || "请求失败");
            const content = payload.choices?.[0]?.message?.content || payload.data?.choices?.[0]?.message?.content || "";
            if (!content && payload.error?.message) throw new Error(payload.error.message);
            if (content) {
                answer = content;
                onDelta(answer);
            }
        });
    } catch (error) {
        throw new Error(readAxiosError(error, "请求失败"));
    }
    refreshRemoteUser(config);
    return answer || "没有返回内容";
}

export async function fetchImageModels(config: AiConfig) {
    if (config.channelMode === "remote") return config.models;
    const channel = localChannelForActiveModel(config);
    try {
        const response = await axios.get<{ data?: Array<{ id?: string }>; error?: { message?: string } }>(buildApiUrl(channel?.baseUrl || config.baseUrl, "/models"), {
            headers: {
                Authorization: `Bearer ${channel?.apiKey || config.apiKey}`,
            },
            timeout: IMAGE_REQUEST_TIMEOUT_SECONDS * 1000,
        });
        return (response.data.data || [])
            .map((model) => model.id)
            .filter((id): id is string => Boolean(id))
            .sort((a, b) => a.localeCompare(b));
    } catch (error) {
        throw new Error(readAxiosError(error, "读取模型失败"));
    }
}

export async function listCanvasImageTasks(config: AiConfig, sources: Array<"image-workbench" | "workflow" | "canvas"> = []) {
    if (!usesAccountProxy(config)) return [];
    const query = sources.length ? `?${sources.map((source) => `source=${encodeURIComponent(source)}`).join("&")}` : "";
    const response = await fetch(`/api/v1/canvas/image-tasks${query}`, {
        headers: aiHeaders(config),
    });
    if (!response.ok) {
        const error = await fetchErrorDetail(response, "读取图片任务失败");
        throw new ImageRequestError(error.message, error.detail);
    }
    const payload = (await response.json()) as { code?: number; msg?: string; data?: CanvasImageTask[] };
    if (payload.code !== 0 || !Array.isArray(payload.data)) throw new ImageRequestError(payload.msg || "读取图片任务失败", payload);
    return payload.data;
}

export async function batchCanvasImageTaskStatus(config: AiConfig, ids: string[]) {
    const taskIds = Array.from(new Set(ids.map((id) => id.trim()).filter(Boolean)));
    if (!usesAccountProxy(config) || !taskIds.length) return [];
    const response = await fetch("/api/v1/canvas/image-tasks/status", {
        method: "POST",
        headers: aiHeaders(config, "application/json"),
        body: JSON.stringify({ ids: taskIds }),
    });
    if (!response.ok) {
        const error = await fetchErrorDetail(response, "读取图片任务失败");
        throw new ImageRequestError(error.message, error.detail);
    }
    const payload = (await response.json()) as { code?: number; msg?: string; data?: CanvasImageTask[] };
    if (payload.code !== 0 || !Array.isArray(payload.data)) throw new ImageRequestError(payload.msg || "读取图片任务失败", payload);
    return Promise.all(payload.data.map((task) => syncCanvasImageTask(task)));
}

export async function deleteCanvasImageTask(config: AiConfig, task?: CanvasImageTask | null) {
    if (!usesAccountProxy(config) || !task?.id) return;
    const response = await fetch(`/api/v1/canvas/image-tasks/${encodeURIComponent(task.id)}`, {
        method: "DELETE",
        headers: aiHeaders(config),
    });
    if (!response.ok) {
        const error = await fetchErrorDetail(response, "删除图片任务失败");
        throw new ImageRequestError(error.message, error.detail);
    }
    const payload = (await response.json()) as { code?: number; msg?: string };
    if (payload.code !== 0) throw new ImageRequestError(payload.msg || "删除图片任务失败", payload);
}
