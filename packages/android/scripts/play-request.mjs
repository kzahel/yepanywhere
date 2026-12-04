const application = "applications/com.yepanywhere.mobile";
const api = "https://androidpublisher.googleapis.com";

export function createPlayRequest(token, request = fetch) {
  if (!token) throw new Error("PLAY_ACCESS_TOKEN is required");
  return async function call(method, path, body, upload = false) {
    const response = await request(
      `${api}${upload ? "/upload" : ""}/androidpublisher/v3/${application}/edits${path}`,
      {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": upload
            ? "application/octet-stream"
            : "application/json",
        },
        body:
          body === undefined ? undefined : upload ? body : JSON.stringify(body),
        signal: AbortSignal.timeout(upload ? 180000 : 30000),
      },
    );
    if (!response.ok) {
      // Avoid printing arbitrary service response content in CI.
      throw new Error(`Play API ${method} ${path}: HTTP ${response.status}`);
    }
    return response.status === 204 ? undefined : response.json();
  };
}
