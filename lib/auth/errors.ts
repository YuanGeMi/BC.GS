export type AuthErrorCode =
  | "invalidEmail"
  | "invalidName"
  | "passwordTooShort"
  | "passwordMismatch"
  | "signupFailed"
  | "invalidCredentials"
  | "emailNotConfirmed"
  | "callbackFailed"
  | "rateLimited"
  | "samePassword"
  | "resetExpired"
  | "generic";

function errorCode(error: unknown) {
  if (!error || typeof error !== "object") return "";
  const body =
    "body" in error
      ? (error as { body?: { code?: unknown } }).body
      : undefined;
  return typeof body?.code === "string" ? body.code : "";
}

function errorStatus(error: unknown) {
  if (!error || typeof error !== "object" || !("status" in error)) return 0;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" ? status : 0;
}

export function mapAuthError(error: unknown): AuthErrorCode {
  if (errorStatus(error) === 429) return "rateLimited";

  switch (errorCode(error)) {
    case "INVALID_EMAIL_OR_PASSWORD":
    case "INVALID_EMAIL":
    case "INVALID_USER":
      return "invalidCredentials";
    case "EMAIL_NOT_VERIFIED":
      return "emailNotConfirmed";
    case "USER_ALREADY_EXISTS":
    case "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL":
      return "signupFailed";
    case "PASSWORD_TOO_SHORT":
    case "PASSWORD_TOO_LONG":
      return "passwordTooShort";
    case "INVALID_TOKEN":
    case "TOKEN_EXPIRED":
      return "resetExpired";
    case "TOO_MANY_REQUESTS":
      return "rateLimited";
    default:
      return "generic";
  }
}
