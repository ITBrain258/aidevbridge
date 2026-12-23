import { describe, expect, it } from "vitest";
import { isAndroid, isMacOS, isWindows } from "./platform";

describe("isAndroid (spec 2026-10-27 §5)", () => {
  it("recognizes Android's System WebView", () => {
    expect(
      isAndroid(
        "Mozilla/5.0 (Linux; Android 15; Pixel 8 Build/AP4A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/140.0.0.0 Mobile Safari/537.36",
      ),
    ).toBe(true);
  });

  it("is false for WebView2 on Windows, WKWebView on macOS and jsdom", () => {
    expect(
      isAndroid(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0",
      ),
    ).toBe(false);
    expect(isAndroid("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)")).toBe(false);
    expect(isAndroid()).toBe(false);
  });
});

describe("isWindows", () => {
  it("recognizes WebView2, and nothing else", () => {
    expect(
      isWindows(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0",
      ),
    ).toBe(true);
    expect(isWindows("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)")).toBe(false);
    expect(isWindows("Mozilla/5.0 (Linux; Android 15; Pixel 8 Build/AP4A; wv) AppleWebKit/537.36")).toBe(false);
    expect(isWindows()).toBe(false);
  });
});

describe("isMacOS", () => {
  it("recognizes WKWebView on macOS, on Apple silicon as on Intel", () => {
    expect(isMacOS("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)")).toBe(true);
  });

  it("is false for WebView2 on Windows, Android's WebView and jsdom", () => {
    expect(
      isMacOS(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0",
      ),
    ).toBe(false);
    expect(
      isMacOS(
        "Mozilla/5.0 (Linux; Android 15; Pixel 8 Build/AP4A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/140.0.0.0 Mobile Safari/537.36",
      ),
    ).toBe(false);
    expect(isMacOS()).toBe(false);
  });
});
