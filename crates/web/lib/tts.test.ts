import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_TEXT, findSidecar, sidecarBase, validateSay } from "@/lib/tts";

describe("validateSay", () => {
  it("accepts and trims a normal sentence", () => {
    expect(validateSay({ text: "  Hello there.  " })).toEqual({ ok: true, text: "Hello there." });
  });

  it("rejects a non-object body", () => {
    expect(validateSay("hello")).toEqual({ ok: false, error: "Send a JSON object with `text`." });
    expect(validateSay(null).ok).toBe(false);
    expect(validateSay(undefined).ok).toBe(false);
  });

  it("rejects missing, non-string, and blank text", () => {
    expect(validateSay({}).ok).toBe(false);
    expect(validateSay({ text: 42 }).ok).toBe(false);
    expect(validateSay({ text: "" }).ok).toBe(false);
    expect(validateSay({ text: "   \n\t " }).ok).toBe(false);
  });

  it("rejects text over the cap, accepts exactly at the cap", () => {
    expect(validateSay({ text: "x".repeat(MAX_TEXT + 1) }).ok).toBe(false);
    expect(validateSay({ text: "x".repeat(MAX_TEXT) }).ok).toBe(true);
  });
});

describe("sidecarBase", () => {
  afterEach(() => {
    delete process.env.TTS_PORT;
  });

  it("defaults to port 8477 on loopback", () => {
    expect(sidecarBase()).toBe("http://127.0.0.1:8477");
  });

  it("follows TTS_PORT when set", () => {
    process.env.TTS_PORT = "9123";
    expect(sidecarBase()).toBe("http://127.0.0.1:9123");
  });

  it("ignores a junk TTS_PORT", () => {
    process.env.TTS_PORT = "not-a-port";
    expect(sidecarBase()).toBe("http://127.0.0.1:8477");
  });
});

describe("findSidecar", () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function makeTree(): string {
    const root = mkdtempSync(join(tmpdir(), "tts-find-"));
    roots.push(root);
    return root;
  }

  function installAt(dir: string): void {
    mkdirSync(join(dir, "services", "tts", ".venv", "bin"), { recursive: true });
    writeFileSync(join(dir, "services", "tts", "server.py"), "# sidecar\n");
    writeFileSync(join(dir, "services", "tts", ".venv", "bin", "python"), "");
  }

  it("finds the sidecar at the starting directory", () => {
    const root = makeTree();
    installAt(root);
    const found = findSidecar(root);
    expect(found).not.toBeNull();
    expect(found?.script).toBe(join(root, "services", "tts", "server.py"));
    expect(found?.python).toBe(join(root, "services", "tts", ".venv", "bin", "python"));
  });

  it("walks up from a nested cwd (the Next server runs in crates/web)", () => {
    const root = makeTree();
    installAt(root);
    const nested = join(root, "crates", "web");
    mkdirSync(nested, { recursive: true });
    expect(findSidecar(nested)?.script).toBe(join(root, "services", "tts", "server.py"));
  });

  it("gives up after six levels and outside the repo", () => {
    const root = makeTree(); // no services/tts anywhere above it
    expect(findSidecar(root)).toBeNull();
  });

  it("requires the venv python, not just the script", () => {
    const root = makeTree();
    mkdirSync(join(root, "services", "tts"), { recursive: true });
    writeFileSync(join(root, "services", "tts", "server.py"), "# sidecar\n");
    expect(findSidecar(root)).toBeNull();
  });
});
