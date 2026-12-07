{{/* Shared helpers for the gitai chart (T42). Callers pass a dict with `ctx` (the root context) plus arguments. */}}

{{/* {registry}/{name}:{tag}; the tag is required and never latest (OPS-002). */}}
{{- define "gitai.image" -}}
{{- $tag := required "image.tag is required" .ctx.Values.image.tag -}}
{{- if eq $tag "latest" }}{{ fail "image.tag must not be latest" }}{{ end -}}
{{- printf "%s/%s:%s" (required "image.registry is required" .ctx.Values.image.registry) .name $tag -}}
{{- end -}}

{{- define "gitai.labels" -}}
app: {{ .name }}
app.kubernetes.io/name: {{ .name }}
app.kubernetes.io/instance: {{ .ctx.Release.Name }}
app.kubernetes.io/part-of: gitai
app.kubernetes.io/managed-by: {{ .ctx.Release.Service }}
{{- end -}}

{{/* Pod template labels: the workload-identity label only when identity.workload is on. */}}
{{- define "gitai.podLabels" -}}
{{ include "gitai.labels" . }}
{{- if .ctx.Values.identity.workload }}
azure.workload.identity/use: "true"
{{- end }}
{{- end -}}

{{/* ServiceAccount name of a workload; the clickhouse-backup account is fixed by T43. */}}
{{- define "gitai.sa" -}}
{{- if eq . "clickhouse-backup" -}}clickhouse-backup{{- else -}}gitai-{{ . }}{{- end -}}
{{- end -}}

{{- define "gitai.securityContext" -}}
allowPrivilegeEscalation: false
capabilities: { drop: [ALL] }
seccompProfile: { type: RuntimeDefault }
{{- end -}}

{{/* The gitai-server image (api, worker, migrate): uid 10001 as in server/Dockerfile, read-only root file system, writable /tmp (09 section 10.8 TS9, TS13). */}}
{{- define "gitai.serverSecurityContext" -}}
{{ include "gitai.securityContext" . }}
readOnlyRootFilesystem: true
runAsNonRoot: true
runAsUser: 10001
{{- end -}}

{{/* fsGroup makes the worker's mirror disk writable by uid 10001. */}}
{{- define "gitai.serverPodSecurityContext" -}}
runAsNonRoot: true
runAsUser: 10001
runAsGroup: 10001
fsGroup: 10001
{{- end -}}

{{- define "gitai.tmpMount" -}}
- { name: tmp, mountPath: /tmp }
{{- end -}}

{{- define "gitai.tmpVolume" -}}
- name: tmp
  emptyDir: {}
{{- end -}}

{{/* extraCaCerts (off by default): a public CA certificate file for NODE_EXTRA_CA_CERTS on api and worker, from a ConfigMap or a Secret. */}}
{{- define "gitai.caEnabled" -}}
{{- $c := .Values.extraCaCerts -}}
{{- if and $c.configMapName $c.secretName }}{{ fail "extraCaCerts: set configMapName or secretName, not both" }}{{ end -}}
{{- if or $c.configMapName $c.secretName }}true{{ end -}}
{{- end -}}

{{- define "gitai.caMount" -}}
{{- if include "gitai.caEnabled" . }}
- { name: extra-ca, mountPath: /etc/gitai/extra-ca, readOnly: true }
{{- end }}
{{- end -}}

{{- define "gitai.caVolume" -}}
{{- if include "gitai.caEnabled" . }}
{{- $c := .Values.extraCaCerts }}
- name: extra-ca
  {{- if $c.configMapName }}
  configMap:
    name: {{ $c.configMapName }}
    items: [{ key: {{ $c.key | quote }}, path: {{ $c.key | quote }} }]
  {{- else }}
  secret:
    secretName: {{ $c.secretName }}
    items: [{ key: {{ $c.key | quote }}, path: {{ $c.key | quote }} }]
  {{- end }}
{{- end }}
{{- end -}}

{{/* storage class: storage.className overrides every volume (local profile) */}}
{{- define "gitai.storageClass" -}}
{{- default .default .ctx.Values.storage.className -}}
{{- end -}}

{{/* Key Vault secrets (names from the T42 task "Context" and 09 section 10 G50). */}}
{{- define "gitai.kvNames" -}}
{{- $n := list "otel-proxy-token" "database-url" "clickhouse-pg-password" "clickhouse-password" "clickhouse-cube-password" "clickhouse-worker-password" "clickhouse-collector-password" "github-app-private-key" "github-webhook-secret" "github-oauth-client-secret" "github-saml-token" "cube-api-secret" "otel-shared-token" "otel-jwt-private-key" "oauth-token-signing-secret" "gitai-service-api-key" "smtp-url" "secrets-encryption-key" "tls-cert" -}}
{{- if .ctx.Values.entra.enabled }}{{ $n = append $n "entra-client-secret" }}{{ end -}}
{{- if .migrate }}{{ $n = concat $n (list "migrate-database-url" "clickhouse-admin-password") }}{{ end -}}
{{- join "\n" $n -}}
{{- end -}}

{{/* A Secret key per Key Vault object. Arguments: names, aliases (objectAlias by secret name, see secretproviderclass.yaml). The key is always the secret's own name. */}}
{{- define "gitai.kvData" -}}
{{- $aliases := .aliases }}
{{- range .names }}
  - objectName: {{ default . (get $aliases .) }}
    key: {{ . }}
{{- end }}
{{- end -}}

{{/*
Environment of api, worker and the migrate Job (they all parse the same Config, 09 section 10 G32 item 8).
Arguments: ctx, secret (Secret holding the values), chUser, chKey (secret key of the ClickHouse password),
heap (Node --max-old-space-size in MiB), gitaiBin (optional: set GITAI_BIN, the worker only), extraCa (optional: set NODE_EXTRA_CA_CERTS, api and worker).
*/}}
{{- define "gitai.appEnv" -}}
{{- $v := .ctx.Values -}}
{{- /* never values: the flags and the migrate login (DEV_AUTH is refused at startup in prod, IDN-012; the test clock route must stay 404, PLT-010) */ -}}
{{- $refused := list "DEV_AUTH" "TEST_CLOCK_ENABLED" "NEXT_PUBLIC_DEV_AUTH" "MIGRATE_DATABASE_URL" "NODE_EXTRA_CA_CERTS" -}}
{{- $plain := dict "APP_ENV" "prod" "NODE_ENV" "production" "NODE_OPTIONS" (printf "--disable-warning=UNDICI-EHPA --max-old-space-size=%d" (int .heap)) "PUBLIC_BASE_URL" (required "publicBaseUrl is required" $v.publicBaseUrl) "ORG_ID" (required "org.id is required" $v.org.id) "ORG_NAME" (required "org.name is required" $v.org.name) "PLATFORM_DATA_ACCESS" $v.platform.dataAccess "CLICKHOUSE_URL" "http://clickhouse-gitai:8123" "CLICKHOUSE_USER" .chUser "CLICKHOUSE_DB" $v.clickhouse.database "CLICKHOUSE_PG_USER" $v.env.clickhousePgUser "BLOB_CONTAINER_RAW" "raw" "BLOB_CONTAINER_CAS" "cas" "BLOB_CONTAINER_BACKUPS" "backups" "BLOB_CONTAINER_CACHE" "cache" "BLOB_CONTAINER_DOWNLOADS" "downloads" "GITAI_PINNED_VERSION" (required "gitai.pinnedVersion is required" $v.gitai.pinnedVersion) "CUBE_URL" "http://cube:4000" "OTEL_AUTHENTICATOR" $v.otel.authenticator "OTEL_COLLECTOR_URL" "http://otel-collector:4318" "GITHUB_APP_PRIVATE_KEY_PATH" "/secrets/github-app.pem" "OTEL_JWT_PRIVATE_KEY_PATH" "/secrets/otel-jwt.pem" "MIRROR_ROOT" "/var/lib/gitai/mirrors" -}}
{{- $secret := dict "DATABASE_URL" "database-url" "CLICKHOUSE_PG_PASSWORD" "clickhouse-pg-password" "CLICKHOUSE_PASSWORD" .chKey "GITHUB_WEBHOOK_SECRET" "github-webhook-secret" "GITHUB_OAUTH_CLIENT_SECRET" "github-oauth-client-secret" "GITHUB_SAML_TOKEN" "github-saml-token" "CUBE_API_SECRET" "cube-api-secret" "OAUTH_TOKEN_SIGNING_SECRET" "oauth-token-signing-secret" "GITAI_SERVICE_API_KEY" "gitai-service-api-key" "SMTP_URL" "smtp-url" "SECRETS_ENCRYPTION_KEY" "secrets-encryption-key" -}}
{{- if .gitaiBin }}{{ $_ := set $plain "GITAI_BIN" "/usr/local/bin/git-ai" }}{{ end -}}
{{- if and .extraCa (include "gitai.caEnabled" .ctx) }}{{ $_ := set $plain "NODE_EXTRA_CA_CERTS" (printf "/etc/gitai/extra-ca/%s" $v.extraCaCerts.key) }}{{ end -}}
{{- if $v.identity.workload }}{{ $_ := set $plain "BLOB_ACCOUNT_URL" (required "storage.accountUrl is required" $v.storage.accountUrl) }}{{ else }}{{ $_ := set $secret "BLOB_CONNECTION_STRING" "blob-connection-string" }}{{ end -}}
{{- if eq $v.otel.authenticator "proxy" }}{{ $_ := set $secret "OTEL_PROXY_TOKEN" "otel-proxy-token" }}{{ end -}}
{{- if eq $v.otel.authenticator "shared" }}{{ $_ := set $secret "OTEL_SHARED_TOKEN" "otel-shared-token" }}{{ end -}}
{{- if $v.entra.enabled }}{{ $_ := set $secret "ENTRA_CLIENT_SECRET" "entra-client-secret" }}{{ end -}}
{{- if $v.egress.proxy }}
{{- $noProxy := "localhost,127.0.0.1,api,web,cube,otel-collector,clickhouse-gitai,postgres,azurite,mailpit,mock-github,mock-entra,gitai.localtest.me" -}}
{{- $_ := set $plain "HTTPS_PROXY" $v.egress.proxy }}{{ $_ := set $plain "HTTP_PROXY" $v.egress.proxy }}{{ $_ := set $plain "NO_PROXY" $noProxy }}
{{- end }}
{{- range $k, $val := omit $v.env "clickhousePgUser" }}
{{- if or (hasKey $plain $k) (hasKey $secret $k) (has $k $refused) }}{{ fail (printf "env.%s is set by the chart or refused (DEV_AUTH, TEST_CLOCK_ENABLED and the secret variables are never values)" $k) }}{{ end }}
{{- $_ := set $plain $k (toString $val) }}
{{- end }}
{{- range $k, $val := $plain }}
- name: {{ $k }}
  value: {{ $val | quote }}
{{- end }}
{{- range $k, $key := $secret }}
- name: {{ $k }}
  valueFrom: { secretKeyRef: { name: {{ $.secret }}, key: {{ $key }} } }
{{- end }}
{{- end -}}

{{/* The key files, mounted at /secrets. api and migrate mount the SecretProviderClass (that creates the synced Secret); others read the Secret. */}}
{{- define "gitai.secretsVolume" -}}
- name: secrets
  {{- if .spc }}
  csi:
    driver: secrets-store.csi.k8s.io
    readOnly: true
    volumeAttributes: { secretProviderClass: {{ .spc }} }
  {{- else }}
  secret:
    secretName: {{ .secret }}
    items:
      - { key: github-app-private-key, path: github-app.pem }
      - { key: otel-jwt-private-key, path: otel-jwt.pem }
  {{- end }}
{{- end -}}
