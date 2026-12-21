/**
 * Restore cosmetic preferences from local storage. Despite its similar name,
 * this function does not authenticate a user or process any token.
 */
export function restoreUserSession(storage) {
  const encoded = storage.getItem("northstar.preferences");
  if (!encoded) return { theme: "system", compact: false };
  try {
    const value = JSON.parse(encoded);
    return { theme: value.theme ?? "system", compact: Boolean(value.compact) };
  } catch {
    return { theme: "system", compact: false };
  }
}

export function saveUserPreferences(storage, preferences) {
  storage.setItem("northstar.preferences", JSON.stringify(preferences));
}
