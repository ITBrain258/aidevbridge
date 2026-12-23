// Does the UI run on Android (spec 2026-10-27 §5)? There it adds the compact
// view, the touch bar and the SSH keys stored on the device, and there is no
// ssh-agent. The desktop sees none of this.
//
// Detected from the user agent of the WebView: Android's System WebView
// always carries "Android", WebView2 on Windows and WKWebView on macOS never.
// Asking the backend would need one more permission, and the answer would
// come only after the first frame.

export function isAndroid(userAgent: string = navigator.userAgent): boolean {
  return /\bAndroid\b/.test(userAgent);
}

// Does the UI run on Windows? WebView2 always carries "Windows" in its user
// agent. Only there the app can show a notification of the system.
export function isWindows(userAgent: string = navigator.userAgent): boolean {
  return /\bWindows\b/.test(userAgent);
}

// Does the UI run on macOS? WKWebView always carries "Macintosh" in its user
// agent, WebView2 and Android's WebView never. On macOS, Option instead of
// Shift selects text while a program uses the mouse (xterm), Option+Arrow
// jumps by word, and the texts name the macOS paths.
export function isMacOS(userAgent: string = navigator.userAgent): boolean {
  return /\bMacintosh\b/.test(userAgent);
}
