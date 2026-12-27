# Native image provider configuration

The native `generate_image` tool is declared only when a dedicated
`IMAGE_GEN_API_URL` + `IMAGE_GEN_API_KEY` pair is configured, or the existing
direct `OPENAI_API_KEY` configuration is present. An incomplete dedicated
pair is an error; it never silently uses the direct provider. The general
language Gateway has no image-generation route and is not a fallback.

The adapter currently supports base64 PNG responses (`data[0].b64_json`);
PNG is the existing tool/output format. URL-only providers are not supported:
their result URLs are neither fetched server-side nor returned to the
browser. This avoids private-host, redirects and DNS-rebinding exposure
until a pinned image-fetch transport is implemented. A provider URL
accompanying valid PNG bytes is ignored. Response and decoded image sizes
are bounded (16 MiB decoded PNG, nonzero dimensions up to 4096 per side and
16 Mi pixels). The PNG signature, chunk boundaries, CRCs, first/unique
IHDR, consecutive IDAT chunks with nonempty aggregate image data, and
terminal IEND are validated before publication. This is a structural check, not complete
pixel decoding or validation of the compressed image stream. Provider
`revised_prompt` prose is not returned to the agent (the original tool
prompt remains).
A trusted Vercel public Blob response URL may be used after uploading those
validated bytes through the configured Blob account; otherwise the tool
returns a PNG data URL. No fallback provider is called. The tool displays
images inline by default without demanding a workspace. Only an explicit
`saveToWorkspace: true` requests an additional workspace file; saving is
best-effort and does not discard the generated image if the workspace
is unavailable.

The native Vercel tools are advertised only when stored connection
metadata indicates a credential may still be usable; this is not an OAuth
probe or a guarantee of validity. CLI execution obtains its actual token
before demanding a workspace, within the existing agent step, and never
places the credential in durable step inputs/results. The credential
broker still validates/refreshes only when the user actually requests
that operation.
