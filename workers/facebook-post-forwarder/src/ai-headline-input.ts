const MAX_CAPTION_CODE_POINTS = 4_000;

function limitCodePoints(value: string, maximum: number): string {
  return Array.from(value).slice(0, maximum).join("");
}

export function freezeCaption(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) return "";
  return limitCodePoints(value, MAX_CAPTION_CODE_POINTS);
}

export function validateMetaImageUri(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 4_096) return null;
  try {
    const url = new URL(value);
    const hostname = url.hostname.toLowerCase();
    const trustedHost = ["fbcdn.net", "fbsbx.com"].some(
      (domain) => hostname.endsWith(`.${domain}`),
    );
    const hasForbiddenQuery = [...url.searchParams.keys()].some((key) =>
      ["access_token", "appsecret_proof"].includes(key.toLowerCase()),
    );
    if (
      url.protocol !== "https:" ||
      !trustedHost ||
      url.username !== "" ||
      url.password !== "" ||
      url.port !== "" ||
      url.hash !== "" ||
      hasForbiddenQuery
    ) {
      return null;
    }
    return url.href;
  } catch {
    return null;
  }
}
