import { escapeHtml } from "./escape.js";

export function renderWelcome(user) {
  return `<p>Welcome aboard, ${escapeHtml(user.displayName)}!</p>`;
}
