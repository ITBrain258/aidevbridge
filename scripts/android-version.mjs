// The versionCode of the Android app as Tauri derives it from the version
// (into tauri.properties, and from there into build.gradle.kts):
// major * 1000000 + minor * 1000 + patch, so 0.3.1 -> 3001. The formula is
// kept here once for the scripts that need it: the check of the built APK
// (android-apk-identity.mjs), the list of version places (release-version.mjs)
// and the test of the store texts (store-changelog.test.mjs). android.yml
// computes it again in bash for the store texts (job play); the store text
// test compares those lines with the formula here, so the two places stay the
// same.

/**
 * @param {string} version
 * @returns {number}
 */
export function versionCode(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) throw new Error(`Unreadable version: ${version}`);
  const [major, minor, patch] = match.slice(1).map(Number);
  return major * 1000000 + minor * 1000 + patch;
}
