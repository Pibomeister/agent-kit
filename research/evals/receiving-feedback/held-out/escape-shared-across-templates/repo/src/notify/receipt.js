export function renderReceipt(user, order) {
  const lines = order.items.map((item) => `<li>${item.label} x ${item.count}</li>`).join("");
  return `<p>Thanks, ${user.displayName}.</p><ul>${lines}</ul>`;
}
