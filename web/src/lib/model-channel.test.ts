import assert from "node:assert/strict";
import test from "node:test";
import { directAIProviderForProtocol, modelChannelApiKeyUrls, modelChannelDefaultBaseUrls, modelChannelProtocolOptions, presetChannelCards } from "./model-channel";

test("image and video generation use only ZaKoAPI, separate from workflows", () => {
    assert.deepEqual(modelChannelProtocolOptions, [
        { label: "ZaKoAPI", value: "zako" },
        { label: "RunningHub", value: "runninghub" },
        { label: "ComfyUI", value: "comfyui" },
    ]);
    assert.equal(modelChannelDefaultBaseUrls.zako, "https://st.zakoapi.ai");
    assert.deepEqual(modelChannelApiKeyUrls, { zako: "https://zakoapi.ai" });
    assert.deepEqual(presetChannelCards.flatMap((card) => card.apiKeyUrl ?? []), [modelChannelApiKeyUrls.zako]);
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
