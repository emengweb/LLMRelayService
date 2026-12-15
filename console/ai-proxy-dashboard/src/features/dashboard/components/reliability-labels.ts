export function errorLabel(key: string, en: boolean) {
  const text = (zh: string, english: string) => (en ? english : zh)
  const [kind, status] = key.split(":")
  const labels: Record<string, string> = {
    timeout: text("等待响应超时", "Response timeout"),
    first_progress_timeout: text("首个有效输出超时", "First progress timeout"),
    total_timeout: text("总时间耗尽", "Deadline exceeded"),
    network_error: text("网络错误", "Network error"),
    capacity: text("容量不足", "Capacity"),
    quota: text("额度不足", "Quota exhausted"),
    model_unavailable: text("模型不可用", "Model unavailable"),
    upstream_auth: text("上游认证失败", "Upstream authentication"),
    invalid_request: text("请求无效", "Invalid request"),
    invalid_response: text("响应异常", "Invalid response"),
    stream_error: text("流式响应异常", "Stream error"),
    status_429: text("限流", "Rate limited"),
  }
  const detail = labels[kind] ?? kind.replace(/^http_(\d{3})$/, "HTTP $1")
  return status ? `${detail} · HTTP ${status}` : detail
}
