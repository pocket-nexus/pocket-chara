export async function postJSON(url, headers, body, apiKey) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const json = await res.json().catch(() => null);
    const message = String(json?.error?.message || res.statusText).replaceAll(apiKey, "[redacted]");
    throw new Error(`${new URL(url).hostname} (${res.status}): ${message.slice(0, 400)}`);
  }
  return res.json();
}
