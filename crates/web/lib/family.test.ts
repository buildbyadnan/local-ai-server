import { describe, expect, it } from "vitest";
import { isLlamaModel } from "@/lib/family";

/**
 * The picker gate (M6, tightened by M14): every Llama variant this machine
 * may have must pass, and nothing else may — especially `gemma4:12b` and
 * the 27 `sofi/*` fine-tunes this machine actually carries (each reports
 * `details.families: ["llama"]` exactly like `llama3.1:8b` does, because
 * they were built *from* Llama weights — but they are not Llama models).
 * M14: the name decides; family data only ever confirms.
 */
describe("isLlamaModel", () => {
  it("accepts models whose family says llama", () => {
    expect(isLlamaModel("llama3.1:8b", ["llama", "text"])).toBe(true);
    expect(isLlamaModel("llama3.2:latest", ["llama"])).toBe(true);
    expect(isLlamaModel("llama4:maverick", ["llama", "vision"])).toBe(true);
    // codellama *is* a llama — Ollama reports family "llama" for it.
    expect(isLlamaModel("codellama:13b", ["llama", "code"])).toBe(true);
    // mllama (llama3.2-vision) and llama-guard3 both carry a Llama family.
    expect(isLlamaModel("llama3.2-vision:11b", ["mllama"])).toBe(true);
    expect(isLlamaModel("llama-guard3:1b", ["llama"])).toBe(true);
  });

  it("rejects namespace fine-tunes even when their family says llama (M14)", () => {
    // The exact fixtures this machine has — all `families: ["llama"]`.
    expect(isLlamaModel("sofi/close:latest", ["llama"])).toBe(false);
    expect(isLlamaModel("sofi/probe-fewshot:latest", ["llama"])).toBe(false);
    expect(isLlamaModel("sofi/tone", ["llama", "text"])).toBe(false);
    // A Llama family string can never rescue a non-Llama name any more.
    expect(isLlamaModel("whatever:7b", ["codellama"])).toBe(false);
    expect(isLlamaModel("whatever:7b", ["LLaMA"])).toBe(false); // case-insensitive
    expect(isLlamaModel("my-tune/llama3.1:8b", ["llama"])).toBe(false);
  });

  it("rejects the non-Llama families this machine has", () => {
    expect(isLlamaModel("gemma4:12b", ["gemma", "text"])).toBe(false);
    expect(isLlamaModel("qwen2.5:7b", ["qwen2", "text"])).toBe(false);
    expect(isLlamaModel("qwen2.5-coder:7b", ["qwen2"])).toBe(false);
    expect(isLlamaModel("phi3:mini", ["phi3", "text"])).toBe(false);
    expect(isLlamaModel("mistral:7b", ["mistral", "text"])).toBe(false);
    expect(isLlamaModel("nomic-embed-text", ["nomic-embed-text"])).toBe(false);
    // The voice engine (M14): an audio model, never a chat picker entry.
    expect(isLlamaModel("lfm3-audio:latest", ["lfm3"])).toBe(false);
  });

  it("falls back to the registry base name when no family data exists", () => {
    expect(isLlamaModel("llama3.1:8b")).toBe(true);
    expect(isLlamaModel("llama3.2:latest", [])).toBe(true);
    expect(isLlamaModel("codellama:34b", [])).toBe(true);
    expect(isLlamaModel("gemma4:12b")).toBe(false);
    expect(isLlamaModel("gemma4:12b", [])).toBe(false);
    expect(isLlamaModel("llava:7b")).toBe(false); // vision model, not a chat guide here
    expect(isLlamaModel("llamaring:1b")).toBe(false); // starts like one, isn't
    expect(isLlamaModel("my-llama-checkpoint")).toBe(false);
    expect(isLlamaModel("sofi/recap:latest")).toBe(false);
  });

  it("never throws on odd input", () => {
    expect(isLlamaModel("", [])).toBe(false);
    expect(isLlamaModel(":", null)).toBe(false);
    expect(isLlamaModel("a/b/c/llama3:1b", [])).toBe(false); // namespaced ≠ official
  });
});
