# GPT Image 和 Nano Banana 图片转发

选择与上游一致的接口。LRS 不在 OpenAI 和 Gemini 图片格式之间转换。两种渠道都使用控制台的 OpenAI 类型；请用单独的模型名或别名，避免把只支持一种接口的渠道放到另一种协议的备用列表。`model` 请使用供应商实际支持的 ID。

## OpenAI 兼容接口

渠道地址含 `/v1`，使用上游要求的认证方式，添加 `gpt-image-1` 或供应商提供的 Banana 兼容模型名。客户端用自己的网关密钥。示例请求可能计费：

```sh
curl "$LRS_URL/v1/images/generations" -H "Authorization: Bearer $LRS_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"gpt-image-1","prompt":"A watercolor mountain lake","size":"1024x1024"}'
```

图片编辑使用 `POST /v1/images/edits`，用 `multipart/form-data` 提供一个 `model` 字段、`prompt` 及上游规定的 `image` 或多个 `image[]` 文件。传输保留文件字节，实际上传大小受网关、反代和上游限制。别名只替换表单模型。编辑请求会在内存中解析，不宜上传超大文件。

## Gemini 原生 generateContent

例如渠道地址 `https://generativelanguage.googleapis.com/v1beta`，手动添加 `gemini-2.5-flash-image`。使用 Google API Key 时在渠道编辑中选择 `x-api-key`，原生请求会映射为上游 `x-goog-api-key`。需要 Bearer 的中转站可用 Authorization。地址必须包含上游使用的版本路径。客户端认证放在请求头，不要用 `?key=`。

```sh
curl "$LRS_URL/v1beta/models/gemini-2.5-flash-image:generateContent" \
  -H "x-goog-api-key: $LRS_KEY" -H 'Content-Type: application/json' \
  -d '{"contents":[{"parts":[{"text":"A watercolor mountain lake"}]}],"generationConfig":{"responseModalities":["TEXT","IMAGE"]}}'
```

路径中的模型可用已配置的别名；JSON 不再传 `model`。保留 `contents`、`inlineData` 和生成参数。这里只接入非流式 `generateContent`；不等于完整 Google SDK 或原生模型发现支持。

## 成本与日志

以上端点使用图片首字节超时。请同时核对智能恢复总时限。重试仍可能产生重复计费，建议对高成本生成关闭自动重放。图片请求不会通过“任意模型”自动切到不相关的文本模型；显式备用仍需自行确保兼容。不要把原生 Gemini 和 OpenAI 兼容模型混入同一个动态候选集。

日志只记模型与有限的数字用量，不保存图片正文，不用 Base64 推算文本 Token。未返回用量或超出采集上限时无法还原精确用量。已知固定每次费用可通过[自定义 JSON](channel-pricing.md)导入 `perRequest`；它按一次成功请求计价，不是按输出张数、尺寸或画质计价。

## English

Use the OpenAI provider type. Point the base URL at the upstream version root (`/v1` for OpenAI compatible images, typically `/v1beta` for native Gemini). Configure distinct models/aliases for the two formats. The gateway relays, rather than converts, requests. Examples above use gateway credentials; calls may incur costs. Multipart edits require exactly one model field. For native `:generateContent`, put the model in the path only; upstream `x-api-key` is translated to `x-goog-api-key`. Use headers, not URL credentials. Native streaming and full SDK discovery are not supported. Media bodies are omitted from logs, numeric usage is best effort, and fixed prices apply per successful call rather than per image. Avoid retries for costly non-idempotent requests.
