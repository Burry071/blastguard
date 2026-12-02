import { log } from "../lib";

export function healthRoute(): string {
  log("health check");
  return "ok";
}
