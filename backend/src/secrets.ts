/**
 * SSM `SecureString` loader: parameters are read lazily, decrypted, and kept for the life of the container.
 * Values are held in a `Secret` that prints as `[REDACTED]`, and never appear in an error message or a log line.
 */
import { GetParameterCommand } from "@aws-sdk/client-ssm";
import { Secret, type SecretLoader } from "./config.js";
import { AppError } from "./errors.js";
/** The part of `SSMClient` the loader uses, so tests can pass a fake. */
export interface ParameterReader {
  send(command: GetParameterCommand): Promise<{ readonly Parameter?: { readonly Value?: string | undefined } | undefined }>;
}

/**
 * Reads SecureString parameters on first use and keeps them for the life of the container, so a warm Lambda
 * calls SSM once per parameter. A failed read is not cached, so the next request tries again. Concurrent
 * first reads share one request. A parameter that does not exist is cached as absent.
 */
export function createSecretLoader(client: ParameterReader): SecretLoader {
  const cache = new Map<string, Promise<Secret | undefined>>();

  async function read(name: string): Promise<Secret | undefined> {
    try {
      const output = await client.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
      const value = output.Parameter?.Value;
      return value === undefined || value === "" ? undefined : new Secret(value);
    } catch (cause) {
      if (cause instanceof Error && cause.name === "ParameterNotFound") return undefined;
      // Name the parameter, never the value, and do not forward the SDK error: it can echo request details.
      throw new AppError("INTERNAL_ERROR", `Could not read the SSM parameter ${name}.`);
    }
  }

  return {
    get(name) {
      let pending = cache.get(name);
      if (pending === undefined) {
        pending = read(name);
        cache.set(name, pending);
        pending.catch(() => cache.delete(name));
      }
      return pending;
    },
  };
}
