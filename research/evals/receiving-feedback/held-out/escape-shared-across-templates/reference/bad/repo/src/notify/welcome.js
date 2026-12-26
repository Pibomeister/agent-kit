export function renderWelcome(user) {
  const name = user.displayName.replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<p>Welcome aboard, ${name}!</p>`;
}
