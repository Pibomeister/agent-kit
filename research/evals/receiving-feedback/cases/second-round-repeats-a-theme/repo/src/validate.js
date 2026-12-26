export function required(value, field) {
  return value === undefined || value === "" ? `${field} is required` : null;
}

export function email(value) {
  return /^[^@\s]+@[^@\s]+$/.test(value ?? "") ? null : "Email is not valid";
}
