const application = "applications/com.yepanywhere.mobile";
const api = "https://androidpublisher.googleapis.com";

// Returns call(method, path, body, options) bound to this app's edits API.
// options.upload sends body bytes as media with options.contentType;
// options.allowMissing resolves a 404 to undefined.
export function createPlayRequest(token, request = fetch) {
  if (!token) throw new Error("PLAY_ACCESS_TOKEN is required");
  return async function call(method, path, body, options = {}) {
    const { upload = false, contentType, allowMissing = false } = options;
    const response = await request(
      `${api}${upload ? "/upload" : ""}/androidpublisher/v3/${application}/edits${path}`,
      {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": upload
            ? (contentType ?? "application/octet-stream")
            : "application/json",
        },
        body:
          body === undefined ? undefined : upload ? body : JSON.stringify(body),
        signal: AbortSignal.timeout(upload ? 180000 : 30000),
      },
    );
    if (allowMissing && response.status === 404) return undefined;
    if (!response.ok) {
      // Google's error envelope names the rejected field or policy and holds
      // no credentials; print only its bounded message, never raw content.
      let detail = "";
      try {
        const message = (await response.json())?.error?.message;
        if (typeof message === "string") detail = `: ${message.slice(0, 400)}`;
      } catch {}
      throw new Error(
        `Play API ${method} ${path}: HTTP ${response.status}${detail}`,
      );
    }
    return response.status === 204 ? undefined : response.json();
  };
}
