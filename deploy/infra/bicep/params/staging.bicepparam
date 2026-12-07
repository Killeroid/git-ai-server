using '../main.bicep'

// Staging. Replace the placeholders before the first deployment (deploy/infra/README.md, "Parameters").
param env = 'staging'
param location = 'westeurope' // the deployment region; set to the real one
param nameSuffix = 'gast01' // 3 to 6 lowercase letters or digits; makes the storage, vault, registry and server names unique
param adminGroupObjectId = '00000000-0000-0000-0000-000000000000' // Entra group that administers the cluster
param apiServerAuthorizedIpRanges = ['203.0.113.0/24'] // the office or VPN range of the operators
param biClientCidrs = ['198.51.100.0/24'] // corporate ranges that may reach Cube SQL (15432)
param publicBaseUrl = 'https://gitai-staging.example.com'
param alertEmail = 'platform-ops@example.com'
param postgresAdminPassword = readEnvironmentVariable('GITAI_PG_ADMIN_PASSWORD') // never written to a file
