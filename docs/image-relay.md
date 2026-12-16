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

## 模型目录与智能编排

在「模型 → 模型目录」搜索模型 ID，可同时按渠道和模型类型筛选。「编辑」中的模型类型默认为自动识别：参考 models.dev 的图片输出能力和常见生图模型名（如 GPT Image、DALL·E、Gemini Image、Nano Banana）。能看图不代表能生图。自定义名称、误判可手动选「图片生成」或「非生图」，只影响当前渠道下的真实模型。识别不发送付费探测，也不改变计费方式。

在别名的智能编排设置中选择「模型类型 → 图片生成」。动态组按协议、真实模型名和所选类型筛选，再按策略排序，按次定价直接用单次费用参与比价。默认不限类型。目录改动在下次预览、保存或快照刷新时参与排名。类型筛选不检查上游接口是否兼容，动态组无可用目标仍回到静态目标，请同时核对备用渠道。

```mermaid
flowchart TD
  A[渠道和真实模型] --> B{手动类型?}
  B -->|有| C[使用手动类型]
  B -->|无| D[检查输出能力和模型名]
  C --> E[按协议、模型名和可选类型筛选]
  D --> E
  E --> F{有合格动态目标?}
  F -->|有| G[排序并选路]
  F -->|无| H[使用静态目标]
  G --> I[按实际转发模型取价]
  H --> I
  I --> J{手动价格?}
  J -->|有| K[使用最终价]
  J -->|无| L[按成本和额度开关选渠道报价或目录价]
  K --> M{按次?}
  L --> M
  M -->|是| N[仅 HTTP 2xx 计一次]
  M -->|否| O[按 Token 用量计价]
```

## 成本与日志

以上端点使用图片首字节超时。请同时核对智能恢复总时限。重试仍可能产生重复计费，建议对高成本生成关闭自动重放。图片请求不会通过“任意模型”自动切到不相关的文本模型；显式备用仍需自行确保兼容。不要把原生 Gemini 和 OpenAI 兼容模型混入同一个动态候选集。

日志只记模型与有限的数字用量，不保存图片正文，不用 Base64 推算文本 Token。未返回用量或超出采集上限时无法还原精确用量。在模型行点「编辑 → 计费方式 → 按次计费」，填写美元单价（0 表示免费），或选「按 Token 计费」填写每百万 Token 的输入和输出价。手动价用于成本和额度，不再乘列表中的渠道倍率。按次按最终 HTTP 2xx 请求计一次，即使没有用量，也不按张数、尺寸或画质计价。选择「自动取价」恢复渠道或目录价格；[渠道价格同步](channel-pricing.md)中的 `perRequest` 基价只乘一次生效倍率，再按成本与额度开关分别使用。

管理接口 `PATCH /api/v1/models/:channelName/:modelId/metadata` 可提交 `{"modelKind":"image","pricing":{"perRequest":0.08}}`。`modelKind` 可设 `text` 表示非生图，传 `null` 恢复自动识别；`pricing: null` 恢复自动取价。

## English

Use the OpenAI provider type. Point the base URL at the upstream version root (`/v1` for OpenAI compatible images, typically `/v1beta` for native Gemini). Configure distinct models/aliases for the two formats. The gateway relays, rather than converts, requests. Examples above use gateway credentials; calls may incur costs. Multipart edits require exactly one model field. For native `:generateContent`, put the model in the path only; upstream `x-api-key` is translated to `x-goog-api-key`. Use headers, not URL credentials. Native streaming and full SDK discovery are not supported. Media bodies are omitted from logs, numeric usage is best effort, and fixed prices apply per successful call rather than per image. Avoid retries for costly non-idempotent requests.

In Models → Model catalog, search by ID and filter by channel or type. Image output metadata and known generator names drive auto-detection; image input alone does not qualify. Edit a row to override its type or set a final USD fee per HTTP 2xx request (zero is free), even without token usage. Manual prices apply to cost and quota without the channel rate. Choose automatic pricing to restore [channel pricing](channel-pricing.en.md). Smart routing can restrict same-ID, same-protocol candidates to image generators before ranking. Changes take effect on preview, save or refresh. Keep static fallbacks compatible as well.
