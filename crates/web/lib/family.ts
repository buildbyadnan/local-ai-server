/**
 * Which installed models this app will let you chat with.
 *
 * The product is a *Llama* companion (M6): the
 * guides, the pull buttons and the recommended defaults are all Llama
 * family, so a stray `gemma4:12b` on the machine must never appear in the
 * chat picker — while remaining visible (and deletable) under OLLAMA,
 * which is a truthful view of the machine, not a chat surface.
 *
 * Pure and dependency-free so both the client (picker, provider) and the
 * tests can use it.
 */

/**
 * Is `name` a Llama-family model?
 *
 * The **name is authoritative** (M14): this machine can carry fine-tunes
 * that keep a Llama runtime family — `sofi/close` reports
 * `details.families: ["llama"]` exactly like `llama3.1:8b` does — but the
 * product is a *Llama* companion, and `sofi/*` are not Llama models. So a
 * model is chat-usable only when its registry name is an official,
 * namespace-free Llama one (`llama…` / `codellama…` — anything with a
 * `/` namespace is a custom or community model, never one of the app's
 * curated models), *and* — when the server does send family data — that
 * data agrees. A model with no family data at all (older/leaner servers
 * may only send `details.family`, which the caller folds into the same
 * array) falls through on the name alone, exactly as the pre-M14
 * fallback did.
 */
export function isLlamaModel(
  name: string,
  families?: readonly string[] | null,
): boolean {
  const base = name.split(":")[0].toLowerCase();
  if (base.includes("/") || !/^(llama|codellama)([0-9._-]|$)/.test(base)) {
    return false;
  }
  if (families && families.length > 0) {
    return families.some((family) => family.toLowerCase().includes("llama"));
  }
  return true;
}
