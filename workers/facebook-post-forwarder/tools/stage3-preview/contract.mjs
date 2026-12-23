function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasUsableHeadline(value) {
  if (typeof value !== "string") return false;
  const headline = value.trim();
  return headline.length > 0 && Array.from(headline).length <= 120 &&
    !/[\r\n\u0085\u2028\u2029\u0000-\u001f\u007f]/u.test(headline);
}

export function isPreviewSuccess(mode, status, body) {
  if (!Number.isInteger(status) || status < 200 || status >= 300 || !isRecord(body) || body.ok !== true) {
    return false;
  }
  if (mode === "set-webhook") return body.registered === true && body.messageUpdatesEnabled === true;
  if (mode !== "validate" || !isRecord(body.result)) return false;
  return body.result.status === "ready" && hasUsableHeadline(body.result.headline) &&
    (body.result.requests === 1 || body.result.requests === 2);
}

export function isTelegramEndpointReady(status, allowHeader) {
  return status === 405 && typeof allowHeader === "string" &&
    allowHeader.split(",").some((method) => method.trim().toUpperCase() === "POST");
}
