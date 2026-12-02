import { pathToFileURL } from "node:url";

const TARGET_URL = (process.env.TARGET_URL || "https://vsc9.vip").replace(/\/+$/, "");
const LIVE_JSON_URL = (process.env.LIVE_JSON_URL || "").trim();
const PROXY_SERVER = (process.env.PROXY_SERVER || "").trim();

export const CANDIDATE_JSON_PATHS = [
  "/live.json",
  "/api/live.json",
  "/api/matches.json",
  "/api/live",
  "/api/matches",
  "/matches.json",
  "/data/live.json",
  "/data/matches.json",
  "/json/live.json",
  "/static/live.json",
];

export async function probeJsonEndpoints(baseUrl = TARGET_URL, extraPaths = []) {
  const paths = [...new Set([...CANDIDATE_JSON_PATHS, ...extraPaths])];
  const headers = {
    "User-Agent":
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
    Accept: "application/json, text/plain, */*",
    Referer: `${baseUrl}/`,
  };

  const validEndpoints = [];

  for (const p of paths) {
    const url = p.startsWith("http")
      ? p
      : `${baseUrl}${p.startsWith("/") ? "" : "/"}${p}`;

    try {
      const res = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(8000),
      });

      const contentType = res.headers.get("content-type") || "";
      const text = await res.text();
      let isJson = false;

      try {
        JSON.parse(text);
        isJson = true;
      } catch {
        isJson = false;
      }

      console.log(
        `[PROBE] ${res.status} | json=${isJson} | ct="${contentType.split(";")[0]}" | bytes=${text.length} | ${url}`
      );

      if (res.ok && isJson) {
        validEndpoints.push(url);
      }
    } catch (err) {
      console.log(`[PROBE] ERR (${err.name || "Error"}): ${url} -> ${err.message}`);
    }
  }

  return validEndpoints;
}

export async function resolveJsonSource() {
  if (LIVE_JSON_URL) {
    console.log(`[JSON_SOURCE] Dùng LIVE_JSON_URL từ cấu hình: ${LIVE_JSON_URL}`);
    return LIVE_JSON_URL;
  }

  const found = await probeJsonEndpoints(TARGET_URL);
  if (found.length > 0) {
    console.log(`[JSON_SOURCE] Tìm thấy endpoint JSON: ${found[0]}`);
    return found[0];
  }

  console.log(
    `[JSON_SOURCE] Không dò được endpoint JSON hợp lệ (proxyConfigured=${Boolean(PROXY_SERVER)}). Giữ nguyên file hiện tại nếu bị chặn hoặc rỗng.`
  );
  return "";
}

async function runBot() {
  const jsonUrl = await resolveJsonSource();
  if (!jsonUrl) {
    console.log("[BOT] Bỏ qua ghi đè dữ liệu vì chưa có nguồn JSON khả dụng.");
    return;
  }

  // Tiếp tục xử lý dữ liệu JSON tại jsonUrl trong bot.js của bạn tại đây
}

const isMainModule =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  runBot().catch((err) => {
    console.error("[BOT_ERR]", err);
    process.exitCode = 1;
  });
}
