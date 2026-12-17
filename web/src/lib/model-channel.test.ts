import assert from "node:assert/strict";
import test from "node:test";
import { directAIProviderForProtocol, modelChannelApiKeyUrls, modelChannelDefaultBaseUrls, modelChannelProtocolOptions } from "./model-channel";

test("image and video generation use only Zako, separate from workflows", () => {
    assert.deepEqual(modelChannelProtocolOptions, [
        { label: "杂鱼 API", value: "zako" },
        { label: "RunningHub", value: "runninghub" },
        { label: "ComfyUI", value: "comfyui" },
    ]);
    assert.equal(modelChannelDefaultBaseUrls.zako, "https://st.zakoapi.ai");
    assert.equal(modelChannelApiKeyUrls.zako, modelChannelDefaultBaseUrls.zako);
    assert.equal(directAIProviderForProtocol("zako"), null);
});

test("public parameter translation eligibility keeps exact protocol matching", () => {
    assert.equal(directAIProviderForProtocol("kie"), "kie");
    assert.equal(directAIProviderForProtocol("apimart"), "apimart");
    assert.equal(directAIProviderForProtocol("autodl"), "autodl");
    assert.equal(directAIProviderForProtocol("ark"), "ark");
    assert.equal(directAIProviderForProtocol("tokendance"), "tokendance");
    for (const protocol of ["openai", "gemini", "grok2api", "minimax", "mimo", "KIE", " kie ", "APIMart", "ARK", " ark ", "", "unknown"]) {
        assert.equal(directAIProviderForProtocol(protocol), null, protocol);
    }
});
