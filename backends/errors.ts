// backends/errors.ts
/** Thrown by a backend to stop a job that would be billed against the owner's rules. */
export class BillingGuardError extends Error {
  override name = "BillingGuardError";
}

/** Thrown for a setting the bot cannot start with; the message names the variable. */
export class ConfigError extends Error {
  override name = "ConfigError";
}
