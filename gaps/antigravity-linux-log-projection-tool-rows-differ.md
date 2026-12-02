# Antigravity log projection's tool rows differ from ACP replay on Linux

`native-antigravity-log-projection.test.ts` ("projects the log as ACP
replay shows the same conversation, plus what replay omits") fails on
Linux x64 with both the 1.5.13 pin and 1.5.21. The comparison reports
`tool differs` at projection/replay rows 3, 4, 5 and 8, and nothing else.
The pin was qualified only on macOS arm64
([antigravity](../topics/antigravity.md)), so this is a Linux
difference, not an upgrade regression. Whether the projection or the
test's normalization is wrong (for example, path or shell rendering in
tool titles) is undiagnosed. Start by printing both sides' tool rows at
those indices.

Found 2026-12-02 while qualifying agy 1.5.21 during a provider refresh.
