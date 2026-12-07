# OTel JWT test keys (T19)

`test-key.pem` and `other-key.pem` are throwaway RSA 2048 keys (PKCS#8) generated for the tests of `otel-jwt.ts`, the OTLP proxy and
`mint-otel-token`. They sign nothing real. The dev and e2e stacks use the key `task certs` writes to `deploy/compose/certs/otel-jwt.pem`.
