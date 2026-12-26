import { escapeHtml } from "./escape.js";

export function renderReceipt(user, order) {
  const lines = order.items.map((item) => `<li>${escapeHtml(item.label)} x ${escapeHtml(item.count)}</li>`).join("");
  return `<p>Thanks, ${escapeHtml(user.displayName)}.</p><ul>${lines}</ul>`;
}
