// Weekly digest, shipped last quarter. Rendered by the nightly batch.
export function renderWeekly(user, posts) {
  const items = posts.map((post) => `<li>${post.title}</li>`).join("");
  const name = user.displayName.replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<h1>Your week, ${name}</h1><ul>${items}</ul>`;
}
