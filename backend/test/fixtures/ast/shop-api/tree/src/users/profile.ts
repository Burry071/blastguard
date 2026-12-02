export interface User {
  id: string;
  first: string;
  last: string;
}

export default function displayName(user: User): string {
  return `${user.first} ${user.last}`;
}

export function initials(user: User): string {
  return `${user.first[0] ?? ""}${user.last[0] ?? ""}`;
}
