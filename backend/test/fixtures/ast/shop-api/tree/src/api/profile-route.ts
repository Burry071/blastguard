import displayName, { initials } from "../users/profile.js";

export function profileRoute(user: { id: string; first: string; last: string }): string {
  return `${displayName(user)} (${initials(user)})`;
}
